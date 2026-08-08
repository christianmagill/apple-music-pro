import { Action, ActionPanel, Icon, getPreferenceValues, List, showToast, Toast, useNavigation } from "@raycast/api";
import { usePromise } from "@raycast/utils";
import { useCallback, useEffect, useRef, useState } from "react";
import { Preferences, ScoredUnifiedItem } from "../lib/types";
import { usePlayMode, ListPlayModeDropdown } from "../lib/play-mode";
import { DebugActions, SnapshotNoteForm, recordCutoffMark } from "../lib/debug-log";
import { CacheActions } from "./CacheActions";
import { UnifiedListItem } from "./UnifiedListItems";
import { ExportPlaylistForm } from "./ExportPlaylistForm";
import { swiftSearch } from "../lib/swift-search";
import { filterIssues, committedIssues, issueToast } from "../lib/filter-syntax";
import { getLibraryDbPath } from "../lib/db";
import { recordSelection } from "swift:../../swift";
import { useShortcutInstalled } from "../queue/useShortcutInstalled";
import { useForcedSelection } from "../hooks/useForcedSelection";

const dbPath = getLibraryDbPath();
// Read prefs at module level so the UnifiedListItem dispatcher (called once
// per row) doesn't repeat the call on every item.
const { debugMode, playAlbumsInOrder, autoShufflePlaylists } = getPreferenceValues<Preferences>();

// Selection tracking is fire-and-forget: it feeds the query-selection ranking
// boost asynchronously, so we never want to block the user's navigation on the
// write or surface its failure as a toast — a missed selection just means one
// less data point for ranking, not a broken interaction.
function trackSelection(id: string, type: "song" | "album" | "playlist" | "artist", query: string) {
  recordSelection(dbPath, id, type, query).catch(() => {});
}

// Rows fetched + rendered per chunk. We window the results the same way the
// long-playlist TrackList does (lib/shared-components.tsx): render ONE chunk at
// a time and swap it via "Load Previous/Next" rows, rather than Raycast's List
// `pagination` — that has reliability issues on long lists (the scroll-bottom
// trigger is flaky, and the 100MB memory monitor has a one-way throttle flag
// that wedges onLoadMore for the session; see the pagination-memory-bug note).
// Swapping REPLACES the visible set instead of accumulating, so memory stays
// flat no matter how deep a `--songs` browse goes. Each chunk is fetched from
// Swift by offset, so the whole library never loads at once.
const CHUNK_SIZE = 500;

// Debounce the query feeding the Swift search: a burst of keystrokes fires one
// search on the pause instead of one per character, which avoids the
// non-cancellable per-keystroke pile-up. The search bar text itself updates
// instantly regardless (Raycast owns it). Tune here.
const SEARCH_DEBOUNCE_MS = 120;

// How long the cursor must rest on a row before we mount its ActionPanel. During
// a held-arrow scroll the cursor outruns action mounting, and reacting to every
// step thrashes (parent re-render + mount/unmount per fly-by row). Waiting for the
// cursor to SETTLE mounts once, where you land. ~100ms is at the "feels instant"
// threshold; the tradeoff is a stop-then-immediate-Enter (<this) may miss. Tune.
const SELECTION_SETTLE_MS = 100;

// Stable per-row id. MUST match the `key` used on each rendered row so a forced
// selectedItemId resolves to a real row.
function unifiedItemId(item: ScoredUnifiedItem): string {
  return `${item.type}-${"id" in item.data ? item.data.id : item.data.artistId}`;
}

