import { Action, ActionPanel, getPreferenceValues, Grid, Icon, List, useNavigation } from "@raycast/api";
import { useJobNotices } from "./hooks/useJobNotices";
import { useSQL, usePromise } from "@raycast/utils";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AlbumRow, ArtistRow, Preferences } from "./lib/types";
import {
  aliasExpandSelect,
  aliasSiblingsExpand,
  getLibraryDbPath,
  albumDisplayColumns,
  ALBUM_DISPLAY_JOIN,
} from "./lib/db";
import { getAlbumArtworkUrl } from "./lib/artwork";
import { PlayMode, usePlayMode, ListPlayModeDropdown, GridPlayModeDropdown } from "./lib/play-mode";
import { AlbumItemActions } from "./components/ItemActions";
import { useShortcutInstalled, type ShortcutInstalledStatus } from "./queue/useShortcutInstalled";
import { ManageAliasesView } from "./artists/ManageAliasesView";
import { ManageMembershipsView } from "./artists/ManageMembershipsView";
import { SplitArtistView } from "./artists/SplitArtistView";
import { UnifiedArtistItem } from "./components/UnifiedListItems";
import { CacheGate } from "./components/CacheGate";
import { usePhantomRealDetection } from "./artists/usePhantomRealDetection";
import { swiftSearchArtists, swiftListArtists } from "./lib/swift-search";

const dbPath = getLibraryDbPath();
const { playAlbumsInOrder } = getPreferenceValues<Preferences>();

// Section 1 query — albums directly attributed to this artist (or any
// alias-group sibling). Matches the previous buildArtistAlbumsQuery
// behavior. Returns empty for phantoms (no rows in albums).
function buildOwnAlbumsQuery(artistId: string): string {
  return `
    SELECT ${albumDisplayColumns()} FROM albums a${ALBUM_DISPLAY_JOIN}
    WHERE a.artistId IN (${aliasExpandSelect(artistId)})
    ORDER BY a.title COLLATE NOCASE
  `;
}

// Section 2 query — albums by groups this artist is a member of.
// The lhs_ids CTE expands the input artistId across its alias group (or
// the underlying members if it IS the alias-group UUID), so an aliased
// identity correctly looks up memberships pointing at any of its raw IDs.
// target_groups_expanded then also captures alias siblings of each target
// group, ensuring that group's tagged albums all surface even when the
// group itself is aliased.
function buildGroupProjectsQuery(artistId: string): string {
  return `
    WITH lhs_ids AS (${aliasExpandSelect(artistId)}),
    target_groups AS (
      SELECT DISTINCT group_id AS id FROM artist_memberships WHERE member_id IN (SELECT id FROM lhs_ids)
    ),
    -- Alias siblings (members sharing a canonical_id) of any target_group id.
    target_groups_expanded AS (${aliasSiblingsExpand("SELECT id FROM target_groups")})
    SELECT DISTINCT ${albumDisplayColumns()} FROM albums a${ALBUM_DISPLAY_JOIN}
    WHERE a.artistId IN (SELECT id FROM target_groups_expanded)
    ORDER BY COALESCE(ca_disp.display_name, a.artist) COLLATE NOCASE, a.title COLLATE NOCASE
  `;
}

// Section 3 query — albums by members of this artist (when it's a group).
// Inverse of buildGroupProjectsQuery: walks memberships in the opposite
// direction.
function buildSoloProjectsQuery(artistId: string): string {
  return `
    WITH lhs_ids AS (${aliasExpandSelect(artistId)}),
    target_members AS (
      SELECT DISTINCT member_id AS id FROM artist_memberships WHERE group_id IN (SELECT id FROM lhs_ids)
    ),
    target_members_expanded AS (${aliasSiblingsExpand("SELECT id FROM target_members")})
    SELECT DISTINCT ${albumDisplayColumns()} FROM albums a${ALBUM_DISPLAY_JOIN}
    WHERE a.artistId IN (SELECT id FROM target_members_expanded)
    ORDER BY COALESCE(ca_disp.display_name, a.artist) COLLATE NOCASE, a.title COLLATE NOCASE
  `;
}

