import type { FinishedJob } from "./jobs";

// Pure aggregation logic for the completion-notice system (WORKER-PLAN-v2 §5d).
// Raycast shows one toast at a time, so a batch of finished jobs collapses into
// a single notice: nothing / one full toast / one summary toast. Kept free of
// `@raycast/api` (type-only import above, erased at build) so it's unit-testable
// in isolation; `notices.tsx` maps the result onto real Toasts + navigation.

export type NoticeStyle = "success" | "failure";

export type Notice =
  | { kind: "none" }
  | {
      kind: "single";
      job: FinishedJob;
      style: NoticeStyle;
      title: string;
      message: string;
      /** Offer a Retry action (retryable failure with params to re-dispatch). */
      retry: boolean;
    }
  | {
      kind: "summary";
      jobs: FinishedJob[];
      style: NoticeStyle;
      title: string;
      /** e.g. "2 completed · 1 failed". */
      message: string;
    };

/** True when a failed job can be re-dispatched: it was retryable and we kept
 * its params. Success jobs are never retryable. */
export function canRetry(job: FinishedJob): boolean {
  return job.status === "fail" && job.retryable === true && job.params !== undefined;
}

export function summarizeNotices(jobs: FinishedJob[]): Notice {
  if (jobs.length === 0) return { kind: "none" };

  if (jobs.length === 1) {
    const job = jobs[0];
    if (job.status === "done") {
      return {
        kind: "single",
        job,
        style: "success",
        title: job.result?.title ?? job.title,
        message: job.result?.message ?? "Done",
        retry: false,
      };
    }
    return {
      kind: "single",
      job,
      style: "failure",
      title: job.title || "Task failed",
      message: job.error ?? "Failed",
      retry: canRetry(job),
    };
  }

  const done = jobs.filter((j) => j.status === "done").length;
  const failed = jobs.length - done;
  const parts: string[] = [];
  if (done > 0) parts.push(`${done} completed`);
  if (failed > 0) parts.push(`${failed} failed`);
  return {
    kind: "summary",
    jobs,
    style: failed > 0 ? "failure" : "success",
    title: "Background tasks finished",
    message: parts.join(" · "),
  };
}
