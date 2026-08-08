import { Action, ActionPanel, Color, Icon, List, Toast, confirmAlert, showToast, useNavigation } from "@raycast/api";
import { FinishedJob, JobType, claimFinished, listFinishedJobs } from "./jobs";
import { canRetry, summarizeNotices } from "./notice-format";
import { dispatchJob } from "./spawn";
import { revealPlaylistInMusic } from "../applescript";

// View-side surfacing of finished worker jobs (WORKER-PLAN-v2 §5). `useJobNotices`
// calls `drainJobNotices` on mount / on a jobs-dir change / on a slow safety
// poll. We atomically claim each terminal record (so exactly one mounted view
// shows it), then surface it: SUCCESS as a non-blocking toast, FAILURE as a
// PERSISTENT alert — a failure carries recovery/retry actions the user must be
// able to act on, and a toast fades before they can (learned the hard way).

/** Re-dispatch a failed job's original work as a fresh job. For a partially-failed
 * batch the `params` are already scoped to the failed items, so this re-runs only
 * those (WORKER-PLAN-v2 §6). */
function retryJob(job: FinishedJob): void {
  dispatchJob({ type: job.type as JobType, title: job.title, params: job.params });
  void showToast({ style: Toast.Style.Animated, title: `Retrying "${job.title}"…` });
}

/** The first preserved recovery shadow (a Replace failure leaves the built copy
 * in Music so no work is lost), or undefined when there's nothing to reveal. */
function firstShadow(job: FinishedJob): string | undefined {
  return job.recovery?.find((r) => r.shadowName)?.shadowName;
}

/** Read + claim all pending terminal records and surface them: successes as a
 * toast, failures as a persistent alert. `push` (from the mounting view's
 * navigation) opens the Review list for multiple failures. */
export async function drainJobNotices(push: (view: React.ReactNode) => void): Promise<void> {
  const finished = listFinishedJobs();
  if (finished.length === 0) return;
  // Claim atomically; drop any another view already took.
  const claimed = finished.filter((j) => claimFinished(j.jobId, j.status));
  if (claimed.length === 0) return;
  const succeeded = claimed.filter((j) => j.status === "done");
  const failed = claimed.filter((j) => j.status === "fail");
  if (succeeded.length > 0) await showSuccessToast(succeeded);
  if (failed.length > 0) await showFailureAlert(failed, push);
}

/** Non-blocking success toast (nothing to act on). */
async function showSuccessToast(jobs: FinishedJob[]): Promise<void> {
  const notice = summarizeNotices(jobs);
  if (notice.kind === "none") return;
  await showToast({ style: Toast.Style.Success, title: notice.title, message: notice.message });
}

/** Persistent alert for failures — it waits for the user instead of fading.
 * One failure gets a detailed alert (Open Recovery / Retry); several get a
 * summary whose "Review" opens the per-job list. */
async function showFailureAlert(jobs: FinishedJob[], push: (view: React.ReactNode) => void): Promise<void> {
  if (jobs.length === 1) {
    const job = jobs[0];
    const shadow = firstShadow(job);
    const retryable = canRetry(job);
    const detail = (job.recovery ?? [])
      .map(
        (r) =>
          `• ${r.playlistName}${r.error ? ` — ${r.error}` : ""}${r.shadowName ? `\n   Recovery copy: "${r.shadowName}"` : ""}`,
      )
      .join("\n\n");
    const message = detail ? `${job.error ?? "The task failed."}\n\n${detail}` : (job.error ?? "The task failed.");
    // A preserved recovery copy IS the finished work — lead with it; otherwise a
    // retry is the way to resolve the failure. Only two buttons are available.
    const primaryTitle = shadow ? "Open Recovery in Music" : retryable ? "Retry" : "OK";
    const actionable = !!shadow || retryable;
    const confirmed = await confirmAlert({
      icon: { source: Icon.ExclamationMark, tintColor: Color.Red },
      title: `${job.title || "Background task"} — failed`,
      message,
      primaryAction: { title: primaryTitle },
      dismissAction: actionable ? { title: "Dismiss" } : undefined,
    });
    if (confirmed) {
      if (shadow) void revealPlaylistInMusic(shadow);
      else if (retryable) retryJob(job);
    }
    return;
  }

  const summary = jobs.map((j) => `• ${j.title || j.type}: ${j.error ?? "failed"}`).join("\n");
  const confirmed = await confirmAlert({
    icon: { source: Icon.ExclamationMark, tintColor: Color.Red },
    title: `${jobs.length} background tasks failed`,
    message: summary,
    primaryAction: { title: "Review" },
    dismissAction: { title: "Dismiss" },
  });
  if (confirmed) push(<JobReviewList jobs={jobs} />);
}

/** A small list, one row per failed job, each with its own action. Reached from
 * the multi-failure alert's "Review". */
function JobReviewList({ jobs }: { jobs: FinishedJob[] }): React.JSX.Element {
  const { pop } = useNavigation();
  const retryable = jobs.filter(canRetry);
  return (
    <List navigationTitle="Background Tasks">
      {jobs.map((job) => {
        const ok = job.status === "done";
        return (
          <List.Item
            key={job.jobId}
            icon={
              ok
                ? { source: Icon.CheckCircle, tintColor: Color.Green }
                : { source: Icon.XMarkCircle, tintColor: Color.Red }
            }
            title={job.title || job.type}
            subtitle={ok ? (job.result?.message ?? "Done") : (job.error ?? "Failed")}
            accessories={[{ text: ok ? "Completed" : job.retryable ? "Failed" : "Failed (permanent)" }]}
            actions={
              <ActionPanel>
                {firstShadow(job) && (
                  <Action
                    title="Open Recovery in Music"
                    icon={Icon.Music}
                    onAction={() => void revealPlaylistInMusic(firstShadow(job) as string)}
                  />
                )}
                {canRetry(job) && (
                  <Action
                    title="Retry"
                    icon={Icon.ArrowClockwise}
                    onAction={() => {
                      retryJob(job);
                      pop();
                    }}
                  />
                )}
                {retryable.length > 0 && (
                  <Action
                    title="Retry All Failed"
                    icon={Icon.ArrowClockwise}
                    onAction={() => {
                      retryable.forEach(retryJob);
                      pop();
                    }}
                  />
                )}
              </ActionPanel>
            }
          />
        );
      })}
    </List>
  );
}
