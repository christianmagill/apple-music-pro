import { spawn } from "child_process";
import path from "path";
import { environment, getPreferenceValues } from "@raycast/api";
import { JobType, enqueueJob } from "./jobs";
import { QUEUE_DRAIN_LOCK, readLock } from "./lock";
import { QueueEntry, appendQueueEntry } from "./queue-buffer";
import { logWorker } from "./log";
import type { Preferences } from "../types";

/** Sentinel jobId that routes the runner to the streaming queue drainer instead
 * of the claim-one-job flow. Must match the runner's QUEUE_DRAIN_SENTINEL. */
const QUEUE_DRAIN_SENTINEL = "__queue_drain__";

// View-side API for handing long-running work to the detached doer
// (WORKER-PLAN-v2 §2). A view calls `dispatchJob`, then is free to pop or stay
// open — the work runs in a separate OS process (`assets/runner.mjs`), so it
// survives the view being reaped on pop-to-root. All coordination is through
// the durable job file; the spawn is best-effort.
//
// This replaces the v1 `dispatch.ts` launchCommand router, which was abandoned
// because a Raycast command can't launch itself and a Background command is
// single-instance (WORKER-PLAN-v2 §1).

/** Enqueue a one-shot job and spawn a detached runner to execute it. Returns
 * the jobId. The view does not await anything — the job file plus the
 * supervisor's stale-sweep guarantee the work runs regardless of what the view
 * does next. */
export function dispatchJob(input: { type: JobType; title: string; params: unknown; maxRuntimeMs?: number }): string {
  const jobId = enqueueJob(input);
  spawnRunner(jobId);
  return jobId;
}

/** Spawn `assets/runner.mjs` as a detached child for one jobId. Also used by
 * the supervisor to re-launch a swept/interrupted job (WORKER-PLAN-v2 §9). */
export function spawnRunner(jobId: string): void {
  // Read execPath FRESH every spawn — Raycast's bundled-node path churns across
  // Raycast Node updates, so a persisted path goes stale (WORKER-PLAN-v2 §2).
  const nodePath = process.execPath;
  const runnerPath = path.join(environment.assetsPath, "runner.mjs");
  const debugFlag = getPreferenceValues<Preferences>().debugMode === true ? "1" : "0";
  try {
    const child = spawn(nodePath, [runnerPath, environment.supportPath, jobId, debugFlag], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    logWorker(`spawned runner for ${jobId} (pid=${child.pid ?? "?"})`);
  } catch (e) {
    // A failed spawn leaves the `.job` pending; the supervisor sweep re-launches
    // it, so we only log here.
    logWorker(`spawn for ${jobId} failed — ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Spawn a detached queue drainer. It acquires the single-drainer lock — if one
 * already holds it, this spawn's runner exits immediately (a running drainer
 * re-lists the buffer and picks up new entries). Also used by the supervisor. */
export function spawnQueueDrainer(): void {
  spawnRunner(QUEUE_DRAIN_SENTINEL);
}

/** Append a queue add to the durable buffer and ensure a drainer is running.
 * We only spawn when no live drainer holds the lock (a running one will pick up
 * this entry); the supervisor backstop covers the race where a drainer exits
 * just as we append. Fire-and-forget — completion surfaces via the notice. */
export function enqueueQueueAdd(entry: QueueEntry): void {
  appendQueueEntry(entry);
  // Only spawn when no live drainer holds the lock — a running one re-lists the
  // buffer and picks up this entry; the supervisor backstop covers the race
  // where a drainer exits just as we append.
  if (readLock(QUEUE_DRAIN_LOCK) === null) spawnQueueDrainer();
}
