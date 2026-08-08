import { Action, ActionPanel, Color, Icon, List, useNavigation } from "@raycast/api";
import type { ArtistRow } from "../lib/types";
import { useArtistArtwork } from "../lib/artwork";
import { ManageAliasesView } from "./ManageAliasesView";
import { ManageMembershipsView } from "./ManageMembershipsView";
import { BackupActions } from "./BackupActions";

export type Section = "aliases" | "rosters" | "affiliations";

/** Slim, section-aware artist row used only by the relationships dashboard.
 * The accessory shows the relationship count for the row's section ("2
 * Aliases" / "3 Members" / "1 Group") and the action panel is scoped to
 * just the relevant Manage… action(s). Includes a per-section idSuffix
 * so the same artist appearing in multiple sections doesn't collide on
 * List.Item.id (Raycast cursor tracking). */
export function RelationshipsArtistItem({ artist, section }: { artist: ArtistRow; section: Section }) {
  const { push } = useNavigation();
  const artworkUrl = useArtistArtwork(artist.artist, artist.aliasNames);

  const aliasCount = artist.aliasNames?.length ?? 0;
  const memberCount = artist.memberCount ?? 0;
  const affiliationCount = artist.affiliationCount ?? 0;

  let accessoryText: string;
  let actions: React.ReactNode;

  switch (section) {
    case "aliases":
      accessoryText = `${aliasCount} ${aliasCount === 1 ? "Alias" : "Aliases"}`;
      actions = (
        <Action title="Manage Aliases" icon={Icon.Cog} onAction={() => push(<ManageAliasesView artist={artist} />)} />
      );
      break;
    case "rosters":
      accessoryText = `${memberCount} ${memberCount === 1 ? "Member" : "Members"}`;
      actions = (
        <Action
          title="Manage Member Roster"
          icon={Icon.PersonCircle}
          onAction={() => push(<ManageMembershipsView artist={artist} direction="roster" />)}
        />
      );
      break;
    case "affiliations":
      accessoryText = `${affiliationCount} ${affiliationCount === 1 ? "Group" : "Groups"}`;
      actions = (
        <Action
          title="Manage Group Affiliations"
          icon={Icon.TwoPeople}
          onAction={() => push(<ManageMembershipsView artist={artist} direction="affiliations" />)}
        />
      );
      break;
  }

  const rowId = `artist-${artist.artistId}-${section}`;

  return (
    <List.Item
      id={rowId}
      icon={artworkUrl ? { source: artworkUrl } : Icon.Person}
      title={artist.artist}
      accessories={[{ text: accessoryText }, { tag: { value: "Artist", color: Color.Green } }]}
      actions={
        <ActionPanel>
          {actions}
          <BackupActions push={push} />
        </ActionPanel>
      }
    />
  );
}
