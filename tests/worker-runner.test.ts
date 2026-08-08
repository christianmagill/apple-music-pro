import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

// End-to-end harness test for the detached doer (WORKER-PLAN-v2 §11 step 1).
// We can't import src/lib/worker/jobs.ts here (it pulls in @raycast/api), but
// the runner is standalone — so we drive `assets/runner.mjs` exactly as the
// view does (spawn Node with supportPath + jobId), against a temp support dir,
// and assert the on-disk job protocol. This verifies claim → progress →
// heartbeat → terminal-result, the max-runtime cap, and the "already claimed"
// guard, without needing Raycast.

const RUNNER = path.join(__dirname, "..", "assets", "runner.mjs");

let supportDir: string;
let jobsDir: string;

beforeEach(() => {
  supportDir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-test-"));
  jobsDir = path.join(supportDir, "worker-jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(supportDir, { recursive: true, force: true });
});

interface JobInput {
  jobId: string;
  type: string;
  title: string;
  params: unknown;
  maxRuntimeMs?: number;
}

function writePendingJob(input: JobInput): void {
  const job = { ...input, createdAt: Date.now() };
  fs.writeFileSync(path.join(jobsDir, `${input.jobId}.job`), JSON.stringify(job));
}

/** Run the runner to completion (foreground for the test — not detached — so we
 * can await its exit; detachment is proven separately by the survival probe). */
function runRunner(jobId: string, debug = "0"): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNNER, supportDir, jobId, debug], { stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? -1));
  });
}

function readJson<T>(p: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as T;
  } catch {
    return null;
  }
}

describe("detached runner", () => {
  it("claims, runs, and writes a .done terminal result", async () => {
    const jobId = "job-success";
    writePendingJob({ jobId, type: "selftest", title: "Self-test", params: { ticks: 3, delayMs: 10 } });

    const code = await runRunner(jobId);
    expect(code).toBe(0);

    // .job consumed, no lingering .run
    expect(fs.existsSync(path.join(jobsDir, `${jobId}.job`))).toBe(false);
    expect(fs.existsSync(path.join(jobsDir, `${jobId}.run`))).toBe(false);

    const done = readJson<{ status: string; result: { message: string }; type: string }>(
      path.join(jobsDir, `${jobId}.done`),
    );
    expect(done?.status).toBe("done");
    expect(done?.type).toBe("selftest");
    expect(done?.result.message).toContain("3 ticks");
  });

  it("writes a .fail with retryable=false for an unknown job type", async () => {
    const jobId = "job-unknown";
    writePendingJob({ jobId, type: "nonsense", title: "Bad", params: {} });

    await runRunner(jobId);

    const fail = readJson<{ status: string; retryable: boolean; error: string }>(path.join(jobsDir, `${jobId}.fail`));
    expect(fail?.status).toBe("fail");
    expect(fail?.retryable).toBe(false);
    expect(fail?.error).toContain("nonsense");
  });

  it("fails an export with no songs as permanent, without touching Music or the lock", async () => {
    const jobId = "job-export-empty";
    writePendingJob({ jobId, type: "export", title: "Export", params: { songIds: [], name: "Nope" } });

    await runRunner(jobId);

    const fail = readJson<{ status: string; retryable: boolean; error: string }>(path.join(jobsDir, `${jobId}.fail`));
    expect(fail?.status).toBe("fail");
    expect(fail?.retryable).toBe(false);
    expect(fail?.error).toContain("No songs");
    // The empty-guard runs before acquiring the rebuild lock, so none is left behind.
    expect(fs.existsSync(path.join(supportDir, "library.db.lock"))).toBe(false);
  });

  it("preserves original params in a .fail record so a retry can re-dispatch", async () => {
    const jobId = "job-fail-params";
    // 5 ticks capped at 40ms → the task fails via the runtime cap, carrying params.
    writePendingJob({
      jobId,
      type: "selftest",
      title: "Retryable",
      params: { ticks: 5, delayMs: 50 },
      maxRuntimeMs: 40,
    });

    await runRunner(jobId);

    const fail = readJson<{ status: string; retryable: boolean; params: { ticks: number; delayMs: number } }>(
      path.join(jobsDir, `${jobId}.fail`),
    );
    expect(fail?.status).toBe("fail");
    expect(fail?.retryable).toBe(true);
    expect(fail?.params).toEqual({ ticks: 5, delayMs: 50 });
  });

  it("enforces the max-runtime cap (retryable=true)", async () => {
    const jobId = "job-timeout";
    // 100 ticks × 50ms = 5s of work, capped at 150ms.
    writePendingJob({ jobId, type: "selftest", title: "Slow", params: { ticks: 100, delayMs: 50 }, maxRuntimeMs: 150 });

    await runRunner(jobId);

    const fail = readJson<{ status: string; retryable: boolean; error: string }>(path.join(jobsDir, `${jobId}.fail`));
    expect(fail?.status).toBe("fail");
    expect(fail?.retryable).toBe(true);
    expect(fail?.error).toContain("max runtime");
    // The runner cleaned up its in-progress file.
    expect(fs.existsSync(path.join(jobsDir, `${jobId}.run`))).toBe(false);
  });

  it("records progress + a heartbeat in the .run file while working", async () => {
    const jobId = "job-progress";
    // Slow enough that we can observe the .run mid-flight.
    writePendingJob({ jobId, type: "selftest", title: "Watch", params: { ticks: 20, delayMs: 40 } });

    const finished = runRunner(jobId);
    // Poll for the .run file and capture a progress snapshot before it finishes.
    type RunSnapshot = { pid: number; lastBeatAt: number; progress?: { done: number; total: number } };
    let snapshot: RunSnapshot | null = null;
    for (let i = 0; i < 50 && !snapshot; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const run = readJson<RunSnapshot>(path.join(jobsDir, `${jobId}.run`));
      if (run?.progress && run.progress.done > 0) snapshot = run;
    }
    await finished;

    expect(snapshot).not.toBeNull();
    expect(snapshot?.pid).toBeGreaterThan(0);
    expect(snapshot?.lastBeatAt).toBeGreaterThan(0);
    expect(snapshot?.progress?.total).toBe(20);
    expect(fs.existsSync(path.join(jobsDir, `${jobId}.done`))).toBe(true);
  });

  it("does not double-run an already-claimed job", async () => {
    const jobId = "job-claimed";
    writePendingJob({ jobId, type: "selftest", title: "Once", params: { ticks: 1, delayMs: 5 } });
    // Simulate a live claim by a still-running worker: rename to .run ourselves.
    fs.renameSync(path.join(jobsDir, `${jobId}.job`), path.join(jobsDir, `${jobId}.run`));
    fs.writeFileSync(
      path.join(jobsDir, `${jobId}.run`),
      JSON.stringify({
        jobId,
        type: "selftest",
        title: "Once",
        params: { ticks: 1, delayMs: 5 },
        pid: 999999,
        startedAt: Date.now(),
        lastBeatAt: Date.now(),
      }),
    );

    const code = await runRunner(jobId);
    expect(code).toBe(0);
    // No terminal file — the runner found nothing to claim and exited quietly.
    expect(fs.existsSync(path.join(jobsDir, `${jobId}.done`))).toBe(false);
    expect(fs.existsSync(path.join(jobsDir, `${jobId}.fail`))).toBe(false);
  });
});
