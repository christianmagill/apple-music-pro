import { useShortcutAlerts } from "../queue/useShortcutInstalled";

// Mounts useShortcutAlerts at the top of every view command so the install or
// update confirmAlert fires automatically when the shortcut needs attention.
// All UI lives in the alert helpers (queue/play-next-later-state.ts); this
// component just runs the hook and passes children through. Kept as a wrapper
// (rather than each command calling the hook directly) so the install/update
// gating stays opt-in at the command-registration boundary — view commands
// that shouldn't trigger alerts simply don't wrap with this.
export function ShortcutUpdateGate({ children }: { children: React.ReactNode }) {
  useShortcutAlerts();
  return <>{children}</>;
}
