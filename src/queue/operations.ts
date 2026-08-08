import { environment, getPreferenceValues, LocalStorage, showToast, Toast } from "@raycast/api";
import { exec } from "child_process";
import { access } from "fs/promises";
import { join } from "path";
import { promisify } from "util";
import { playAlbumById } from "../lib/applescript";
import { enqueueQueueAdd } from "../lib/worker/spawn";
import { confirmLargeQueue } from "./play-warning";
import type { Preferences, ShuffleMode } from "../lib/types";

// Read at module load — every debug() call previously allocated a fresh
// Preferences object just to read this one bool, which is wasted GC pressure
// during heavy queueing bursts. Same hoist pattern as the row-level fix.
const { debugMode: DEBUG } = getPreferenceValues<Preferences>();

const execAsync = promisify(exec);

const QUEUE_PLAYLIST = "Raycast Queue";

// Version of the bundled .shortcut file under assets/. Bump in lockstep with
// renaming the shortcut in Shortcuts.app and re-exporting the asset.
//
// The version is encoded in the shortcut's name (e.g., "Raycast Apple Music Pro
// (v1)") because macOS Shortcuts.app's "Replace" dialog is unreliable —
// sometimes it adds the new shortcut alongside the old one rather than
// replacing — and AppleScript-driven deletion is silently broken in current
// macOS. Using a unique name per version sidesteps both bugs: every install
// is a clean "Add" with no name collision, and `shortcuts list` becomes the
// single source of truth for what version the user has.
//
// Old versions become harmless orphans the user can delete manually if they
// notice them in Shortcuts.app. We don't track or prompt about them.
// v2: whole-playlist "Add to Playing Next/Later" (one action) instead of the
// O(n²) per-track insert — the drainer fills the scratch playlist and the
// Shortcut adds it as a unit. The v2 `.shortcut` asset must be re-exported to
// match (installed name becomes "Raycast Apple Music Pro (v2)").
export const SHORTCUT_VERSION = 2;
const BASE_SHORTCUT_NAME = "Raycast Apple Music Pro";
export const UNIFIED_SHORTCUT = `${BASE_SHORTCUT_NAME} (v${SHORTCUT_VERSION})`;

// --- Shortcut installation state ---

export type ShortcutInstallationState = "current" | "outdated" | "missing";

// Per-process state cache + in-flight promise dedup. Without dedup, if 90+
// useShortcutInstalled hooks mount simultaneously (e.g., View Queue with
// 90 QueueTrackItems), all 90 race past the cache check before any of them
// populates it — each spawning its own `shortcuts list` subprocess. With
// dedup, only the first mount actually runs the CLI; the rest await the
// same Promise. Same pattern as getSession's login-in-flight handling.
let cachedInstallationState: ShortcutInstallationState | null = null;
let installationStateInFlight: Promise<ShortcutInstallationState> | null = null;

function isOurShortcutName(name: string): boolean {
  // Match exact base name (legacy unversioned installs), or anything that
  // starts with "BASE " (versioned variants like "Raycast Apple Music Pro v1") or
  // "BASE(" (parenthetical variants like "Raycast Apple Music Pro (v1)"). Matching
  // by prefix isolates our shortcuts from unrelated entries the user may
  // have created.
  return (
    name === BASE_SHORTCUT_NAME ||
    name.startsWith(`${BASE_SHORTCUT_NAME} `) ||
    name.startsWith(`${BASE_SHORTCUT_NAME}(`)
  );
}

/**
 * Read the installation state from `shortcuts list`. Cached per-process so
 * repeated calls within a single command launch are free; concurrent first
 * calls dedupe via the in-flight promise so we never spawn more than one
 * `shortcuts list` subprocess per process.
 *
 * No LocalStorage cache: cold-start cost is one `shortcuts list` invocation
 * (~50-100ms) which is acceptable for command-launch latency, and a
 * persistent cache would lie if the user adds/deletes shortcuts via
 * Shortcuts.app between launches.
 */
