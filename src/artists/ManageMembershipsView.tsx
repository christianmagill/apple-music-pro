import { AI, Action, ActionPanel, Color, Icon, List, Toast, environment, showToast, useNavigation } from "@raycast/api";
import { useSQL } from "@raycast/utils";
import { useMemo, useState } from "react";
import { pluralize } from "../lib/format";

import { ArtistRow } from "../lib/types";
import {
  addMembershipInDb,
  aliasExpandSelect,
  createPhantomAndLinkInDb,
  escapeSQL,
  getLibraryDbPath,
  removeMembershipInDb,
  resolveArtistNameExpr,
} from "../lib/db";
import { pickerSortComparator } from "./picker-sort";
import { useDebouncedArtistSearch, EXCLUDED_ARTIST_NAMES } from "./picker-search";
import { type ResolvedName } from "./artist-name-resolution";
import { useAiRosterSuggestions } from "./useAiRosterSuggestions";
import { CreatePhantomArtistForm } from "./CreatePhantomArtistForm";

const dbPath = getLibraryDbPath();

interface RelatedArtistRow {
  artistId: string;
  artist: string;
  isPhantom: number;
}

// Single component handling both directions:
//   "roster"       — view + edit the members of this artist (group side)
//   "affiliations" — view + edit the groups this artist is a member of (member side)
//
// Three sections in one list:
//   1. Member Roster / Group Affiliations — current edges, Remove action.
//   2. Matches in Library — library candidates filtered by search; until
//      the user types, a single hint item suggests they search.
//   3. Create New — only when the search bar has text; pushes the
//      CreatePhantomArtistForm.
export function ManageMembershipsView({
  artist,
  direction,
}: {
  artist: ArtistRow;
  direction: "roster" | "affiliations";
}) {
  const { pop } = useNavigation();
  const [searchText, setSearchText] = useState("");

  const rosterQuery =
    direction === "roster" ? buildRosterMembersQuery(artist.artistId) : buildAffiliationGroupsQuery(artist.artistId);
  const {
    data: rosterData,
    isLoading: rosterLoading,
    permissionView,
    revalidate,
  } = useSQL<RelatedArtistRow>(dbPath, rosterQuery);
  const rosterRows = rosterData ?? [];

  // Library candidate pool — drives the Matches in Library section.
  // Fuzzy search via the Swift bridge, debounced so
  // we don't fire one call per keystroke. Selection-boost is disabled
  // because a roster picker shouldn't bias by Search Music history.
  const { pickerData, debouncedSearch, isSearching } = useDebouncedArtistSearch(searchText);
  // Phantom-id set so we can render "No Music" tags + the phantom icon
  // for picker rows whose artistId is in phantom_artists. The Swift
  // search response doesn't carry an isPhantom field, so derive it.
  const { data: phantomIdRows } = useSQL<{ id: string }>(dbPath, "SELECT id FROM phantom_artists");
  const phantomIds = useMemo(() => new Set((phantomIdRows ?? []).map((r) => r.id)), [phantomIdRows]);
  // Existing edges in the SAME direction we'd be adding — used to exclude
  // already-connected artists from the candidate list so the user can't
  // duplicate an edge. revalidateEdges runs on every add / remove so the
  // exclusion set tracks the just-mutated state immediately; without it
  // a just-linked artist would keep appearing in Matches in Library
  // until the view was unmounted and remounted.
  const { data: existingEdges, revalidate: revalidateEdges } = useSQL<{ otherId: string }>(
    dbPath,
    buildExistingEdgesQuery(artist.artistId, direction),
  );
  const excludedIds = useMemo(() => new Set((existingEdges ?? []).map((r) => r.otherId)), [existingEdges]);

  // Resolve artist.artistId to its alias-group UUID (if any), so the
  // self-exclusion filter below matches whichever shape the picker uses.
  // The picker buckets rows via `COALESCE(g.id, a.artistId)` — for an
  // aliased artist the candidate row carries the group UUID, but
  // artist.artistId itself can arrive as either the group UUID (when
  // pushed from Browse Artists / dashboard) or the display_artist_id
  // raw artistId (when pushed from Search Music's swiftSearch). Comparing
  // raw artistId vs group UUID silently lets the page-artist's own row
  // through into Matches in Library — hence this lookup.
  const { data: aliasLookup } = useSQL<{ groupId: string }>(
    dbPath,
    `SELECT canonical_id AS groupId FROM artist_links WHERE artist_id = '${escapeSQL(artist.artistId)}'`,
  );
  const canonicalArtistKey = aliasLookup?.[0]?.groupId ?? artist.artistId;

  const trimmedSearch = searchText.trim();
  const candidates = useMemo(() => {
    if (!debouncedSearch) return [];
    return (pickerData ?? [])
      .map((r) => ({
        artistId: r.artistId,
        artist: r.artist,
        albumCount: r.albumCount,
        isPhantom: phantomIds.has(r.artistId),
      }))
      .filter((c) => {
        if (c.artistId === canonicalArtistKey) return false;
        if (excludedIds.has(c.artistId)) return false;
        if (EXCLUDED_ARTIST_NAMES.has(c.artist.toLowerCase())) return false;
        return true;
      })
      .sort(pickerSortComparator(debouncedSearch, (c) => c.artist));
  }, [pickerData, debouncedSearch, excludedIds, canonicalArtistKey, phantomIds]);

  // AI-driven roster suggestions — roster direction only, and only when
  // Raycast AI is reachable. The hook owns the request lifecycle, the
  // toast, and keeps the lists live-filtered against rosterRows so
  // newly-added members drop from the AI sections immediately.
  const aiEnabled = direction === "roster" && environment.canAccess(AI);
  const {
    trigger: triggerAi,
    aiMatches,
    aiMissing,
  } = useAiRosterSuggestions({ artistName: artist.artist, rosterRows, enabled: aiEnabled });

  async function add(other: { artistId: string; artist: string }) {
    const [groupId, memberId] =
      direction === "roster" ? [artist.artistId, other.artistId] : [other.artistId, artist.artistId];
    try {
      await addMembershipInDb(groupId, memberId);
      await showToast({
        style: Toast.Style.Success,
        title: direction === "roster" ? "Member Added" : "Affiliation Added",
        message:
          direction === "roster"
            ? `Added ${other.artist} to ${artist.artist}'s roster.`
            : `Linked ${artist.artist} to ${other.artist}.`,
      });
      revalidate();
      revalidateEdges();
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Add Member", message: String(e) });
    }
  }

  // Add an AI-suggested Missing row: create the phantom inline, then
  // add membership via the same revalidate path as the picker.
  async function addMissing(r: ResolvedName) {
    try {
      await createPhantomAndLinkInDb(r.name, artist.artistId, "roster");
      await showToast({
        style: Toast.Style.Success,
        title: "Member Added",
        message: `Created profile for ${r.name} and added to roster.`,
      });
      revalidate();
      revalidateEdges();
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Add Member", message: String(e) });
    }
  }

  async function remove(otherId: string, otherName: string) {
    const [groupId, memberId] = direction === "roster" ? [artist.artistId, otherId] : [otherId, artist.artistId];
    try {
      const deletedPhantoms = await removeMembershipInDb(groupId, memberId);
      if (deletedPhantoms.includes(otherId)) {
        await showToast({
          style: Toast.Style.Success,
          title: "Profile Cleaned Up",
          message: `Removed ${otherName}. The empty profile was deleted because it had no remaining affiliations.`,
        });
      } else if (direction === "roster") {
        await showToast({
          style: Toast.Style.Success,
          title: "Member Removed",
          message: `Removed ${otherName} from ${artist.artist}.`,
        });
      } else {
        await showToast({
          style: Toast.Style.Success,
          title: "Affiliation Removed",
          message: `Unlinked ${artist.artist} from ${otherName}.`,
        });
      }
      // If the CURRENT artist is also a phantom that just got auto-deleted,
      // its row is gone and there's no useful view to return to. Pop.
      if (deletedPhantoms.includes(artist.artistId)) {
        pop();
      } else {
        revalidate();
        revalidateEdges();
      }
    } catch (e) {
      await showToast({ style: Toast.Style.Failure, title: "Couldn't Remove Member", message: String(e) });
    }
  }

  if (permissionView) return permissionView;

  const navTitle =
    direction === "roster" ? `Member Roster — ${artist.artist}` : `Group Affiliations — ${artist.artist}`;
  const rosterSectionTitle = direction === "roster" ? "Member Roster" : "Group Affiliations";
  const rowRemoveTitle = direction === "roster" ? "Remove from Roster" : "Remove Affiliation";
  const addActionTitle = direction === "roster" ? "Add to Roster" : "Add Affiliation";
  const searchPlaceholder =
    direction === "roster" ? "Search the library for a member to add..." : "Search the library for a group to add...";

  // Shared "Suggest Members via AI" action — only meaningful for the
  // roster direction (asking the AI for members of a group, not
  // groups someone is a member of). Surfaced at the List level (for
  // the empty-roster case) AND on every row's ActionPanel via this
  // shared element. Hidden when the user doesn't have Raycast AI
  // access (encoded in aiEnabled above) — AI.ask would just throw.
  const aiSuggestAction = aiEnabled ? (
    <Action
      // eslint-disable-next-line @raycast/prefer-title-case
      title="Suggest Members via AI"
      icon={Icon.Stars}
      shortcut={{ modifiers: ["cmd"], key: "s" }}
      onAction={triggerAi}
    />
  ) : null;

  return (
    <List
      navigationTitle={navTitle}
      isLoading={rosterLoading || isSearching}
      searchBarPlaceholder={searchPlaceholder}
      onSearchTextChange={setSearchText}
      filtering={false}
      actions={aiSuggestAction ? <ActionPanel>{aiSuggestAction}</ActionPanel> : undefined}
    >
      {rosterRows.length > 0 && (
        <List.Section title={rosterSectionTitle}>
          {rosterRows.map((r) => (
            <List.Item
              key={`roster-${r.artistId}`}
              icon={r.isPhantom === 1 ? Icon.PersonCircle : Icon.Person}
              title={r.artist}
              accessories={r.isPhantom === 1 ? [{ tag: { value: "No Music", color: Color.SecondaryText } }] : []}
              actions={
                <ActionPanel>
                  <Action
                    title={rowRemoveTitle}
                    icon={Icon.Trash}
                    style={Action.Style.Destructive}
                    shortcut={{ modifiers: ["ctrl"], key: "x" }}
                    onAction={() => remove(r.artistId, r.artist)}
                  />
                  {aiSuggestAction}
                </ActionPanel>
              }
            />
          ))}
        </List.Section>
      )}

      {trimmedSearch.length === 0 ? (
        <List.Section title="Matches in Library">
          <List.Item
            icon={Icon.MagnifyingGlass}
            title="Start typing to see results..."
            actions={aiSuggestAction ? <ActionPanel>{aiSuggestAction}</ActionPanel> : undefined}
          />
        </List.Section>
      ) : (
        candidates.length > 0 && (
          <List.Section title="Matches in Library">
            {candidates.map((c) => (
              <List.Item
                key={`cand-${c.artistId}`}
                icon={c.isPhantom ? Icon.PersonCircle : Icon.Person}
                title={c.artist}
                accessories={[{ text: pluralize(c.albumCount, "Album") }]}
                actions={
                  <ActionPanel>
                    <Action title={addActionTitle} icon={Icon.Link} onAction={() => add(c)} />
                    {aiSuggestAction}
                  </ActionPanel>
                }
              />
            ))}
          </List.Section>
        )
      )}

      <List.Section title="Create New">
        <List.Item
          icon={Icon.Plus}
          title={trimmedSearch.length > 0 ? `Create Artist "${trimmedSearch}"` : "Create New Profile…"}
          actions={
            <ActionPanel>
              <Action.Push
                title="Continue"
                icon={Icon.PlusCircle}
                target={
                  <CreatePhantomArtistForm
                    initialName={trimmedSearch}
                    currentArtist={artist}
                    direction={direction}
                    onComplete={revalidate}
                  />
                }
              />
              {aiSuggestAction}
            </ActionPanel>
          }
        />
      </List.Section>

      {direction === "roster" && aiMatches.length > 0 && (
        <List.Section title="✨ AI Matches in Library" subtitle={`${aiMatches.length}`}>
          {aiMatches.map((r) => {
            const display = r.displayName ?? r.name;
            return (
              <List.Item
                key={`ai-match-${r.name}`}
                icon={r.isPhantom ? Icon.PersonCircle : Icon.Person}
                title={display}
                subtitle={r.displayName ? `matched AI's "${r.name}"` : undefined}
                accessories={
                  r.isPhantom
                    ? [{ tag: { value: "Existing Profile", color: Color.SecondaryText } }]
                    : [{ text: pluralize(r.albumCount, "Album") }]
                }
                actions={
                  <ActionPanel>
                    <Action
                      title={addActionTitle}
                      icon={Icon.Link}
                      onAction={() => add({ artistId: r.artistId as string, artist: display })}
                    />
                    {aiSuggestAction}
                  </ActionPanel>
                }
              />
            );
          })}
        </List.Section>
      )}

      {direction === "roster" && aiMissing.length > 0 && (
        <List.Section title="✨ AI Suggestions to Create" subtitle={`${aiMissing.length}`}>
          {aiMissing.map((r) => (
            <List.Item
              key={`ai-missing-${r.name}`}
              icon={Icon.PlusCircle}
              title={r.name}
              accessories={[{ tag: { value: "New Profile", color: Color.Orange } }]}
              actions={
                <ActionPanel>
                  <Action title="Add to Roster (Create Profile)" icon={Icon.Plus} onAction={() => addMissing(r)} />
                  {aiSuggestAction}
                </ActionPanel>
              }
            />
          ))}
        </List.Section>
      )}
    </List>
  );
}

