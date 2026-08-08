import fs from "fs";
import path from "path";
import { environment } from "@raycast/api";

// Shared low-level primitives for the worker's durable coordination files
// (job descriptors + per-key locks). Both need the same three things:
//   1. Atomic JSON writes (readers never see a half-written file).
//   2. A liveness check on the owning process.
//   3. A heartbeat-staleness rule (a holder that stopped beating is dead).
//
// This mirrors the proven `sync/rebuild-lock.ts` mechanism, generalized so the
// job store and the lock util can share it instead of each re-implementing it.
//
// **Why file-based:** the worker runs in a separate command context from the
// view that launched it, and that view's JS state dies when it closes. Shared
// state MUST live on disk (WORKER-PLAN §1). All writes are synchronous on
// purpose — a Raycast JS context can be suspended mid-await, and a queued async
// write can be dropped, so sync writes hit disk before control returns.

/** How often a live worker refreshes its heartbeat. */
export const BEAT_INTERVAL_MS = 5 * 1000;

/** A holder whose last beat is older than this is considered dead, and its
 * job/lock is reclaimable. Generous relative to BEAT_INTERVAL_MS so a busy
 * event loop (worker awaiting a ~36s AppleScript batch — timers still fire
 * during the await) never trips it, but small enough that a truly-crashed
 * worker frees its resources within ~30s. */
export const BEAT_STALE_MS = 30 * 1000;

/** Any per-worker state file carries at least these fields. */
export interface Heartbeat {
  pid: number;
  startedAt: number;
  lastBeatAt: number;
}

/** Ensure a subdirectory of supportPath exists and return its path. */
export function workerSubdir(name: string): string {
  const dir = path.join(environment.supportPath, name);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    // Missing or unparseable — treat as absent.
    return null;
  }
}

/** Atomic write: tmp file + rename. The rename is atomic at the POSIX level
 * (same filesystem), so a concurrent reader sees either the previous valid
 * file or the new one — never a half-written intermediate. */
export function writeJsonAtomic(filePath: string, data: unknown): void {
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

/** Atomic create-or-fail. Returns false if the file already exists (EEXIST),
 * true on a successful exclusive create. POSIX O_EXCL makes this the
 * race-free way to claim a lock. */
export function writeJsonExclusive(filePath: string, data: unknown): boolean {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data), { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A holder is dead if its process is gone OR it stopped beating. Age is NOT
 * a factor: a legitimately long job (a full-library export) beats steadily for
 * many minutes and must not be reclaimed just for running long. */
export function isHolderDead(hb: Heartbeat, now = Date.now()): boolean {
  if (!isProcessAlive(hb.pid)) return true;
  return now - hb.lastBeatAt >= BEAT_STALE_MS;
}
