import { useEffect } from "react";
import { Toast, showToast } from "@raycast/api";
import { QUEUE_DRAIN_LOCK, readLock } from "../lib/worker/lock";
import { readDrainStatus } from "../lib/worker/queue-buffer";

// Live-progress toast for the keep-open Queue view (WORKER-PLAN-v2 §5a). While a
// detached drainer is running, show an animated "Queueing… N tracks" toast and
// mutate it IMPERATIVELY (never through React state the List depends on, so the
// perf-sensitive queue list never re-renders). The drain LOCK is the
// authoritative running/idle signal (heartbeated every 5s); the status file just
// supplies the running count. When the drain ends we hide our toast and let the
// completion notice (>threshold adds) take over.

const POLL_MS = 1500;

export function useQueueDrainProgress(): void {
  useEffect(() => {
    let cancelled = false;
    let toast: Toast | undefined;
    let creating = false;

    const tick = async () => {
      if (cancelled || creating) return;
      const active = readLock(QUEUE_DRAIN_LOCK) !== null;
      if (active) {
        const queued = readDrainStatus()?.queued ?? 0;
        const message = queued > 0 ? `${queued} track${queued === 1 ? "" : "s"} added` : "Working…";
        if (!toast) {
          creating = true;
          const t = await showToast({ style: Toast.Style.Animated, title: "Queueing…", message });
          creating = false;
          if (cancelled) {
            await t.hide();
            return;
          }
          toast = t;
        } else {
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
