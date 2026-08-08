import { Action, ActionPanel, Icon, List, useNavigation } from "@raycast/api";
import { pluralize } from "../lib/format";
import { approveRosterSuggestionInDb, dismissRosterSuggestionInDb, excludeRosterSuggestionMemberInDb } from "../lib/db";
import { type SuggestedRoster, type SuggestedRosterMember } from "./suggested-rosters";
import { runRosterAction, toRosterSpecs } from "./roster-actions";
import { ApproveRosterView } from "./ApproveRosterView";
import { BackupActions } from "./BackupActions";

function formatMemberSummary(m: SuggestedRosterMember): string {
  if (m.artistId && !m.isPhantom) {
    return `${m.name} (${pluralize(m.albumCount, "Album")})`;
  }
  // Phantom (profile with no music attached): show just the name. The
  // "(Profile, No Music)" hint was more clutter than clarification —
  // a name with no album count next to it reads cleanly enough.
  if (m.isPhantom) return m.name;
  return `${m.name} (New Profile)`;
}

/** Suggested Rosters row.
 *
 * Two actions feed the approve path:
 *   • Review Suggestion (default, ↩) pushes the Confirmation View with
 *     full per-member match info — for the cautious / unfamiliar case.
 *   • Approve Roster (⌘↩) commits the suggestion in place. Used when
 *     the user is bulk-confirming a batch of obviously-correct
 *     suggestions and doesn't want to round-trip through Review each
 *     time. After approve, the cursor jumps to the NEXT suggestion's
 *     row id (computed by the parent) BEFORE revalidating, so Raycast
 *     doesn't follow the just-promoted row into the Member Rosters
 *     section.
 *
 * Two-Artist Floor: per-member Remove actions are hidden when only 2
 * members remain, so the user can't prune a suggestion below the
 * minimum needed to form a roster. */
export function SuggestedRosterRow({
  suggestion,
  nextSuggestionRowId,
  setSelectedRowId,
  onMutated,
  approvableWithoutPhantomsCount,
  totalSuggestionCount,
  onApproveWithoutCreatingArtists,
  onApproveAllAndCreate,
}: {
  suggestion: SuggestedRoster;
  nextSuggestionRowId: string | null;
  setSelectedRowId: (id: string | undefined) => void;
  onMutated: () => void;
  approvableWithoutPhantomsCount: number;
  totalSuggestionCount: number;
  onApproveWithoutCreatingArtists: () => Promise<void>;
  onApproveAllAndCreate: () => Promise<void>;
}) {
  const { push } = useNavigation();

  // Display only the members still missing from the roster — the
  // suggestion is about what's left to ADD. Members already in the
  // roster are implicit (the collab name carries the identity).
  const missing = suggestion.members.filter((m) => !m.inRoster);
  const subtitle = missing.map(formatMemberSummary).join(", ");
  // Remove only operates on missing members — already-in-roster ones
  // aren't actionable from a suggestion view.
  const canRemove = missing.length > 2;

  async function approveDirect() {
    // Pre-move the cursor before mutating. Raycast applies the new
    // selectedItemId on the next render; the subsequent revalidate removes the
    // just-approved row but the cursor's already on the next one.
    if (nextSuggestionRowId) setSelectedRowId(nextSuggestionRowId);
    await runRosterAction(
      () => approveRosterSuggestionInDb(suggestion.collabArtistId, toRosterSpecs(suggestion.members)),
      { title: "Roster Approved", message: `Created roster for ${suggestion.collabName}.` },
      onMutated,
    );
  }

  async function removeMember(member: SuggestedRosterMember) {
    await runRosterAction(
      () => excludeRosterSuggestionMemberInDb(suggestion.collabArtistId, member.name),
      { title: "Member Removed", message: `${member.name} pruned from suggestion.` },
      onMutated,
    );
  }

  async function dismiss() {
    await runRosterAction(
      () => dismissRosterSuggestionInDb(suggestion.collabArtistId),
      { title: "Suggestion Dismissed", message: suggestion.collabName },
      onMutated,
    );
  }

  return (
    <List.Item
      id={`sug-${suggestion.collabArtistId}`}
      icon={Icon.TwoPeople}
      title={suggestion.collabName}
      subtitle={`➔ ${subtitle}`}
      actions={
        <ActionPanel>
          <Action
            title="Review Suggestion"
            icon={Icon.MagnifyingGlass}
            onAction={() => push(<ApproveRosterView suggestion={suggestion} onResolved={onMutated} />)}
          />
          <Action
            title="Approve Roster"
            icon={Icon.CheckCircle}
            shortcut={{ modifiers: ["cmd"], key: "return" }}
            onAction={approveDirect}
          />
          {canRemove &&
            missing.map((m) => (
              <Action
                key={`remove-${m.name}`}
                title={`Remove "${m.name}"`}
                icon={Icon.MinusCircle}
                onAction={() => removeMember(m)}
              />
            ))}
          <Action
            title="Dismiss Suggestion"
            icon={Icon.XMarkCircle}
            style={Action.Style.Destructive}
            shortcut={{ modifiers: ["cmd"], key: "backspace" }}
            onAction={dismiss}
          />
          {totalSuggestionCount > 0 && (
            <ActionPanel.Submenu
              title="Bulk Approve…"
              icon={Icon.CheckList}
              shortcut={{ modifiers: ["cmd", "shift"], key: "a" }}
            >
              <Action
                title={`Approve Without Creating Artists (${approvableWithoutPhantomsCount})`}
                icon={Icon.CheckCircle}
                onAction={onApproveWithoutCreatingArtists}
              />
              <Action
                title={`Approve All & Create Missing Artists (${totalSuggestionCount})`}
                icon={Icon.ExclamationMark}
                onAction={onApproveAllAndCreate}
              />
            </ActionPanel.Submenu>
          )}
          <BackupActions push={push} />
        </ActionPanel>
      }
    />
  );
}
