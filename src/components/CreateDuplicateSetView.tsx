import { Action, ActionPanel, Icon, List, Toast, showToast } from "@raycast/api";
import { useSQL } from "@raycast/utils";
import { useMemo, useState } from "react";
import { AlbumRow } from "../lib/types";
import {
  addAlbumToManualLinkGroupInDb,
  createManualAlbumLinkGroupInDb,
  escapeSQL,
  getLibraryDbPath,
  removeAlbumFromManualLinkGroupInDb,
} from "../lib/db";
import { getAlbumArtworkUrl } from "../lib/artwork";

const dbPath = getLibraryDbPath();

// Two-section list mirroring the merged ManageMembershipsView pattern:
//   - Top: "Albums in this Set" with Remove action.
//   - Bottom: "Albums in Library" with Add action. Hint item until the
//     user types in the search bar.
//
// One screen handles both create (no initialGroupId) and edit
// (initialGroupId provided). In create mode, the first Add triggers
// createManualAlbumLinkGroup → we remember the returned groupId and use
// it for subsequent adds. Removing the last surviving member dissolves
// the group on the Swift side; local state resets so a fresh add creates
// a new group rather than re-using a dissolved UUID.
//
// Per-action DB writes — no in-memory cart, no Save action. Same write
// pattern as ManageMembershipsView so abandoning the screen mid-edit is
// just "I'm done with what I added", not "I lost my work".
export function CreateDuplicateSetView({
  initialGroupId,
  onMutated,
}: {
  initialGroupId?: string;
  onMutated?: () => void;
}) {
  const [searchText, setSearchText] = useState("");
  const [currentGroupId, setCurrentGroupId] = useState<string | null>(initialGroupId ?? null);

  // Top section data.
  const {
    data: setMembersData,
    isLoading: setLoading,
    permissionView,
    revalidate: revalidateSetMembers,
  } = useSQL<AlbumRow>(dbPath, buildSetMembersQuery(currentGroupId));

  // Bottom section data. Excludes any album already in a manual set
  // (this one OR another — the manual_album_links PK enforces one-set-
  // per-album, so a row in that table = excluded everywhere).
  const {
    data: pickerData,
    isLoading: pickerLoading,
    revalidate: revalidatePicker,
  } = useSQL<AlbumRow>(dbPath, buildPickerQuery());

  const setMembers = setMembersData ?? [];
  const trimmedSearch = searchText.trim();

  const candidates = useMemo(() => {
    if (!trimmedSearch) return [];
    const q = trimmedSearch.toLowerCase();
    return (pickerData ?? []).filter((a) => a.title.toLowerCase().includes(q) || a.artist.toLowerCase().includes(q));
  }, [pickerData, trimmedSearch]);

  function revalidate() {
    revalidateSetMembers();
    revalidatePicker();
    onMutated?.();
  }

  async function add(album: AlbumRow) {
    try {
      if (currentGroupId === null) {
        const newGroupId = await createManualAlbumLinkGroupInDb(album.id);
        setCurrentGroupId(newGroupId);
      } else {
        await addAlbumToManualLinkGroupInDb(currentGroupId, album.id);
      }
      await showToast({ style: Toast.Style.Success, title: "Added to Set", message: album.title });
      revalidate();
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Add to Set", message: String(e) });
    }
  }

  async function remove(album: AlbumRow) {
    // setMembers.length here reflects the pre-remove count (useSQL hasn't
    // revalidated yet). Swift dissolves the group when the post-remove
    // count drops below 2, so a pre-remove count of ≤2 means the group
    // is about to disappear — reset local state accordingly.
    const groupWillDissolve = setMembers.length <= 2;
    try {
      await removeAlbumFromManualLinkGroupInDb(album.id);
      await showToast({ style: Toast.Style.Success, title: "Removed from Set", message: album.title });
      if (groupWillDissolve) setCurrentGroupId(null);
      revalidate();
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Remove from Set", message: String(e) });
    }
  }

  if (permissionView) return permissionView;

  const navTitle = initialGroupId ? "Edit Duplicate Set" : "Create Duplicate Set";

  return (
    <List
      navigationTitle={navTitle}
      isLoading={setLoading || pickerLoading}
      searchBarPlaceholder="Search the library for albums to add..."
      onSearchTextChange={setSearchText}
      filtering={false}
    >
      {setMembers.length > 0 && (
        <List.Section title="Albums in this Set">
          {setMembers.map((a) => (
            <DupSetRow
              key={`set-${a.id}`}
              album={a}
              actionTitle="Remove from Set"
              actionIcon={Icon.Trash}
              destructive
              onAction={() => remove(a)}
            />
          ))}
        </List.Section>
      )}

      {trimmedSearch.length === 0 ? (
        <List.Section title="Albums in Library">
          <List.Item icon={Icon.MagnifyingGlass} title="Start typing to find albums..." />
        </List.Section>
      ) : (
        candidates.length > 0 && (
          <List.Section title="Albums in Library">
            {candidates.map((a) => (
              <DupSetRow
                key={`pick-${a.id}`}
                album={a}
                actionTitle="Add to Set"
                actionIcon={Icon.Link}
                onAction={() => add(a)}
              />
            ))}
          </List.Section>
        )
      )}
    </List>
  );
}

function DupSetRow({
  album,
  actionTitle,
  actionIcon,
  destructive = false,
  onAction,
}: {
  album: AlbumRow;
  actionTitle: string;
  actionIcon: Icon;
  destructive?: boolean;
  onAction: () => void;
}) {
  const artworkUrl = getAlbumArtworkUrl(album.id);
  return (
    <List.Item
      icon={artworkUrl ? { source: artworkUrl } : Icon.Cd}
      title={album.title}
      subtitle={album.artist}
      accessories={[{ text: `${album.trackCount} tracks` }]}
      actions={
        <ActionPanel>
          <Action
            title={actionTitle}
            icon={actionIcon}
            style={destructive ? Action.Style.Destructive : undefined}
            onAction={onAction}
          />
        </ActionPanel>
      }
    />
  );
}

function buildSetMembersQuery(groupId: string | null): string {
  if (groupId === null) {
    // No-result placeholder so useSQL still has a query to evaluate. The
    // alternative (skipping the hook on null) would require a conditional
    // hook call, which React forbids.
    return `SELECT * FROM albums WHERE 0 = 1`;
  }
  const e = escapeSQL(groupId);
  return `
    SELECT a.* FROM albums a
    JOIN manual_album_links ml ON ml.album_id = a.id
    WHERE ml.group_id = '${e}'
    ORDER BY a.title COLLATE NOCASE
  `;
}

function buildPickerQuery(): string {
  return `
    SELECT * FROM albums
    WHERE id NOT IN (SELECT album_id FROM manual_album_links)
    ORDER BY title COLLATE NOCASE
  `;
}