export function UnifiedSearchView() {
  const [searchText, setSearchText] = useState("");
  const [debouncedSearchText, setDebouncedSearchText] = useState("");
  const [mode, setMode] = usePlayMode();
  // Transient forced-selection target. Set ONLY to snap the cursor to the first
  // row when a new search resolves (effect below); the hook releases it on the
  // next tick so arrow navigation runs uncontrolled. Shared with TrackList.
  const [forcedSelectionId, setForcedSelectionId] = useForcedSelection();
  // Which row the cursor is on, tracked ONLY to gate action-panel rendering (we
  // mount the heavy ActionPanel for the selected row alone — see isSelected
  // threading below). This is deliberately NOT fed back into selectedItemId, so
  // selection stays uncontrolled for arrow-nav (no cursor-recentering jank). The
  // heap proved 500 rows of result data cost ~0.36MB, but mounting ~12 actions ×
  // 500 rows costs ~16MB/page — so gating actions on selection is the real lever.
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  // Debounced so a held-arrow scroll doesn't thrash mount/unmount — we commit the
  // selection (and mount that row's actions) only once the cursor settles.
  const selectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onSelectionChange = useCallback((id: string | null) => {
    clearTimeout(selectTimer.current);
    selectTimer.current = setTimeout(() => setSelectedId(id ?? undefined), SELECTION_SETTLE_MS);
  }, []);
  useEffect(() => () => clearTimeout(selectTimer.current), []);
  // Which CHUNK_SIZE window of results is on screen. Reset to 0 on a new query
  // (below). Load Previous/Next swap it, which re-fetches that window from Swift.
  const [chunkIndex, setChunkIndex] = useState(0);
  // Seeds --sort:random / --sort:shuffle. One large random integer per view mount
  // so a shuffled browse keeps a stable order across pagination; Reshuffle rerolls
  // it. Must be large (near 2^31): the browse ORDER BY scrambles by
  // (rowid * seed) % prime, and a small seed never wraps the modulus — the
  // "shuffle" would collapse to library order. Ignored by every non-random sort.
  const [seed, setSeed] = useState(() => Math.floor(Math.random() * 0x7ffffffe) + 1);
  const prevSearchRef = useRef(debouncedSearchText);
  const { push } = useNavigation();
  // Hoisted out of per-row ItemActions — see UnifiedListItems.tsx.
  const shortcutInstalled = useShortcutInstalled();

  // Debounce searchText → debouncedSearchText: fire the search on the pause,
  // not per keystroke (see SEARCH_DEBOUNCE_MS). The search bar text still
  // updates instantly — Raycast owns it; only the query we run lags slightly.
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearchText(searchText), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [searchText]);

  // A new query starts back at the first chunk.
  if (prevSearchRef.current !== debouncedSearchText) {
    prevSearchRef.current = debouncedSearchText;
    if (chunkIndex !== 0) setChunkIndex(0);
  }

  // Flag committed --filter typos (unknown key / bad value) in a single managed
  // toast, updated/hidden as the query changes. Runs on the debounced query and
  // exempts the token you're mid-typing (committedIssues), so it never nags on a
  // keystroke. filterIssues skips the Swift bridge unless the query has "--", so
  // ordinary searches pay nothing.
  const syntaxToast = useRef<Toast | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const flagged = committedIssues(debouncedSearchText, await filterIssues(debouncedSearchText));
      if (cancelled) return;
      if (flagged.length === 0) {
        syntaxToast.current?.hide();
        syntaxToast.current = null;
        return;
      }
      const { title, message } = issueToast(flagged);
      if (syntaxToast.current) {
        syntaxToast.current.title = title;
        syntaxToast.current.message = message;
      } else {
        syntaxToast.current = await showToast({ style: Toast.Style.Failure, title, message });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [debouncedSearchText]);
  // Dismiss the toast when leaving the view.
  useEffect(
    () => () => {
      syntaxToast.current?.hide();
    },
    [],
  );

  // Fetch just the current chunk (CHUNK_SIZE rows at chunkIndex's offset). Scored
  // search's ranked set is smaller than one chunk, so it always fits in chunk 0
  // (hasMore false → no chunk rows shown) and behaves exactly as before. The
  // filters-only browse path is what pages: `--songs` over a huge library returns
  // one window at a time, and swapping chunks replaces (never accumulates) the set.
  const { data, isLoading, error } = usePromise(
    async (query: string, chunk: number, shuffleSeed: number) => {
      if (!query) return { items: [] as ScoredUnifiedItem[], hasMore: false };
      const result = await swiftSearch(query, CHUNK_SIZE, chunk * CHUNK_SIZE, shuffleSeed);
      if (debugMode && chunk === 0) {
        console.log(`[SwiftSearch] "${query}" → ${result.totalCount} results in ${result.queryTimeMs}ms`);
      }
      return { items: result.items, hasMore: result.hasMore, totalCount: result.totalCount };
    },
    [debouncedSearchText, chunkIndex, seed],
  );

  if (error && debugMode) {
    console.error("[SwiftSearch] Error:", error);
  }

  const allResults = data?.items ?? [];
  const hasNextChunk = data?.hasMore ?? false;
  const hasPrevChunk = chunkIndex > 0;
  const totalCount = data?.totalCount ?? allResults.length;
  // Absolute index of the first visible row, for chunk-aware labels + the debug
  // cutoff marker, which keys ranks to the full result stream, not the chunk.
  const chunkOffset = chunkIndex * CHUNK_SIZE;
  // 1-based inclusive ranges (of `totalCount`) for the Load Previous/Next rows.
  const shownEnd = chunkOffset + allResults.length; // last absolute index shown
  const prevRange = `Results ${(chunkOffset - CHUNK_SIZE + 1).toLocaleString()}–${chunkOffset.toLocaleString()} of ${totalCount.toLocaleString()}`;
  const nextEnd = Math.min(shownEnd + CHUNK_SIZE, totalCount);
  const nextIsFinal = nextEnd >= totalCount;
  const nextTitle = nextIsFinal ? "Load Remaining Results" : "Load Next Results";
  const nextRange = `Results ${(shownEnd + 1).toLocaleString()}–${nextEnd.toLocaleString()} of ${totalCount.toLocaleString()}`;

  const onLoadNextChunk = useCallback(() => setChunkIndex((c) => c + 1), []);
  const onLoadPrevChunk = useCallback(() => setChunkIndex((c) => Math.max(0, c - 1)), []);

  // Reroll the shuffle: a fresh large seed + back to the first window. Only wired
  // to rows when the query requests --sort:random / --sort:shuffle (the seed is
  // inert otherwise), so the Reshuffle action doesn't appear on ordinary searches.
  const isShuffle = /--sort:(random|shuffle)\b/i.test(debouncedSearchText);
  const reshuffle = useCallback(() => {
    setSeed(Math.floor(Math.random() * 0x7ffffffe) + 1);
    setChunkIndex(0);
  }, []);

  // Snap the cursor to the first result whenever a new chunk (or search) resolves.
  // Keyed on the first row's id, so it fires on query/chunk swaps but not on
  // unrelated re-renders (arrow navigation, ActionPanel churn).
  const firstResultId = allResults.length > 0 ? unifiedItemId(allResults[0]) : undefined;
  useEffect(() => {
    setForcedSelectionId(firstResultId);
  }, [firstResultId, setForcedSelectionId]);

  // The row callbacks below MUST be referentially stable, or they defeat the
  // per-row memo (UnifiedListItems) and rebuild every ActionPanel on every
  // keystroke/pagination tick — which also stops Raycast from stably registering
  // the nested debug-submenu shortcuts. We read the latest query/results through
  // a ref so the callbacks never need to change identity.
  // When the whole result set is already on screen (a scored search always fits
  // one chunk; a small browse can too), we can export directly from the loaded
  // rows. Otherwise (a large, windowed browse) the export form re-fetches the
  // full ordered id set from Swift.
  const fullyLoaded = chunkIndex === 0 && !hasNextChunk;
  // The export action only makes sense when there are songs to export. A song
  // browse's first page is all songs and a scored search holds its whole set, so
  // checking the loaded rows is reliable; album/artist/playlist-only browses have
  // no songs and hide it.
  const hasSongResults = allResults.some((i) => i.type === "song");

  const latest = useRef({ searchText, debouncedSearchText, allResults, seed, fullyLoaded });
  latest.current = { searchText, debouncedSearchText, allResults, seed, fullyLoaded };

  const handleSnapshot = useCallback(() => {
    push(<SnapshotNoteForm searchText={latest.current.searchText} results={latest.current.allResults} />);
  }, [push]);

  // Freeze the current search's song results into a playlist. Reads live state
  // through the ref so the callback stays referentially stable (per-row memo).
  const openExport = useCallback(() => {
    const { debouncedSearchText: q, seed: s, allResults: rows, fullyLoaded: loaded } = latest.current;
    const loadedSongIds = loaded
      ? rows.filter((i): i is Extract<ScoredUnifiedItem, { type: "song" }> => i.type === "song").map((i) => i.data.id)
      : null;
    push(<ExportPlaylistForm query={q} seed={s} loadedSongIds={loadedSongIds} />);
  }, [push]);

  // Mark where noise begins for the current query — saved to the debug log with
  // an auto-generated note. No form, no pop: the window stays open so the user
  // can keep picking/playing a track after labelling.
  const handleMarkCutoff = useCallback((rank: number) => {
    const { searchText: q, allResults: rows } = latest.current;
    recordCutoffMark(q, rows, rank);
    showToast({ style: Toast.Style.Success, title: `Cutoff marked at #${rank}`, message: q });
  }, []);

  return (
    <List
      isLoading={isLoading}
      searchBarPlaceholder="Search songs, albums, artists, playlists..."
      onSearchTextChange={setSearchText}
      searchBarAccessory={<ListPlayModeDropdown mode={mode} onChange={setMode} />}
      // Transient controlled selection: forcedSelectionId snaps the cursor to
      // the first row on a new search, then clears (see effects above) so arrow
      // navigation is uncontrolled and Raycast scrolls naturally instead of
      // re-centering the cursor mid-list. onSelectionChange RECORDS the cursor
      // row (to gate action rendering) but is NOT echoed back into
      // selectedItemId — echoing it is what re-introduces the recentering jank.
      selectedItemId={forcedSelectionId}
      onSelectionChange={onSelectionChange}
    >
      {!searchText && !isLoading && (
        <List.EmptyView
          title="Start typing to search"
          description="Search across songs, albums, artists, and playlists"
          actions={
            <ActionPanel>
              <CacheActions />
              {debugMode && <DebugActions onSnapshot={handleSnapshot} />}
            </ActionPanel>
          }
        />
      )}
      {hasPrevChunk && (
        <List.Item
          id="__chunk_prev"
          icon={Icon.ArrowUpCircle}
          title="Load Previous Results"
          subtitle={prevRange}
          actions={
            <ActionPanel>
              <Action title="Load Previous Results" icon={Icon.ArrowUpCircle} onAction={onLoadPrevChunk} />
            </ActionPanel>
          }
        />
      )}
      {allResults.map((item, index) => (
        <UnifiedListItem
          key={unifiedItemId(item)}
          item={item}
          isSelected={(selectedId ?? firstResultId) === unifiedItemId(item)}
          mode={mode}
          debugMode={debugMode}
          playAlbumsInOrder={playAlbumsInOrder}
          autoShufflePlaylists={autoShufflePlaylists}
          shortcutInstalled={shortcutInstalled}
          searchText={searchText}
          onSnapshot={handleSnapshot}
          onMarkCutoff={debugMode ? handleMarkCutoff : undefined}
          onReshuffle={isShuffle ? reshuffle : undefined}
          onExport={hasSongResults ? openExport : undefined}
          rank={chunkOffset + index + 1}
          onTrackSelection={trackSelection}
        />
      ))}
      {hasNextChunk && (
        <List.Item
          id="__chunk_next"
          icon={Icon.ArrowDownCircle}
          title={nextTitle}
          subtitle={nextRange}
          actions={
            <ActionPanel>
              <Action title={nextTitle} icon={Icon.ArrowDownCircle} onAction={onLoadNextChunk} />
            </ActionPanel>
          }
        />
      )}
    </List>
  );
}
