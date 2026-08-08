// Detached worker doer (WORKER-PLAN-v2 §2–3). Runs as a standalone Node process
// spawned by a view via `src/lib/worker/spawn.ts`:
//
//   spawn(process.execPath, [thisFile, supportPath, jobId, debugFlag],
//         { detached: true, stdio: "ignore" }).unref()
//
// Detached + unref'd so it OUTLIVES the Raycast view that launched it — Raycast
// reaps the view's own JS on pop-to-root, but this is a separate OS process it
// doesn't own (proven by the survival probe, two clean runs 2026-07-17).
//
// Constraints (WORKER-PLAN-v2 §3):
//   - Plain ESM, Node built-ins ONLY. This file is shipped verbatim in assets/
//     (NOT bundled with the extension), so it cannot import @raycast/api, the
//     Swift DB-write bridge, or any src/ module.
//   - It CANNOT patch the local cache (Swift bridge is Raycast-context-only). It
//     drives Music.app via osascript; the debounced listener reconcile catches
//     the cache up afterward.
//
// This is a faithful JS port of the WRITE side of `src/lib/worker/jobs.ts` +
// `heartbeat.ts`: same `worker-jobs/` dir, same filename-encoded status, same
// heartbeat fields, same atomic tmp+rename writes, same terminal-result format.
// jobs.ts is the canonical spec and reads back what this writes — keep the two
// in sync.
//
//   <jobId>.job   pending      (written by the view before spawning us)
//   <jobId>.run   in-progress  (we claim it: atomic rename + stamp pid/heartbeat)
//   <jobId>.done  completed    ({ result: { title?, message? } })
//   <jobId>.fail  failed       ({ error, retryable })

import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
// node:sqlite (built into the bundled Raycast Node ≥22.5, verified 2026-07-19) —
// lets the drainer resolve an album's track IDs itself, readonly, so the view
// never does a blocking DB read (that read dropped the user's next keypress).
// The ExperimentalWarning goes to our ignored stderr, so it's invisible.
import { DatabaseSync } from "node:sqlite";

// --- args ------------------------------------------------------------------
const [, , SUPPORT_PATH, JOB_ID, DEBUG_FLAG] = process.argv;
const DEBUG = DEBUG_FLAG === "1";

// --- constants (mirror heartbeat.ts) ---------------------------------------
const BEAT_INTERVAL_MS = 5 * 1000;
const DEFAULT_MAX_RUNTIME_MS = 30 * 60 * 1000; // backstop against a hung doer

const JOBS_DIR = path.join(SUPPORT_PATH, "worker-jobs");
const pendingPath = (id) => path.join(JOBS_DIR, `${id}.job`);
const runningPath = (id) => path.join(JOBS_DIR, `${id}.run`);
const donePath = (id) => path.join(JOBS_DIR, `${id}.done`);
const failPath = (id) => path.join(JOBS_DIR, `${id}.fail`);

// --- low-level fs (mirror heartbeat.ts) ------------------------------------
function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.jstmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw e;
  }
}

function log(msg) {
  if (!DEBUG) return;
  try {
    fs.appendFileSync(
      path.join(JOBS_DIR, "runner.log"),
      `${new Date().toISOString()} pid=${process.pid} [runner] ${msg}\n`,
    );
  } catch {
    // best-effort — never let logging break the job
  }
}

// Also write routine START/END markers to the shared `sync.log` (same file the
// listener logs notifications + rebuilds to, same ISO-timestamp format), so a
// long op sits in-timeline next to the rebuild storm it triggers — for the
// rebuild-instrumentation stress test. Debug-gated like everything else.
function syncLog(msg) {
  if (!DEBUG) return;
  try {
    fs.appendFileSync(path.join(SUPPORT_PATH, "sync.log"), `${new Date().toISOString()} ${msg}\n`);
  } catch {
    // best-effort
  }
}

// A worker error that carries retry classification + optional recovery/retry
// detail. `retryable: false` marks a deterministic failure (unsupported input,
// missing target) that a re-run can't fix, so the notice layer won't offer a
// doomed retry (WORKER-PLAN-v2 §6). `extra.recovery` = per-item recovery info
// (e.g. Replace's preserved shadow playlists) the notice surfaces; `extra.retryParams`
// = a scoped params object so Retry re-runs ONLY what failed, not the whole batch.
class WorkerError extends Error {
  constructor(message, retryable = true, extra = {}) {
    super(message);
    this.retryable = retryable;
    this.recovery = extra.recovery;
    this.retryParams = extra.retryParams;
  }
}

// --- job store write side (mirror jobs.ts) ---------------------------------

/** Atomically claim a pending job by renaming `.job` → `.run` and stamping this
 * process's pid + heartbeat. Returns the descriptor, or null if it was already
 * claimed / is gone (another spawn or a supervisor retry won). */
function claim() {
  const to = runningPath(JOB_ID);
  try {
    fs.renameSync(pendingPath(JOB_ID), to);
  } catch {
    return null; // already claimed, or gone
  }
  const job = readJson(to);
  if (!job) return null;
  const now = Date.now();
  const claimed = { ...job, pid: process.pid, startedAt: now, lastBeatAt: now };
  writeJsonAtomic(to, claimed);
  return claimed;
}

/** Refresh only the heartbeat; no-op if we no longer own the `.run` file. */
function renewHeartbeat() {
  const p = runningPath(JOB_ID);
  const job = readJson(p);
  if (!job || job.pid !== process.pid) return;
  writeJsonAtomic(p, { ...job, lastBeatAt: Date.now() });
}

/** Persist progress + refresh the heartbeat; no-op if we no longer own it. */
function updateProgress(done, total, note) {
  const p = runningPath(JOB_ID);
  const job = readJson(p);
  if (!job || job.pid !== process.pid) return;
  writeJsonAtomic(p, { ...job, progress: { done, total, note }, lastBeatAt: Date.now() });
}

/** Write a terminal result, then drop the `.run` file. Terminal FIRST so a
 * crash in the gap leaves a `.run` (reclaimable) rather than losing the result.
 * The notice layer (step 2) reads these; the doer never reads a result back. */
function finish(kind, job, payload) {
  const target = kind === "done" ? donePath(JOB_ID) : failPath(JOB_ID);
  writeJsonAtomic(target, {
    jobId: JOB_ID,
    type: job.type,
    title: job.title,
    status: kind,
    finishedAt: Date.now(),
    ...payload,
  });
  try {
    fs.unlinkSync(runningPath(JOB_ID));
  } catch {
    // already gone — fine
  }
}

// --- task registry (JS port of src/lib/worker/tasks.ts) --------------------
// Domain tasks drive Music.app via osascript. selftest is side-effect-free (the
// plumbing probe); export/replace/delete are the real features.

async function runTask(job, api) {
  switch (job.type) {
    case "selftest":
      return runSelftest(job, api);
    case "export":
      return runExportTask(job, api);
    case "replace":
      return runReplaceTask(job, api);
    case "delete":
      return runDeleteTask(job, api);
    default:
      throw new WorkerError(`No worker task registered for job type "${job.type}"`, false);
  }
}

async function runSelftest(job, api) {
  const { ticks, delayMs } = job.params;
  for (let i = 1; i <= ticks; i++) {
    await delay(delayMs);
    api.onProgress(i, ticks, `tick ${i}/${ticks}`);
  }
  return { title: "Worker self-test complete", message: `Survived ${ticks} ticks off-view` };
}

// --- AppleScript helpers ---------------------------------------------------

/** Run an AppleScript via osascript. Mirrors what @raycast/utils' runAppleScript
 * does, but standalone (the doer can't use bundled deps). Rejects with stderr on
 * a non-zero exit or timeout. */
function osascript(script, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/osascript",
      ["-e", script],
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) reject(new Error(String(stderr || err.message).trim()));
        else resolve(String(stdout));
      },
    );
  });
}

/** Escape a string for embedding in an AppleScript double-quoted literal. Port
 * of `src/lib/applescript/core.ts` escapeForAppleScript. */
