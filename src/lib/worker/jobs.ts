import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { Heartbeat, isHolderDead, readJsonFile, workerSubdir, writeJsonAtomic } from "./heartbeat";
import { logWorker } from "./log";

// Durable job store for one-shot worker tasks (export, replace, delete). A job
// is a JSON file in `<supportPath>/worker-jobs/`; its status is encoded in the
// filename extension so a claim is a single atomic rename:
//
//   <jobId>.job   — pending (written by the view/enqueuer)
//   <jobId>.run   — in-progress (a worker claimed it; carries pid + heartbeat)
//   <jobId>.done  — completed  (carries the result payload)
//   <jobId>.fail  — failed     (carries the error + retry classification)
//
// The detached doer (`assets/runner.mjs`) writes `.run`/`.done`/`.fail`; this
// module is the canonical spec it mirrors, and the read side the view/notice
// layer uses. Terminal files persist until the notice layer acknowledges them
// (WORKER-PLAN-v2 §5). A worker that dies mid-run leaves a stale `.run` file,
// which `sweepStaleJobs` reclaims by renaming it back to `.job`.
//
// NOTE: keep this in sync with the write-side port in `assets/runner.mjs`.

// "queue" tags the queue drainer's synthetic completion record (the drainer isn't
// a claimed job — it drains the streaming buffer — but it writes a `.done`/`.fail`
// so the notice layer surfaces "N tracks queued").
export type JobType = "selftest" | "export" | "replace" | "delete" | "queue";

export interface JobProgress {
  done: number;
  total: number;
  note?: string;
}

/** A terminal-state record (`.done` or `.fail`), read by the notice layer. */
export interface FinishedJob {
  jobId: string;
  type: JobType;
  title: string;
  status: "done" | "fail";
  finishedAt: number;
  /** Success payload (status === "done"). */
  result?: { title?: string; message?: string };
  /** Failure detail (status === "fail"). */
  error?: string;
  /** Whether a re-dispatch could succeed; false = deterministic failure. */
  retryable?: boolean;
  /** Original job params, carried on failures so a Retry can re-dispatch the
   * same work (WORKER-PLAN-v2 §6). Only written for `.fail` records. For a
   * partially-failed batch (e.g. Replace) these are SCOPED to the failed items,
   * so a Retry re-runs only those. */
  params?: unknown;
  /** Per-item recovery detail for a partial/total failure — e.g. Replace's
   * preserved shadow playlists. The notice surfaces these (Open Recovery). */
  recovery?: { playlistName: string; shadowName?: string; error?: string }[];
}

export interface JobDescriptor extends Partial<Heartbeat> {
  jobId: string;
  type: JobType;
  /** Human label for the worker's toast, e.g. `Exporting to "Road Trip"`. */
  title: string;
  /** Type-specific payload; the task handler casts it. Kept in the file (not
   * launchContext) because id lists reach tens of thousands of entries. */
  params: unknown;
  createdAt: number;
  progress?: JobProgress;
  /** Optional per-job hard runtime cap (ms) the doer enforces as a backstop
   * against a hung task; omitted → the doer's default (30 min). A large export
   * sets a generous, size-based value so a legitimately long fill isn't capped. */
  maxRuntimeMs?: number;
}

function jobsDir(): string {
  return workerSubdir("worker-jobs");
}
function pendingPath(jobId: string): string {
  return path.join(jobsDir(), `${jobId}.job`);
}
function runningPath(jobId: string): string {
  return path.join(jobsDir(), `${jobId}.run`);
}
function donePath(jobId: string): string {
  return path.join(jobsDir(), `${jobId}.done`);
}
function failPath(jobId: string): string {
  return path.join(jobsDir(), `${jobId}.fail`);
}

/** Write a pending job descriptor and return its id. The caller (`spawn.ts`)
 * then spawns a detached runner (best-effort) to execute it. */
export function enqueueJob(input: { type: JobType; title: string; params: unknown; maxRuntimeMs?: number }): string {
  const jobId = randomUUID();
  const job: JobDescriptor = {
    jobId,
    type: input.type,
    title: input.title,
    params: input.params,
    createdAt: Date.now(),
    maxRuntimeMs: input.maxRuntimeMs,
  };
  writeJsonAtomic(pendingPath(jobId), job);
  logWorker(`enqueued ${input.type} job ${jobId} ("${input.title}")`);
  return jobId;
}

