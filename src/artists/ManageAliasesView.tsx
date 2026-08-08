import { Action, ActionPanel, Color, Icon, List, Toast, showToast } from "@raycast/api";
import { useSQL } from "@raycast/utils";
import { useMemo, useState } from "react";
import { ArtistRow } from "../lib/types";
import { pluralize } from "../lib/format";
import {
  addArtistToAliasInDb,
  createAliasGroupInDb,
  escapeSQL,
  getLibraryDbPath,
  mergeAliasesInDb,
  removeArtistFromAliasInDb,
  resolveArtistNameExpr,
  setAliasDisplayNameInDb,
} from "../lib/db";
import { pickerSortComparator } from "./picker-sort";
import { useDebouncedArtistSearch, EXCLUDED_ARTIST_NAMES } from "./picker-search";

const dbPath = getLibraryDbPath();

interface MemberRow {
  artistId: string;
  artist: string;
  albumCount: number;
  isDisplay: number;
}

interface PickerArtist {
  artistId: string;
  artist: string;
  albumCount: number;
  aliasGroupId?: string;
  aliasNames?: string[];
}

// Combined Manage Aliases flow — mirrors the Manage Member Roster pattern:
//   • Top section: every member of the current alias group (the display
//     row gets a "Display Name" tag; other members are aliases with
//     Unlink + Set as Display Name actions).
//   • Bottom section: library picker for adding a new alias, with a
//     "Start typing to search..." hint until the user types.
//
// Handles BOTH cases in one screen:
//   • An artist with an existing alias group (entry from the Manage
//     Relationships dashboard's Aliases section).
//   • A standalone artist that isn't yet in any alias group (entry from
//     Search Music or Browse Artists' action panel). Adding the first
//     alias creates a fresh group with the invoking artist as display.
//
// State note: groupId tracks the current group UUID — initialized from
// `artist.aliasGroupId` and updated when (a) the first add creates a new
// group, (b) joining an existing group via merging into the picked side,
// or (c) the last remove dissolves the group. displayMember (resolved
// from useSQL) drives the canonical display name in the nav title and
// toasts; the displayMember.artistId is also the raw artistId we hand
// to createAliasGroup / setAliasDisplayName.
export function ManageAliasesView({ artist }: { artist: ArtistRow }) {
  const [searchText, setSearchText] = useState("");
  const [groupId, setGroupId] = useState<string | null>(artist.aliasGroupId ?? null);

  // Members of the current group. Empty when groupId is null (no group yet).
  // The placeholder query keeps useSQL happy when there's nothing to fetch —
  // can't conditionally call the hook.
  const {
    data: membersData,
    isLoading: membersLoading,
    permissionView,
    revalidate: revalidateMembers,
  } = useSQL<MemberRow>(dbPath, groupId ? buildMembersQuery(groupId) : `SELECT * FROM albums WHERE 0 = 1`);

  const members = membersData ?? [];
  const displayMember = members.find((m) => m.isDisplay === 1);
  // For standalone artists (no group), the "display" is the invoking
  // artist itself — used for createAliasGroup, picker filtering, and
  // toast/nav copy.
  const displayArtistId = displayMember?.artistId ?? artist.artistId;
  const displayName = displayMember?.artist ?? artist.artist;

  // Library picker via the Swift fuzzy search engine
  // (same one driving Manage Member Roster's picker). Debounced so
  // we don't fire one bridge call per keystroke. Selection-boost is
  // disabled — an alias picker shouldn't be biased by Search Music
  // history.
  const {
    pickerData,
    debouncedSearch,
    isSearching,
    revalidate: revalidatePicker,
  } = useDebouncedArtistSearch(searchText);

  const trimmedSearch = searchText.trim();
  const candidates: PickerArtist[] = useMemo(() => {
    if (!debouncedSearch) return [];
    return (pickerData ?? [])
      .map<PickerArtist>((r) => ({
        artistId: r.artistId,
        artist: r.artist,
        albumCount: r.albumCount,
        aliasGroupId: r.aliasGroupId,
        aliasNames: r.aliasNames,
      }))
      .filter((c) => {
        // Don't list the artist's own group / standalone row as an "available"
        // alias — they're already the current identity.
        if (groupId && c.aliasGroupId === groupId) return false;
        if (!groupId && c.artistId === artist.artistId) return false;
        if (EXCLUDED_ARTIST_NAMES.has(c.artist.toLowerCase())) return false;
        return true;
      })
      .sort(pickerSortComparator(debouncedSearch, (c) => c.artist));
  }, [pickerData, debouncedSearch, groupId, artist.artistId]);

  async function addAsAlias(picked: PickerArtist) {
    try {
      let newGroupId = groupId;
      if (!groupId && !picked.aliasGroupId) {
        // Both standalone — create a fresh group with the invoking artist
        // as display. The returned "group id" is the display's canonical id.
        newGroupId = await createAliasGroupInDb(displayArtistId, picked.artistId);
      } else if (groupId && !picked.aliasGroupId) {
        // Current already a group; absorb picked (anchor on the display member).
        await addArtistToAliasInDb(displayArtistId, picked.artistId);
      } else if (!groupId && picked.aliasGroupId) {
        // Current standalone, picked is a group. Add current to picked's group
        // first (anchor on a picked member), then promote current to display
        // (invocation site dictates display). The group key then becomes
        // current's id.
        await addArtistToAliasInDb(picked.artistId, displayArtistId);
        await setAliasDisplayNameInDb(displayArtistId);
        newGroupId = displayArtistId;
      } else if (groupId && picked.aliasGroupId) {
        // Both groups — merge picked's group into current's. Current's
        // display is preserved.
        await mergeAliasesInDb(displayArtistId, picked.artistId);
      }
      await showToast({
        style: Toast.Style.Success,
        title: "Alias Added",
        message: `Linked ${picked.artist} to ${displayName}.`,
      });
      if (newGroupId !== groupId) setGroupId(newGroupId);
      revalidateMembers();
      revalidatePicker();
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Add Alias", message: String(e) });
    }
  }

  async function unlinkAlias(member: MemberRow) {
    if (!groupId) return;
    try {
      const dissolved = await removeArtistFromAliasInDb(member.artistId);
      await showToast({
        style: Toast.Style.Success,
        title: "Alias Unlinked",
        message: `Separated ${member.artist} from ${displayName}.`,
      });
      if (dissolved) {
        // Group dissolved (≤1 member after removal). The current artist
        // is back to standalone — Current Aliases empties out, Library
        // picker stays. No need to pop.
        setGroupId(null);
      } else {
        revalidateMembers();
      }
      revalidatePicker();
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Remove Alias", message: String(e) });
    }
  }

  async function promoteToDisplay(member: MemberRow) {
    if (!groupId) return;
    try {
      await setAliasDisplayNameInDb(member.artistId);
      // Promoting moves the group key to the new display's id — track it so the
      // members query (keyed on the canonical id) stays correct.
      setGroupId(member.artistId);
      await showToast({
        style: Toast.Style.Success,
        title: "Display Name Updated",
        message: `${member.artist} is now the display name.`,
      });
      revalidateMembers();
      revalidatePicker();
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Update Display Name", message: String(e) });
    }
  }

  if (permissionView) return permissionView;

  const navTitle = `Manage Aliases • ${displayName}`;

  return (
    <List
      navigationTitle={navTitle}
      isLoading={membersLoading || isSearching}
      searchBarPlaceholder="Search your library for an alias to add..."
      onSearchTextChange={setSearchText}
      filtering={false}
    >
      {members.length > 0 && (
        <List.Section title="Current Aliases">
          {members.map((m) => (
            <List.Item
              key={`member-${m.artistId}`}
              icon={Icon.Person}
              title={m.artist}
              accessories={[
                { text: pluralize(m.albumCount, "Album") },
                ...(m.isDisplay === 1 ? [{ tag: { value: "Display Name", color: Color.Green } }] : []),
              ]}
              actions={
                m.isDisplay === 1 ? undefined : (
                  <ActionPanel>
                    <Action
                      title="Unlink Alias"
                      icon={Icon.MinusCircle}
                      style={Action.Style.Destructive}
                      shortcut={{ modifiers: ["cmd"], key: "backspace" }}
                      onAction={() => unlinkAlias(m)}
                    />
                    <Action
                      title="Set as Display Name"
                      icon={Icon.Star}
                      shortcut={{ modifiers: ["cmd"], key: "d" }}
                      onAction={() => promoteToDisplay(m)}
                    />
                  </ActionPanel>
                )
              }
            />
          ))}
        </List.Section>
      )}

      {/* Library section: idle hint when current aliases exist but user
          isn't searching; matched candidates when user is searching.
          Skip both when there are no current aliases and no search —
          the centered EmptyView below carries the full empty-state copy. */}
      {trimmedSearch.length === 0 && members.length > 0 && (
        <List.Section title="Artists in Library">
          <List.Item icon={Icon.MagnifyingGlass} title="Start typing to search your library..." />
        </List.Section>
      )}
      {trimmedSearch.length > 0 && candidates.length > 0 && (
        <List.Section title="Artists in Library">
          {candidates.map((c) => {
            const subtitle = c.aliasNames && c.aliasNames.length > 0 ? `also: ${c.aliasNames.join(", ")}` : undefined;
            return (
              <List.Item
                key={`pick-${c.artistId}`}
                icon={Icon.Person}
                title={c.artist}
                subtitle={subtitle}
                accessories={[{ text: pluralize(c.albumCount, "Album") }]}
                actions={
                  <ActionPanel>
                    <Action title="Add as Alias" icon={Icon.Link} onAction={() => addAsAlias(c)} />
                  </ActionPanel>
                }
              />
            );
          })}
        </List.Section>
      )}

      {/* Centered empty state — renders only when no other list children
          are present (Raycast hides EmptyView when the list has rows). */}
      {members.length === 0 && trimmedSearch.length === 0 && (
        <List.EmptyView
          icon={Icon.Link}
          title="No Aliases Configured"
          description={`Search above to link another artist profile. Their albums will automatically merge into ${displayName}'s discography.`}
        />
      )}
      {members.length === 0 && trimmedSearch.length > 0 && candidates.length === 0 && (
        <List.EmptyView
          icon={Icon.MagnifyingGlass}
          title="No matches"
          description={`No library artists match "${searchText.trim()}". Try a different search term.`}
        />
      )}
    </List>
  );
}

function buildMembersQuery(groupId: string): string {
  // groupId is the group's canonical_id (the display member's artistId) under
  // the artist_links model. resolveArtistNameExpr handles phantom-vs-album name
  // resolution (a phantom member has no album rows) plus an "Unknown" fallback.
  const escaped = escapeSQL(groupId);
  return `
    SELECT
      aa.artist_id AS artistId,
      ${resolveArtistNameExpr("aa.artist_id")} AS artist,
      (SELECT COUNT(*) FROM albums a WHERE a.artistId = aa.artist_id) AS albumCount,
      (aa.artist_id = aa.canonical_id) AS isDisplay
    FROM artist_links aa
    WHERE aa.canonical_id = '${escaped}'
    ORDER BY isDisplay DESC, artist COLLATE NOCASE
  `;
}
