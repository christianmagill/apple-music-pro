import fs from "fs";
import path from "path";
import {
  BEAT_INTERVAL_MS,
  Heartbeat,
  isHolderDead,
  readJsonFile,
  workerSubdir,
  writeJsonAtomic,
  writeJsonExclusive,
} from "./heartbeat";
import { logWorker } from "./log";

// Generalized per-key heartbeat lock — the `sync/rebuild-lock.ts` pattern,
// parameterized by a string key so any number of distinct resources can each
// have their own self-healing lock. Used by the worker for:
//   - "already running" UI guards (`export`, `replace`, `queue`, …), so a
//     second launch of the same feature reports a friendly conflict instead of
//     racing, and
//   - WORKER_LIFECYCLE (streaming drainer, later phase).
//
// A held lock frees itself automatically when the holder dies (heartbeat goes
// stale or the process is gone), so a crashed worker never wedges a feature.
//
// NOTE: this is deliberately separate from `sync/rebuild-lock.ts`, which keeps
// its Swift-subprocess heartbeat-handoff specifics. This util is pure-JS.

export interface LockHeldInfo {
  pid: number;
  ageMs: number;
  beatAgeMs: number;
}

/** Single-drainer lock for the streaming queue buffer (WORKER-PLAN-v2 §7). The
 * detached drainer (`assets/runner.mjs`) holds this same key; keep them equal. */
export const QUEUE_DRAIN_LOCK = "queue-drain";

function lockPath(key: string): string {
  return path.join(workerSubdir("worker-locks"), `${key}.lock`);
}

// One JS heartbeat timer per key we hold, so a lock stays fresh across a long
// operation even if the caller doesn't renew it explicitly. Timers fire during
// an awaited AppleScript/Shortcut call (the event loop is free while the child
// subprocess runs), keeping lastBeatAt well under BEAT_STALE_MS.
const beatTimers = new Map<string, NodeJS.Timeout>();

function startBeat(key: string): void {
  stopBeat(key);
  beatTimers.set(
    key,
    setInterval(() => renewLock(key), BEAT_INTERVAL_MS),
  );
}
function stopBeat(key: string): void {
  const t = beatTimers.get(key);
  if (t) {
    clearInterval(t);
    beatTimers.delete(key);
  }
}

/** Atomically acquire the lock for `key`. Returns null on success (caller now
 * owns it and must call `releaseLock`), or the current holder's info if a live
 * holder has it. A stale holder is cleared and the acquire retried. */
export function acquireLock(key: string): LockHeldInfo | null {
  const target = lockPath(key);
  const now = Date.now();
  const mine: Heartbeat = { pid: process.pid, startedAt: now, lastBeatAt: now };

  if (writeJsonExclusive(target, mine)) {
    startBeat(key);
    logWorker(`lock "${key}" acquired (pid=${process.pid})`);
    return null;
  }

  // File exists — inspect the holder.
  const held = readJsonFile<Heartbeat>(target);
  if (held && !isHolderDead(held, now)) {
    return { pid: held.pid, ageMs: now - held.startedAt, beatAgeMs: now - held.lastBeatAt };
  }

  // Stale or unparseable — clear and retry the exclusive create.
  logWorker(`lock "${key}" clearing dead/invalid holder`);
  try {
    fs.unlinkSync(target);
  } catch {
    // Already gone — the retry surfaces any real problem.
  }
  if (writeJsonExclusive(target, mine)) {
    startBeat(key);
    logWorker(`lock "${key}" acquired (pid=${process.pid}); cleared prior holder`);
    return null;
  }

  // Lost the race during recovery — report whoever won.
  const raced = readJsonFile<Heartbeat>(target);
  const t = Date.now();
  return raced
    ? { pid: raced.pid, ageMs: t - raced.startedAt, beatAgeMs: t - raced.lastBeatAt }
    : { pid: -1, ageMs: 0, beatAgeMs: 0 };
}

/** Reset the held lock's heartbeat. No-op unless we own it. */
export function renewLock(key: string): void {
  const target = lockPath(key);
  const held = readJsonFile<Heartbeat>(target);
  if (!held || held.pid !== process.pid) {
    // We no longer own it — stop our timer so we don't stomp a new holder.
    stopBeat(key);
    return;
  }
  writeJsonAtomic(target, { ...held, lastBeatAt: Date.now() });
}

/** Read the current holder, or null if free/stale. Use for "already running"
 * UI checks without attempting to acquire. */
export function readLock(key: string): LockHeldInfo | null {
  const held = readJsonFile<Heartbeat>(lockPath(key));
  if (!held) return null;
  const now = Date.now();
  if (isHolderDead(held, now)) return null;
  return { pid: held.pid, ageMs: now - held.startedAt, beatAgeMs: now - held.lastBeatAt };
}

/** Release a lock we own. Safe to call unconditionally in a finally block. */
export function releaseLock(key: string): void {
  stopBeat(key);
  const held = readJsonFile<Heartbeat>(lockPath(key));
  if (held && held.pid !== process.pid) return; // not ours — leave it
  try {
    fs.unlinkSync(lockPath(key));
  } catch {
    // Already gone.
  }
  logWorker(`lock "${key}" released (pid=${process.pid})`);
}