/** List the ids of all pending (unclaimed) jobs. The supervisor re-spawns a
 * runner for each, so a job stranded by a failed spawn still gets picked up. */
export function listPendingJobIds(): string[] {
  try {
    return fs
      .readdirSync(jobsDir())
      .filter((n) => n.endsWith(".job"))
      .map((n) => n.slice(0, -".job".length));
  } catch {
    return [];
  }
}

/** Atomically claim a pending job by renaming `.job` → `.run`. Returns the
 * descriptor (stamped with this worker's pid + heartbeat) on success, or null
 * if another worker already claimed it or it no longer exists. The rename is
 * the exclusivity primitive: exactly one caller wins. */
export function claimJob(jobId: string): JobDescriptor | null {
  const to = runningPath(jobId);
  try {
    fs.renameSync(pendingPath(jobId), to);
  } catch {
    return null; // already claimed, or gone
  }
  const job = readJsonFile<JobDescriptor>(to);
  if (!job) return null;
  const now = Date.now();
  const claimed: JobDescriptor = { ...job, pid: process.pid, startedAt: now, lastBeatAt: now };
  writeJsonAtomic(to, claimed);
  logWorker(`claimed job ${jobId} (pid=${process.pid})`);
  return claimed;
}

/** Persist progress and refresh the heartbeat. No-op if we no longer own the
 * `.run` file (reclaimed, completed, or claimed by someone else). */
export function updateJobProgress(jobId: string, progress: JobProgress): void {
  const p = runningPath(jobId);
  const job = readJsonFile<JobDescriptor>(p);
  if (!job || job.pid !== process.pid) return;
  writeJsonAtomic(p, { ...job, progress, lastBeatAt: Date.now() });
}

/** Refresh only the heartbeat (called on a timer so a long chunk between
 * progress updates doesn't look dead). No-op if we no longer own the job. */
export function renewJobHeartbeat(jobId: string): void {
  const p = runningPath(jobId);
  const job = readJsonFile<JobDescriptor>(p);
  if (!job || job.pid !== process.pid) return;
  writeJsonAtomic(p, { ...job, lastBeatAt: Date.now() });
}

/** Record a successful completion. Writes the `.done` terminal file (read back
 * by the notice layer), then drops the `.run` file. Terminal FIRST so a crash
 * in the gap leaves a reclaimable `.run` rather than a lost result — matches
 * `runner.mjs`'s `finish()`. Mainly the doer's job; kept here as the canonical
 * spec + for a TS-context completion (e.g. supervisor). */
export function completeJob(jobId: string, result?: FinishedJob["result"]): void {
  const job = readJsonFile<JobDescriptor>(runningPath(jobId));
  writeTerminal(donePath(jobId), {
    jobId,
    type: job?.type ?? "selftest",
    title: job?.title ?? "",
    status: "done",
    finishedAt: Date.now(),
    result: result ?? {},
  });
  removeRunFile(jobId);
  logWorker(`completed job ${jobId}`);
}

export function failJob(jobId: string, error: string, retryable = true): void {
  const job = readJsonFile<JobDescriptor>(runningPath(jobId));
  writeTerminal(failPath(jobId), {
    jobId,
    type: job?.type ?? "selftest",
    title: job?.title ?? "",
    status: "fail",
    finishedAt: Date.now(),
    error,
    retryable,
    params: job?.params,
  });
  removeRunFile(jobId);
  logWorker(`failed job ${jobId}: ${error}`);
}

function writeTerminal(filePath: string, record: FinishedJob): void {
  writeJsonAtomic(filePath, record);
}

/** List every terminal-state record (completed + failed) awaiting acknowledgement
 * by the notice layer, oldest first. */
export function listFinishedJobs(): FinishedJob[] {
  const dir = jobsDir();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const finished: FinishedJob[] = [];
  for (const name of entries) {
    if (!name.endsWith(".done") && !name.endsWith(".fail")) continue;
    const rec = readJsonFile<FinishedJob>(path.join(dir, name));
    if (rec) finished.push(rec);
  }
  return finished.sort((a, b) => a.finishedAt - b.finishedAt);
}

/** A live in-progress job snapshot — powers the §5a-style progress toast for
 * one-shot jobs (useJobProgress), the way drain-status.json powers the queue
 * drainer's. */
export interface RunningJob {
  jobId: string;
  type: JobType;
  title: string;
  startedAt: number;
  progress?: JobProgress;
}