function escapeAS(str) {
  return str.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Is `sub` an in-order subsequence of `full`? Port of playlists.ts — verifies
 * an export landed the right tracks in the right order, tolerating not-in-library
 * PIDs (a benign shortfall). */
function isOrderedSubsequence(sub, full) {
  let i = 0;
  for (const item of sub) {
    while (i < full.length && full[i] !== item) i++;
    if (i >= full.length) return false;
    i++;
  }
  return true;
}

// --- Rebuild lock (bare-JS port of src/sync/rebuild-lock.ts) ----------------
// The Swift library-change listener skips spawning a cache rebuild while this
// lock is held, so holding it through the fill collapses the ~20 per-batch
// change notifications into (effectively) one reconcile after we release. The
// lock file is `<supportPath>/library.db.lock` — the same path getLibraryDbPath()
// produces. We hold it best-effort and release BEFORE the final swap so the
// swap's notification drives the reconcile (the doer can't rebuild the DB itself).

const REBUILD_LOCK_PATH = path.join(SUPPORT_PATH, "library.db.lock");
const LOCK_BEAT_STALE_MS = 15 * 1000;
const LOCK_AGE_STALE_MS = 10 * 60 * 1000;

function isProcessAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function lockIsStale(p, now) {
  if (!p || typeof p.pid !== "number") return true;
  if (now - p.lastBeatAt >= LOCK_BEAT_STALE_MS) return true;
  if (p.pid > 0 && !isProcessAlive(p.pid)) return true;
  if (now - p.startedAt >= LOCK_AGE_STALE_MS) return true;
  return false;
}

/** Best-effort acquire. Returns true if we now hold the lock, false if a live
 * holder has it (in which case the export proceeds unlocked — large batches keep
 * it survivable). A stale holder is cleared and re-acquired. */
function acquireRebuildLock() {
  const now = Date.now();
  const mine = { pid: process.pid, startedAt: now, lastBeatAt: now };
  try {
    fs.writeFileSync(REBUILD_LOCK_PATH, JSON.stringify(mine), { flag: "wx" });
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") return false;
  }
  const existing = readJson(REBUILD_LOCK_PATH);
  if (!lockIsStale(existing, now)) return false; // held by a live rebuild
  try {
    fs.unlinkSync(REBUILD_LOCK_PATH);
  } catch {
    // already gone
  }
  try {
    fs.writeFileSync(REBUILD_LOCK_PATH, JSON.stringify(mine), { flag: "wx" });
    return true;
  } catch {
    return false; // lost a race — proceed unlocked
  }
}

/** Refresh the held lock's age + heartbeat so a long export isn't reclaimed. */
function renewRebuildLock() {
  const p = readJson(REBUILD_LOCK_PATH);
  if (!p || p.pid !== process.pid) return;
  writeJsonAtomic(REBUILD_LOCK_PATH, { pid: process.pid, startedAt: Date.now(), lastBeatAt: Date.now() });
}

function releaseRebuildLock() {
  const p = readJson(REBUILD_LOCK_PATH);
  if (p && p.pid !== process.pid) return; // not ours — leave it
  try {
    fs.unlinkSync(REBUILD_LOCK_PATH);
  } catch {
    // already gone
  }
}

// --- Export task (port of playlists.ts createPlaylistFromIds) ---------------
// Freezes an ordered list of song persistent-IDs into a named playlist:
// build into a temp playlist, verify the landed order, then atomically swap it
// into place. Runs entirely off the view, driving Music via osascript.

const TIMEOUT = 30 * 1000;
const EXPORT_BATCH_SIZE = 2000; // large on purpose: batch count ≈ rebuild count
const EXPORT_PRIME_BATCH_SIZE = 250; // small first batch → early throughput read
const EXPORT_BATCH_TIMEOUT_MS = 3 * 60 * 1000; // a full 2000-track batch is ~36s

async function runExportTask(job, api) {
  const { songIds, name } = job.params;
  if (!Array.isArray(songIds) || songIds.length === 0) {
    throw new WorkerError("No songs to export", false);
  }
  const total = songIds.length;
  const escapedTarget = escapeAS(name);
  const tempName = `Raycast Export (building) ${Date.now()}`;
  const escapedTemp = escapeAS(tempName);

  // Hold the rebuild lock across the fill (best-effort); a 5s heartbeat keeps it
  // fresh even during a long osascript batch.
  const holdsLock = acquireRebuildLock();
  const lockBeat = holdsLock ? setInterval(renewRebuildLock, 5 * 1000) : null;
  log(`export start total=${total} name="${name}" holdsLock=${holdsLock}`);

  let landed;
  try {
    // Sweep any stale build temps from an interrupted export, then create ours.
    await osascript(
      `tell application "Music"
        try
          delete (every playlist whose name starts with "Raycast Export (building)")
        end try
        make new playlist with properties {name:"${escapedTemp}"}
      end tell`,
      TIMEOUT,
    );

    // Fill in order, batched. Prime batch is small so a future progress estimate
    // gets an early throughput read; the rest run large to keep notifications down.
    //
    // Extended tracks (songs.inLibrary = 0) don't exist in the Library playlist,
    // so their duplicates are scoped to a containing playlist — same
    // resolve + consecutive-run segmentation as the queue fill. Library tracks
    // keep the plain Library-scoped path, and every source-scoped duplicate
    // falls back to Library per track, so order within the batch is preserved
    // either way.
    const extendedSrcMap = resolveExtendedSources(songIds);
    let start = 0;
    while (start < total) {
      const step = start === 0 ? EXPORT_PRIME_BATCH_SIZE : EXPORT_BATCH_SIZE;
      const chunk = songIds.slice(start, start + step).map((pid) => ({ pid, src: extendedSrcMap.get(pid) ?? "" }));
      const segments = segmentBySource(chunk).map((seg) => {
        const idList = seg.ids.map((id) => `"${id}"`).join(", ");
        if (!seg.src) {
          return `repeat with pid in {${idList}}
            try
              duplicate (first track of src whose persistent ID is pid) to pl
            end try
          end repeat`;
        }
        return `set srcPl to missing value
          try
            set srcPl to (first playlist whose persistent ID is "${escapeAS(seg.src)}")
          end try
          if srcPl is missing value then set srcPl to src
          repeat with pid in {${idList}}
            try
              duplicate (first track of srcPl whose persistent ID is pid) to pl
            on error
              try
                duplicate (first track of src whose persistent ID is pid) to pl
              end try
            end try
          end repeat`;
      });
      await osascript(
        `tell application "Music"
          set src to library playlist 1
          set pl to playlist "${escapedTemp}"
          ${segments.join("\n          ")}
        end tell`,
        EXPORT_BATCH_TIMEOUT_MS,
      );
      start += step;
      api.onProgress(Math.min(start, total), total, "filling");
      if (holdsLock) renewRebuildLock();
    }

    // Verify: landed PIDs must be an in-order subsequence of the request. The
    // read is wrapped in `try` because `persistent ID of every track` ERRORS
    // (-1728) on an empty playlist rather than returning {} — an all-skipped
    // fill should reach the friendly empty-export error below, not surface a
    // raw AppleScript failure.
    const raw = await osascript(
      `tell application "Music"
        set landedPids to {}
        try
          set landedPids to (get persistent ID of every track of playlist "${escapedTemp}")
        end try
      end tell
      set AppleScript's text item delimiters to linefeed
      set out to landedPids as text
      set AppleScript's text item delimiters to ""
      return out`,
      TIMEOUT,
    );
    landed = raw
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (landed.length === 0 || !isOrderedSubsequence(landed, songIds)) {
      // Retryable: a retry sweeps the temp and rebuilds from the same ids, which
      // can succeed if the shortfall was a transiently-stale cache/library state.
      throw new WorkerError(
        landed.length === 0
          ? "Export produced an empty playlist — none of the requested songs could be found"
          : "Export verification failed (unexpected track order) — target playlist left unchanged",
        true,
      );
    }
  } catch (e) {
    // Incomplete/unverified fill — remove the temp, leave the target untouched.
    await deleteTempPlaylist(escapedTemp);
    throw e;
  } finally {
    // Release BEFORE the swap so the swap's change notification drives the
    // listener reconcile (the fill's own notifications were skipped while held).
    if (lockBeat) clearInterval(lockBeat);
    if (holdsLock) releaseRebuildLock();
  }

  // Atomic swap: drop the old playlist of this name (the user confirmed the
  // overwrite in the form) and rename the verified temp into its place. On
  // failure KEEP the temp — it holds the finished export.
  try {
    await osascript(
      `tell application "Music"
        if (exists playlist "${escapedTarget}") then delete playlist "${escapedTarget}"
        set name of (first playlist whose name is "${escapedTemp}") to "${escapedTarget}"
      end tell`,
      TIMEOUT,
    );
  } catch (e) {
    throw new WorkerError(
      `Export built (${landed.length} tracks) but couldn't replace "${name}" — your export is saved as the "${tempName}" playlist. (${e instanceof Error ? e.message : String(e)})`,
      true,
    );
  }

  const exported = landed.length;
  log(`export done exported=${exported}/${total}`);
  return {
    title: `Exported to "${name}"`,
    message:
      exported === total
        ? `${exported.toLocaleString()} song${exported === 1 ? "" : "s"}`
        : `${exported.toLocaleString()} of ${total.toLocaleString()} songs — ${(total - exported).toLocaleString()} couldn't be exported`,
  };
}

/** Best-effort delete of the build temp on a failed/aborted export. */
async function deleteTempPlaylist(escapedTemp) {
  try {
    await osascript(
      `tell application "Music" to if (exists playlist "${escapedTemp}") then delete playlist "${escapedTemp}"`,
      TIMEOUT,
    );
  } catch {
    // cleanup is best-effort — a stray temp is only cosmetic
  }
}

// --- Replace task (port of playlists.ts replaceTracksInPlaylistPreservingPosition)
// For each affected playlist, rebuild it into a "Raycast Duplicate #N" shadow
// with the source tracks substituted for their keepers (positions preserved via
// range/keeper segment ops), verify the shadow, then atomically swap its content
// back into the playlist and delete the shadow. Per-playlist idempotent: a
// playlist with no matching source PIDs (already replaced) is a no-op skip, so a
// reap + retry is safe. On a per-playlist failure after the shadow was built, the
// shadow is PRESERVED as a recovery copy (its name is surfaced to the notice).

// Node-side per-osascript cap. Sits just ABOVE each replace script's own
// `with timeout of 600 seconds` so Node never kills a call the AppleScript is
// still willing to run; the per-job maxRuntimeMs is the real overall backstop.
const REPLACE_TIMEOUT_MS = 11 * 60 * 1000;
const MISSING_PID_SENTINEL = "__missing_pid__";

/** Read a playlist's class/smart/specialKind + track count by persistent ID. */
async function readPlaylistMetaById(playlistId) {
  const raw = await osascript(
    `with timeout of 60 seconds
      tell application "Music"
        set matches to (every playlist whose persistent ID is "${playlistId}")
        if (count of matches) is 0 then
          return "MISSING"
        end if
        set p to item 1 of matches
        set nm to (name of p) as text
        set cls to (class of p) as text
        set sm to "false"
        try
          if (smart of p) then set sm to "true"
        end try
        set sk to (special kind of p) as text
        set tc to (count of tracks of p)
        return nm & "|||" & cls & "|||" & sm & "|||" & sk & "|||" & tc
      end tell
    end timeout`,
    REPLACE_TIMEOUT_MS,
  );
  if (raw.trim() === "MISSING") {
    return { resolved: false, name: "", className: "", isSmart: false, specialKind: "" };
  }
  const parts = raw.split("|||");
  return {
    resolved: true,
    name: parts[0] ?? "",
    className: (parts[1] ?? "").trim(),
    isSmart: (parts[2] ?? "").trim() === "true",
    specialKind: (parts[3] ?? "").trim(),
  };
}

/** Read a playlist's track PIDs in order (by id). Unreadable PIDs become a
 * sentinel so positional alignment (and range planning) stays correct.
 *
 * FAST path: read every PID in a SINGLE bulk Apple event — seconds even on a
 * ~all-library playlist. The per-track loop below is O(n) Apple-Script slow and
 * hit the 5-min cap on a 38k-track playlist; it now runs only as a FALLBACK when
 * the bulk read fails or returns an unreadable (`missing value`) PID that the
 * loop can turn into a positional sentinel. */
async function readPlaylistPidsById(playlistId) {
  try {
    // One bulk fetch, then substitute unreadable (cloud/broken) PIDs with a
    // positional sentinel by iterating the ALREADY-FETCHED list (no per-track
    // round-trip to Music). The count guard protects positional integrity: if
    // Music dropped the unreadable entries instead of returning `missing value`
    // in place, the list would be short → bail to the per-track loop.
    const bulk = await osascript(
      `with timeout of 600 seconds
        tell application "Music"
          set p to first playlist whose persistent ID is "${playlistId}"
          set tc to (count of tracks of p)
          if tc is 0 then return ""
          set pidList to (get persistent ID of every track of p)
          if (count of pidList) is not tc then return "COUNT_MISMATCH"
          set out to {}
          repeat with pidItem in pidList
            set v to (contents of pidItem)
            if v is missing value then
              set end of out to "${MISSING_PID_SENTINEL}"
            else
              try
                set end of out to (v as text)
              on error
                set end of out to "${MISSING_PID_SENTINEL}"
              end try
            end if
          end repeat
        end tell
        set AppleScript's text item delimiters to linefeed
        set joined to out as text
        set AppleScript's text item delimiters to ""
        return joined
      end timeout`,
      REPLACE_TIMEOUT_MS,
    );
    const trimmed = bulk.trim();
    if (trimmed !== "COUNT_MISMATCH") {
      // Empty playlist → "". Otherwise one entry per track, in order — do NOT
      // filter, so positions stay aligned (a stray empty is a harmless sentinel).
      const pids = trimmed === "" ? [] : trimmed.split("\n").map((s) => s.trim());
      const unreadable = pids.filter((p) => p === MISSING_PID_SENTINEL).length;
      log(`readPids ${playlistId}: bulk path ok (${pids.length} tracks, ${unreadable} unreadable)`);
      return pids;
    }
    log(`readPids ${playlistId}: bulk count mismatch → per-track loop`);
  } catch (e) {
    log(
      `readPids ${playlistId}: bulk error → per-track loop (${e instanceof Error ? e.message.slice(0, 120) : String(e)})`,
    );
  }

  const result = await osascript(
    `with timeout of 600 seconds
      tell application "Music"
        set p to first playlist whose persistent ID is "${playlistId}"
        set ids to {}
        repeat with t in (every track of p)
          try
            set end of ids to (persistent ID of t as text)
          on error
            set end of ids to "${MISSING_PID_SENTINEL}"
          end try
        end repeat
        set savedDelims to AppleScript's text item delimiters
        set AppleScript's text item delimiters to ","
        set joined to ids as string
        set AppleScript's text item delimiters to savedDelims
        return joined
      end tell
    end timeout`,
    REPLACE_TIMEOUT_MS,
  );
  if (!result || result.length === 0) return [];
  const pids = result
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const unreadable = pids.filter((p) => p === MISSING_PID_SENTINEL).length;
  log(`readPids ${playlistId}: per-track loop (${pids.length} tracks, ${unreadable} unreadable)`);
  return pids;
}

/** Probe for the next-free `Raycast Duplicate #N: <name>` shadow slot. */
async function findAvailableShadowName(playlistName) {
  const escaped = escapeAS(playlistName);
  const result = await osascript(
    `with timeout of 600 seconds
      tell application "Music"
        set baseTitle to "${escaped}"
        set n to 1
        set candidate to "Raycast Duplicate #" & n & ": " & baseTitle
        repeat while (exists user playlist candidate)
          set n to n + 1
          set candidate to "Raycast Duplicate #" & n & ": " & baseTitle
        end repeat
        return candidate
      end tell
    end timeout`,
    REPLACE_TIMEOUT_MS,
  );
  return result.trim();
}

/** Replace `subs` (source PID → keeper PID) in one playlist, preserving order.
 * Returns "ok" (a swap happened), "skipped" (no-op: not modifiable, empty, or no
 * matching source PID), or throws on a real build/swap/verify failure (the error
 * message embeds `shadow '<name>' preserved` so the caller can surface recovery). */
async function replaceOnePlaylist(playlistId, displayName, subs, onPhase = () => {}) {
  const realSubs = new Map(Array.from(subs.entries()).filter(([s, k]) => s !== k));
  if (realSubs.size === 0) return "skipped";

  // Per-phase progress (2026-07-22): a 76,780-track playlist spends minutes in
  // each phase, and the between-playlists tick alone left the live toast
  // silent for the whole job. onPhase feeds the job's progress note.
  onPhase("reading track list");
  const meta = await readPlaylistMetaById(playlistId);
  if (!meta.resolved) {
    throw new Error(`Playlist not found in Music.app (id ${playlistId}, "${displayName}")`);
  }
  // Non-modifiable playlists (subscription / smart / folder / library / special)
  // are skipped, not failed — no destructive op, nothing the user can fix.
  if (meta.className.toLowerCase() !== "user playlist" || meta.isSmart) return "skipped";
  if (meta.specialKind !== "none" && meta.specialKind !== "" && meta.specialKind.toLowerCase() !== "music") {
    return "skipped";
  }

  const sourcePids = await readPlaylistPidsById(playlistId);
  if (sourcePids.length === 0) return "skipped";
  const trackWord = `${sourcePids.length.toLocaleString()} tracks`;
  onPhase(`building shadow (${trackWord})`);

  // Plan the rebuild as alternating range (untouched) + keeper (substituted) ops.
  const ops = [];
  const uniqueKeepers = new Set();
  let cursor = 1; // 1-based AppleScript index
  sourcePids.forEach((pid, i) => {
    const oneBased = i + 1;
    const keep = realSubs.get(pid);
    if (keep === undefined) return;
    if (cursor <= oneBased - 1) ops.push({ kind: "range", start: cursor, end: oneBased - 1 });
    ops.push({ kind: "keeper", keep });
    uniqueKeepers.add(keep);
    cursor = oneBased + 1;
  });
  if (cursor <= sourcePids.length) ops.push({ kind: "range", start: cursor, end: sourcePids.length });
  if (!ops.some((o) => o.kind === "keeper")) return "skipped"; // no source PID here matched

  const expectedCount = sourcePids.length;
  const shadowName = await findAvailableShadowName(displayName);
  const escapedShadow = escapeAS(shadowName);

  const keeperLines = Array.from(uniqueKeepers)
    .map((pid) => `      set k${pid} to first track of library playlist 1 whose persistent ID is "${pid}"`)
    .join("\n");
  const segmentLines = ops
    .map((op) => {
      if (op.kind === "range") {
        return op.start === op.end
          ? `      duplicate (track ${op.start} of p) to shadowPL`
          : `      duplicate (tracks ${op.start} thru ${op.end} of p) to shadowPL`;
      }
      return `      duplicate k${op.keep} to shadowPL`;
    })
    .join("\n");

  const script = `with timeout of 600 seconds
      tell application "Music"
        set p to first playlist whose persistent ID is "${playlistId}"

${keeperLines}

        set shadowPL to make new playlist at source 1 with properties {name:"${escapedShadow}"}
        try
          if (exists folder playlist "Raycast" of source 1) then
            set parent of shadowPL to folder playlist "Raycast" of source 1
          end if
        end try

${segmentLines}

        if (count of tracks of shadowPL) is not ${expectedCount} then
          error "Shadow build count mismatch (got " & (count of tracks of shadowPL) & ", expected ${expectedCount}) — shadow '${escapedShadow}' preserved for inspection"
        end if

        delete every track of p
        duplicate (every track of shadowPL) to p

        if (count of tracks of p) is not ${expectedCount} then
          error "Rebuild count mismatch (got " & (count of tracks of p) & ", expected ${expectedCount}) — shadow '${escapedShadow}' preserved for recovery"
        end if

        delete shadowPL
      end tell
    end timeout`;
  await osascript(script, REPLACE_TIMEOUT_MS);

  // Post-swap verification: re-read and confirm exact expected order.
  onPhase(`verifying (${trackWord})`);
  const expectedPids = sourcePids.map((pid) => realSubs.get(pid) ?? pid);
  const actualPids = await readPlaylistPidsById(playlistId);
  const mismatch = actualPids.length !== expectedPids.length || expectedPids.some((pid, i) => pid !== actualPids[i]);
  if (mismatch) {
    throw new Error(
      `Post-swap verification failed for "${meta.name}" (${playlistId}): expected ${expectedPids.length} tracks, got ${actualPids.length}`,
    );
  }
  return "ok";
}

async function runReplaceTask(job, api) {
  const { playlists } = job.params; // [{ playlistId, name, subs: [[src,keep],...] }]
  if (!Array.isArray(playlists) || playlists.length === 0) {
    throw new WorkerError("No playlists to update", false);
  }
  const total = playlists.length;
  // Job-level + per-playlist summary lines mirror the export task's logging
  // (start/done with counts) so replace runs are as reconstructable from
  // runner.log as exports. log() is a no-op unless debugMode is on, and the
  // volume is one line per playlist, never per track.
  const subCount = playlists.reduce((n, p) => n + (p.subs?.length ?? 0), 0);
  const t0 = Date.now();
  log(`replace start playlists=${total} subs=${subCount}`);
  let succeeded = 0;
  const failures = []; // { entry, name, error, shadowName? }
  let done = 0;
  for (const entry of playlists) {
    const tEntry = Date.now();
    try {
      const onPhase = (phase) => api.onProgress(done, total, `"${entry.name}" — ${phase}`);
      const status = await replaceOnePlaylist(entry.playlistId, entry.name, new Map(entry.subs), onPhase);
      if (status === "ok") succeeded++;
      log(`replace "${entry.name}": ${status} (${Date.now() - tEntry}ms)`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const shadow = msg.match(/shadow '([^']+)' preserved/);
      failures.push({ entry, name: entry.name, error: msg, shadowName: shadow ? shadow[1] : undefined });
      log(`replace failed for "${entry.name}" (${Date.now() - tEntry}ms): ${msg}`);
    }
    done++;
    api.onProgress(done, total, `${done}/${total} playlists`);
  }
  log(`replace done updated=${succeeded}/${total} failed=${failures.length} (${Date.now() - t0}ms)`);

  if (failures.length === 0) {
    return { title: "Playlists updated", message: `${succeeded} playlist${succeeded === 1 ? "" : "s"} updated` };
  }
  // Partial/total failure → a retryable fail carrying recovery detail + a SCOPED
  // retry payload (only the failed playlists), so Retry re-runs just those.
  throw new WorkerError(`${succeeded} updated, ${failures.length} failed`, true, {
    recovery: failures.map((f) => ({ playlistName: f.name, shadowName: f.shadowName, error: f.error })),
    retryParams: { playlists: failures.map((f) => f.entry) },
  });
}

// --- Delete task (port of library.ts deleteTracksFromLibrary) ---------------
// Removes tracks from the library (→ Trash). Destructive + irreversible; the
// per-item `try` makes it idempotent, so a reap + retry safely re-removes only
// whatever is still present.

const DELETE_TIMEOUT_MS = 3 * 60 * 1000;

async function runDeleteTask(job, api) {
  const { songIds } = job.params;
  if (!Array.isArray(songIds) || songIds.length === 0) {
    throw new WorkerError("No tracks to delete", false);
  }
  // Start/done summary lines mirror export's logging. The per-track `try`
  // swallows individual misses (idempotency), so the count is the requested
  // set, not a verified removal tally.
  const t0 = Date.now();
  log(`delete start tracks=${songIds.length}`);
  const idList = songIds.map((id) => `"${id}"`).join(", ");
  api.onProgress(0, 1, "deleting");
  await osascript(
    `tell application "Music"
      repeat with pid in {${idList}}
        try
          delete (first track of playlist "Library" whose persistent ID is pid)
        end try
      end repeat
    end tell`,
    DELETE_TIMEOUT_MS,
  );
  api.onProgress(1, 1, "deleted");
  const n = songIds.length;
  log(`delete done tracks=${n} (${Date.now() - t0}ms)`);
  return { title: "Album removed", message: `${n} track${n === 1 ? "" : "s"} moved to Trash` };
}

// --- Worker lifecycle lock (bare-JS port of src/lib/worker/lock.ts) ---------
// A single detached queue drainer at a time. The view/supervisor read this lock
// (via lock.ts) to decide whether to spawn one, so the file format must match:
// `<supportPath>/worker-locks/<key>.lock` = { pid, startedAt, lastBeatAt }, dead
// when the pid is gone or the heartbeat is stale (BEAT_STALE_MS = 30s).

const WORKER_LOCKS_DIR = path.join(SUPPORT_PATH, "worker-locks");
const WORKER_LOCK_STALE_MS = 30 * 1000;
const workerLockPath = (key) => path.join(WORKER_LOCKS_DIR, `${key}.lock`);

function workerLockStale(h, now) {
  if (!h || typeof h.pid !== "number") return true;
  if (!isProcessAlive(h.pid)) return true;
  return now - h.lastBeatAt >= WORKER_LOCK_STALE_MS;
}

/** Acquire the per-key lock; returns true if we now hold it, false if a live
 * holder has it (loser → exit). A stale holder is cleared and re-acquired. */
function acquireWorkerLock(key) {
  try {
    fs.mkdirSync(WORKER_LOCKS_DIR, { recursive: true });
  } catch {
    // ignore
  }
  const target = workerLockPath(key);
  const now = Date.now();
  const mine = { pid: process.pid, startedAt: now, lastBeatAt: now };
  try {
    fs.writeFileSync(target, JSON.stringify(mine), { flag: "wx" });
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") return false;
  }
  const held = readJson(target);
  if (held && !workerLockStale(held, now)) return false;
  try {
    fs.unlinkSync(target);
  } catch {
    // already gone
  }
  try {
    fs.writeFileSync(target, JSON.stringify(mine), { flag: "wx" });
    return true;
  } catch {
    return false; // lost the race — someone else drains
  }
}

function renewWorkerLock(key) {
  const t = workerLockPath(key);
  const h = readJson(t);
  if (!h || h.pid !== process.pid) return;
  writeJsonAtomic(t, { ...h, lastBeatAt: Date.now() });
}

function releaseWorkerLock(key) {
  const t = workerLockPath(key);
  const h = readJson(t);
  if (h && h.pid !== process.pid) return;
  try {
    fs.unlinkSync(t);
  } catch {
    // already gone
  }
}

// --- Queue drainer (streaming; WORKER-PLAN-v2 §7) ---------------------------
// The view appends `<ts>-<rand>.qadd` entry files to `queue-buffer/` and spawns
// us. A SINGLE drainer (the lock) processes them oldest-first (chronological =
// queue order matters), each entry chunked and flushed via the same osascript
// fill + `run shortcut` the in-view path used. On success the entry is deleted;
// a failed batch is dropped on the FIRST failure (NO retry — an overwhelmed Music
// eventually completes but freezes, and re-running the Shortcut just stacks
// another run onto the frozen Music and compounds the freeze). When the buffer
// empties we write ONE synthetic `queue` completion record for the notice layer.

const QUEUE_DRAIN_LOCK = "queue-drain";
const QUEUE_BUFFER_DIR = path.join(SUPPORT_PATH, "queue-buffer");
const QUEUE_FILL_CHUNK = 2000; // fill blocks (matches Export's proven batch); the Shortcut still runs once
// Only surface a completion toast for large adds (or any failure). A single /
// small Play-Next completes fast and already has the optimistic flash + the live
// queue view — a toast per press would be noise.
const QUEUE_NOTICE_THRESHOLD = 50;
const queueEntryPath = (name) => path.join(QUEUE_BUFFER_DIR, name);

// Album adds arrive as a bare `albumId` (no `ids`) so the view avoids a blocking
// DB read. Resolve to ordered track IDs here, at drain time, against the same
// `<supportPath>/library.db` the extension reads — readonly (a rebuild swap is an
// atomic rename, so we always see a consistent snapshot). Parameterized query =
// no escaping. Returns [] on any error (album gone / DB busy) so the entry is
// dropped like an empty add rather than wedging the buffer.
const LIBRARY_DB_PATH = path.join(SUPPORT_PATH, "library.db");
function resolveAlbumTrackIds(albumId) {
  let db;
  try {
    db = new DatabaseSync(LIBRARY_DB_PATH, { readOnly: true });
    // inLibrary = 1: albums are library-only entities — extended tracks that
    // share an albumId (partial album known only via playlists) must not sneak
    // into an album queue. The no-column fallback covers the brief window where
    // the db predates schema v19 (the mismatch-triggered rebuild hasn't landed).
    let rows;
    try {
      rows = db
        .prepare("SELECT id FROM songs WHERE albumId = ? AND inLibrary = 1 ORDER BY discNumber, trackNumber")
        .all(albumId);
    } catch {
      rows = db.prepare("SELECT id FROM songs WHERE albumId = ? ORDER BY discNumber, trackNumber").all(albumId);
    }
    return rows.map((r) => r.id);
  } catch (e) {
    log(`resolveAlbumTrackIds(${albumId}) failed: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // already closed / never opened
    }
  }
}

/** Map pid → source-playlist persistent ID for the EXTENDED tracks among
 * `ids` (songs.inLibrary = 0 — playlist members not in the library). The fill
 * duplicates those from a containing playlist; a Library-scoped duplicate
 * would silently skip them (same failure the playlist-add path solved).
 * Library ids stay out of the map (→ src "" → Library path). Returns an empty
 * map on any error, including a pre-v19 db with no inLibrary column — which
 * can't contain extended rows anyway. */
function resolveExtendedSources(ids) {
  const map = new Map();
  if (ids.length === 0) return map;
  let db;
  try {
    db = new DatabaseSync(LIBRARY_DB_PATH, { readOnly: true });
    // Chunked: one placeholder per id hits SQLite's 32,766 bound-variable
    // ceiling on full-library exports (44,819 ids threw "too many SQL
    // variables"; the catch below then treated ALL tracks as library and
    // every extended track silently failed its export — 2026-07-22).
    const CHUNK = 10000;
    const extended = [];
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => "?").join(",");
      extended.push(
        ...db.prepare(`SELECT id FROM songs WHERE id IN (${placeholders}) AND inLibrary = 0`).all(...chunk),
      );
    }
    if (extended.length === 0) return map;
    const srcStmt = db.prepare(
      `SELECT p.id FROM playlists p, json_each(p.trackIds) je
       WHERE je.value = ? AND p.kind != 'folder'
       ORDER BY CASE p.kind WHEN 'regular' THEN 0 ELSE 1 END LIMIT 1`,
    );
    for (const { id } of extended) {
      const row = srcStmt.get(id);
      if (row) map.set(id, row.id);
    }
    if (map.size > 0) log(`resolved source playlists for ${map.size} extended track(s)`);
  } catch (e) {
    log(`resolveExtendedSources failed (treating all as library): ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    try {
      db?.close();
    } catch {
      // already closed / never opened
    }
  }
  return map;
}
/** Resolve a playlist's ordered track IDs — LIVE from Music first (fresh
 * smart-playlist membership, and cloud-only playlist items answer to exactly
 * these ids), falling back to the library.db blob when Music can't be asked
 * (not running / playlist deleted). The live read is cheap: ~0.3s even for a
 * 34k-track smart playlist (measured 2026-07-18). Returns [] when both paths
 * fail so the entry is dropped like an empty add. */
async function resolvePlaylistTrackIds(playlistId) {
  const escId = escapeAS(playlistId);
  try {
    const out = await osascript(
      `tell application "Music"
        set AppleScript's text item delimiters to linefeed
        return (get persistent ID of every track of (first playlist whose persistent ID is "${escId}")) as text
      end tell`,
      60 * 1000,
    );
    const ids = out
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length > 0) return ids;
  } catch (e) {
    log(
      `resolvePlaylistTrackIds(${playlistId}) live read failed — db fallback: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  let db;
  try {
    db = new DatabaseSync(LIBRARY_DB_PATH, { readOnly: true });
    const row = db.prepare("SELECT trackIds FROM playlists WHERE id = ?").get(playlistId);
    const ids = row?.trackIds ? JSON.parse(row.trackIds) : [];
    return Array.isArray(ids) ? ids : [];
  } catch (e) {
    log(`resolvePlaylistTrackIds(${playlistId}) db fallback failed: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // already closed / never opened
    }
  }
}

/** Fisher–Yates, for the Auto-Shuffle Playlists preference — applied here now
 * that the view hands playlists over by reference and never holds the ids. */
function shuffledIds(ids) {
  const a = [...ids];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Live-progress status file (§5a) tailed by the Queue view for its "Queueing…"
// toast. `active` + a fresh `updatedAt` = a drain is running; stale/`active:false`
// = idle (also covers a crashed drainer).
const DRAIN_STATUS_PATH = path.join(QUEUE_BUFFER_DIR, "drain-status.json");

function writeDrainStatus(active, queued) {
  try {
    fs.mkdirSync(QUEUE_BUFFER_DIR, { recursive: true });
    writeJsonAtomic(DRAIN_STATUS_PATH, { active, queued, updatedAt: Date.now(), pid: process.pid });
  } catch {
    // best-effort — never let progress reporting break the drain
  }
}

function listQueueEntryNames() {
  try {
    return fs
      .readdirSync(QUEUE_BUFFER_DIR)
      .filter((n) => n.endsWith(".qadd"))
      .sort(); // `<ts>-<rand>` prefix → chronological
  } catch {
    return [];
  }
}

// Timeouts are generous + size-scaled — the whole-playlist add can take minutes
// on a couple thousand tracks, and the detached runner has NO Raycast timeout to
// fight (the earlier "Raycast error" was the in-view runAppleScript cap).
//
// Floor is 3 minutes: when Music is overwhelmed the Shortcut FREEZES but
// eventually completes (observed 2026-07-19). Killing it early (the old 60s cap)
// orphaned a run that would have finished — the killed osascript dies but the
// Shortcuts.app run keeps going, so a short timeout manufactured stuck runs. Give
// it room to finish instead. Paired with no-retry in the drainer below.
const fillTimeoutMs = (n) => Math.max(180 * 1000, n * 200 + 30 * 1000);
const shortcutTimeoutMs = (n) => Math.max(180 * 1000, n * 300 + 30 * 1000);

/** Group consecutive fill items that share a source into one AppleScript
 * segment, so the source playlist is resolved once per run instead of once per
 * track. Items from one queue entry are always contiguous, so this yields one
 * segment per entry in practice. */
function segmentBySource(items) {
  const segs = [];
  for (const it of items) {
    const last = segs[segs.length - 1];
    if (last && last.src === it.src) last.ids.push(it.pid);
    else segs.push({ src: it.src, ids: [it.pid] });
  }
  return segs;
}

/** Fill the scratch playlist with the ordered fill items (clear first, then
 * append in QUEUE_FILL_CHUNK blocks so a huge fill doesn't blow one osascript's
 * timeout). The Shortcut reads this playlist as a unit afterward.
 *
 * Each item is `{ pid, src }`: `src` = the source playlist's persistent ID for
 * playlist adds, "" for song/album adds. Playlist adds duplicate from the
 * SOURCE playlist (with a per-track Library fallback) — cloud-only playlist
 * items don't exist in `playlist "Library"`, so the Library-scoped lookup used
 * for song/album adds would silently skip them (verified 2026-07-18). */
async function fillScratchPlaylist(fillItems, queuePlaylist) {
  const escName = escapeAS(queuePlaylist);
  for (let i = 0; i < fillItems.length; i += QUEUE_FILL_CHUNK) {
    const chunk = fillItems.slice(i, i + QUEUE_FILL_CHUNK);
    // First block creates (disliked/hidden) + CLEARS; later blocks append only.
    const prep =
      i === 0
        ? `if not (exists playlist "${escName}") then
             set newPl to (make new playlist with properties {name:"${escName}"})
             set disliked of newPl to true
           end if
           try
             delete every track of playlist "${escName}"
           end try`
        : ``;
    const segments = segmentBySource(chunk).map((seg) => {
      const idList = seg.ids.map((id) => `"${id}"`).join(", ");
      if (!seg.src) {
        return `set idList to {${idList}}
        repeat with pid in idList
          try
            duplicate (first track of playlist "Library" whose persistent ID is pid) to playlist "${escName}"
          end try
        end repeat`;
      }
      return `set idList to {${idList}}
        set srcPl to missing value
        try
          set srcPl to (first playlist whose persistent ID is "${escapeAS(seg.src)}")
        end try
        if srcPl is missing value then set srcPl to playlist "Library"
        repeat with pid in idList
          try
            duplicate (first track of srcPl whose persistent ID is pid) to playlist "${escName}"
          on error
            try
              duplicate (first track of playlist "Library" whose persistent ID is pid) to playlist "${escName}"
            end try
          end try
        end repeat`;
    });
    await osascript(
      `tell application "Music"
        ${prep}
        ${segments.join("\n        ")}
      end tell`,
      fillTimeoutMs(chunk.length),
    );
  }
}

/** Run the queue Shortcut ONCE. It reads the scratch playlist and adds the whole
 * thing to the queue (per the play-next/play-later input). Wrapped in `try` like
 * the in-view path — a Shortcut quirk shouldn't fail the flush. */
async function runQueueShortcut(input, shortcutName, trackCount) {
  const escShortcut = escapeAS(shortcutName);
  await osascript(
    `tell application "Shortcuts Events"
      try
        run shortcut "${escShortcut}" with input "${input}"
      end try
    end tell`,
    shortcutTimeoutMs(trackCount),
  );
}

/** Does Music have a playback context, and if not, can we give it one without
 * destroying anything? Returns "warm" (a context exists — add normally),
 * "empty" (nothing to work with — the caller must prime), or "unknown".
 *
 * `next track` is the trick. AppleScript cannot see Up Next at all, so there
 * is no way to ASK whether a queue exists — but `next track` answers by doing:
 *
 *   - Queue present, player stopped: it cues that track PAUSED and leaves the
 *     rest of the queue alone (33 upcoming becomes 1 current + 32 upcoming).
 *     Nothing is lost, nothing sounds, and a context now exists.
 *   - Queue drained: it is completely inert. No error, still stopped, still no
 *     current track.
 *
 * That distinction is the whole reason this isn't a DACP read. A DACP read
 * would work, but only for users with Home Sharing on, and the fallback for
 * everyone else was to prime blind — which wipes the queue a stopped player
 * may still be holding, e.g. the one Music restores after a relaunch.
 *
 * `next track` is measured to be free of side effects HERE, where there is no
 * current track: skip counts, play counts and played dates are all unchanged,
 * no audio is produced (it settles straight to paused), and the queue only
 * shifts one track into `current` — press play and you hear what you would
 * have heard anyway. That is contingent on there being nothing to skip, which
 * is why an existing current track short-circuits to "warm" above: skipping a
 * track the user had deliberately cued would bump its skip count and lose
 * their place, and smart playlists can key on that. */
async function probePlaybackContext() {
  try {
    const result = await osascript(
      `tell application "Music"
        if player state is not stopped then return "warm"
        try
          get name of current track
          return "warm"
        end try
        try
          next track
        end try
        repeat with i from 1 to 20
          try
            get name of current track
            return "warm"
          end try
          delay 0.05
        end repeat
        return "empty"
      end tell`,
      30 * 1000,
    );
    const state = result.trim();
    return state === "warm" || state === "empty" ? state : "unknown";
  } catch {
    // Music unreachable — priming would fail too. Behave exactly as before.
    return "unknown";
  }
}

/** Give Music a playback context by playing the scratch playlist's only track
 * and pausing it.
 *
 * Why this is needed: once a queue has drained NATURALLY — played through to
 * the end of its last track — Music silently ignores queue adds. The Shortcut
 * still runs for its usual ~4.5s and still reports success; nothing lands. A
 * queue emptied any other way accepts adds perfectly, and the two states are
 * indistinguishable over DACP (identical section tables, opposite behaviour),
 * so there is nothing to detect and `player state` is the only usable gate.
 * Establishing any playback context clears the condition.
 *
 * A SINGLE track, not the whole staging playlist: playing the playlist puts
 * the remainder in Continue Playing, which sorts after Playing Next, so a
 * later add would jump ahead of these tracks and invert the order the user
 * asked for. One track leaves a bare current track and nothing else.
 *
 * It stays PAUSED. Play Next and Play Later are queue actions, not play
 * actions — the same distinction the queue-protection preference is built on —
 * and unexpected audio has no undo, where unexpected silence costs a keystroke.
 *
 * Silent: the volume is zeroed for the duration. The restore RE-ISSUES rather
 * than waits, because Music rate-limits volume writes and DROPS one arriving
 * too soon after another rather than deferring it — a restore placed right
 * after the zeroing simply vanishes and leaves the user muted.
 *
 * The pause RE-ISSUES too, for a related reason: `pause` sent before playback
 * has actually begun is a no-op, and how long a play takes to report `playing`
 * varies with what it has to tear down first. A fixed wait guesses wrong and
 * leaves the music running out loud, so we pause until the player agrees it
 * is no longer playing. */
async function primeStoppedPlayer(queuePlaylist) {
  const escName = escapeAS(queuePlaylist);
  await osascript(
    `tell application "Music"
      set priorVolume to sound volume
      set primeError to missing value
      try
        set sound volume to 0
        play (first track of playlist "${escName}")
        repeat with i from 1 to 60
          if player state is playing then exit repeat
          delay 0.05
        end repeat
        repeat with i from 1 to 40
          pause
          if player state is not playing then exit repeat
          delay 0.1
        end repeat
      on error caught
        set primeError to caught
      end try
      repeat with i from 1 to 20
        set sound volume to priorVolume
        if (sound volume) is priorVolume then exit repeat
        delay 0.1
      end repeat
      if primeError is not missing value then error primeError
    end tell`,
    60 * 1000,
  );
}

/** Fill the scratch playlist with the batch's computed order, then run the
 * Shortcut ONCE (whole-playlist add — replaces the old per-50-chunk fill+run
 * loop, and the O(n²) per-track insert). */
async function flushBatch(fillItems, input, shortcutName, queuePlaylist) {
  if (fillItems.length === 0) return;

  // Only a player with NO context at all needs priming — see
  // probePlaybackContext, which both answers the question and, where a queue
  // exists, resolves it harmlessly. Priming is destructive (a targeted `play`
  // wipes Up Next), so it must never run against a queue the user still has.
  // The Shortcut adds the staging playlist back-to-front, so the queue order is
  // the REVERSE of the fill order and the track that plays FIRST is the LAST
  // fill item — that is the one to prime with, and removing it leaves the
  // remaining fill order already correct.
  let items = fillItems;
  if ((await probePlaybackContext()) === "empty") {
    const primeStart = Date.now();
    await fillScratchPlaylist([fillItems[fillItems.length - 1]], queuePlaylist);
    await primeStoppedPlayer(queuePlaylist);
    items = fillItems.slice(0, -1);
    log(`flush: no playback context — primed with 1 track (${Date.now() - primeStart}ms), ${items.length} left to add`);
    // A single-track add is fully served by the prime: the track is loaded and
    // paused, which is what queueing it onto an empty queue means anyway.
    if (items.length === 0) return;
  }

  const t0 = Date.now();
  await fillScratchPlaylist(items, queuePlaylist);
  const t1 = Date.now();
  log(`flush: filled ${items.length} (${t1 - t0}ms) → running shortcut input=${input}`);
  await runQueueShortcut(input, shortcutName, items.length);
  const t2 = Date.now();
  log(`flush: shortcut returned after ${t2 - t1}ms (input=${input}, n=${items.length})`);
  // Order-verification instrumentation (debug-only) for the queue-scramble
  // hunt — never lets a verification failure break the flush. All captures
  // run AFTER the Shortcut, so the conditions being measured are unperturbed.
  // Returns {verdict, dropped}; undefined when verification didn't run
  // (non-debug) or died. `dropped` is empty in every path today, and that
  // matters: this runs only under debugMode, so anything it puts in a
  // user-facing notice would make the notice itself depend on a diagnostic
  // setting — a toast the maintainer sees and nobody else does. Only a check
  // that could PROVE loss should ever fill it.
  if (DEBUG) {
    try {
      return await verifyQueueOrder(items, input, queuePlaylist, { fillMs: t1 - t0, shortcutMs: t2 - t1 });
    } catch (e) {
      log(`queue-verify: skipped (${e instanceof Error ? e.message : String(e)})`);
    }
  }
}

// --- Queue-order verification (DEBUG-only; 2026-07-24 scramble hunt) --------
//
// Observed: whole-playlist Shortcut adds sometimes land out of order — the
// displaced tracks cluster at the queue HEAD, which (post-reversal) maps to
// the LAST-FILLED scratch tracks: exactly the ones with the least commit time
// before the Shortcut reads the playlist. Three capture points split the
// pipeline:
//   1. intended  — the fill order we wrote (fillItems)
//   2. scratch   — the scratch playlist's ACTUAL order right after the
//                  Shortcut ran (AppleScript bulk PID read)
//   3. queue     — Music's real queue via DACP playqueue-contents, read
//                  immediately AND again 2.5s later; a diff BETWEEN the two
//                  reads is an async insertion commit caught in the act.
// Caveats logged rather than hidden: the DACP read shows only the first ~100
// queue items (play-later appends on a long queue are out of window), and
// comparison is by TITLE (the queue read carries no persistent IDs), so
// same-titled tracks inside one batch can false-positive.
//
// NOTE: capture 2's read costs ~0.5-1s AFTER the Shortcut has already run, so
// it does not delay the insertion — but the whole verification only runs in
// debug mode, keeping production adds untouched.

function titlesForPids(pids) {
  try {
    const db = new DatabaseSync(LIBRARY_DB_PATH, { readOnly: true });
    try {
      const stmt = db.prepare("SELECT title FROM songs WHERE id = ?");
      return pids.map((pid) => stmt.get(pid)?.title ?? `<${pid}>`);
    } finally {
      db.close();
    }
  } catch {
    return pids.map((pid) => `<${pid}>`);
  }
}

async function readScratchPids(queuePlaylist) {
  const escName = escapeAS(queuePlaylist);
  const out = await osascript(
    `tell application "Music"
      set AppleScript's text item delimiters to linefeed
      return (get persistent ID of every track of playlist "${escName}") as text
    end tell`,
    60 * 1000,
  );
  return out
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Minimal DACP read client (lifted from scripts/research/dacp-queue-test.js,
// dev branch). HSGID auth — no pairing; session logged in fresh per verify
// (the macOS 26 session TTL is ~1s, so caching one is pointless).

// dns-sd never exits on its own — it's a browse daemon, so a synchronous exec
// with a timeout just gets killed and throws. Mirror the production client
// (src/queue/dacp/client.ts): spawn under `script` for line-buffered output,
// watch the stream for the SRV record, then kill the process. The port is
// cached — stable while Music runs — and cleared by the caller on connection
// failure so the next verify rediscovers.
let dacpPortCache = null;
function discoverDacpPort() {
  return new Promise((resolve, reject) => {
    const proc = spawn("script", ["-q", "/dev/null", "dns-sd", "-Z", "_hscp._tcp", "local."], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.kill();
      fn(arg);
    };
    const timer = setTimeout(() => finish(reject, new Error("dns-sd discovery timed out")), 4000);
    proc.stdout.on("data", (d) => {
      out += d.toString();
      const m = out.match(/SRV\s+\d+\s+\d+\s+(\d+)\s+\S+/);
      if (m) finish(resolve, parseInt(m[1], 10));
    });
    proc.on("error", (e) => finish(reject, e));
    proc.on("close", () => finish(reject, new Error("dns-sd closed without finding _hscp._tcp")));
  });
}

async function dacpQueueTitles() {
  const { execFileSync } = await import("node:child_process");
  const http = await import("node:http");

  const hsgid = execFileSync("defaults", ["read", "com.apple.amp.mediasharingd", "home-sharing-group-id"], {
    encoding: "utf8",
  }).trim();
  if (!hsgid) throw new Error("no HSGID (Home Sharing off?)");

  if (dacpPortCache === null) dacpPortCache = await discoverDacpPort();
  const port = dacpPortCache;

  const get = (p) =>
    new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: "127.0.0.1",
          port,
          path: p,
          headers: { "Viewer-Only-Client": "1", "Client-DAAP-Version": "3.13", "User-Agent": "Remote/1060" },
          timeout: 8000,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
        },
      );
      req.on("error", reject);
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("dacp timeout"));
      });
    });

  let login;
  try {
    login = await get(`/login?hasFP=1&hsgid=${encodeURIComponent(hsgid)}`);
  } catch (e) {
    dacpPortCache = null; // stale port (Music restarted) — rediscover next time
    throw e;
  }
  if (login.status !== 200) throw new Error(`dacp login ${login.status}`);
  let sessionId = 0;
  for (let o = 0; o + 8 < login.body.length; o++) {
    if (login.body.toString("ascii", o, o + 4) === "mlid") {
      sessionId = login.body.readUInt32BE(o + 8);
      break;
    }
  }

  const res = await get(
    `/ctrl-int/1/playqueue-contents?span=200&session-id=${sessionId}&hsgid=${encodeURIComponent(hsgid)}`,
  );
  if (res.status !== 200) throw new Error(`playqueue-contents ${res.status}`);
  const titles = [];
  for (let o = 0; o + 8 < res.body.length; o++) {
    const tag = res.body.toString("ascii", o, o + 4);
    if (tag === "ceQn" || tag === "ceQP") {
      const len = res.body.readUInt32BE(o + 4);
      if (len < 500 && o + 8 + len <= res.body.length) {
        titles.push(res.body.toString("utf8", o + 8, o + 8 + len));
      }
    }
  }
  return { titles, sections: parseQueueSections(res.body) };
}

