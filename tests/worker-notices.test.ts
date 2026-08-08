import { describe, it, expect } from "vitest";
import { canRetry, summarizeNotices } from "../src/lib/worker/notice-format";
import type { FinishedJob } from "../src/lib/worker/jobs";

// notice-format.ts is pure (type-only import of FinishedJob, erased at build), so
// it loads here without @raycast/api. Covers the 0/1/N aggregation + retry rules.

function done(over: Partial<FinishedJob> = {}): FinishedJob {
  return { jobId: "d", type: "selftest", title: "Job", status: "done", finishedAt: 1, ...over };
}
function fail(over: Partial<FinishedJob> = {}): FinishedJob {
  return { jobId: "f", type: "selftest", title: "Job", status: "fail", finishedAt: 1, error: "boom", ...over };
}

describe("summarizeNotices", () => {
  it("returns none for an empty batch", () => {
    expect(summarizeNotices([])).toEqual({ kind: "none" });
  });

  it("shows a single success with the result title/message", () => {
    const n = summarizeNotices([done({ result: { title: "Exported", message: "512 tracks" } })]);
    expect(n).toMatchObject({
      kind: "single",
      style: "success",
      title: "Exported",
      message: "512 tracks",
      retry: false,
    });
  });

  it("falls back to job title and 'Done' when a success has no result payload", () => {
    const n = summarizeNotices([done({ title: "Sync" })]);
    expect(n).toMatchObject({ kind: "single", style: "success", title: "Sync", message: "Done" });
  });

  it("offers retry for a retryable failure that kept its params", () => {
    const n = summarizeNotices([fail({ retryable: true, params: { ticks: 3 } })]);
    expect(n).toMatchObject({ kind: "single", style: "failure", message: "boom", retry: true });
  });

  it("does not offer retry when params were not preserved", () => {
    const n = summarizeNotices([fail({ retryable: true })]); // no params
    expect(n).toMatchObject({ kind: "single", retry: false });
  });

  it("does not offer retry for a permanent failure", () => {
    const n = summarizeNotices([fail({ retryable: false, params: { ticks: 3 } })]);
    expect(n).toMatchObject({ kind: "single", retry: false });
  });

  it("summarizes a mixed batch as a failure-styled count", () => {
    const n = summarizeNotices([done(), done(), fail({ retryable: true, params: {} })]);
    expect(n).toMatchObject({ kind: "summary", style: "failure", message: "2 completed · 1 failed" });
  });

  it("summarizes an all-success batch as a success-styled count", () => {
    const n = summarizeNotices([done(), done()]);
    expect(n).toMatchObject({ kind: "summary", style: "success", message: "2 completed" });
  });
});

describe("canRetry", () => {
  it("is true only for retryable failures with params", () => {
    expect(canRetry(fail({ retryable: true, params: {} }))).toBe(true);
    expect(canRetry(fail({ retryable: true }))).toBe(false);
    expect(canRetry(fail({ retryable: false, params: {} }))).toBe(false);
    expect(canRetry(done({ retryable: true, params: {} }))).toBe(false);
  });
});