function buildRosterMembersQuery(groupId: string): string {
  return `
    WITH lhs_ids AS (${aliasExpandSelect(groupId)})
    SELECT
      m.member_id AS artistId,
      ${resolveArtistNameExpr("m.member_id")} AS artist,
      (m.member_id IN (SELECT id FROM phantom_artists)) AS isPhantom
    FROM artist_memberships m
    WHERE m.group_id IN (SELECT id FROM lhs_ids)
    ORDER BY artist COLLATE NOCASE
  `;
}

function buildAffiliationGroupsQuery(memberId: string): string {
  return `
    WITH lhs_ids AS (${aliasExpandSelect(memberId)})
    SELECT
      m.group_id AS artistId,
      ${resolveArtistNameExpr("m.group_id")} AS artist,
      (m.group_id IN (SELECT id FROM phantom_artists)) AS isPhantom
    FROM artist_memberships m
    WHERE m.member_id IN (SELECT id FROM lhs_ids)
    ORDER BY artist COLLATE NOCASE
  `;
}

// Alias-expand BOTH sides of the comparison:
//
//   1. lhs_ids: the page-artist's artistId across all its alias siblings,
//      so memberships keyed against any alias variant match.
//
//   2. raw_edges: the directly-stored otherId for each matching membership.
//
//   3. The final SELECT broadcasts each raw_edges row across its alias
//      family (the alias group UUID, sibling artist_ids, and — if the
//      stored value IS itself a group UUID — the underlying member
//      artist_ids). Necessary because the picker buckets rows via
//      COALESCE(g.id, a.artistId) so the candidate's artistId is the
//      alias group UUID, but memberships may have been stored against
//      the raw display_artist_id (Search Music's swiftSearch path) or
//      the group UUID (Browse Artists / dashboard path) depending on
//      where the user added them. Without broadcasting, an already-
//      added artist keeps appearing in Matches in Library whenever the
//      stored form doesn't match the picker's form.
function buildExistingEdgesQuery(artistId: string, direction: "roster" | "affiliations"): string {
  const rawEdgesSelect =
    direction === "roster"
      ? `SELECT DISTINCT member_id AS rawId FROM artist_memberships WHERE group_id IN (SELECT id FROM lhs_ids)`
      : `SELECT DISTINCT group_id AS rawId FROM artist_memberships WHERE member_id IN (SELECT id FROM lhs_ids)`;
  return `
    WITH lhs_ids AS (${aliasExpandSelect(artistId)}),
    raw_edges AS (${rawEdgesSelect})
    SELECT rawId AS otherId FROM raw_edges
    UNION SELECT artist_id AS otherId FROM artist_links WHERE canonical_id IN (
      SELECT canonical_id FROM artist_links WHERE artist_id IN (SELECT rawId FROM raw_edges)
    )
  `;
}
