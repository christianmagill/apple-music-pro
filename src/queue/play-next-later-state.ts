import { Alert, confirmAlert, Icon, LocalStorage } from "@raycast/api";
import {
  clearShortcutInstalledCache,
  getShortcutInstallationState,
  installShortcutIfNeeded,
  reinstallShortcut,
  UNIFIED_SHORTCUT,
} from "./operations";

// Persistent flags that drive the Play Next/Later install/update flow.
//
// playNextLaterDisabled — user explicitly opted out via a "Skip for Now" or
// "Disable Play Next & Play Later" alert dismissal. While true, all auto-alerts
// are silenced and useShortcutInstalled downgrades "outdated"/"installed" to
// "not-installed", which hides Play Next/Later actions and exposes the inline
// Enable action as the sole re-entry path.
//
// firstRunSeen — install alert has been shown at least once. Gates the
// fresh-install auto-prompt; once flipped, "not-installed" never auto-shows
// the install alert again (only the user clicking inline Enable does).
//
// Bumping SHORTCUT_VERSION does NOT clear these flags — the user's choice to
// disable persists across version bumps. If we ever want forced re-prompts on
// updates, that's a separate feature.

const KEY_DISABLED = "playNextLaterDisabled";
const KEY_FIRST_RUN_SEEN = "firstRunSeen";

// Process-scoped caches so View Queue (which mounts ~one useShortcutInstalled
// per QueueTrackItem) doesn't hit LocalStorage 90+ times on render. Writes
// invalidate via Promise.resolve(newValue) so the next read sees the update
// without going to disk.
let cachedDisabled: Promise<boolean> | null = null;
let cachedFirstRunSeen: Promise<boolean> | null = null;

export async function getPlayNextLaterDisabled(): Promise<boolean> {
  if (!cachedDisabled) {
    cachedDisabled = (async () => (await LocalStorage.getItem<boolean>(KEY_DISABLED)) === true)();
  }
  return cachedDisabled;
}

export async function setPlayNextLaterDisabled(value: boolean): Promise<void> {
  await LocalStorage.setItem(KEY_DISABLED, value);
  cachedDisabled = Promise.resolve(value);
}

export async function getFirstRunSeen(): Promise<boolean> {
  if (!cachedFirstRunSeen) {
    cachedFirstRunSeen = (async () => (await LocalStorage.getItem<boolean>(KEY_FIRST_RUN_SEEN)) === true)();
  }
  return cachedFirstRunSeen;
}

export async function setFirstRunSeen(value: boolean): Promise<void> {
  await LocalStorage.setItem(KEY_FIRST_RUN_SEEN, value);
  cachedFirstRunSeen = Promise.resolve(value);
}

// --- Alert helpers ---
//
// Both alerts always reference an "Add" dialog because we use versioned
// shortcut names (e.g., "Raycast Apple Music Pro (v1)"). Each version bump is a
// brand-new name as far as macOS is concerned, so there's no Replace dialog —
// it's always Add. Old versions (if any) are harmless orphans the user can
// clean up manually.

const INSTALL_MESSAGE =
  "Play Next and Play Later require a local macOS Shortcut to communicate with your Apple Music queue.\n\n" +
  `The "${UNIFIED_SHORTCUT}" shortcut is bundled with this extension and only needs to be installed once. ` +
  'After confirming, macOS Shortcuts will display an "Add" dialog — accept it to install.';

const UPDATE_MESSAGE =
  `An update to the "${UNIFIED_SHORTCUT}" shortcut is required to continue using Play Next and Play Later.\n\n` +
  'After confirming, macOS Shortcuts will display an "Add" dialog for the new version — accept it to install. ' +
  "You can delete the previous version from Shortcuts.app afterward if you'd like.";

/**
 * Install alert — shown for the fresh-install case AND when the user clicks
 * the inline Enable action (covers both first-time and re-enable paths).
 *
 * Always sets firstRunSeen=true after the alert closes (regardless of outcome)
 * so the auto-prompt doesn't fire again. Confirm path clears the disabled
 * flag and runs the install; dismiss path sets disabled=true.
 */
export async function showInstallAlert(): Promise<void> {
  const confirmed = await confirmAlert({
    icon: Icon.Music,
    title: "Unlock Play Next & Play Later Support",
    message: INSTALL_MESSAGE,
    primaryAction: { title: "Install Companion Shortcut" },
    dismissAction: { title: "Skip for Now" },
  });

  await setFirstRunSeen(true);
  if (confirmed) {
    await setPlayNextLaterDisabled(false);
    await performInstallOrReplace();
  } else {
    await setPlayNextLaterDisabled(true);
  }
}

/**
 * Update alert — shown when status is "outdated" (an older versioned name is
 * present in Shortcuts.app but not the current expected name).
 *
 * Confirm path runs the install; dismiss path sets disabled=true, which hides
 * Play Next/Later actions and silences future auto-prompts until the user
 * clicks the inline Enable action.
 */
export async function showUpdateAlert(): Promise<void> {
  const confirmed = await confirmAlert({
    icon: Icon.ArrowClockwise,
    title: "Shortcut Update Required",
    message: UPDATE_MESSAGE,
    primaryAction: { title: "Update Companion Shortcut" },
    dismissAction: { title: "Disable Play Next & Play Later", style: Alert.ActionStyle.Destructive },
  });

  if (confirmed) {
    await performInstallOrReplace();
  } else {
    await setPlayNextLaterDisabled(true);
  }
}

/**
 * Hands the bundled .shortcut file off to Shortcuts.app and clears UX flags.
 * Called only from alert helpers on user confirmation.
 *
 * No post-install verification: with versioned shortcut names, the next call
 * to getShortcutInstallationState() reads the actual `shortcuts list` output,
 * which IS the source of truth. If the install succeeded, status reads
 * "current". If the user dismissed the macOS Add dialog, status reads
 * "outdated" (or "missing") and the next view-command launch re-prompts.
 *
 * Clears the install cache up-front so the next state read reflects whatever
 * the user just did (or didn't do).
 */
export async function performInstallOrReplace(): Promise<void> {
  await clearShortcutInstalledCache();
  const state = await getShortcutInstallationState();
  if (state === "current") {
    // Already at the right version (e.g., user re-triggered enable while
    // already current). Nothing to do at the OS level.
  } else if (state === "outdated") {
    // Reuse reinstallShortcut for symmetry — same code path as a fresh
    // install since the new versioned name is brand-new to Shortcuts.app.
    await reinstallShortcut(UNIFIED_SHORTCUT);
  } else {
    await installShortcutIfNeeded(UNIFIED_SHORTCUT);
  }
  await setPlayNextLaterDisabled(false);
  await setFirstRunSeen(true);
}