// Section 4 query — one transitive hop through the membership graph
// FROM self's members outward:
//   self → its members → those members' OTHER groups
//     e.g. The Roots → {Black Thought, Questlove, ...} → "Black Thought
//     & Danger Mouse" → that group's albums.
//
// Only fires when self has members of its own (i.e., self is a group).
// Pure solo artists with no roster get an empty section — we
// deliberately don't traverse FROM self's groups outward to co-members'
// solo work, because for sparsely-collaborative artists ("Blu" credited
// on a single "Deca & Blu" single) that surfaces the co-member's entire
// catalog ("Deca"'s solo discography) under self's page, which feels
// disproportionate to the actual connection. Keeping this section
// conservative — only groups that share a roster member with self.
//
// The final pass excludes any artistId already surfaced by sections
// 1-3 so this section is genuinely additional content, not duplication.
function buildMemberCollaborationsQuery(artistId: string): string {
  return `
    WITH lhs_ids AS (${aliasExpandSelect(artistId)}),
    -- self's members, alias-expanded.
    self_members AS (
      SELECT DISTINCT member_id AS id FROM artist_memberships WHERE group_id IN (SELECT id FROM lhs_ids)
    ),
    self_members_expanded AS (${aliasSiblingsExpand("SELECT id FROM self_members")}),
    affiliated_groups AS (
      -- Groups any self-member is ALSO in, excluding self.
      SELECT DISTINCT group_id AS id FROM artist_memberships
      WHERE member_id IN (SELECT id FROM self_members_expanded)
        AND group_id NOT IN (SELECT id FROM lhs_ids)
    ),
    target_ids_expanded AS (${aliasSiblingsExpand("SELECT id FROM affiliated_groups")}),
    -- self's own groups (the groups self is a member of), alias-expanded.
    -- Used only to filter out artistIds already surfaced by the Group
    -- Projects section.
    self_groups_expanded AS (${aliasSiblingsExpand(
      "SELECT DISTINCT group_id AS id FROM artist_memberships WHERE member_id IN (SELECT id FROM lhs_ids)",
    )}),
    -- Suppress artistIds already surfaced by Own / Group Projects / Solo
    -- Projects so this section doesn't double-list anything.
    exclude_ids AS (
      SELECT id FROM lhs_ids
      UNION SELECT id FROM self_groups_expanded
      UNION SELECT id FROM self_members_expanded
    )
    SELECT DISTINCT ${albumDisplayColumns()} FROM albums a${ALBUM_DISPLAY_JOIN}
    WHERE a.artistId IN (SELECT id FROM target_ids_expanded)
      AND a.artistId NOT IN (SELECT id FROM exclude_ids)
    ORDER BY COALESCE(ca_disp.display_name, a.artist) COLLATE NOCASE, a.title COLLATE NOCASE
  `;
}

export function ArtistAlbumsView({ artist }: { artist: ArtistRow }) {
  const [mode, setMode] = usePlayMode();
  const shortcutInstalled = useShortcutInstalled();
  const { push } = useNavigation();
  const own = useSQL<AlbumRow>(dbPath, buildOwnAlbumsQuery(artist.artistId));
  const groupProjects = useSQL<AlbumRow>(dbPath, buildGroupProjectsQuery(artist.artistId));
  const soloProjects = useSQL<AlbumRow>(dbPath, buildSoloProjectsQuery(artist.artistId));
  const memberCollabs = useSQL<AlbumRow>(dbPath, buildMemberCollaborationsQuery(artist.artistId));
  usePhantomRealDetection(artist.artistId);

  if (own.permissionView) return own.permissionView;

  const ownAlbums = own.data ?? [];
  const groupAlbums = groupProjects.data ?? [];
  const soloAlbums = soloProjects.data ?? [];
  const memberCollabAlbums = memberCollabs.data ?? [];
  const isLoading = own.isLoading || groupProjects.isLoading || soloProjects.isLoading || memberCollabs.isLoading;

  const placeholder =
    artist.aliasNames && artist.aliasNames.length > 0
      ? `Filter ${artist.artist} albums... (also: ${artist.aliasNames.join(", ")})`
      : `Filter ${artist.artist} albums...`;

  // Manage-action set tied to the artist this page represents. Surfaced
  // (a) as the top-level "no item selected" actions on the Grid and
  // (b) appended to the Albums section's own rows. Intentionally NOT
  // attached to the other sections (Group Projects / Solo Projects /
  // Member Collaborations) — those albums are by different artists, so
  // a "Manage Aliases" action targeting the page artist would read as
  // operating on the album's artist instead.
  const manageActions = (
    <>
      <Action
        title="Manage Aliases"
        icon={Icon.Cog}
        shortcut={{ modifiers: ["cmd", "shift"], key: "e" }}
        onAction={() => push(<ManageAliasesView artist={artist} />)}
      />
      <Action
        title="Manage Member Roster"
        icon={Icon.PersonCircle}
        onAction={() => push(<ManageMembershipsView artist={artist} direction="roster" />)}
      />
      <Action
        title="Manage Group Affiliations"
        icon={Icon.TwoPeople}
        onAction={() => push(<ManageMembershipsView artist={artist} direction="affiliations" />)}
      />
      {!artist.isPhantom && (
        <Action
          title="Split into Multiple Artists"
          icon={Icon.PersonLines}
          onAction={() => push(<SplitArtistView sourceArtistName={artist.artist} />)}
        />
      )}
    </>
  );

  return (
    <Grid
      navigationTitle={artist.artist}
      isLoading={isLoading}
      columns={5}
      searchBarPlaceholder={placeholder}
      searchBarAccessory={<GridPlayModeDropdown mode={mode} onChange={setMode} />}
      actions={<ActionPanel>{manageActions}</ActionPanel>}
    >
      {ownAlbums.length > 0 && (
        <Grid.Section title="Albums">
          {ownAlbums.map((album) => (
            <AlbumGridItem
              key={album.id}
              album={album}
              mode={mode}
              shortcutInstalled={shortcutInstalled}
              extraActions={manageActions}
            />
          ))}
        </Grid.Section>
      )}
      {groupAlbums.length > 0 && (
        <Grid.Section title="Group Projects">
          {groupAlbums.map((album) => (
            <AlbumGridItem key={`g-${album.id}`} album={album} mode={mode} shortcutInstalled={shortcutInstalled} />
          ))}
        </Grid.Section>
      )}
      {soloAlbums.length > 0 && (
        <Grid.Section title="Solo Projects">
          {soloAlbums.map((album) => (
            <AlbumGridItem key={`s-${album.id}`} album={album} mode={mode} shortcutInstalled={shortcutInstalled} />
          ))}
        </Grid.Section>
      )}
      {memberCollabAlbums.length > 0 && (
        <Grid.Section title="Member Collaborations">
          {memberCollabAlbums.map((album) => (
            <AlbumGridItem key={`c-${album.id}`} album={album} mode={mode} shortcutInstalled={shortcutInstalled} />
          ))}
        </Grid.Section>
      )}
    </Grid>
  );
}