export async function getShortcutInstallationState(): Promise<ShortcutInstallationState> {
  if (cachedInstallationState !== null) return cachedInstallationState;
  if (installationStateInFlight) return installationStateInFlight;
  installationStateInFlight = (async () => {
    let state: ShortcutInstallationState;
    try {
      const { stdout } = await execAsync("/usr/bin/shortcuts list");
      const lines = stdout.split("\n").map((l) => l.trim());
      if (lines.includes(UNIFIED_SHORTCUT)) {
        state = "current";
      } else if (lines.some(isOurShortcutName)) {
        state = "outdated";
      } else {
        state = "missing";
      }
    } catch {
      state = "missing";
    }
    cachedInstallationState = state;
    if (DEBUG) console.log(`[ShortcutVersion] expected="${UNIFIED_SHORTCUT}" → state=${state}`);
    return state;
  })();
  installationStateInFlight.finally(() => {
    installationStateInFlight = null;
  });
  return installationStateInFlight;
}

/** Boolean shim over getShortcutInstallationState — `state !== "missing"`. */
export async function isShortcutInstalled(): Promise<boolean> {
  return (await getShortcutInstallationState()) !== "missing";
}

export async function clearShortcutInstalledCache(): Promise<void> {
  cachedInstallationState = null;
  installationStateInFlight = null;
  // Clean up legacy LocalStorage keys from the trust-stamped architecture.
  // Idempotent; harmless if the keys don't exist.
  await LocalStorage.removeItem(`shortcut-installed:${UNIFIED_SHORTCUT}`);
  await LocalStorage.removeItem("shortcut-installed:Raycast My Music Engine");
  await LocalStorage.removeItem("shortcut-installed:Raycast My Music");
  await LocalStorage.removeItem("shortcut-installed:Raycast My Music (v2)");
  await LocalStorage.removeItem("shortcut-installed:Apple Music Hub (v1)");
}

export async function installShortcutIfNeeded(name: string): Promise<boolean> {
  if (await isShortcutInstalled()) return true;
  return openShortcutFile(name, "install");
}

/**
 * Open the bundled .shortcut file unconditionally. Used by the update path,
 * where we already know the shortcut is installed but the user needs to
 * replace it with a newer version — installShortcutIfNeeded would short-
 * circuit on the install check and skip opening the file.
 */
export async function reinstallShortcut(name: string): Promise<boolean> {
  return openShortcutFile(name, "update");
}

async function openShortcutFile(name: string, mode: "install" | "update"): Promise<boolean> {
  const shortcutFile = join(environment.assetsPath, `${name}.shortcut`);
  try {
    await access(shortcutFile);
  } catch {
    await showToast({
      style: Toast.Style.Failure,
      title: "Shortcut File Missing",
      message: `"${name}.shortcut" is missing from the extension bundle — try reinstalling the extension.`,
    });
    return false;
  }
  try {
    await execAsync(`open "${shortcutFile}"`);
    await showToast({
      style: Toast.Style.Animated,
      title:
        mode === "install"
          ? `Please install the "${name}" shortcut when prompted`
          : `Please replace the existing "${name}" shortcut when prompted`,
    });
    return false;
  } catch (error) {
    await showToast({
      style: Toast.Style.Failure,
      title: `Couldn't Open "${name}" Shortcut`,
      message: String(error),
    });
    return false;
  }
}

// --- Public API ---
//
// Play Next / Play Later hand the tracks to the durable queue buffer + detached
// drainer (WORKER-PLAN-v2 §7): the fill + Shortcut run off-view (survives a
// pop-to-root reap), a single ordered drainer preserves queue order, and
// completion surfaces via the job-notice system. play-album stays in-view — it's
// a fast "play now" (replaces the queue), not a streamed add.

/** Ensure the Shortcut is installed, then append the add to the durable buffer
 * and kick a drainer. Fire-and-forget: the view stays responsive and the
 * optimistic flash gives instant feedback; the drainer does the real work. */
async function bufferQueueAdd(input: "play-next" | "play-later", ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  // The actions are hidden when the Shortcut isn't installed, but re-check so a
  // stale action can't enqueue work the drainer can't run.
  const installed = await installShortcutIfNeeded(UNIFIED_SHORTCUT);
  if (!installed) return; // install/update prompt is surfaced by useShortcutAlerts
  enqueueQueueAdd({ input, ids, shortcutName: UNIFIED_SHORTCUT, queuePlaylist: QUEUE_PLAYLIST, createdAt: Date.now() });
}

export async function queueTrackNext(persistentId: string): Promise<void> {
  await bufferQueueAdd("play-next", [persistentId]);
}

