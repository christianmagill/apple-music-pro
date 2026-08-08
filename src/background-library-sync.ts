import { Clipboard, environment, getPreferenceValues, showToast, Toast } from "@raycast/api";
import { cacheExists, getLibraryDbPath, getArtworkDirPath } from "./lib/db";
import { formatRebuildStats } from "./sync/rebuild-stats";
import { formatPerfDelta, takePerfSnapshot } from "./sync/perf-tracking";
import { isSchemaCurrent, isReconcilerDue } from "./sync/check";
import {
  acquireRebuildLock,
  readRebuildLock,
  refreshOwnedLockAfterSwift,
  releaseRebuildLock,
} from "./sync/rebuild-lock";
import { logSync } from "./sync/log";
import { isMusicRunning } from "./lib/applescript";
import { syncFailureToast } from "./lib/user-errors";
import { countQueueEntries } from "./lib/worker/queue-buffer";
import { QUEUE_DRAIN_LOCK, readLock } from "./lib/worker/lock";
import { spawnQueueDrainer } from "./lib/worker/spawn";
import {
  applyLoggingAndListenerPrefs,
  EXPECTED_LISTENER_VERSION,
  isListenerHealthy,
  killStaleListener,
  readListenerBeacon,
  recordSyncTick,
  spawnListener,
} from "./sync/listener";
import { fetchLibrary } from "swift:../swift";
import type { Preferences } from "./lib/types";