function AlbumGridItem({
  album,
  mode,
  shortcutInstalled,
  extraActions,
}: {
  album: AlbumRow;
  mode: PlayMode;
  shortcutInstalled: ShortcutInstalledStatus;
  /** Extra actions appended to the album's action panel — used by the
   * Albums section to surface page-artist Manage actions alongside the
   * album-specific ones. */
  extraActions?: ReactNode;
}) {
  const artworkUrl = getAlbumArtworkUrl(album.id);

  return (
    <Grid.Item
      key={album.id}
      content={artworkUrl ? { source: artworkUrl } : Icon.Cd}
      title={album.title}
      subtitle={album.artist}
      actions={
        <ActionPanel>
          <AlbumItemActions
            album={album}
            mode={mode}
            playAlbumsInOrder={playAlbumsInOrder}
            shortcutInstalled={shortcutInstalled}
          />
          {extraActions}
        </ActionPanel>
      }
    />
  );
}

export default function BrowseArtists() {
  useJobNotices();
  return (
    <CacheGate>
      <ArtistListView />
    </CacheGate>
  );
}

const ARTIST_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 150;
const SEARCH_RESULT_LIMIT = 100;

function ArtistListView() {
  const [mode, setMode] = usePlayMode();
  const [visibleCount, setVisibleCount] = useState(ARTIST_PAGE_SIZE);
  const [searchText, setSearchText] = useState("");
  // Full alphabetical artist list from Swift — the SAME source as the search
  // box, so the browse list and search results carry identical collapsed
  // aliases and isPhantom. No SQL list / augmentation merge anymore.
  const { data: listData, isLoading } = usePromise(swiftListArtists, []);
  const allArtists = useMemo(() => listData ?? [], [listData]);

  // Debounce so the fuzzy bridge fires once after the user pauses,
  // not on every keystroke.
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    const handle = setTimeout(() => setDebouncedSearch(searchText.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [searchText]);

  // Swift fuzzy search when the user is typing.
  const { data: searchResults, isLoading: searchLoading } = usePromise(
    swiftSearchArtists,
    [debouncedSearch, SEARCH_RESULT_LIMIT],
    { execute: debouncedSearch.length > 0 },
  );

  // Two display modes:
  //   - empty search: paginated alphabetical browse list.
  //   - non-empty search: Swift fuzzy results in the engine's score order. NO
  //     length sort here — Browse Artists is discovery, not a relationship
  //     picker.
  // Both arrive from the same Swift artist path, so every row already has the
  // correct collapsed aliases + isPhantom — no per-row merge.
  const trimmedSearch = searchText.trim();
  const displayedArtists: ArtistRow[] = useMemo(() => {
    if (!debouncedSearch) return allArtists.slice(0, visibleCount);
    return searchResults ?? [];
  }, [allArtists, visibleCount, debouncedSearch, searchResults]);

  // Spinner state: typing through the debounce window OR the bridge
  // call is in flight. Falls back to the list's isLoading in browse mode.
  const isSearching = trimmedSearch.length > 0 && (trimmedSearch !== debouncedSearch || searchLoading);

  return (
    <List
      isLoading={isLoading || isSearching}
      searchBarPlaceholder="Filter artists..."
      searchBarAccessory={<ListPlayModeDropdown mode={mode} onChange={setMode} />}
      filtering={false}
      onSearchTextChange={setSearchText}
      pagination={
        !debouncedSearch
          ? {
              pageSize: ARTIST_PAGE_SIZE,
              hasMore: visibleCount < allArtists.length,
              onLoadMore: () => setVisibleCount((prev) => prev + ARTIST_PAGE_SIZE),
            }
          : undefined
      }
    >
      {displayedArtists.map((artist) => (
        <UnifiedArtistItem key={artist.artistId} artist={artist} />
      ))}
    </List>
  );
}