/** Section table from a playqueue-contents response: the ceQS container
 * holds one mlit per section with ceQk (4-char key: manu/main/hist…),
 * ceQi (SIGNED start offset — history sits at negative offsets before the
 * current track) and ceQm (track count). Mirrors the proven extraction in
 * src/queue/dacp/client.ts, minus its full DAAP tree parse. Music sometimes
 * collapses the queue into ONE unlabeled list (user-observed on large
 * queues) — an empty result here is a real state, not a parse failure, and
 * callers must treat it as "no section info", never assume manu/main. */
function parseQueueSections(body) {
  const sections = [];
  for (let o = 0; o + 8 <= body.length; o++) {
    if (body.toString("ascii", o, o + 4) !== "ceQS") continue;
    const sEnd = Math.min(o + 8 + body.readUInt32BE(o + 4), body.length);
    let p = o + 8;
    while (p + 8 <= sEnd) {
      const tag = body.toString("ascii", p, p + 4);
      const len = body.readUInt32BE(p + 4);
      if (tag === "mlit") {
        const mEnd = Math.min(p + 8 + len, sEnd);
        let q = p + 8;
        let key = "";
        let start = null;
        let count = null;
        while (q + 8 <= mEnd) {
          const t = body.toString("ascii", q, q + 4);
          const l = body.readUInt32BE(q + 4);
          if (l === 4 && q + 12 <= mEnd) {
            if (t === "ceQk") key = body.toString("ascii", q + 8, q + 12);
            else if (t === "ceQi") start = body.readInt32BE(q + 8);
            else if (t === "ceQm") count = body.readUInt32BE(q + 8);
          }
          q += 8 + l;
        }
        if (key && start !== null && count !== null) sections.push({ key, start, count });
      }
      p += 8 + len;
    }
    break; // first ceQS container is the queue's section table
  }
  return sections;
}

