import { useEffect } from "react";
import { Toast, showToast } from "@raycast/api";
import { listRunningJobs } from "../lib/worker/jobs";

// Live-progress toast for one-shot worker jobs (export / replace / delete) —
// the queue drainer's §5a pattern generalized. While a live `.run` job exists
// (fresh heartbeat), show an animated toast titled by the job ("Exporting to
// \"Road Trip\"…") with its progress as the message, and mutate the toast
// IMPERATIVELY so no list the view renders ever re-renders for it. When the
// job reaches a terminal state its `.run` file vanishes, the toast hides, and
// the completion notice (useJobNotices' drain) takes over the toast slot.
//
// Progress granularity is whatever the task reports — the export fill updates
// per osascript batch, so big exports step coarsely; the animated style +
// heartbeat filtering still make "working vs. dead" unambiguous in between.

const POLL_MS = 1500;

export function useJobProgress(): void {
  useEffect(() => {
    let cancelled = false;
    let toast: Toast | undefined;
    let creating = false;

    const tick = async () => {
      if (cancelled || creating) return;
      // Realistically one job runs at a time; if several do, surface the oldest
      // (the completion notices cover the rest as they land).
      const job = listRunningJobs()[0];
      if (job) {
        const p = job.progress;
        // The note carries per-phase detail when a task reports it (e.g.
        // replace: '"big export" — building shadow (76,780 tracks)') — without
        // it a multi-minute single-playlist phase reads as a frozen "0 of 1".
        const counts = p ? `${p.done.toLocaleString()} of ${p.total.toLocaleString()}` : "";
        const message = p?.note ? (counts ? `${counts} — ${p.note}` : p.note) : counts || "Working…";
        const title = `${job.title}…`;
        if (!toast) {
          creating = true;
          const t = await showToast({ style: Toast.Style.Animated, title, message });
          creating = false;
          if (cancelled) {
            await t.hide();
            return;
          }
          toast = t;
        } else {
          toast.title = title;
          toast.message = message;
        }
      } else if (toast) {
        await toast.hide();
        toast = undefined;
      }
    };

    void tick();
    const interval = setInterval(() => void tick(), POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
      if (toast) void toast.hide();
    };
  }, []);
}
