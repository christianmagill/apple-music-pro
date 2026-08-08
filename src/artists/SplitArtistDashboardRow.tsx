import { Action, ActionPanel, Color, Icon, List, useNavigation } from "@raycast/api";
import { useArtistArtwork } from "../lib/artwork";
import { pluralize } from "../lib/format";
import { SplitArtistView } from "./SplitArtistView";
import { BackupActions } from "./BackupActions";

/** Row data for a "Split Artists" dashboard entry — one row per source
 * artist name (iTunes credit string) that has at least one album
 * peeled off to a phantom via the Split Artist feature. */
export type SplitArtistRow = {
  sourceName: string;
  attributedAlbumCount: number;
  profileCount: number;
};

export function SplitArtistDashboardRow({ row }: { row: SplitArtistRow }) {
  const { push } = useNavigation();
  const artworkUrl = useArtistArtwork(row.sourceName);
  const albumText = `${pluralize(row.attributedAlbumCount, "Album")} Attributed`;
  const profileText = pluralize(row.profileCount, "Profile");
  return (
    <List.Item
      id={`split-${row.sourceName}`}
      icon={artworkUrl ? { source: artworkUrl } : Icon.PersonLines}
      title={row.sourceName}
      accessories={[{ text: albumText }, { tag: { value: profileText, color: Color.Blue } }]}
      actions={
        <ActionPanel>
          <Action
            title="Manage Album Attribution"
            icon={Icon.PersonLines}
            onAction={() => push(<SplitArtistView sourceArtistName={row.sourceName} />)}
          />
          <BackupActions push={push} />
        </ActionPanel>
      }
    />
  );
}