/** First divergence between two title sequences (a within b, searched from
 * b's head area), or null if the COMPARABLE span matches. The DACP read shows
 * only the first ~100 queue items, so an add larger than the window is
 * compared only across what's visible — `checked` reports the covered span so
 * "OK" is never silently overstated for a 2,000-track add. */
function firstOrderDivergence(expected, actual) {
  // Anchor: find expected[0] within the first 5 actual positions (the queue
  // read may lead with the current track).
  let start = -1;
  for (let i = 0; i < Math.min(5, actual.length); i++) {
    if (actual[i] === expected[0]) {
      start = i;
      break;
    }
  }
  if (start === -1)
    return { at: -1, start: 0, checked: 0, note: `head anchor "${expected[0]}" not in first 5 queue items` };
  // Cap the comparison at the visible window — running past it would report
  // a phantom "<end>" mismatch on any add bigger than the DACP span.
  const checkable = Math.min(expected.length, actual.length - start);
  for (let i = 0; i < checkable; i++) {
    if (actual[start + i] !== expected[i]) {
      return {
        at: i,
        start,
        checked: checkable,
        note: `pos ${i}: expected "${expected[i]}", queue has "${actual[start + i]}"`,
      };
    }
  }
  return checkable < expected.length ? { at: null, start, checked: checkable, note: "" } : null;
}

