import { useEffect, useRef, useState } from "react";
import { getShortcutInstallationState } from "./operations";
import { getFirstRunSeen, getPlayNextLaterDisabled, showInstallAlert, showUpdateAlert } from "./play-next-later-state";

// Four-state install/version status. Returning a discriminated string instead
// of `boolean | undefined` forces every caller to think about the loading
// case — the previous shape was easy to misuse with `if (installed) { ... }`,
// which would behave incorrectly while the check is still in flight.
//
// "outdated" means a previous-version copy of our shortcut is in Shortcuts.app
// but the current expected name (UNIFIED_SHORTCUT, e.g., "Raycast Apple Music Pro
// (v1)") is missing. The expected name encodes SHORTCUT_VERSION, so a version
// bump turns yesterday's "installed" into today's "outdated" automatically.
//
// When playNextLaterDisabled is true (user explicitly opted out via an alert
// dismissal), we mask the actual state down to "not-installed" — that hides
// Play Next/Later actions in panels and surfaces the inline Enable action as
// the sole re-entry path. Persistent across launches; only flips back when
// the user actions install/update via showInstallAlert / showUpdateAlert.
export type ShortcutInstalledStatus = "loading" | "installed" | "outdated" | "not-installed";

export function useShortcutInstalled(): ShortcutInstalledStatus {
  const [status, setStatus] = useState<ShortcutInstalledStatus>("loading");
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const state = await getShortcutInstallationState();
      const disabled = await getPlayNextLaterDisabled();
      if (cancelled) return;
      // Disabled overrides everything except "missing" (which is already
      // not-installed) — keeps Play Next/Later hidden and surfaces only the
      // inline Enable action until the user actively re-enables.
      const next: ShortcutInstalledStatus = disabled
        ? "not-installed"
        : state === "current"
          ? "installed"
          : state === "outdated"
            ? "outdated"
            : "not-installed";
      // Debug log lives inside getShortcutInstallationState so we log once
      // per process (on cache miss) instead of once per hook instance —
      // View Queue mounts ~one hook per track and the per-mount logging
      // overwhelms the dev console.
      setStatus(next);
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return status;
}

/**
 * Auto-prompt hook called by ShortcutUpdateGate at the top of every view
 * command. Fires the install or update alert when appropriate, at most once
 * per mount (a useRef guard prevents re-firing if `status` transitions
 * through additional values during the lifecycle).
 *
 * Logic — read after `useShortcutInstalled` resolves:
 *   - If playNextLaterDisabled → silent (user opted out; alert reappears only
 *     via inline Enable click).
 *   - If status === "outdated" → showUpdateAlert.
 *   - If status === "not-installed" AND !firstRunSeen → showInstallAlert.
 *   - Otherwise no-op.
 *
 * Note that `useShortcutInstalled` already masks the status to "not-installed"
 * when disabled is true, so the disabled check here is technically redundant
 * for the masked status — but we read disabled directly to also short-circuit
 * the firstRunSeen lookup and avoid showing the install alert for someone who
 * dismissed the update alert (their status would be masked from "outdated"
 * to "not-installed" but we still don't want the install prompt).
 */
export function useShortcutAlerts(): void {
  const status = useShortcutInstalled();
  const fired = useRef(false);
  useEffect(() => {
    if (status === "loading" || fired.current) return;
    let cancelled = false;
    (async () => {
      const disabled = await getPlayNextLaterDisabled();
      if (cancelled || disabled) return;
      if (status === "outdated") {
        fired.current = true;
        await showUpdateAlert();
      } else if (status === "not-installed") {
        const seen = await getFirstRunSeen();
        if (cancelled || seen) return;
        fired.current = true;
        await showInstallAlert();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [status]);
}
