// Library-change gate. Spawned by the Swift listener supervisor
// (LibraryChangeListener.swift) BEFORE each notification-driven rebuild:
//
//   node library-gate.mjs <libraryDbPath> <assetsDir> <debugFlag> [reason]
//
// Reads the live Music.app state via one JXA process (gate-reads.jxa.js)
// and snapshot-diffs it against library.db — the db IS the baseline, no
// watermark state to corrupt or fall behind. Exit code is the verdict:
//
//   0  clean — nothing the db cares about changed; the rebuild is skipped
//   10 dirty — a structural change was detected; full rebuild proceeds
//   11 delta — the dirt is delta-able; the exact changes have been
//      written to <db>.gate-delta.json for the Swift applyLibraryDeltas
//      child. A successful apply ends the cycle with no re-verify:
//      because the db IS the baseline, a bad write surfaces as dirt on
//      ANY later gate run, and the echo notification / cold-start
//      catch-up / weekly reconciler guarantee one, so divergence still
//      can't persist silently.
//   20 error — gate unavailable (db unreadable, Music gone, guard failed
//      twice, JXA error). NEVER treated as "no changes": the listener
//      fails open into a normal rebuild.
//
// All diagnostics go to stderr; the listener forwards them to sync.log
// behind the debugMode pref. This process holds no locks and writes
// nothing except the media-kind memo cache and the delta file.

import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const EXIT_CLEAN = 0;
const EXIT_DIRTY = 10;
const EXIT_DELTA = 11;
// Clean, but the RAYCAST-INTERNAL playlists (queue/staging — excluded
// from the blob by design) changed since the last run: the notification
// is attributable to extension activity, not a gate blind spot. The
// listener treats this exactly like clean EXCEPT it can't arm the v17
// suspicion trigger. Detected via <db>.gate-internal-fps.json sidecar —
// losing the sidecar can only cost one suppressed arming, never a wrong
// verdict.
const EXIT_CLEAN_INTERNAL = 12;
const EXIT_ERROR = 20;

/** A "delta" event bigger than this is some mass operation we didn't
 * anticipate — take the full-rebuild path instead of trusting targeted
 * writes. */
const MAX_DELTA_ROWS = 20_000;

/** Track adds above this take the full-rebuild path: a mass import is
 * rebuild territory anyway, and per-pid property fetches (~20ms each)
 * stop being cheap. Normal album adds are 10-30 tracks. */
const MAX_ADD_ROWS = 200;

/** Playlist member-reads above this per gate run take the rebuild path
 * (a mass playlist event, or a stale/foreign baseline). */
const MAX_PLAYLIST_UPSERTS = 20;

const [dbPath, assetsDir, debugFlag, reason = "unknown"] = process.argv.slice(2);
const DEBUG = debugFlag === "1";
const startedAt = Date.now();

function log(line) {
  process.stderr.write(`${line}\n`);
}
function dbg(line) {
  if (DEBUG) log(line);
}
function finish(code, verdict, detail) {
  log(`verdict=${verdict} elapsedMs=${Date.now() - startedAt} reason=${reason}${detail ? " " + detail : ""}`);
  appendSyncEvent({ type: "verdict", verdict, reason, elapsedMs: Date.now() - startedAt, detail: detail || "" });
  process.exit(code);
}

// Structured event capture for offline cadence/behavior analysis:
// every gate verdict lands as one JSONL line in <db>.sync-events.jsonl,
// aligning by timestamp with the notification and cycle records the
// listener writes to the same file. Debug-gated like all diagnostics;
// size-capped with one rotation generation. Best-effort — never affects
// the verdict.
function appendSyncEvent(fields) {
  if (!DEBUG) return;
  try {
    const eventsPath = dbPath + ".sync-events.jsonl";
    try {
      if (fs.statSync(eventsPath).size > 50 * 1024 * 1024) {
        fs.renameSync(eventsPath, eventsPath + ".old");
      }
    } catch {
      // stat fails when the file doesn't exist yet — fine.
    }
    fs.appendFileSync(eventsPath, JSON.stringify({ ts: new Date().toISOString(), ...fields }) + "\n");
  } catch {
    // Never let capture break the gate.
  }
}

// AppleScript dates cross the JXA bridge with a 1h error when the date's
// DST phase differs from today's (measured 2026-07-28: 7,238 of 38.7k
// modificationDates and 2,889 playedDates off by exactly +3600s, zero
// other mismatches). Real edits move timestamps by arbitrary amounts, so
// treating an exact ±3600 delta as equal is safe.
function datesEqual(asEpoch, dbEpoch) {
  if (asEpoch === dbEpoch) return true;
  if (asEpoch === null || dbEpoch === null) return false;
  return Math.abs(asEpoch - dbEpoch) === 3600;
}

