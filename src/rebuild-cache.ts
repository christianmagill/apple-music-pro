import { Clipboard, getPreferenceValues, showToast, Toast } from "@raycast/api";
import { getLibraryDbPath, getArtworkDirPath } from "./lib/db";
import { formatRebuildStats } from "./sync/rebuild-stats";
import { acquireRebuildLock, releaseRebuildLock } from "./sync/rebuild-lock";
import { formatPerfDelta, takePerfSnapshot } from "./sync/perf-tracking";
import { logSync } from "./sync/log";
import { applyLoggingAndListenerPrefs } from "./sync/listener";
import { fetchLibrary } from "swift:../swift";
import { syncFailureToast } from "./lib/user-errors";
import type { Preferences } from "./lib/types";

/** Run the manual Rebuild Music Cache pipeline. Shared by both the
 * standalone command and the inline action in Search Music Library's
 * empty-state action panel so both paths get the same rebuild lock,
 * listener-prefs refresh, perf tracking, and formatted success toast
 * with the "Copy Stats" action. Safe to call from any view context —
 * toasts render over whatever view is mounted, so the inline-action
 * caller stays where they are instead of being popped back to the
 * Raycast root the way `launchCommand` would do. */
export async function runManualRebuild(): Promise<void> {
  // Apply logging gate + refresh prefs file so the Swift child reads
  // the current debugMode (and other prefs) at its own startup.
  applyLoggingAndListenerPrefs();
  const prefs = getPreferenceValues<Preferences>();

  await showToast({ style: Toast.Style.Animated, title: "Rebuilding music cache..." });
  let acquiredLock = false;
  try {
    // Atomic acquire — a parallel rebuild (background sync, Rebuild Artwork,
    // or a same-pid dev-mode ghost) returns held-info instead of racing past
    // a check-then-acquire window.
    const lockInfo = await acquireRebuildLock();
    if (lockInfo) {
      const ageS = Math.round(lockInfo.ageMs / 1000);
      const beatS = Math.round(lockInfo.beatAgeMs / 1000);
      await showToast({
        style: Toast.Style.Failure,
        title: "Another rebuild is in progress",
        message: `Started ${ageS}s ago, last beat ${beatS}s ago. Wait a moment — it should auto-clear.`,
      });
      return;
    }
    acquiredLock = true;
    const skipAllArtwork = !prefs.displayAlbumArtwork;
    const before = takePerfSnapshot();
    // Swift fetchLibrary: catalog walk + SQLite write. Reads album-favorited
    // status live from Music via AppleScript inline — see docs/FAVORITE-ALBUMS.md.
    const phase1Start = Date.now();
    const result = await fetchLibrary(
      getLibraryDbPath(),
      getArtworkDirPath(),
      true, // skipExisting — Rebuild Artwork is the dedicated command for full re-extraction
      skipAllArtwork,
    );
    const fetchLibraryMs = Date.now() - phase1Start;
    const stats = formatRebuildStats({ swiftResult: result, fetchLibraryMs });
    // Attach a copy action so the user can grab the stats — this also makes
    // the toast persist (Raycast auto-dismisses success toasts without
    // actions after a few seconds).
    await showToast({
      style: Toast.Style.Success,
      title: stats.toastTitle,
      message: stats.toastMessage,
      primaryAction: {
        title: "Copy Stats",
        shortcut: { modifiers: ["cmd", "shift"], key: "c" },
        onAction: () => Clipboard.copy(stats.toastClipboard),
      },
    });
    logSync(`[rebuild] manual rebuild completed — ${stats.debugLine} — ${formatPerfDelta(before, takePerfSnapshot())}`);
  } catch (e) {
    await showToast(syncFailureToast(e, "Rebuild Failed"));
  } finally {
    if (acquiredLock) await releaseRebuildLock();
  }
}

export default async function RebuildCache() {
  await runManualRebuild();
}
