import fs from "fs";
import path from "path";
import { getLibraryDbPath } from "../lib/db";
import { logSync } from "./log";

// Cross-invocation rebuild lock. Used by background-library-sync, rebuild-cache,
// rebuild-artwork, and profile-rebuild. Prevents a slow rebuild from
// overlapping with the next interval tick or a manual rebuild and racing
// two writers against `library.db`.
//
// **Why file-based, not LocalStorage:** Raycast terminates background-
// command JS contexts after roughly the command's interval (~8-10s for an
// `interval: "10s"` command). A JS-managed heartbeat dies almost
// immediately. The Swift `fetchLibrary` subprocess, on the other hand,
// survives JS death and runs for the full rebuild + post-flush wait
// (verified empirically — see the diagnostic probe data). So the lock
// file must be a place Swift can write the heartbeat refresh during its
// own lifetime, after JS is gone.
//
// Lock file lives at `<libraryDbPath>.lock` and contains JSON:
//   {"pid": N, "startedAt": ms, "lastBeatAt": ms}
//
// Writes are atomic (tmp + rename) — readers never see a half-written
// state. Swift's `RebuildHeartbeat` does the heartbeat refresh during a
// rebuild; this module just does the initial acquire and final release.
//
// Three-layered staleness detection (unchanged from the old version):
//   1. **Heartbeat** — refresher must update `lastBeatAt` within
//      `BEAT_STALE_MS`. Catches hung / killed rebuilds quickly.
//   2. **PID liveness** — `process.kill(pid, 0)` filters out dead
//      processes faster than the heartbeat threshold would.
//   3. **Age TTL** — backstop for very old locks (shouldn't ever trip
//      in practice; heartbeat or pid check would catch them first).

export const REBUILD_LOCK_STALE_MS = 10 * 60 * 1000;
export const BEAT_INTERVAL_MS = 5 * 1000;
export const BEAT_STALE_MS = 15 * 1000;

export interface LockHeldInfo {
  ageMs: number;
  beatAgeMs: number;
  pid: number;
}

interface LockPayload {
  pid: number;
  startedAt: number;
  lastBeatAt: number;
}

function lockPath(): string {
  return getLibraryDbPath() + ".lock";
}

function readLockPayload(): LockPayload | null {
  try {
    const raw = fs.readFileSync(lockPath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (typeof parsed.pid === "number" && typeof parsed.startedAt === "number") {
      return {
        pid: parsed.pid,
        startedAt: parsed.startedAt,
        lastBeatAt: typeof parsed.lastBeatAt === "number" ? parsed.lastBeatAt : parsed.startedAt,
      };
    }
    return null;
  } catch {
    // File doesn't exist or unparseable — treat as no lock.
    return null;
  }
}

/** Atomic write: tmp file + rename. The rename is atomic at the POSIX
 * level (same filesystem), so readers either see the previous valid file
 * or the new one — never a half-written intermediate. */
function writeLockPayload(payload: LockPayload): void {
  const target = lockPath();
  const tmp = target + ".jstmp";
  const data = JSON.stringify(payload);
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);
  } catch (e) {
    // Clean up any stray tmp; surface the error to the caller's flow.
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw e;
  }
}

function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Returns lock info if a non-stale lock is held, null otherwise. */
export async function readRebuildLock(): Promise<LockHeldInfo | null> {
  const payload = readLockPayload();
  if (!payload) return null;

  const now = Date.now();
  const ageMs = now - payload.startedAt;
  const beatAgeMs = now - payload.lastBeatAt;

  if (beatAgeMs >= BEAT_STALE_MS) return null;
  if (payload.pid > 0 && !isProcessAlive(payload.pid)) return null;
  if (ageMs >= REBUILD_LOCK_STALE_MS) return null;

  return { ageMs, beatAgeMs, pid: payload.pid };
}

// Module-level handle for the JS-side heartbeat. Used by paths that
// don't call into Swift (none currently — all rebuild paths call
// fetchLibrary, where Swift's `RebuildHeartbeat` takes over the
// refresh). Kept here as a safety net: if Swift fails to start its
// heartbeat for any reason, the JS-side timer keeps the lock fresh
// until JS itself is killed by Raycast (~8-10s). Self-disarms when the
// lock's pid no longer matches ours (i.e., Swift took over).
let heartbeatTimer: NodeJS.Timeout | null = null;

function jsWriteBeat(): void {
  const payload = readLockPayload();
  if (!payload) {
    stopJsHeartbeat();
    return;
  }
  if (payload.pid !== process.pid) {
    // Swift overwrote with its own pid — stop refreshing from JS.
    logSync(`[lock] JS heartbeat self-disarming — holder is now pid=${payload.pid}`);
    stopJsHeartbeat();
    return;
  }
  try {
    writeLockPayload({ ...payload, lastBeatAt: Date.now() });
  } catch {
    // ignore — next tick will retry
  }
}

function startJsHeartbeat(): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = setInterval(jsWriteBeat, BEAT_INTERVAL_MS);
}

function stopJsHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

