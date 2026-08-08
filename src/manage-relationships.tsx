import { Alert, ActionPanel, List, Toast, confirmAlert, showToast, useNavigation } from "@raycast/api";
import { useJobNotices } from "./hooks/useJobNotices";
import { useSQL, usePromise } from "@raycast/utils";
import { useMemo, useState } from "react";
import { ArtistRow } from "./lib/types";
import {
  approveRosterSuggestionsBulkInDb,
  getLibraryDbPath,
  type RosterApprovalBatchEntry,
  type RosterMemberSpec,
} from "./lib/db";
import { swiftListArtists } from "./lib/swift-search";
import { CacheGate } from "./components/CacheGate";
import { getSuggestedRosters, type SuggestedRoster } from "./artists/suggested-rosters";
import { BackupActions } from "./artists/BackupActions";
import { RelationshipsArtistItem } from "./artists/RelationshipsArtistItem";
import { SuggestedRosterRow } from "./artists/SuggestedRosterRow";
import { SplitArtistDashboardRow, type SplitArtistRow } from "./artists/SplitArtistDashboardRow";

const dbPath = getLibraryDbPath();

// Dashboard view aggregating every artist relationship in the library
// into five drill-in sections:
//   • Aliases           — artists that are the canonical row of an alias group
//   • Member Rosters    — artists that have one or more members
//   • Group Affiliations — artists that are members of one or more groups
//   • Split Artists     — artists with at least one album peeled to a phantom
//   • Suggested Rosters — auto-detected collab strings ("Black Thought
//                          & Danger Mouse") not yet wired up as rosters
//
// Each section's row renderer (RelationshipsArtistItem,
// SuggestedRosterRow, SplitArtistDashboardRow) lives in src/artists/.
export default function ManageRelationships() {
  useJobNotices();
  return (
    <CacheGate>
      <RelationshipsDashboard />
    </CacheGate>
  );
}