export default async function SyncLibrary() {
  const isBackground = environment.launchType === "background";

  // Record "tick ran" early — view commands check this to detect when
  // Background Refresh has been disabled. Done before any early-return
  // guards so even a no-op tick (cache missing, music closed, etc.) still
  // counts as proof-of-life.
  recordSyncTick();

  // Supervisor backstop for the streaming queue drainer (WORKER-PLAN-v2 §7, §9):
  // if adds are stranded in the buffer and no live drainer holds the lock (it
  // crashed, or an append raced a drainer's exit), spawn a fresh one. Cheap +
  // independent of the cache, so it runs before the first-build guard.
  if (countQueueEntries() > 0 && !readLock(QUEUE_DRAIN_LOCK)) {
    logSync(`[sync] queue buffer non-empty with no live drainer — spawning one`);
    spawnQueueDrainer();
  }

  if (!cacheExists()) {
    // User hasn't done first build yet — skip
    return;
  }

  // Schema check runs before any throttle/manual gate: if the cached DB was
  // built by an older binary, new code may query columns that don't exist yet,
  // so we must rebuild regardless of user preferences or last-sync time.
  const schemaOutdated = !(await isSchemaCurrent());

  const { displayAlbumArtwork } = getPreferenceValues<Preferences>();

  // Apply logging gate + refresh the listener's prefs file. The listener
  // reads this at child-spawn time so notification-driven rebuilds pick
  // up the same artwork prefs that TS-driven rebuilds use, and at each
  // heartbeat to refresh its own logging gate.
  applyLoggingAndListenerPrefs();

  // Skip background ticks when Music.app isn't running. No point listening
  // for notifications nothing's going to post, and the listener self-exits
  // on Music.app missing anyway.
  if (!schemaOutdated && isBackground && !isMusicRunning()) {
    logSync(`[sync] Skipping — Music.app is not running`);
    return;
  }

  // Listener health check + fire-and-forget spawn. The listener is the
  // production change detector — it owns the long-lived subscription to
  // AMPLibraryAgent.libraryChanged AND spawns fetchLibrary child processes
  // per notification. Each tick verifies the beacon shows a fresh
  // heartbeat; if not, we spawn a fresh subprocess (the new one evicts
  // any stale predecessor cooperatively via the session beacon).
  const beacon = readListenerBeacon();
  if (!isListenerHealthy(beacon)) {
    if (beacon) {
      if (beacon.listenerVersion !== EXPECTED_LISTENER_VERSION) {
        logSync(
          `[sync] listener version mismatch (running=${beacon.listenerVersion}, expected=${EXPECTED_LISTENER_VERSION}); killing pid=${beacon.pid} and respawning`,
        );
        killStaleListener(beacon);
      } else {
        logSync(
          `[sync] listener beacon stale (beatAge=${Date.now() - beacon.lastBeatAtMs}ms, pid=${beacon.pid}); respawning`,
        );
      }
    } else {
      logSync(`[sync] no listener beacon; spawning`);
    }
    spawnListener();
    // Don't try to rebuild on this tick — the fresh listener hasn't had
    // a chance to subscribe and observe. Next tick will pick up any
    // notifications that arrive in the meantime.
    return;
  }

  // Listener owns rebuilds. The tick is responsible only for health-checks
  // (above), the listener-prefs file (above), the schema-mismatch
  // force-rebuild fallback, and the WEEKLY RECONCILER: the incremental
  // deltas carry the steady state, and a periodic full sync bounds the
  // drift the gate's known blind spots can accumulate (column-staleness
  // windows, fingerprint-invisible edge cases). lastUpdated is stamped
  // only by FULL syncs — deltas leave it alone — so it is exactly the
  // reconciler clock.
  const reconcilerDue = await isReconcilerDue();
  if (!schemaOutdated && !reconcilerDue) {
    logSync(`[sync] listener owns rebuilds; tick complete`);
    return;
  }
  logSync(
    schemaOutdated
      ? `[sync] schema mismatch; tick forcing rebuild`
      : `[sync] weekly reconciler due; tick forcing full sync`,
  );

  // Cross-invocation rebuild lock — fall through to the schema-mismatch
  // rebuild only if no other rebuilder is already running.
  const lockInfo = await readRebuildLock();
  if (lockInfo) {
    logSync(
      `[sync] Skipping — another rebuild is in progress (started ${lockInfo.ageMs}ms ago, last beat ${lockInfo.beatAgeMs}ms ago, holder pid=${lockInfo.pid})`,
    );
    return;
  }

  let acquiredLock = false;
  try {
    // Atomic acquire — if a parallel rebuild (e.g., a manual command or a
    // dev-mode ghost) raced past our pre-check above, this returns its
    // info and we bail cleanly instead of running a second rebuild in
    // parallel.
    const raceLockInfo = await acquireRebuildLock();
    if (raceLockInfo) {
      logSync(
        `[sync] Skipping — lost lock race (holder pid=${raceLockInfo.pid}, ageMs=${raceLockInfo.ageMs}, beatAgeMs=${raceLockInfo.beatAgeMs})`,
      );
      return;
    }
    acquiredLock = true;
    const tag = isBackground ? "background" : "foreground";
    logSync(`[sync] ${tag} rebuild starting (pid=${process.pid}, schemaOutdated=${schemaOutdated})`);
    if (!isBackground) {
      await showToast({ style: Toast.Style.Animated, title: "Library changed, rebuilding cache..." });
    }

    const skipAllArtwork = !displayAlbumArtwork;

    logSync(`[sync] calling fetchLibrary (skipAllArtwork=${skipAllArtwork})`);
    const before = takePerfSnapshot();
    const fetchStart = Date.now();
    const result = await fetchLibrary(getLibraryDbPath(), getArtworkDirPath(), true, skipAllArtwork);
    const fetchLibraryMs = Date.now() - fetchStart;
    const perfDelta = formatPerfDelta(before, takePerfSnapshot());

    // Refresh the lock with our pid + restart JS heartbeat. Swift's
    // heartbeat stopped when fetchLibrary returned, so without this
    // the lock would go stale before our finally and another
    // background tick could race in. Uses the non-atomic refresh path
    // since we already own the lock — `acquireRebuildLock` here would
    // see Swift's still-recent lastBeatAt and refuse to re-acquire.
    await refreshOwnedLockAfterSwift();

    const stats = formatRebuildStats({ swiftResult: result, fetchLibraryMs });
    if (!isBackground) {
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
    }

    logSync(`[sync] ${tag} rebuild completed — ${stats.debugLine} — ${perfDelta}`);
  } catch (e) {
    if (!isBackground) {
      await showToast(syncFailureToast(e, "Sync Failed"));
    } else {
      logSync(`[sync] background sync failed: ${e instanceof Error ? e.stack || e.message : String(e)}`);
    }
  } finally {
    if (acquiredLock) {
      await releaseRebuildLock();
    }
  }
}
