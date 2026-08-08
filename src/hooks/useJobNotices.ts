import { useEffect, useRef } from "react";
import { useNavigation } from "@raycast/api";
import { drainJobNotices } from "../lib/worker/notices";
import { watchJobsDir } from "../lib/worker/jobs";
import { useQueueDrainProgress } from "../queue/useQueueDrainProgress";
import { useJobProgress } from "./useJobProgress";

// Mount this once at the top of every user-facing view command so background
// worker UI surfaces wherever the user happens to be (WORKER-PLAN-v2 §5):
//   - completion notices (§5b): on-mount flush + fs.watch(jobsDir) + slow poll;
//   - live queue-drain progress (§5a): the "Queueing…" toast follows the user
//     across views (you Play Next from search/playlists/etc., not the queue view);
//   - live one-shot-job progress (§5a generalized): the "Exporting to X…" toast
//     for export/replace/delete jobs, driven by the `.run` file's progress.
// Decoupled from ShortcutUpdateGate on purpose: this is universal, whereas that
// gate is opt-in per command.

const SAFETY_POLL_MS = 25_000;
const WATCH_DEBOUNCE_MS = 300; // fs.watch fires several times per atomic write

export function useJobNotices(): void {
  // Live "Queueing… N tracks" toast while a detached drainer runs (any view).
  useQueueDrainProgress();
  // Live "Exporting to X… N of M" toast while a one-shot job runs (any view).
  useJobProgress();

  const { push } = useNavigation();
  // Keep the latest push in a ref so the effect can stay mount-only (stable).
  const pushRef = useRef(push);
  pushRef.current = push;

  useEffect(() => {
    let cancelled = false;
    let debounce: ReturnType<typeof setTimeout> | undefined;

    const run = () => {
      if (!cancelled) void drainJobNotices(pushRef.current);
    };
    const schedule = () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(run, WATCH_DEBOUNCE_MS);
    };

    run(); // mount flush
    const watcher = watchJobsDir(schedule);
    const poll = setInterval(run, SAFETY_POLL_MS);

    return () => {
      cancelled = true;
      if (debounce) clearTimeout(debounce);
      watcher.close();
      clearInterval(poll);
    };
  }, []);
}