export async function queueTrackLater(persistentId: string): Promise<void> {
  await bufferQueueAdd("play-later", [persistentId]);
}

/** Album Play Next/Later WITHOUT reading the album's tracks in the view. The
 * handler passes only the albumId + the row's already-known trackCount; the
 * detached drainer resolves the ordered track IDs itself (node:sqlite readonly)
 * at drain time. This is the fix for the rapid-succession press-drop: the old
 * in-view `getAlbumTrackIds` (a synchronous executeSQL read) blocked the event
 * loop and made Raycast drop the user's next keypress. Songs and playlists
 * already carry their ids, so only albums needed this. */
async function bufferAlbumAdd(input: "play-next" | "play-later", albumId: string): Promise<void> {
  const installed = await installShortcutIfNeeded(UNIFIED_SHORTCUT);
  if (!installed) return; // install/update prompt is surfaced by useShortcutAlerts
  enqueueQueueAdd({
    input,
    ids: [],
    albumId,
    shortcutName: UNIFIED_SHORTCUT,
    queuePlaylist: QUEUE_PLAYLIST,
    createdAt: Date.now(),
  });
}

export async function queueAlbumNext(albumId: string, trackCount: number): Promise<void> {
  if (!(await confirmLargeQueue(trackCount, "Play Next"))) return;
  await bufferAlbumAdd("play-next", albumId);
}

export async function queueAlbumLater(albumId: string, trackCount: number): Promise<void> {
  if (!(await confirmLargeQueue(trackCount, "Play Later"))) return;
  await bufferAlbumAdd("play-later", albumId);
}

/** Playlist Play Next/Later by reference, mirroring the album hand-off: the
 * view passes only the playlistId + the row's trackCount (for the large-queue
 * confirm) + the auto-shuffle preference. The detached drainer resolves the
 * ordered track IDs itself — live from Music (fresh smart-playlist membership,
 * cloud items keep their Music-side ids) with a library.db fallback — shuffles
 * when asked, and fills the scratch playlist from the SOURCE playlist so
 * cloud-only playlist items (absent from the library) still queue. */
async function bufferPlaylistAdd(
  input: "play-next" | "play-later",
  playlistId: string,
  shuffle: boolean,
): Promise<void> {
  const installed = await installShortcutIfNeeded(UNIFIED_SHORTCUT);
  if (!installed) return; // install/update prompt is surfaced by useShortcutAlerts
  enqueueQueueAdd({
    input,
    ids: [],
    playlistId,
    shuffle: shuffle || undefined,
    shortcutName: UNIFIED_SHORTCUT,
    queuePlaylist: QUEUE_PLAYLIST,
    createdAt: Date.now(),
  });
}

export async function queuePlaylistNext(playlistId: string, trackCount: number, shuffle: boolean): Promise<void> {
  if (!(await confirmLargeQueue(trackCount, "Play Next"))) return;
  await bufferPlaylistAdd("play-next", playlistId, shuffle);
}

export async function queuePlaylistLater(playlistId: string, trackCount: number, shuffle: boolean): Promise<void> {
  if (!(await confirmLargeQueue(trackCount, "Play Later"))) return;
  await bufferPlaylistAdd("play-later", playlistId, shuffle);
}

export async function playAlbumQueued(trackPersistentIds: string[], shuffle?: ShuffleMode): Promise<void> {
  await playAlbumById(trackPersistentIds, shuffle);
}

/** Kick off a queue dispatch from a Raycast `onAction` WITHOUT awaiting it.
 *
 * The dispatch (install-check + durable-buffer append) is already fire-and-forget
 * by design — the detached drainer does the real work — so there's no reason to
 * hold the `onAction` open on it. Returning immediately keeps the action off the
 * UI thread's critical path (the optimistic flash has already fired). The
 * dispatch surfaces its own failures (toast / job notice); we only guard the
 * unhandled rejection.
 *
 * NOTE: this is NOT what fixed the rapid-succession album press-drop — that was
 * missing `memo` on the album row (a re-render storm blocked the event loop; see
 * UnifiedListItems.tsx). This just keeps the dispatch tidy.
 */
export function fireQueueDispatch(dispatch: () => Promise<void>): void {
  void dispatch().catch((e) => {
    if (DEBUG) console.log(`[queue] dispatch failed: ${e instanceof Error ? e.message : String(e)}`);
  });
}