/** Same shape ISO8601DateFormatter produces ("2026-07-29T02:16:43Z") so
 * delta-written values are indistinguishable from rebuild-written ones.
 * New plays carry current-DST-phase dates, so no ±3600 correction needed
 * on the write side. */
function epochToIso(epoch) {
  if (epoch === null) return null;
  return new Date(epoch * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// NOTE on historical dates in add payloads: the JXA bridge's ±3600s DST
// artifact is NOT deterministic in direction (measured both shifted and
// unshifted values, 2026-07-29), so no correction is applied — raw
// values are written. Fresh dates (dateAdded/modifiedDate of a new add)
// are current-phase and exact; a historical playedDate/releaseDate may
// land ±1h off, which the read-side ±3600 tolerance absorbs and any
// full rebuild corrects.

/** One-shot osascript invocation, used ONLY for the rating re-verify:
 * a fresh process is a fresh AE session, and the defer-on-disagreement
 * logic needs a genuinely independent second opinion — same-session
 * reads share one scripting snapshot and would near-always agree. */
function runJxaOneShot(args, timeoutMs) {
  const jxaPath = path.join(assetsDir, "gate-reads.jxa.js");
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", jxaPath, ...args],
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`osascript ${args[0]} failed: ${err.message} ${String(stderr).slice(0, 300)}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (e) {
          reject(new Error(`osascript ${args[0]} returned unparseable output: ${String(stdout).slice(0, 200)}`));
        }
      },
    );
  });
}

/** One osascript process (gate-reads.jxa.js serve mode) answers every
 * JXA stage of this gate run over a newline-delimited JSON protocol —
 * one spawn + one warm AE session instead of up to four cold processes
 * (AE session setup dominates spawn cost, ~0.85s each). Commands run
 * strictly one at a time; a per-command
 * timeout kills the process (fail-open, same as the old per-spawn
 * timeout). The process dies with us: stdin EOF ends its loop, and the
 * exit handler below covers the finish()/process.exit paths. */
class JxaSession {
  constructor() {
    const jxaPath = path.join(assetsDir, "gate-reads.jxa.js");
    this.proc = spawn("/usr/bin/osascript", ["-l", "JavaScript", jxaPath, "serve"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.buf = "";
    this.pending = null;
    this.dead = null;
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const p = this.pending;
        if (!p) continue;
        this.pending = null;
        clearTimeout(p.timer);
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (e) {
          p.reject(new Error(`osascript ${p.mode} returned unparseable output: ${line.slice(0, 200)}`));
          continue;
        }
        if (parsed && parsed.error) {
          p.reject(new Error(`osascript ${p.mode} failed: ${String(parsed.error).slice(0, 300)}`));
        } else {
          p.resolve(parsed);
        }
      }
    });
    // JXA runtime errors surface on stderr — forward them so sync.log
    // shows the cause next to the verdict, same as the one-shot path.
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (c) => process.stderr.write(c));
    this.proc.on("exit", () => {
      this.dead = this.dead || new Error("osascript serve process exited");
      const p = this.pending;
      if (p) {
        this.pending = null;
        clearTimeout(p.timer);
        p.reject(this.dead);
      }
    });
  }
  send(mode, pids, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(this.dead);
      if (this.pending) return reject(new Error("serve session busy"));
      const timer = setTimeout(() => {
        this.pending = null;
        this.dead = new Error(`osascript ${mode} timed out after ${timeoutMs}ms`);
        this.proc.kill("SIGKILL");
        reject(this.dead);
      }, timeoutMs);
      this.pending = { mode, resolve, reject, timer };
      this.proc.stdin.write(JSON.stringify(pids ? { mode, pids } : { mode }) + "\n");
    });
  }
}

let jxaSession = null;
process.on("exit", () => {
  if (jxaSession) {
    try {
      jxaSession.proc.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
});

function musicRunning() {
  try {
    return execFileSync("/usr/bin/pgrep", ["-x", "Music"], { encoding: "utf8" }).trim().length > 0;
  } catch {
    return false;
  }
}

// Media-kind memo: pids in playlist "Library" that are not songs (music
// videos etc.) are invisible to the db by design; kind never changes for
// a given pid, so remembering them avoids re-resolving every gate run.
// Pure memoization of immutable facts — losing this file costs one
// re-resolution pass, never correctness.
const kindCachePath = dbPath + ".gate-kind-cache.json";
const deltaPath = dbPath + ".gate-delta.json";

/** Atomically write <db>.gate-delta.json for the Swift applyLibraryDeltas
 * child. Every field is present in every file (empty defaults) so the
 * Swift decoder never sees a missing key; callers pass only what moved.
 * Throws on I/O failure — callers escalate to a dirty verdict. */
function writeDeltaFile(fields) {
  const tmp = deltaPath + ".tmp";
  fs.writeFileSync(
    tmp,
    JSON.stringify({
      v: 1,
      ratings: [],
      favorites: [],
      plays: [],
      adds: [],
      removals: [],
      extendedAdds: [],
      playlistUpserts: [],
      playlistRemovals: [],
      albumFavAdds: [],
      albumFavRemovals: [],
      playlistBlob: null,
      ...fields,
    }),
  );
  fs.renameSync(tmp, deltaPath);
}
function loadKindCache() {
  try {
    const parsed = JSON.parse(fs.readFileSync(kindCachePath, "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}
function saveKindCache(cache) {
  try {
    const tmp = kindCachePath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, kindCachePath);
  } catch {
    // Best-effort memo; ignore.
  }
}

async function main() {
  if (!dbPath || !assetsDir) {
    finish(EXIT_ERROR, "error", "detail=missing-argv");
  }
  if (!musicRunning()) {
    // Without Music there is nothing to read — fail open. (The listener
    // exits when Music quits, so this is a shutdown race, not a state.)
    finish(EXIT_ERROR, "error", "detail=music-not-running");
  }

  // Spawn the shared JXA session now so osascript compiles the script
  // while we do the SQLite baseline reads below.
  jxaSession = new JxaSession();

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (e) {
    finish(EXIT_ERROR, "error", `detail=db-open-failed ${e.message}`);
  }

  // Playlist baseline stored by the last rebuild. The blob is produced
  // by the SAME JS sweep this gate runs (readPlaylistSweep in
  // gate-reads.jxa.js, invoked by the rebuild's full pull) — same
  // provenance, so the comparison is exact. Missing means no rebuild
  // has stamped one yet — rebuild to create it.
  let baseline = null;
  try {
    const row = db.prepare("SELECT value FROM metadata WHERE key = 'asPlaylistFingerprints'").get();
    if (row) baseline = JSON.parse(row.value).playlists;
  } catch (e) {
    dbg(`baseline read failed: ${e.message}`);
  }
  if (!baseline) {
    finish(EXIT_DIRTY, "dirty", "detail=no-playlist-baseline");
  }

  let dbRows;
  let dbLovedAlbums;
  let dbPlaylistIds;
  try {
    // Dates come back as epoch ints via unixepoch() — the diff loop
    // compares ~78k of them per run, and SQLite parses ISO far cheaper
    // than that many JS Date.parse calls. (The stored format,
    // "2026-07-29T23:13:25Z", is a shape unixepoch accepts; NULL stays
    // NULL.)
    dbRows = db
      .prepare(
        "SELECT id, albumId, rating, isLoved, playCount, " +
          "unixepoch(lastPlayedDate) AS lastPlayedEpoch, unixepoch(modifiedDate) AS modifiedEpoch " +
          "FROM songs WHERE inLibrary = 1",
      )
      .all();
    dbLovedAlbums = new Set(
      db
        .prepare("SELECT id FROM albums WHERE isLoved = 1")
        .all()
        .map((r) => r.id),
    );
    dbPlaylistIds = new Set(
      db
        .prepare("SELECT id FROM playlists")
        .all()
        .map((r) => r.id),
    );
  } catch (e) {
    finish(EXIT_ERROR, "error", `detail=db-read-failed ${e.message}`);
  }
  const dbById = new Map(dbRows.map((r) => [r.id, r]));

  // One JXA process for all live reads; retry once on a torn read,
  // then escalate — here escalation is failing open into the rebuild.
  let snap = null;
  for (let attempt = 1; attempt <= 2 && !snap; attempt++) {
    let parsed;
    try {
      parsed = await jxaSession.send("full", null, 60_000);
    } catch (e) {
      finish(EXIT_ERROR, "error", `detail=jxa-failed ${e.message}`);
    }
    if (parsed.tracks.guardOk) {
      snap = parsed;
    } else {
      dbg(
        `guard failed attempt=${attempt} countBefore=${parsed.tracks.countBefore} ` +
          `countAfter=${parsed.tracks.countAfter} pids=${parsed.tracks.pids.length}`,
      );
    }
  }
  if (!snap) {
    finish(EXIT_ERROR, "error", "detail=guard-failed-twice");
  }
  dbg(`jxa timings ${JSON.stringify(snap.timings)}`);

  const dirty = [];
  const { pids, ratings, favs, albumFavs, playCounts, playDates, modDates } = snap.tracks;

  // --- Track axis: adds / removals ---------------------------------------
  // Removals are delta-able: the db row IS the payload, so only the
  // pids travel. Promoted to structural dirt when they can't take the
  // delta path (mass removal, or other structural dirt).
  const asIdSet = new Set(pids);
  const removals = [];
  for (const id of dbById.keys()) {
    if (!asIdSet.has(id)) removals.push(id);
  }
  if (removals.length > MAX_ADD_ROWS) {
    dirty.push(`removed=${removals.length}(mass)`);
  }

  // Song adds are delta-able: collected here, promoted to structural
  // dirt only if they can't take the delta path (mass add, or other
  // structural dirt present — see the verdict section).
  let songAdds = [];
  let resolvedAddInfos = {};
  const unknown = pids.filter((id) => !dbById.has(id));
  if (unknown.length > 0) {
    const kindCache = loadKindCache();
    const unresolved = unknown.filter((id) => !kindCache[id]);
    if (unresolved.length > MAX_ADD_ROWS) {
      // A mass add is unambiguously dirty; don't burn per-pid lookups.
      dirty.push(`added=${unresolved.length}(mass)`);
    } else if (unresolved.length > 0) {
      // One resolution per unknown pid — kind AND (for songs) the full
      // upsert record in a single session round-trip. "missing" is NOT
      // cached: it can be transient (mid-add race, resolve error), and
      // memoizing it would silently eat a real add forever.
      try {
        const { kinds, tracks: resolvedTracks } = await jxaSession.send("resolve", unresolved, 60_000);
        for (const [id, kind] of Object.entries(kinds)) {
          if (kind !== "song" && kind !== "missing") kindCache[id] = kind;
        }
        saveKindCache(kindCache);
        songAdds = unresolved.filter((id) => kinds[id] === "song" || kinds[id] === "missing");
        resolvedAddInfos = resolvedTracks;
      } catch (e) {
        finish(EXIT_ERROR, "error", `detail=kind-resolve-failed ${e.message}`);
      }
    }
    // Cached non-song pids are known-invisible to the db — not dirt.
  }

  // --- Track axis: column snapshot-diffs ----------------------------------
  // Metadata edits (modificationDate moved) are delta-able: the edited
  // pids ride the same trackinfo→upsert pipeline as adds.
  // rating/favorited/plays are self-hydrating — the diff rows ARE the
  // delta, collected in full for the apply path.
  const editedPids = [];
  const rawRatingMismatches = [];
  const favDeltas = [];
  const playDeltas = [];
  for (let i = 0; i < pids.length; i++) {
    const r = dbById.get(pids[i]);
    if (!r) continue;
    if (!datesEqual(modDates[i], r.modifiedEpoch)) {
      editedPids.push(pids[i]);
    }
    if (ratings[i] !== r.rating) {
      rawRatingMismatches.push(pids[i]);
    }
    if (favs[i] !== r.isLoved) {
      favDeltas.push([pids[i], favs[i]]);
    }
    if (playCounts[i] !== r.playCount || !datesEqual(playDates[i], r.lastPlayedEpoch)) {
      playDeltas.push([pids[i], playCounts[i], epochToIso(playDates[i])]);
    }
  }
  if (editedPids.length > MAX_ADD_ROWS) dirty.push(`edits=${editedPids.length}(mass)`);

  // Ratings arrive RAW — there is deliberately no batched ratingKind
  // pull: a raw mismatch is either a real rating change or
  // a computed-rating artifact (raw = album average, db stores 0).
  // Resolve ratingKind per-pid for JUST the mismatch set — idle runs
  // have none, so the ~270ms column pull is gone from every gate.
  // Computed → corrected to 0 → agrees with the db → not a delta.
  // ACCEPTED CAVEAT: a library with rated albums would re-resolve those
  // albums' computed tracks every run (~17ms each); none exist here
  // today, and a memo was rejected because rating a track at exactly
  // its computed average would be memo-invisible forever.
  const ratingDeltas = [];
  if (rawRatingMismatches.length > 0) {
    let corrected;
    try {
      ({ ratings: corrected } = await jxaSession.send("ratings", rawRatingMismatches, 60_000));
    } catch (e) {
      finish(EXIT_ERROR, "error", `detail=rating-kind-resolve-failed ${e.message}`);
    }
    for (const pid of rawRatingMismatches) {
      const val = corrected[pid];
      if (val === null || val === undefined) continue; // vanished mid-read — the removal axis owns it
      if (val !== dbById.get(pid).rating) ratingDeltas.push([pid, val]);
    }
  }

  // --- Album-favorites axis -----------------------------------------------
  // albums.isLoved derives from the per-track `album favorited` flags
  // (same rule as the rebuild: an album is favorited iff ANY track
  // carries the flag). Pure column writes on the albums rows — no
  // ripple into any derived table.
  const asLovedAlbums = new Set();
  for (let i = 0; i < pids.length; i++) {
    if (!albumFavs[i]) continue;
    const r = dbById.get(pids[i]);
    if (r && r.albumId) asLovedAlbums.add(r.albumId);
  }
  const albumFavAdds = [...asLovedAlbums].filter((id) => !dbLovedAlbums.has(id));
  const albumFavRemovals = [...dbLovedAlbums].filter((id) => !asLovedAlbums.has(id));
  const deltaSummary = [];
  if (ratingDeltas.length > 0) deltaSummary.push(`ratings=${ratingDeltas.length}[${ratingDeltas[0][0]}]`);
  if (favDeltas.length > 0) deltaSummary.push(`favorites=${favDeltas.length}[${favDeltas[0][0]}]`);
  if (playDeltas.length > 0) deltaSummary.push(`plays=${playDeltas.length}[${playDeltas[0][0]}]`);

  // --- Playlist axis: fingerprint diff vs stored baseline -----------------
  // The fingerprint identifies WHICH playlist moved; a per-playlist
  // member read supplies the new
  // trackIds. Blob-only playlists (distinguished — Favorite Songs,
  // Music Videos — present in the sweep but deliberately absent from
  // the db) refresh via the blob write alone: no reads, no rows.
  const live = snap.playlists;
  const plAdded = Object.keys(live).filter((id) => !(id in baseline));
  const plRemoved = Object.keys(baseline).filter((id) => !(id in live));
  const plChanged = [];
  for (const [id, [name, duration, size]] of Object.entries(live)) {
    const base = baseline[id];
    if (!base) continue;
    if (base[0] !== name || base[1] !== duration || base[2] !== size) plChanged.push(id);
  }
  let playlistDirt = plAdded.length + plRemoved.length + plChanged.length > 0;
  // Playlists needing a member read: added ones (ingest) + changed ones
  // that are db-backed. Changed blob-only ids need nothing but the blob.
  const upsertIds = [...plAdded, ...plChanged.filter((id) => dbPlaylistIds.has(id))];

  // --- Folder-move tripwire (zero AppleEvents) ----------------------------
  // A pure folder move changes NOTHING the fingerprint sees (parentId is
  // not in it) — but it DOES change the playlist's position in the
  // collection ordering, which both the baseline blob and the live sweep
  // already carry as key insertion order (measured 2026-07-30: moving one
  // playlist to the root shifted 23 positions; order is read-stable when
  // idle). Same SET + different SEQUENCE ⇒ something moved ⇒ run the
  // ~2s parents sweep this gate instead of waiting for a cold start.
  // (Pids are 16-char hex, never valid array indices, so JS preserves
  // their object-key insertion order faithfully.)
  let orderMoved = false;
  if (plAdded.length === 0 && plRemoved.length === 0) {
    const baseKeys = Object.keys(baseline);
    const liveKeys = Object.keys(live);
    if (baseKeys.length === liveKeys.length) {
      for (let i = 0; i < liveKeys.length; i++) {
        if (liveKeys[i] !== baseKeys[i]) {
          orderMoved = true;
          break;
        }
      }
    }
  }
  // A drifted sequence makes the stored baseline stale even if the
  // parents sweep finds no db rows to fix — the blob must refresh or
  // the tripwire re-fires on every subsequent gate.
  if (orderMoved) playlistDirt = true;

  // --- Subscription pid sweep (cold-start cadence) ------------------------
  // Apple swaps curated-playlist members for the same recording under a
  // new catalog pid — identical duration AND size, provably invisible to
  // fingerprints (measured 2026-07-29). On cold-start-catchup runs (a
  // few per day), member-read the ~5 subscription playlists outright and
  // diff their pids against the db; mismatches ride the normal upsert
  // machinery. ~0.5s, only on the cadence runs.
  let sweepIds = [];
  if (reason === "cold-start-catchup" && Array.isArray(snap.subscriptionIds)) {
    sweepIds = snap.subscriptionIds.filter((id) => dbPlaylistIds.has(id) && !upsertIds.includes(id));
  }

  // --- Folder-move sweep (cold-start cadence + order tripwire) ------------
  // parentId is NOT in the fingerprint (a pure folder move changes
  // neither name nor duration nor size; batched parent pulls throw, and
  // per-item reads cost ~2s — too much for every run). Runs on cold
  // starts as the backstop AND whenever the order tripwire above fired,
  // so real moves sync within one gate cycle. Mismatched playlists ride
  // the normal upsert machinery; membership-changed playlists get fresh
  // parents anyway via their members read.
  if (reason === "cold-start-catchup" || orderMoved) {
    try {
      const { parents } = await jxaSession.send("parents", null, 60_000);
      const dbParents = new Map(
        db
          .prepare("SELECT id, parentId FROM playlists")
          .all()
          .map((r) => [r.id, r.parentId]),
      );
      // The walk stores '' for top-level playlists; the delta path stores
      // NULL — normalize both to null so the style difference can never
      // read as a move (26 false upserts on the first test run).
      const norm = (v) => v || null;
      for (const [id, dbParent] of dbParents) {
        if (upsertIds.includes(id) || sweepIds.includes(id)) continue;
        if (!(id in parents)) continue;
        if (norm(parents[id]) !== norm(dbParent)) {
          dbg(`folder-move sweep: ${id} parent ${dbParent} → ${parents[id]}`);
          sweepIds.push(id);
          playlistDirt = true;
        }
      }
    } catch (e) {
      dbg(`parents sweep failed (non-fatal): ${e.message}`);
    }
  }
  const playlistRemovals = plRemoved.filter((id) => dbPlaylistIds.has(id));
  if (upsertIds.length > MAX_PLAYLIST_UPSERTS) {
    dirty.push(`playlists=${upsertIds.length}(mass)`);
  }

  // --- Verdict ------------------------------------------------------------
  // Every routine change class is a delta; `dirty` (full rebuild)
  // remains only for mass-caps, guard failures, missing baselines, and
  // read errors. Playlists apply before track removals in the delta, so
  // removal transition decisions always see fresh memberships.
  if (dirty.length > 0) {
    const addNote = songAdds.length > 0 ? ` added=${songAdds.length}[${songAdds.slice(0, 3).join(",")}]` : "";
    const removeNote =
      removals.length > 0 && removals.length <= MAX_ADD_ROWS
        ? ` removed=${removals.length}[${removals.slice(0, 3).join(",")}]`
        : "";
    const editNote =
      editedPids.length > 0 && editedPids.length <= MAX_ADD_ROWS
        ? ` edited=${editedPids.length}[${editedPids.slice(0, 3).join(",")}]`
        : "";
    finish(
      EXIT_DIRTY,
      "dirty",
      `detail=${dirty.join(" ")}${addNote}${removeNote}${editNote} ${deltaSummary.join(" ")}`.trimEnd(),
    );
  }
  if (removals.length > 0) {
    deltaSummary.push(`removed=${removals.length}[${removals.slice(0, 3).join(",")}]`);
  }

  // --- Playlist member reads + extended-track discovery -------------------
  const playlistUpserts = [];
  const extendedPids = [];
  const extendedHome = new Map();
  const readIds = [...upsertIds, ...sweepIds];
  if (readIds.length > 0) {
    let members;
    try {
      ({ members } = await jxaSession.send("members", readIds, 120_000));
    } catch (e) {
      finish(EXIT_DIRTY, "dirty", `detail=members-read-failed(${e.message}) playlists=${readIds.length}`);
    }
    // Both loaded only on this (rare) path — the routine clean gate
    // never needs the 45k-row id set or the sweep rows.
    let dbAllSongIds;
    let dbSweepRowFor = null;
    try {
      dbAllSongIds = new Set(
        db
          .prepare("SELECT id FROM songs")
          .all()
          .map((r) => r.id),
      );
      if (sweepIds.length > 0) {
        dbSweepRowFor = new Map(
          db
            .prepare("SELECT id, trackIds, parentId FROM playlists")
            .all()
            .map((r) => [r.id, r]),
        );
      }
    } catch (e) {
      finish(EXIT_ERROR, "error", `detail=db-read-failed ${e.message}`);
    }
    for (const id of readIds) {
      const m = members[id];
      if (!m) {
        finish(EXIT_DIRTY, "dirty", `detail=members-missing[${id}] playlists=${readIds.length}`);
      }
      // Kinds come from the members read itself (per-playlist batched
      // mediaKind — extended members aren't in playlist Library, so the
      // Library-scoped kinds lookup would misclassify them). trackIds
      // carries songs only, walk parity; new song pids unknown to the db
      // become extended-track ingestions.
      const songMembers = m.trackIds.filter((pid, i) => m.trackKinds[i] === "song");
      if (songMembers.length !== m.trackIds.length) {
        dbg(`playlist ${id}: excluded ${m.trackIds.length - songMembers.length} non-song members`);
      }
      const newExtended = songMembers.filter(
        (pid) => !dbAllSongIds.has(pid) && !extendedPids.includes(pid) && !songAdds.includes(pid),
      );
      if (extendedPids.length + newExtended.length > MAX_ADD_ROWS) {
        finish(EXIT_DIRTY, "dirty", `detail=extended-mass=${extendedPids.length + newExtended.length}`);
      }
      // Sweep-read playlists only upsert when the pids actually differ
      // from the db — the whole point is catching fingerprint-invisible
      // swaps; unchanged ones cost nothing further.
      if (sweepIds.includes(id)) {
        const row = dbSweepRowFor.get(id);
        const sameMembers = row && row.trackIds === JSON.stringify(songMembers);
        const sameParent = row && (row.parentId || null) === (m.parentId || null);
        if (sameMembers && sameParent) continue;
        dbg(`sweep: ${id} ${sameMembers ? "parent" : "pids"} differ from db — upserting`);
        playlistDirt = true;
      }
      extendedPids.push(...newExtended);
      for (const pid of newExtended) extendedHome.set(pid, id);
      playlistUpserts.push({ id, name: m.name, kind: m.kind, parentId: m.parentId, trackIds: songMembers });
    }
    deltaSummary.push(`playlists=${playlistUpserts.length}[${upsertIds.slice(0, 3).join(",")}]`);
  }
  if (playlistRemovals.length > 0) {
    deltaSummary.push(`playlistsRemoved=${playlistRemovals.length}[${playlistRemovals.slice(0, 3).join(",")}]`);
  }
  if (orderMoved) {
    deltaSummary.push("playlistOrder=moved");
  }
  if (albumFavAdds.length + albumFavRemovals.length > 0) {
    deltaSummary.push(`albumFavorites=+${albumFavAdds.length}-${albumFavRemovals.length}`);
  }

  let adds = [];
  const extendedAdds = [];
  const upsertPids = [...songAdds, ...editedPids, ...extendedPids];
  if (upsertPids.length > 0) {
    // Adds already carry their records from the resolve pass; only
    // edited and extended pids still need an info fetch. Extended pids
    // resolve via their containing playlist (pid@plPid).
    const fetchPids = [...editedPids, ...extendedPids];
    let infos = {};
    if (fetchPids.length > 0) {
      const trackinfoArgs = fetchPids.map((pid) => (extendedHome.has(pid) ? `${pid}@${extendedHome.get(pid)}` : pid));
      try {
        ({ tracks: infos } = await jxaSession.send("trackinfo", trackinfoArgs, 60_000));
      } catch (e) {
        finish(EXIT_DIRTY, "dirty", `detail=trackinfo-failed(${e.message}) upserts=${upsertPids.length}`);
      }
    }
    infos = { ...resolvedAddInfos, ...infos };
    for (const id of upsertPids) {
      const t = infos[id];
      if (!t) {
        // Vanished or unreadable mid-flight — don't write a partial upsert.
        finish(EXIT_DIRTY, "dirty", `detail=trackinfo-missing[${id}] upserts=${upsertPids.length}`);
      }
      (extendedPids.includes(id) ? extendedAdds : adds).push({
        id,
        title: t.title,
        artist: t.artist,
        album: t.album,
        albumArtist: t.albumArtist || "",
        trackNumber: t.trackNumber,
        discNumber: t.discNumber,
        // ITLibrary durations are exact milliseconds/1000; AS returns
        // 32-bit-float noise (237.7729949951172 vs 237.773). Round to ms
        // precision so delta rows are byte-identical to walk rows.
        duration: Math.round(t.duration * 1000) / 1000,
        rating: t.rating,
        isLoved: t.isLoved,
        albumFavorited: t.albumFavorited,
        playCount: t.playCount,
        lastPlayedDate: epochToIso(t.playedDate),
        dateAdded: epochToIso(t.dateAdded),
        modifiedDate: epochToIso(t.modifiedDate),
        releaseDate:
          t.releaseDate !== null
            ? epochToIso(t.releaseDate)
            : t.year > 0
              ? `${String(t.year).padStart(4, "0")}-01-01T00:00:00Z`
              : null,
        reportedTrackCount: t.reportedTrackCount,
      });
    }
    if (songAdds.length > 0) deltaSummary.push(`added=${songAdds.length}[${songAdds.slice(0, 3).join(",")}]`);
    if (editedPids.length > 0) deltaSummary.push(`edited=${editedPids.length}[${editedPids.slice(0, 3).join(",")}]`);
    if (extendedPids.length > 0)
      deltaSummary.push(`extended=${extendedPids.length}[${extendedPids.slice(0, 3).join(",")}]`);
  }

  const countDeltaRows = () =>
    adds.length +
    extendedAdds.length +
    removals.length +
    ratingDeltas.length +
    favDeltas.length +
    playDeltas.length +
    playlistUpserts.length +
    playlistRemovals.length +
    albumFavAdds.length +
    albumFavRemovals.length;
  const deltaRows = countDeltaRows();
  if (deltaRows > 0) {
    if (deltaRows > MAX_DELTA_ROWS) {
      finish(EXIT_DIRTY, "dirty", `detail=delta-too-large=${deltaRows} ${deltaSummary.join(" ")}`);
    }
    // Ratings only: the scripting layer serves post-change values stale
    // for up to ~90s — and the probe (2026-07-29) showed batched and
    // explicit reads flip TOGETHER (same underlying snapshot), so a
    // disagreement between them is a mid-refresh transient and nothing
    // read-side can resolve it. Only time does: the snapshot refresh
    // fires echo notifications that re-run this gate with converged
    // reads. So: write only rows where both reads AGREE; DEFER the
    // disagreeing rows to that next cycle (the db diff persists until
    // applied — deferral can't lose a change). Deliberately NOT a
    // rebuild escalation: the rebuild reads through the same scripting
    // layer, so escalating couldn't produce a fresher value. A
    // both-reads-stale agreement writing an old value self-heals the
    // same way — the diff reappears post-refresh.
    if (ratingDeltas.length > 0) {
      try {
        // Deliberately one-shot: fresh process = independent AE session
        // (see runJxaOneShot doc comment).
        const { ratings: fresh } = await runJxaOneShot(["ratings", ...ratingDeltas.map((r) => r[0])], 60_000);
        for (let i = ratingDeltas.length - 1; i >= 0; i--) {
          const [pid, batchedVal] = ratingDeltas[i];
          if (fresh[pid] !== batchedVal) {
            dbg(`rating deferred (reads disagree, mid-refresh): ${pid} batched=${batchedVal} explicit=${fresh[pid]}`);
            ratingDeltas.splice(i, 1);
          }
        }
        if (countDeltaRows() === 0) {
          finish(EXIT_CLEAN, "deferred", "detail=rating-reads-disagree-retry-next-cycle");
        }
      } catch (e) {
        finish(EXIT_DIRTY, "dirty", `detail=rating-reverify-failed(${e.message}) ${deltaSummary.join(" ")}`);
      }
    }
    try {
      writeDeltaFile({
        ratings: ratingDeltas,
        favorites: favDeltas,
        plays: playDeltas,
        adds,
        removals,
        extendedAdds,
        playlistUpserts,
        playlistRemovals,
        albumFavAdds,
        albumFavRemovals,
        // New same-provenance baseline, written atomically with the
        // trackIds so blob and data can't diverge. Only sent when the
        // playlist axis moved.
        playlistBlob: playlistDirt ? JSON.stringify({ v: 1, playlists: live }) : null,
      });
    } catch (e) {
      finish(EXIT_DIRTY, "dirty", `detail=delta-write-failed(${e.message}) ${deltaSummary.join(" ")}`);
    }
    finish(EXIT_DELTA, "delta", `detail=${deltaSummary.join(" ")}`);
  }
  if (playlistDirt) {
    // Blob-only refresh: the playlist axis moved in a way that changed
    // no db rows — an order drift whose parents all match the db, or a
    // blob-only distinguished playlist ticking alone. Write a delta
    // carrying nothing but the fresh baseline; without this the stale
    // blob re-dirties every subsequent gate.
    try {
      writeDeltaFile({ playlistBlob: JSON.stringify({ v: 1, playlists: live }) });
    } catch (e) {
      finish(EXIT_DIRTY, "dirty", `detail=blob-write-failed(${e.message})`);
    }
    finish(EXIT_DELTA, "delta", `detail=playlistBlobOnly${orderMoved ? "(order)" : ""}`);
  }
  // Internal-activity attribution (v17): diff the Raycast-internal
  // playlists' fingerprints against the sidecar. Changed (or first run,
  // the safe default) → clean-internal: same skip, but the listener
  // knows this clean is explained and won't count it toward suspicion.
  const internalPath = dbPath + ".gate-internal-fps.json";
  const internalNow = JSON.stringify(snap.internalFingerprints || {});
  let internalMoved = true;
  try {
    internalMoved = fs.readFileSync(internalPath, "utf8") !== internalNow;
  } catch {
    // missing/unreadable sidecar — treat as moved (suppresses one arming)
  }
  try {
    fs.writeFileSync(internalPath, internalNow);
  } catch {
    // best-effort; next run just re-detects movement
  }
  // Version guard: a pre-v17 listener treats unknown exit codes as
  // gate-unavailable and FAILS OPEN into a full rebuild — the opposite
  // of what clean-internal means. Only emit 12 when the running daemon
  // (via its beacon) is known to understand it.
  let listenerV17 = false;
  try {
    listenerV17 = JSON.parse(fs.readFileSync(dbPath + ".listener-beacon", "utf8")).listenerVersion >= 17;
  } catch {
    // no/unreadable beacon — stay conservative, emit plain clean
  }
  if (internalMoved && listenerV17) {
    finish(
      EXIT_CLEAN_INTERNAL,
      "clean-internal",
      `tracks=${pids.length} playlists=${Object.keys(live).length}`,
    );
  }
  finish(EXIT_CLEAN, "clean", `tracks=${pids.length} playlists=${Object.keys(live).length}`);
}

main().catch((e) => {
  finish(EXIT_ERROR, "error", `detail=uncaught ${e.message}`);
});
