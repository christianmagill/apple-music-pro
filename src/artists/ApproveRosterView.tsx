import { Action, ActionPanel, Detail, Icon, useNavigation } from "@raycast/api";
import { useState } from "react";
import { pluralize } from "../lib/format";
import { approveRosterSuggestionInDb, dismissRosterSuggestionInDb, excludeRosterSuggestionMemberInDb } from "../lib/db";
import { runRosterAction, toRosterSpecs } from "./roster-actions";
import type { SuggestedRoster, SuggestedRosterMember } from "./suggested-rosters";

// Confirmation view that proves to the user which library entities the
// detector matched each parsed name against, so they can commit a roster
// with confidence. Shows the collab string + a bulleted list with
// per-member detail ("Matches artist with 12 albums, including 'X'" vs
// "Will be created as a new phantom artist").
//
// The Two-Artist Floor rule: when only 2 members remain, the Remove
// actions are hidden — the user is left with Approve / Dismiss / back.
//
// Removes are persistent (write to roster_suggestion_exclusions) so the
// pruning stays in effect on next detection pass. Local state mirrors
// the persisted exclusions so the Detail view re-renders immediately
// without a round trip.
export function ApproveRosterView({ suggestion, onResolved }: { suggestion: SuggestedRoster; onResolved: () => void }) {
  const { pop } = useNavigation();
  const [members, setMembers] = useState<SuggestedRosterMember[]>(suggestion.members);

  async function approve() {
    await runRosterAction(
      () => approveRosterSuggestionInDb(suggestion.collabArtistId, toRosterSpecs(members)),
      { title: "Roster Approved", message: `Created roster for ${suggestion.collabName}.` },
      () => {
        pop();
        setTimeout(() => onResolved(), 0);
      },
    );
  }

  async function removeMember(member: SuggestedRosterMember) {
    await runRosterAction(
      () => excludeRosterSuggestionMemberInDb(suggestion.collabArtistId, member.name),
      { title: "Member Removed", message: `${member.name} pruned from suggestion.` },
      () => setMembers((prev) => prev.filter((m) => m.name !== member.name)),
    );
  }

  async function dismiss() {
    await runRosterAction(
      () => dismissRosterSuggestionInDb(suggestion.collabArtistId),
      { title: "Suggestion Dismissed", message: suggestion.collabName },
      () => {
        pop();
        setTimeout(() => onResolved(), 0);
      },
    );
  }

  const markdown = buildMarkdown(suggestion.collabName, members);
  // Remove actions only apply to members not yet in the roster — an
  // already-wired-up member isn't a "needed addition" to prune from
  // this suggestion. To take them OUT of the roster, the user goes
  // to Manage Member Roster directly.
  const removable = members.filter((m) => !m.inRoster);
  const canRemove = removable.length > 2;

  return (
    <Detail
      navigationTitle="Approve Suggested Roster"
      markdown={markdown}
      actions={
        <ActionPanel>
          <Action
            title="Approve Roster"
            icon={Icon.CheckCircle}
            shortcut={{ modifiers: ["cmd"], key: "return" }}
            onAction={approve}
          />
          {canRemove &&
            removable.map((m) => (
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
        </ActionPanel>
      }
    />
  );
}

function buildMarkdown(collabName: string, members: SuggestedRosterMember[]): string {
  const hasCurrent = members.some((m) => m.inRoster);
  const lines: string[] = [];
  lines.push(`# Roster for "${collabName}"`);
  lines.push("");
  lines.push(
    hasCurrent
      ? "The extension auto-detected the following members of this collab. Members marked as **already in roster** are wired up; approving will add the rest."
      : "The extension auto-detected the following artists from your library to add to this roster:",
  );
  lines.push("");
  for (const m of members) {
    if (m.inRoster) {
      lines.push(`*   **${m.name}** *(Already in roster)*`);
    } else if (m.artistId && !m.isPhantom) {
      const sample = m.sampleAlbumTitle ? `, including "${m.sampleAlbumTitle}"` : "";
      lines.push(`*   **${m.name}** *(Matches artist with ${pluralize(m.albumCount, "album")}${sample})*`);
    } else if (m.isPhantom) {
      lines.push(`*   **${m.name}** *(Matches an existing profile with no music attached)*`);
    } else {
      lines.push(`*   **${m.name}** *(Will be created as a new profile on approval)*`);
    }
  }
  lines.push("");
  lines.push("> **Approve this roster?**");
  lines.push("> This will link these artists as members, allowing their solo projects to appear on the group's page.");
  return lines.join("\n");
}