function RelationshipsDashboard() {
  const { push } = useNavigation();
  const [searchText, setSearchText] = useState("");
  // Controlled selection — only used for programmatic cursor moves
  // (e.g. after Approve Roster, jump to the next suggestion instead of
  // letting Raycast follow the newly-promoted row into Member Rosters).
  // onSelectionChange syncs the state for arrow-key navigation so the
  // user's manual cursor stays authoritative between programmatic moves.
  const [selectedRowId, setSelectedRowId] = useState<string | undefined>(undefined);
  // Full artist list from the same Swift path Browse Artists uses — collapsed
  // aliases + relationship counts, one source. (permissionView is sourced from
  // the splits useSQL below; the Swift bridge opens the DB directly.)
  const { data, isLoading } = usePromise(swiftListArtists, []);
  const {
    data: suggestionsData,
    isLoading: suggestionsLoading,
    revalidate: revalidateSuggestions,
  } = usePromise(getSuggestedRosters, []);
  const {
    data: splitsData,
    isLoading: splitsLoading,
    permissionView,
  } = useSQL<SplitArtistRow>(
    dbPath,
    `SELECT a.artist AS sourceName,
            COUNT(DISTINCT a.id) AS attributedAlbumCount,
            COUNT(DISTINCT maa.target_artist_id) AS profileCount
       FROM albums a
       JOIN manual_album_attributions maa ON maa.album_id = a.id
       GROUP BY a.artist
       ORDER BY a.artist COLLATE NOCASE`,
  );

  const artists: ArtistRow[] = useMemo(() => data ?? [], [data]);

  // Client-side filter on the artist's display name AND any aliased
  // names — so searching "yasiin" finds the Mos Def row when Yasiin Bey
  // is an alias of it.
  const filtered = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    if (!query) return artists;
    const tokens = query.split(/\s+/);
    return artists.filter((a) => {
      const haystacks = [a.artist.toLowerCase(), ...(a.aliasNames?.map((n) => n.toLowerCase()) ?? [])];
      return tokens.every((t) => haystacks.some((h) => h.includes(t)));
    });
  }, [artists, searchText]);

  const aliasArtists = useMemo(() => filtered.filter((a) => a.aliasGroupId), [filtered]);
  const groupArtists = useMemo(() => filtered.filter((a) => (a.memberCount ?? 0) > 0), [filtered]);
  const memberArtists = useMemo(() => filtered.filter((a) => (a.affiliationCount ?? 0) > 0), [filtered]);

  const splits = useMemo(() => splitsData ?? [], [splitsData]);
  const filteredSplits = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    if (!query) return splits;
    const tokens = query.split(/\s+/);
    return splits.filter((s) => {
      const hay = s.sourceName.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  }, [splits, searchText]);

  const suggestions = useMemo(() => suggestionsData ?? [], [suggestionsData]);
  const filteredSuggestions = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    if (!query) return suggestions;
    const tokens = query.split(/\s+/);
    return suggestions.filter((s) => {
      const haystacks = [s.collabName.toLowerCase(), ...s.members.map((m) => m.name.toLowerCase())];
      return tokens.every((t) => haystacks.some((h) => h.includes(t)));
    });
  }, [suggestions, searchText]);

  // Suggestions where at least one missing member is "known" (real
  // artist with albums OR pre-existing phantom — i.e. artistId is
  // set). These are the rows "Approve Without Creating Artists" can
  // actually act on — pure-speculation suggestions where every
  // missing member would need a phantom contribute zero to this
  // count.
  const approvableWithoutPhantomsCount = useMemo(
    () => filteredSuggestions.filter((s) => s.members.some((m) => !m.inRoster && m.artistId !== null)).length,
    [filteredSuggestions],
  );

  // Bridge call only — no toast, no revalidate. Callers manage the
  // surrounding UX. `phantomMode` toggles between the two bulk modes:
  //   "skip"  — only include name-matched (artistId !== null) missing
  //             members. Unknown names are left for a future pass.
  //   "create" — include every missing member; the bridge creates
  //             phantoms inline for name-only specs.
  // Already-in-roster members are filtered out entirely (no point
  // re-adding a row that's a no-op via INSERT OR IGNORE).
  async function bulkApproveCore(
    target: SuggestedRoster[],
    phantomMode: "skip" | "create",
  ): Promise<{ approved: number; skipped: number }> {
    if (target.length === 0) return { approved: 0, skipped: 0 };
    const entries: RosterApprovalBatchEntry[] = target
      .map((s) => {
        const missing = s.members.filter((m) => !m.inRoster);
        const specs: RosterMemberSpec[] = [];
        for (const m of missing) {
          if (m.artistId) {
            specs.push({ id: m.artistId });
          } else if (phantomMode === "create") {
            specs.push({ name: m.name });
          }
        }
        return { collabArtistId: s.collabArtistId, members: specs };
      })
      .filter((e) => e.members.length > 0);
    if (entries.length === 0) return { approved: 0, skipped: target.length };
    const summary = await approveRosterSuggestionsBulkInDb(entries);
    const match = summary.match(/approved (\d+), skipped (\d+)/);
    return {
      approved: match ? parseInt(match[1], 10) : 0,
      skipped: match ? parseInt(match[2], 10) : 0,
    };
  }

  // "Approve Without Creating Artists" — wire up all known-but-missing
  // members across every visible suggestion. Unknowns are left alone;
  // the affected suggestions stay visible afterwards if they still
  // have unmatched members (now as "Suggested Roster Additions" rows
  // waiting on phantom creation).
  async function approveWithoutCreatingArtists() {
    const count = approvableWithoutPhantomsCount;
    if (count === 0) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Nothing to approve without creating artists",
      });
      return;
    }
    const ok = await confirmAlert({
      title: `Approve ${count} Roster${count === 1 ? "" : "s"}?`,
      message:
        `This will wire up known members across ${count} suggestion${count === 1 ? "" : "s"} where the artist already exists in your library.\n` +
        "Unknown members will remain as pending additions.",
      primaryAction: { title: `Approve ${count} Roster${count === 1 ? "" : "s"}` },
    });
    if (!ok) return;
    const progress = await showToast({
      style: Toast.Style.Animated,
      title: `Approving ${count} roster${count === 1 ? "" : "s"}…`,
    });
    try {
      const result = await bulkApproveCore(filteredSuggestions, "skip");
      progress.style = Toast.Style.Success;
      progress.title = `Approved ${result.approved} roster${result.approved === 1 ? "" : "s"}`;
      progress.message = result.skipped > 0 ? `${result.skipped} skipped` : undefined;
    } catch (e) {
      progress.style = Toast.Style.Failure;
      progress.title = "Bulk approve failed";
      progress.message = String(e);
    }
    revalidateSuggestions();
  }

  // "Approve All & Create Missing Artists" — wire up every missing
  // member, creating phantoms inline for any name that doesn't match
  // an existing artist. Single pass — no cascade needed since the
  // suggestion list is now fully comprehensive from the start.
  async function approveAllAndCreate() {
    const count = filteredSuggestions.length;
    if (count === 0) {
      await showToast({ style: Toast.Style.Failure, title: "Nothing to approve" });
      return;
    }
    const newPhantomCount = filteredSuggestions.reduce(
      (n, s) => n + s.members.filter((m) => !m.inRoster && m.artistId === null).length,
      0,
    );
    const phantomLine =
      newPhantomCount > 0
        ? ` Warning: This will create ${newPhantomCount} new artist profile${newPhantomCount === 1 ? "" : "s"} for members that don't currently exist in your library.`
        : "";
    const ok = await confirmAlert({
      title: `Approve All ${count} Roster${count === 1 ? "" : "s"}?`,
      message: `This will approve all current suggestions.${phantomLine}`,
      primaryAction: {
        title: "Approve All",
        style: newPhantomCount > 0 ? Alert.ActionStyle.Destructive : Alert.ActionStyle.Default,
      },
    });
    if (!ok) return;
    const progress = await showToast({
      style: Toast.Style.Animated,
      title: `Approving ${count} roster${count === 1 ? "" : "s"}…`,
    });
    try {
      const result = await bulkApproveCore(filteredSuggestions, "create");
      progress.style = Toast.Style.Success;
      progress.title = `Approved ${result.approved} roster${result.approved === 1 ? "" : "s"}`;
      progress.message = result.skipped > 0 ? `${result.skipped} skipped` : undefined;
    } catch (e) {
      progress.style = Toast.Style.Failure;
      progress.title = "Bulk approve failed";
      progress.message = String(e);
    }
    revalidateSuggestions();
  }

  if (permissionView) return permissionView;

  return (
    <List
      isLoading={isLoading || suggestionsLoading || splitsLoading}
      navigationTitle="Manage Relationships"
      searchBarPlaceholder="Search artists, groups, or aliases..."
      onSearchTextChange={setSearchText}
      filtering={false}
      selectedItemId={selectedRowId}
      onSelectionChange={(id) => setSelectedRowId(id ?? undefined)}
      actions={
        <ActionPanel>
          <BackupActions push={push} />
        </ActionPanel>
      }
    >
      {aliasArtists.length > 0 && (
        <List.Section title="Aliases" subtitle={`${aliasArtists.length}`}>
          {aliasArtists.map((a) => (
            <RelationshipsArtistItem key={`alias-${a.artistId}`} artist={a} section="aliases" />
          ))}
        </List.Section>
      )}

      {groupArtists.length > 0 && (
        <List.Section title="Member Rosters" subtitle={`${groupArtists.length}`}>
          {groupArtists.map((a) => (
            <RelationshipsArtistItem key={`roster-${a.artistId}`} artist={a} section="rosters" />
          ))}
        </List.Section>
      )}

      {memberArtists.length > 0 && (
        <List.Section title="Group Affiliations" subtitle={`${memberArtists.length}`}>
          {memberArtists.map((a) => (
            <RelationshipsArtistItem key={`aff-${a.artistId}`} artist={a} section="affiliations" />
          ))}
        </List.Section>
      )}

      {filteredSplits.length > 0 && (
        <List.Section title="Split Artists" subtitle={`${filteredSplits.length}`}>
          {filteredSplits.map((s) => (
            <SplitArtistDashboardRow key={`split-${s.sourceName}`} row={s} />
          ))}
        </List.Section>
      )}

      {filteredSuggestions.length > 0 && (
        <List.Section title="Suggested Roster Additions" subtitle={`${filteredSuggestions.length}`}>
          {filteredSuggestions.map((s, idx) => {
            // Pass each row its NEXT sibling's row id so the direct-
            // Approve action can move the cursor down the list before
            // revalidate removes the just-approved row. Null on the
            // last suggestion — cursor lands wherever Raycast picks.
            const next = filteredSuggestions[idx + 1];
            const nextRowId = next ? `sug-${next.collabArtistId}` : null;
            return (
              <SuggestedRosterRow
                key={`sug-${s.collabArtistId}`}
                suggestion={s}
                nextSuggestionRowId={nextRowId}
                setSelectedRowId={setSelectedRowId}
                onMutated={revalidateSuggestions}
                approvableWithoutPhantomsCount={approvableWithoutPhantomsCount}
                totalSuggestionCount={filteredSuggestions.length}
                onApproveWithoutCreatingArtists={approveWithoutCreatingArtists}
                onApproveAllAndCreate={approveAllAndCreate}
              />
            );
          })}
        </List.Section>
      )}

      {!isLoading &&
        !suggestionsLoading &&
        !splitsLoading &&
        aliasArtists.length === 0 &&
        groupArtists.length === 0 &&
        memberArtists.length === 0 &&
        filteredSplits.length === 0 &&
        filteredSuggestions.length === 0 && (
          <List.EmptyView
            title={searchText ? "No matches" : "No relationships yet"}
            description={
              searchText
                ? "Try a different search term."
                : "Add an alias or membership from any artist's action panel to populate this dashboard."
            }
          />
        )}
    </List>
  );
}