/** Per-item displacement between an intended sequence and what actually
 * landed: for each intended position, where did that item end up, and how far
 * did it drift? Positive drift = landed DEEPER in the queue than intended
 * (later); negative = pulled EARLIER. Duplicate values (same-titled tracks)
 * are matched greedily in order — each actual position is consumed once, so a
 * swapped identical pair reports as stable rather than inventing a drift.
 * `alignOffset` shifts actual positions (the queue read may lead with the
 * current track). Items intended inside the compared span but absent from it
 * are reported as ejected ("→out"). */
function driftReport(expected, actual, alignOffset = 0) {
  const positions = new Map();
  actual.forEach((t, i) => {
    const arr = positions.get(t);
    if (arr) arr.push(i);
    else positions.set(t, [i]);
  });
  const drifts = [];
  const ejected = [];
  for (let i = 0; i < expected.length; i++) {
    const pool = positions.get(expected[i]);
    if (!pool || pool.length === 0) {
      ejected.push({ title: expected[i], from: i });
      continue;
    }
    const j = pool.shift() - alignOffset;
    if (j !== i) drifts.push({ title: expected[i], from: i, to: j, d: j - i });
  }
  return { drifts, ejected };
}

function logDriftReport(label, expected, actual, alignOffset, labelFor = (v) => v, logger = log) {
  const { drifts, ejected } = driftReport(expected, actual, alignOffset);
  if (drifts.length === 0 && ejected.length === 0) return;
  // 1-based positions, signed distance: +n = drifted n slots deeper (later),
  // -n = n slots earlier. Cap the line at 20 entries for giant adds.
  const parts = drifts
    .slice(0, 20)
    .map((d) => `"${labelFor(d.title)}" #${d.from + 1}→#${d.to + 1} (${d.d > 0 ? "+" : ""}${d.d})`);
  const outs = ejected.slice(0, 5).map((e) => `"${labelFor(e.title)}" #${e.from + 1}→out`);
  logger(
    `queue-verify: ${label} drift — ${drifts.length} track${drifts.length === 1 ? "" : "s"} displaced` +
      (ejected.length ? `, ${ejected.length} out of window` : "") +
      `: ${parts.join(", ")}${drifts.length > 20 ? ", …" : ""}${ejected.length ? ` | ${outs.join(", ")}` : ""}`,
  );
}

