import type { JobDescriptor } from "./jobs";

// Task registry for the worker. `runTask` dispatches a claimed job to its
// handler by type; the domain logic stays in each feature's own module (the
// worker is a thin harness, not a god-command — WORKER-PLAN §4). Handlers get a
// progress callback that drives both the worker's toast and the durable job
// file, and return the final toast text.

export interface TaskApi {
  /** Report progress. `done`/`total` drive a percentage; `note` is an optional
   * short suffix (e.g. a phase name). Called as often as makes sense. */
  onProgress: (done: number, total: number, note?: string) => void;
}

export interface TaskResult {
  /** Success toast title; defaults to the job title. */
  title?: string;
  /** Success toast message. */
  message?: string;
}

export type TaskHandler = (job: JobDescriptor, api: TaskApi) => Promise<TaskResult>;

export async function runTask(job: JobDescriptor, api: TaskApi): Promise<TaskResult> {
  switch (job.type) {
    case "selftest":
      return runSelftest(job, api);
    // Wired in later phases:
    //   case "export":  return runExportTask(job, api);
    //   case "replace": return runReplaceTask(job, api);
    //   case "delete":  return runDeleteTask(job, api);
    default:
      throw new Error(`No worker task registered for job type "${job.type}"`);
  }
}

// --- Foundation self-test -------------------------------------------------
// A pure-JS delay loop with no side effects, used to verify the router→worker
// →toast plumbing survives a pop-to-root reap (WORKER-PLAN §11): trigger it,
// click away, and confirm the toast keeps ticking to completion off-view. If
// the worker were reaped, the toast would freeze short of the final tick.

interface SelftestParams {
  ticks: number;
  delayMs: number;
}

async function runSelftest(job: JobDescriptor, api: TaskApi): Promise<TaskResult> {
  const { ticks, delayMs } = job.params as SelftestParams;
  for (let i = 1; i <= ticks; i++) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    api.onProgress(i, ticks, `tick ${i}/${ticks}`);
  }
  return { title: "Worker self-test complete", message: `Survived ${ticks} ticks off-view` };
}