/**
 * Atomically attempt to acquire the rebuild lock.
 *
 * Returns `null` on success — caller now owns the lock and must call
 * `releaseRebuildLock` when done.
 *
 * Returns `LockHeldInfo` if the lock is currently held by another live
 * holder. Caller should NOT proceed with rebuild work; surface the info
 * (e.g., as a toast) and bail.
 *
 * Uses POSIX `O_EXCL` (Node's `flag: "wx"`) so the create-or-fail step is
 * atomic at the filesystem level. This is what prevents the same-pid
 * double-acquire bug we hit in Raycast V2 dev mode: when a React component
 * remount or ghost process triggers two concurrent calls into a rebuild
 * command, the second `acquireRebuildLock` returns held-info instead of
 * silently overwriting the first's lock.
 *
 * Stale-lock recovery: if the existing file is stale (beat expired, pid
 * dead, age exceeded), the function clears it and retries the exclusive
 * create. If a third party races in during recovery, returns their info.
 */
export async function acquireRebuildLock(): Promise<LockHeldInfo | null> {
  const target = lockPath();
  // Make sure the parent directory exists; getLibraryDbPath() also ensures
  // this on first call, but we may be invoked before it.
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const now = Date.now();
  const payload: LockPayload = { pid: process.pid, startedAt: now, lastBeatAt: now };
  const data = JSON.stringify(payload);

  // First attempt: atomic exclusive create.
  if (tryWriteExclusive(target, data)) {
    startJsHeartbeat();
    logSync(`[lock] acquired (pid=${process.pid})`);
    return null;
  }

  // File exists — inspect the holder.
  const existing = readLockPayload();
  if (existing) {
    const ageMs = now - existing.startedAt;
    const beatAgeMs = now - existing.lastBeatAt;
    const pidAlive = existing.pid > 0 && isProcessAlive(existing.pid);
    const stale = beatAgeMs >= BEAT_STALE_MS || ageMs >= REBUILD_LOCK_STALE_MS || !pidAlive;
    if (!stale) {
      logSync(`[lock] acquire failed — held by pid=${existing.pid} (ageMs=${ageMs}, beatAgeMs=${beatAgeMs})`);
      return { pid: existing.pid, ageMs, beatAgeMs };
    }
    logSync(
      `[lock] clearing stale lock (pid=${existing.pid}, ageMs=${ageMs}, beatAgeMs=${beatAgeMs}, pidAlive=${pidAlive})`,
    );
  } else {
    logSync(`[lock] clearing unparseable lock file`);
  }

  // Stale or unparseable — remove it and retry the exclusive create.
  try {
    fs.unlinkSync(target);
  } catch {
    // Already gone or permission issue — wx retry will surface the real error.
  }
  if (tryWriteExclusive(target, data)) {
    startJsHeartbeat();
    logSync(`[lock] acquired (pid=${process.pid}); cleared prior stale lock`);
    return null;
  }

  // Lost the race during stale-recovery — a third party acquired between
  // our unlink and our wx retry. Report whoever won.
  const raced = readLockPayload();
  if (raced) {
    return {
      pid: raced.pid,
      ageMs: Date.now() - raced.startedAt,
      beatAgeMs: Date.now() - raced.lastBeatAt,
    };
  }
  return { pid: -1, ageMs: 0, beatAgeMs: 0 };
}

function tryWriteExclusive(target: string, data: string): boolean {
  try {
    fs.writeFileSync(target, data, { flag: "wx" });
    return true;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "EEXIST") return false;
    throw e;
  }
}

/**
 * Refresh JS-side lock ownership after a `fetchLibrary` call returns.
 *
 * During `fetchLibrary`, Swift's `RebuildHeartbeat` writes its own pid into
 * the lock file (so JS's pid-liveness check on stale-detection points at a
 * process that's actually doing work). When `await fetchLibrary` returns,
 * the Swift subprocess has exited, but JS still needs to "own" the lock
 * for the brief tail (toast, LocalStorage, etc.) before its own
 * `releaseRebuildLock`. Without re-arming the JS heartbeat, a parallel
 * background tick could see Swift's now-dead pid, declare the lock stale,
 * and reclaim it mid-flight.
 *
 * This is NOT a fresh acquire — it intentionally trusts that we owned the
 * lock entering `fetchLibrary` and skips the atomic exclusivity check.
 * Callers that haven't previously acquired the lock must use
 * `acquireRebuildLock` instead.
 */
export async function refreshOwnedLockAfterSwift(): Promise<void> {
  const now = Date.now();
  const existing = readLockPayload();
  const startedAt = existing?.startedAt ?? now;
  writeLockPayload({ pid: process.pid, startedAt, lastBeatAt: now });
  startJsHeartbeat();
  logSync(`[lock] refreshed JS heartbeat (pid=${process.pid})`);
}

export async function releaseRebuildLock(): Promise<void> {
  stopJsHeartbeat();
  try {
    fs.unlinkSync(lockPath());
  } catch {
    // Already gone (e.g. Swift cleaned up at the end of fetchLibrary).
    // That's the intended path now — Swift owns the final release.
  }
  logSync(`[lock] released (pid=${process.pid})`);
}