/** Append a self-contained capture to `queue-incidents.log` — written ONLY for
 * stable non-clean verdicts (DROP / REORDER / FILL_SCRAMBLE), never for clean
 * flushes or late commits that resolved on the re-read. runner.log keeps the
 * full play-by-play; this file is normally empty, so anything in it is signal. */
function writeQueueIncident(verdict, lines) {
  try {
    fs.appendFileSync(
      path.join(JOBS_DIR, "queue-incidents.log"),
      `${new Date().toISOString()} pid=${process.pid} verdict=${verdict}\n${lines.map((l) => `  ${l}`).join("\n")}\n`,
    );
  } catch {
    // best-effort — never let logging break the job
  }
}

async function verifyQueueOrder(fillItems, input, queuePlaylist, timing = {}) {
  const fillPids = fillItems.map((f) => f.pid);
  // Every verify line is buffered as well as logged, so a non-clean verdict can
  // dump the whole capture into queue-incidents.log as one self-contained block.
  const lines = [];
  const vlog = (m) => {
    log(m);
    lines.push(m);
  };

  // Capture 2 — scratch playlist actual order (post-shortcut; the fill is
  // long-committed by now, so a mismatch here means the fill itself scrambled).
  const scratchPids = await readScratchPids(queuePlaylist);
  const fillOk = scratchPids.length === fillPids.length && fillPids.every((p, i) => scratchPids[i] === p);
  if (!fillOk) {
    const at = fillPids.findIndex((p, i) => scratchPids[i] !== p);
    vlog(
      `queue-verify: SCRATCH MISMATCH n=${fillPids.length}/${scratchPids.length} firstDiff@${at} — fill-side scramble`,
    );
    // Drift measured by PID (exact — no same-title ambiguity), displayed as titles.
    const fillTitles = titlesForPids(fillPids);
    const titleByPid = new Map(fillPids.map((pid, i) => [pid, fillTitles[i]]));
    logDriftReport("scratch", fillPids, scratchPids, 0, (pid) => titleByPid.get(pid) ?? pid, vlog);
  } else {
    vlog(`queue-verify: scratch OK (${fillPids.length} tracks in fill order)`);
  }

  // Expected queue-head order: the Shortcut reverses the scratch playlist, so
  // the intended head sequence is reverse(fill). Only the head is observable
  // (DACP window ~100); play-later appends land at the tail — skip unless the
  // whole queue fits the window.
  const expectedTitles = titlesForPids([...fillPids].reverse());
  const q1 = await dacpQueueTitles();
  const read1 = q1.titles;
  // Section capture (2026-07-31): which section play-later adds land in is
  // the open observation gating the section-aware anchor — logged on every
  // flush so one real add settles it. "collapsed" = Music merged the queue
  // into one unlabeled list (a real state, user-observed).
  const fmtSections = (s) => (s.length ? s.map((x) => `${x.key}@${x.start}x${x.count}`).join(",") : "collapsed");

  // CONDITIONS line — logged for EVERY flush, clean or scrambled, so the
  // correlation set for the scramble hunt has both classes. All values are
  // captured post-Shortcut (player state can flip in the gap, but reading it
  // pre-insert would perturb the very timing being investigated).
  //   n            add size   srcScoped  tracks duplicated from a source
  //   fill/shortcut durations             playlist (cloud/extended)
  //   player       playing/paused/stopped queueLen1  visible queue size
  //   qBefore      approx pre-add depth (window-capped: ">=100" when pinned)
  let playerState = "unknown";
  try {
    playerState = (await osascript(`tell application "Music" to return player state as string`, 15 * 1000)).trim();
  } catch {
    // Music not responding — worth knowing in the ctx line itself
  }
  const srcScoped = fillItems.filter((f) => f.src).length;
  const qBefore =
    read1.length >= 100 ? ">=100" : String(Math.max(0, read1.length - (input === "play-next" ? fillPids.length : 0)));
  vlog(
    `queue-verify: ctx input=${input} n=${fillPids.length} srcScoped=${srcScoped} fill=${timing.fillMs ?? "?"}ms ` +
      `shortcut=${timing.shortcutMs ?? "?"}ms player=${playerState} queueLen1=${read1.length} qBefore~${qBefore} ` +
      `sections=${fmtSections(q1.sections)}`,
  );

  if (input !== "play-next" && read1.length >= 100) {
    vlog(`queue-verify: play-later tail out of DACP window (queue≥100) — insertion check skipped`);
    return { verdict: "UNVERIFIED", dropped: [] };
  }
  const seq1 = input === "play-next" ? read1 : read1.slice(-expectedTitles.length);
  const div1 = firstOrderDivergence(expectedTitles, seq1);
  const isMismatch = (d) => d !== null && d.at !== null;
  if (isMismatch(div1)) {
    vlog(`queue-verify: QUEUE MISMATCH (read1) ${div1.note} (checked ${div1.checked}/${expectedTitles.length})`);
    logDriftReport(
      "read1",
      expectedTitles.slice(0, div1.checked || expectedTitles.length),
      seq1,
      div1.start,
      undefined,
      vlog,
    );
  } else if (div1) {
    vlog(`queue-verify: queue OK within DACP window (read1, first ${div1.checked}/${expectedTitles.length} checked)`);
  } else {
    vlog(`queue-verify: queue OK (read1, all ${expectedTitles.length})`);
  }

  // Second read after a settle — a diff between reads is an async insertion
  // commit landing late (the suspected mechanism).
  await delay(2500);
  const read2 = (await dacpQueueTitles()).titles;
  const seq2 = input === "play-next" ? read2 : read2.slice(-expectedTitles.length);
  const changed = seq1.slice(0, expectedTitles.length).join("|") !== seq2.slice(0, expectedTitles.length).join("|");
  const div2 = changed ? firstOrderDivergence(expectedTitles, seq2) : null;
  if (changed) {
    vlog(
      `queue-verify: QUEUE CHANGED BETWEEN READS (async commit caught) — read2 ${isMismatch(div2) ? `still mismatched: ${div2.note}` : "now matches intended order (within window)"}`,
    );
    if (isMismatch(div2)) {
      logDriftReport(
        "read2",
        expectedTitles.slice(0, div2.checked || expectedTitles.length),
        seq2,
        div2.start,
        undefined,
        vlog,
      );
    }
  } else if (isMismatch(div1)) {
    vlog(`queue-verify: mismatch STABLE across 2.5s re-read (not a late commit)`);
  }
  if (isMismatch(div1) || changed) {
    vlog(`queue-verify: intended=[${expectedTitles.slice(0, 12).join(" · ")}]`);
    vlog(`queue-verify: queue1  =[${seq1.slice(0, 12).join(" · ")}]`);
    if (changed) vlog(`queue-verify: queue2  =[${seq2.slice(0, 12).join(" · ")}]`);
  }

  // Classify the FINAL (post-settle) state — read2 when the queue changed
  // between reads, read1 otherwise. Absence signature: track(s) missing from
  // the landed set with every surviving displacement small and single-signed
  // (the uniform shift toward the gap); anything with mixed-direction or
  // oversized displacement is a genuine reorder. Only PROVABLE non-clean
  // verdicts become incidents — a LATE_COMMIT that resolved on read2 is
  // expected behavior, and absence is never provable from here (see below).
  const seqF = changed ? seq2 : seq1;
  const divF = changed ? div2 : div1;

  // Play-later ordering verdicts are withheld entirely, on top of the absence
  // rule below: the flat-tail slice this comparison uses is provably wrong
  // when a Continue Playing tail pins the queue end, so a play-later add that
  // lands ABOVE that tail reads as missing even though the anchor span itself
  // was fine. Until the comparison is section-aware, the drift lines log for
  // the hunt and the verdict says nothing. FILL_SCRAMBLE stays authoritative
  // — the scratch check is pre-DACP and input-agnostic.
  if (input !== "play-next") {
    if (!fillOk) {
      writeQueueIncident("FILL_SCRAMBLE", lines);
      return { verdict: "FILL_SCRAMBLE", dropped: [] };
    }
    if (isMismatch(divF)) {
      vlog(`queue-verify: play-later flat-tail mismatch — authority withheld (section anchor pending), UNVERIFIED`);
    }
    return { verdict: "UNVERIFIED", dropped: [] };
  }

  let verdict = "CLEAN";
  let dropped = [];
  if (isMismatch(divF)) {
    const checked = expectedTitles.slice(0, divF.checked || expectedTitles.length);
    const { drifts, ejected } = driftReport(checked, seqF, divF.start);
    const absenceShaped =
      ejected.length > 0 &&
      drifts.every((d) => Math.abs(d.d) <= ejected.length) &&
      (drifts.every((d) => d.d <= 0) || drifts.every((d) => d.d >= 0));
    // A track missing from the read is NOT evidence Music dropped it. Music
    // commits insertions asynchronously and can land one after our re-read
    // window closes: on a busy system an add read as absent twice was sitting
    // at the head of the queue minutes later, with the section count up by
    // exactly one. A slow commit and a real drop are indistinguishable from
    // here, and no timeout separates them — a longer wait only moves where we
    // guess wrong. So absence never carries authority: no incident, no
    // landed-count subtraction, no failure notice. Reorders are different —
    // every track is present in the read and merely out of order, which a
    // single read genuinely proves.
    if (absenceShaped) {
      vlog(
        `queue-verify: ${ejected.length} track${ejected.length === 1 ? "" : "s"} absent from the read — ` +
          `unprovable (a late commit looks identical), UNVERIFIED`,
      );
      verdict = "UNVERIFIED";
    } else {
      verdict = "REORDER";
    }
  } else if (changed) {
    verdict = "LATE_COMMIT";
  }
  if (!fillOk) verdict = "FILL_SCRAMBLE";
  if (verdict === "REORDER" || verdict === "FILL_SCRAMBLE") {
    writeQueueIncident(verdict, lines);
  }
  return { verdict, dropped };
}

