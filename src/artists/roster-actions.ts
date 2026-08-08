import { showToast, Toast } from "@raycast/api";
import { type RosterMemberSpec } from "../lib/db";
import { type SuggestedRosterMember } from "./suggested-rosters";

/** Map suggestion members to the id-or-name specs the approve bridge expects.
 * Shared by the in-place (SuggestedRosterRow) and Review (ApproveRosterView)
 * approve paths. (The bulk path in manage-relationships builds specs
 * differently — it honors a phantom skip/create mode — so it stays separate.) */
export function toRosterSpecs(members: SuggestedRosterMember[]): RosterMemberSpec[] {
  return members.map((m) => (m.artistId ? { id: m.artistId } : { name: m.name }));
}

/** Run a roster mutation with the standard success/failure toasts. On success
 * shows the given toast then runs `onSuccess` (the caller's post-step — pop +
 * defer, cursor move, local-state update, or revalidate); on failure shows a
 * "Failed" toast and skips onSuccess. Collapses the identical try/catch/toast
 * boilerplate repeated across the approve / dismiss / remove handlers. */
export async function runRosterAction(
  action: () => Promise<void>,
  success: { title: string; message: string },
  onSuccess: () => void,
): Promise<void> {
  try {
    await action();
    await showToast({ style: Toast.Style.Success, title: success.title, message: success.message });
    onSuccess();
  } catch (e) {
    await showToast({ style: Toast.Style.Failure, title: "Couldn't Update Roster", message: String(e) });
  }
}
