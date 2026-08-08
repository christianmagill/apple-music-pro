import { getPreferenceValues, showToast, Toast } from "@raycast/api";
import { getLibraryDbPath, getArtworkDirPath } from "./lib/db";
import { clearArtistArtworkFiles } from "./lib/artwork";
import { acquireRebuildLock, releaseRebuildLock } from "./sync/rebuild-lock";
import { formatPerfDelta, takePerfSnapshot } from "./sync/perf-tracking";
import { applyLoggingAndListenerPrefs } from "./sync/listener";
import { syncFailureToast } from "./lib/user-errors";
import { fetchLibrary } from "swift:../swift";
import type { Preferences } from "./lib/types";

export default async function RebuildArtwork() {
  const { displayAlbumArtwork, debugMode } = getPreferenceValues<Preferences>();

  // Apply logging gate + refresh prefs file so the Swift child reads
  // the current debugMode at its own startup.
  applyLoggingAndListenerPrefs();

  // Nothing to re-extract when artwork is disabled — point at the setting
  // they need to change.
  if (!displayAlbumArtwork) {
    await showToast({
      style: Toast.Style.Failure,
      title: "Artwork is disabled",
      message: "Enable Display Artwork in preferences first, then run this command.",
    });
    return;
  }

  // Holding the rebuild lock prevents Background Library Sync from starting a parallel
  // fetchLibrary while this multi-minute pass is running. Atomic acquire —
  // a parallel rebuild (or same-pid dev-mode ghost) returns held-info
  // instead of racing past a check-then-acquire window.
  let acquiredLock = false;
  try {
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

    await showToast({
      style: Toast.Style.Animated,
      title: "Rebuilding artwork…",
      message: "Background music cache syncs are paused until this completes.",
    });
    // Drop cached artist artwork files so missing or stale ones get refetched
    // from Discogs on next view. (Album artwork is rewritten by fetchLibrary
    // itself when skipExisting=false.)
    clearArtistArtworkFiles();

    const before = takePerfSnapshot();
    const result = await fetchLibrary(
      getLibraryDbPath(),
      getArtworkDirPath(),
      false, // skipExisting=false — re-extract every album's artwork
      false, // skipAllArtwork=false — bypass the disabled-artwork check just for this run
    );
    const after = takePerfSnapshot();
    const elapsed = after.timestamp - before.timestamp;
    if (debugMode) console.log(`[RebuildArtwork] completed — ${result} — ${formatPerfDelta(before, after)}`);
    // Watermark write is now Swift-side (inside fetchLibrary).
    await showToast({
      style: Toast.Style.Success,
      title: "Artwork rebuilt",
      message: `${Math.round(elapsed / 1000)}s elapsed`,
    });
  } catch (e) {
    await showToast(syncFailureToast(e, "Artwork Rebuild Failed"));
  } finally {
    if (acquiredLock) await releaseRebuildLock();
  }
}