/** Write the drainer's single completion record so the notice layer surfaces it.
 * Not a claimed job — a synthetic `<id>.done`/`.fail` in the jobs store. */
function writeQueueNotice(queued, failures, dropped = []) {
  const id = `queuedrain-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  const base = { jobId: id, type: "queue", title: "Add to Music Queue", finishedAt: Date.now() };
  // `queued` counts attempted fills; anything the verifier can PROVE was lost
  // is subtracted so the count reflects what actually landed. Nothing feeds
  // that list today — a track missing from a queue read can equally be a
  // late commit, so the verifier withholds the claim — which leaves this the
  // path a future check would plug into rather than dead weight. A
  // zero-landed outcome is a FAILURE notice: a success toast reading "0
  // tracks added" is worse than no toast at all.
  const landed = Math.max(0, queued - dropped.length);
  if (landed > 0) {
    const parts = [`${landed} track${landed === 1 ? "" : "s"} added to your queue`];
    if (failures.length > 0) parts.push(`${failures.length} entr${failures.length === 1 ? "y" : "ies"} failed`);
    if (dropped.length > 0)
      parts.push(
        `${dropped.length} unavailable track${dropped.length === 1 ? "" : "s"} skipped: ${dropped.slice(0, 3).join(", ")}${dropped.length > 3 ? ", …" : ""}`,
      );
    writeJsonAtomic(donePath(id), { ...base, status: "done", result: { message: parts.join(" · ") } });
  } else {
    const droppedNote =
      dropped.length > 0
        ? `Music didn't accept ${dropped.slice(0, 3).join(", ")}${dropped.length > 3 ? ", …" : ""} — nothing was added to the queue.`
        : null;
    writeJsonAtomic(failPath(id), {
      ...base,
      status: "fail",
      error: droppedNote ?? failures[0]?.error ?? "Couldn't add tracks to the queue",
      retryable: false,
    });
  }
}

