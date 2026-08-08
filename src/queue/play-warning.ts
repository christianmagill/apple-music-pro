import { Alert, confirmAlert, getPreferenceValues, Icon } from "@raycast/api";
import { getQueue, isDacpAvailable } from "./dacp/client";
import type { Preferences } from "../lib/types";

// Apple Music's Playing Next queue UI caps the visible window at 100 tracks.
// You can queue more — they play in order — but the queue view won't show
// them until earlier tracks finish. This threshold is the user-discovered
// behavior cap; a warning fires when a single queue operation would push
// past it so the user knows what to expect.
const VISIBLE_QUEUE_LIMIT = 100;

// Apple Music's Play action replaces the entire queue when invoked, including
// tracks the user has manually added via Play Next / Play Later AND the
// auto-generated Continue Playing tail. This helper inspects the live
// queue via DACP and surfaces a confirmation alert before destruction.
// Caller proceeds only if we return true.
//
// Scope: warn when EITHER playingNext or continuePlaying is non-empty —
// protect the whole upcoming queue, not just user-curated tracks.
//
// Skipped entirely when DACP isn't available (Home Sharing disabled) since we
// can't observe the queue state. Also skipped if getQueue returns null (the
// network call to Music.app failed) — better to play than block on a flaky
// observation.
export async function confirmPlayWillClearQueue(): Promise<boolean> {
  const { protectQueue } = getPreferenceValues<Preferences>();
  if (!protectQueue) return true;
  if (!isDacpAvailable()) return true;

  const queue = await getQueue();
  if (!queue) return true;

  if (queue.playingNext.length === 0 && queue.continuePlaying.length === 0) return true;

  return await confirmAlert({
    icon: Icon.Warning,
    title: "Warning: Queue Will Be Cleared",
    message:
      "Starting playback will remove all upcoming items from your Apple Music queue.\n\n" +
      'To preserve your music, press Escape to abort and select "Play Next" or "Play Later" instead.',
    primaryAction: { title: "Play Anyway", style: Alert.ActionStyle.Destructive },
    dismissAction: { title: "Abort" },
  });
}

/**
 * Warn before queueing more tracks than Apple Music's visible queue can display.
 * Returns true if the caller should proceed; false if the user cancelled.
 *
 * Skipped when trackCount <= VISIBLE_QUEUE_LIMIT — no surprise, no warning.
 */
export async function confirmLargeQueue(trackCount: number, label: "Play Next" | "Play Later"): Promise<boolean> {
  if (trackCount <= VISIBLE_QUEUE_LIMIT) return true;
  return await confirmAlert({
    icon: Icon.Warning,
    title: `Queueing ${trackCount} tracks`,
    message:
      `Apple Music's queue view only shows the next ${VISIBLE_QUEUE_LIMIT} tracks. ` +
      `The remaining ${trackCount - VISIBLE_QUEUE_LIMIT} will play in order, but won't appear in the queue ` +
      `until earlier tracks finish.\n\n` +
      `Continue queueing all ${trackCount} tracks?`,
    primaryAction: { title: `${label} All` },
    dismissAction: { title: "Cancel" },
  });
}