/** List `.run` jobs whose worker is demonstrably alive (fresh heartbeat),
 * oldest first. A stale `.run` (dead worker awaiting the supervisor sweep) is
 * excluded so the progress toast can't show a zombie as running. */
export function listRunningJobs(): RunningJob[] {
  const dir = jobsDir();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const running: RunningJob[] = [];
  for (const name of entries) {
    if (!name.endsWith(".run")) continue;
    const job = readJsonFile<JobDescriptor>(path.join(dir, name));
    if (!job || job.pid == null || job.startedAt == null || job.lastBeatAt == null) continue;
    if (isHolderDead({ pid: job.pid, startedAt: job.startedAt, lastBeatAt: job.lastBeatAt })) continue;
    running.push({
      jobId: job.jobId,
      type: job.type,
      title: job.title,
      startedAt: job.startedAt,
      progress: job.progress,
    });
  }
  return running.sort((a, b) => a.startedAt - b.startedAt);
}

/** Delete a terminal record once its outcome has been surfaced to the user, so
 * it never re-nags (WORKER-PLAN-v2 §5c). */
export function acknowledgeFinished(jobId: string): void {
  for (const p of [donePath(jobId), failPath(jobId)]) {
    try {
      fs.unlinkSync(p);
    } catch {
      // Not this status, or already acknowledged — nothing to do.
    }
  }
}

/** Atomically claim a terminal record for surfacing, so exactly one view shows
 * it even if several are mounted (WORKER-PLAN-v2 §5c). The rename is the
 * exclusivity primitive: the winner gets `true` and owns the notice (the caller
 * already holds the record from `listFinishedJobs`); a loser gets `false`. The
 * claimed file is removed — a surfaced notice never re-nags. */
export function claimFinished(jobId: string, status: "done" | "fail"): boolean {
  const src = status === "done" ? donePath(jobId) : failPath(jobId);
  const claiming = `${src}.claiming`;
  try {
    fs.renameSync(src, claiming);
  } catch {
    return false; // another view claimed it, or it's gone
  }
  try {
    fs.unlinkSync(claiming);
  } catch {
    // Already swept — we still won the claim.
  }
  return true;
}

/** Watch the jobs dir for changes so a mounted view can surface a completion
 * the moment its terminal file lands (WORKER-PLAN-v2 §5b), without a tight poll.
 * Returns a closer; callers debounce `onEvent` (fs.watch can fire several times
 * per atomic tmp+rename write) and keep a slow safety poll as the backstop. */
export function watchJobsDir(onEvent: () => void): { close: () => void } {
  try {
    // jobsDir() creates the dir if absent, so fs.watch always has a target.
    const watcher = fs.watch(jobsDir(), () => onEvent());
    return { close: () => watcher.close() };
  } catch {
    return { close: () => {} };
  }
}

function removeRunFile(jobId: string): void {
  try {
    fs.unlinkSync(runningPath(jobId));
  } catch {
    // Already gone (reclaimed or never claimed) — nothing to do.
  }
}

/** Reclaim jobs whose worker died mid-run: any `.run` file whose holder is
 * dead (process gone or heartbeat stale) is renamed back to `.job` so a fresh
 * worker can re-claim it. Returns the requeued jobIds so the caller can
 * relaunch a worker for each. */
export function sweepStaleJobs(): string[] {
  const dir = jobsDir();
  const requeued: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return requeued;
  }
  for (const name of entries) {
    if (!name.endsWith(".run")) continue;
    const jobId = name.slice(0, -".run".length);
    const runPath = path.join(dir, name);
    const job = readJsonFile<JobDescriptor>(runPath);
    // A `.run` file missing its pid/heartbeat stamp means the worker died in
    // the instant between the claim rename and the stamp write (both sync, so
    // this is a real crash, not a race) — reclaimable. Otherwise check liveness.
    const dead =
      !job ||
      job.pid == null ||
      job.startedAt == null ||
      job.lastBeatAt == null ||
      isHolderDead({ pid: job.pid, startedAt: job.startedAt, lastBeatAt: job.lastBeatAt });
    if (!dead) continue;
    try {
      fs.renameSync(runPath, pendingPath(jobId));
      requeued.push(jobId);
      logWorker(`swept stale job ${jobId} → requeued`);
    } catch {
      // Raced with another sweeper or the worker itself — fine, skip.
    }
  }
  return requeued;
}