async function runQueueDrainer() {
  if (!acquireWorkerLock(QUEUE_DRAIN_LOCK)) {
    log("queue drainer: lock held — exiting");
    return;
  }
  const beat = setInterval(() => renewWorkerLock(QUEUE_DRAIN_LOCK), BEAT_INTERVAL_MS);
  let queued = 0;
  const failures = [];
  const dropped = []; // titles the verify pass saw silently skipped (debug-only source)
  const routineStart = Date.now();
  syncLog(`[routine] queue-drain START`);
  writeDrainStatus(true, 0);
  try {
    for (;;) {
      const names = listQueueEntryNames();
      log(`drain pass: ${names.length} entr${names.length === 1 ? "y" : "ies"} in buffer`);
      if (names.length === 0) break; // re-listed each pass → picks up mid-drain adds

      // Batch the LEADING run of same-`input` entries into ONE flush — this is
      // the merge the old in-memory processQueue did: several rapid Play-Nexts
      // collapse into a single Shortcut run instead of one per press. A
      // different-type entry stops the batch (queue order between next/later
      // must be preserved). Malformed entries are cleaned and skipped.
      const batch = []; // { name, entry }
      let input = null;
      let cfg = null;
      for (const name of names) {
        const entry = readJson(queueEntryPath(name));
        // Album adds carry a bare `albumId` — resolve to ordered track IDs now,
        // at drain time (freshest album state), so the view skipped the blocking
        // read. An unresolvable/empty album falls through to the drop below.
        if (entry && entry.albumId && (!Array.isArray(entry.ids) || entry.ids.length === 0)) {
          entry.ids = resolveAlbumTrackIds(entry.albumId);
        }
        // Playlist adds carry a bare `playlistId` — resolve live from Music
        // (db fallback), then apply the entry's auto-shuffle flag. Same
        // drop-on-empty as albums.
        if (entry && entry.playlistId && (!Array.isArray(entry.ids) || entry.ids.length === 0)) {
          entry.ids = await resolvePlaylistTrackIds(entry.playlistId);
          if (entry.shuffle) entry.ids = shuffledIds(entry.ids);
        }
        if (!entry || !Array.isArray(entry.ids) || entry.ids.length === 0) {
          deleteQueueEntry(name);
          continue;
        }
        if (input === null) {
          input = entry.input;
          cfg = entry;
        } else if (entry.input !== input) {
          break;
        }
        batch.push({ name, entry });
      }
      if (batch.length === 0) continue; // leading entries were all malformed + cleaned
      log(
        `drain batch: input=${input} entries=${batch.length} tracks=${batch.reduce((n, b) => n + b.entry.ids.length, 0)}`,
      );

      // Compute the scratch-playlist fill order so the Shortcut's whole-playlist
      // REVERSAL yields the intended queue order (entries carry NATURAL order; the
      // drainer owns all reordering):
      //   Play Next  → each add's tracks reversed, adds kept in arrival order.
      //   Play Later → the whole batch concatenated, then reversed.
      // Each fill item carries its source playlist id ("" = Library): playlist
      // adds use their entry's playlist, and extended tracks in bare-id adds
      // (song Play Next/Later from search or a tracklist) get a source resolved
      // from the db here — they don't exist in playlist "Library", so the
      // Library-scoped duplicate would silently skip them.
      const extendedSrcMap = resolveExtendedSources(
        batch.filter((b) => !b.entry.playlistId).flatMap((b) => b.entry.ids),
      );
      const withSrc = (b) =>
        b.entry.ids.map((pid) => ({ pid, src: b.entry.playlistId ?? extendedSrcMap.get(pid) ?? "" }));
      const fill =
        input === "play-next" ? batch.flatMap((b) => withSrc(b).reverse()) : batch.flatMap((b) => withSrc(b)).reverse();
      try {
        const verify = await flushBatch(fill, input, cfg.shortcutName, cfg.queuePlaylist);
        if (verify?.dropped?.length) dropped.push(...verify.dropped);
        queued += fill.length;
        batch.forEach((b) => deleteQueueEntry(b.name));
        writeDrainStatus(true, queued);
      } catch (e) {
        // NO retry: an overwhelmed Music eventually completes but freezes, so a
        // re-run just stacks another Shortcut onto the frozen Music and compounds
        // the freeze (observed 2026-07-19). Record the failure, drop this batch,
        // and keep draining the rest — never re-attempt the same batch.
        const msg = e instanceof Error ? e.message : String(e);
        log(`queue batch (${batch.length} entries, ${fill.length} ids) failed — dropping (no retry): ${msg}`);
        failures.push({ error: msg });
        batch.forEach((b) => deleteQueueEntry(b.name));
        continue;
      }
    }
  } finally {
    clearInterval(beat);
    writeDrainStatus(false, queued);
    releaseWorkerLock(QUEUE_DRAIN_LOCK);
  }
  if (queued > QUEUE_NOTICE_THRESHOLD || failures.length > 0 || dropped.length > 0)
    writeQueueNotice(queued, failures, dropped);
  syncLog(
    `[routine] queue-drain END queued=${queued} failed=${failures.length} elapsedMs=${Date.now() - routineStart}`,
  );
  log(`queue drainer done: queued=${queued} failed=${failures.length}`);
}

function deleteQueueEntry(name) {
  try {
    fs.unlinkSync(queueEntryPath(name));
  } catch {
    // already gone
  }
}

// --- main ------------------------------------------------------------------

// Sentinel jobId (not a real job file) that routes to the streaming queue
// drainer instead of the claim-one-job flow.
const QUEUE_DRAIN_SENTINEL = "__queue_drain__";

async function main() {
  log(`start job=${JOB_ID} execPath=${process.execPath}`);

  if (JOB_ID === QUEUE_DRAIN_SENTINEL) {
    await runQueueDrainer();
    return;
  }

  const job = claim();
  if (!job) {
    log(`nothing to claim for ${JOB_ID} (already claimed or gone)`);
    return;
  }

  const maxRuntimeMs = typeof job.maxRuntimeMs === "number" ? job.maxRuntimeMs : DEFAULT_MAX_RUNTIME_MS;
  const beat = setInterval(renewHeartbeat, BEAT_INTERVAL_MS);
  const routineStart = Date.now();
  syncLog(`[routine] ${job.type} START jobId=${JOB_ID}`);

  // Hard runtime cap: race the task against a rejecting timer so a hung doer
  // fails cleanly (retryable = interrupted) instead of lingering forever.
  let capTimer;
  const cap = new Promise((_, reject) => {
    capTimer = setTimeout(
      () => reject(new WorkerError(`Exceeded max runtime (${Math.round(maxRuntimeMs / 1000)}s)`, true)),
      maxRuntimeMs,
    );
  });

  try {
    const result = await Promise.race([
      runTask(job, { onProgress: (done, total, note) => updateProgress(done, total, note) }),
      cap,
    ]);
    finish("done", job, { result: result ?? {} });
    log(`completed ${JOB_ID}`);
  } catch (err) {
    const retryable = err instanceof WorkerError ? err.retryable : true;
    // Carry params so a Retry can re-dispatch (WORKER-PLAN-v2 §6). A task may
    // override with scoped `retryParams` (retry only what failed) and attach
    // `recovery` detail for the notice to surface.
    const retryParams = err instanceof WorkerError && err.retryParams !== undefined ? err.retryParams : job.params;
    const recovery = err instanceof WorkerError ? err.recovery : undefined;
    finish("fail", job, {
      error: err instanceof Error ? err.message : String(err),
      retryable,
      params: retryParams,
      recovery,
    });
    log(`failed ${JOB_ID}: ${err instanceof Error ? err.message : String(err)} (retryable=${retryable})`);
  } finally {
    clearInterval(beat);
    clearTimeout(capTimer);
    syncLog(`[routine] ${job.type} END jobId=${JOB_ID} elapsedMs=${Date.now() - routineStart}`);
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    // Last-resort: main() itself threw before it could record a terminal state.
    log(`fatal: ${err instanceof Error ? err.stack || err.message : String(err)}`);
    process.exit(1);
  },
);
