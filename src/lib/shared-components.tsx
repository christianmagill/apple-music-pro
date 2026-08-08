import { Action, ActionPanel, Icon, List } from "@raycast/api";
import { executeSQL, usePromise } from "@raycast/utils";
import { useCallback, useMemo, useState } from "react";
import { SongRow } from "./types";
import { getLibraryDbPath, escapeSQL } from "./db";
import { usePlayMode, ListPlayModeDropdown } from "./play-mode";
import { shuffled } from "./format";
import { UnifiedSongItemBatched } from "../components/UnifiedListItems";
import { useShortcutInstalled } from "../queue/useShortcutInstalled";
import { useForcedSelection } from "../hooks/useForcedSelection";

const dbPath = getLibraryDbPath();

export async function getAlbumTracks(albumId: string | null, albumTitle: string): Promise<SongRow[]> {
  if (albumId) {
    const escapedId = escapeSQL(albumId);
    const tracks = await executeSQL<SongRow>(
      dbPath,
      `SELECT * FROM songs WHERE albumId = '${escapedId}' AND inLibrary = 1 ORDER BY discNumber, trackNumber`,
    );
    if (tracks.length > 0) return tracks;
  }
  const escapedTitle = escapeSQL(albumTitle);
  return executeSQL<SongRow>(
    dbPath,
    `SELECT * FROM songs WHERE album = '${escapedTitle}' AND inLibrary = 1 ORDER BY discNumber, trackNumber`,
  );
}

// Chunk size for long-list windowing. We render the entire chunk in one
// shot rather than using Raycast's pagination — Raycast pagination has
// reliability issues on long lists (the scroll-bottom trigger doesn't
// always fire, and Raycast caps the extension at 100MB with a one-way
// throttle flag). 500 rows comfortably fits Raycast's memory budget
// (~2400-row ceiling proven earlier) with margin for search results,
// which bypass chunking and render as a single section. Larger chunks
// mean fewer Load Previous/Next clicks; smaller chunks mean snappier
// initial mount.
const CHUNK_SIZE = 500;

export function TrackList({
  tracks,
  title,
  isAlbumView = true,
}: {
  tracks: SongRow[];
  title: string;
  isAlbumView?: boolean;
}) {
  const [mode, setMode] = usePlayMode();
  const [shuffledTracks, setShuffledTracks] = useState<SongRow[] | null>(null);
  const [searchText, setSearchText] = useState("");
  const [chunkIndex, setChunkIndex] = useState(0);
  // Forced selection target for chunk-swap focus. Set only on chunk swaps; the
  // hook releases it on the next tick so Raycast manages selection naturally
  // (never echo user selection back in — see the hook). Shared with UnifiedSearchView.
  const [forcedSelectionId, setForcedSelectionId] = useForcedSelection();
  // Hoisted out of per-row SongItemActions.
  const shortcutInstalled = useShortcutInstalled();

  const isShuffled = shuffledTracks !== null;
  const displayTracks = shuffledTracks ?? tracks;

  // Batch the album-isLoved lookup once for every unique album in view rather
  // than per-row. For a 3000-track playlist that's one SELECT instead of 3000
  // individual usePromise calls — see precomputedIsAlbumLoved on SongItemActions.
  // (Artwork doesn't need batching: getAlbumArtworkUrl is a pure filesystem
  // lookup keyed by albumId, no SQL anywhere.)
  const uniqueAlbumIds = useMemo(() => {
    const set = new Set<string>();
    for (const t of tracks) if (t.albumId) set.add(t.albumId);
    return [...set];
  }, [tracks]);

  const { data: albumLovedMap } = usePromise(
    async (ids: string[]) => {
      if (ids.length === 0) return new Map<string, boolean>();
      const placeholders = ids.map((id) => `'${escapeSQL(id)}'`).join(",");
      const rows = await executeSQL<{ id: string; isLoved: number }>(
        dbPath,
        `SELECT id, isLoved FROM albums WHERE id IN (${placeholders})`,
      );
      return new Map(rows.map((r) => [r.id, r.isLoved === 1]));
    },
    [uniqueAlbumIds],
  );

  // Multi-disc albums render as `<List.Section title="Disc N">` groups.
  const multiDisc = useMemo(() => {
    if (!isAlbumView) return false;
    const discs = new Set(tracks.map((t) => t.discNumber || 1));
    return discs.size > 1;
  }, [tracks, isAlbumView]);

  // Search/filter applies globally across the entire playlist, not just
  // the current chunk. Result set is usually small enough that we render
  // it in one shot without chunking. Empty query → null sentinel so the
  // chunked path knows to render the current window.
  const filteredTracks = useMemo(() => {
    const query = searchText.trim().toLowerCase();
    if (!query) return null;
    const tokens = query.split(/\s+/);
    return displayTracks.filter((song) => {
      const haystack = `${song.title} ${song.artist} ${song.album}`.toLowerCase();
      return tokens.every((t) => haystack.includes(t));
    });
  }, [displayTracks, searchText]);

  const isSearching = filteredTracks !== null;

  // The visible list: search results if filtering, else the current chunk.
  // We render this in full (no pagination); chunks are sized to fit Raycast's
  // memory budget. `chunkOffset` is the absolute-index offset of the first
  // visible row — used to build stable row ids (`track-N`) so chunk-swap
  // selection targeting (selectedItemId) resolves correctly across windows.
  const chunkStart = chunkIndex * CHUNK_SIZE;
  const chunkEnd = Math.min(chunkStart + CHUNK_SIZE, displayTracks.length);
  const visibleTracks = isSearching ? filteredTracks! : displayTracks.slice(chunkStart, chunkEnd);
  const chunkOffset = isSearching ? 0 : chunkStart;

  const totalChunks = Math.max(1, Math.ceil(displayTracks.length / CHUNK_SIZE));
  const hasPrevChunk = !isSearching && chunkIndex > 0;
  const hasNextChunk = !isSearching && chunkIndex < totalChunks - 1;

  const onShuffle = useCallback(() => {
    setShuffledTracks(shuffled(tracks));
    setChunkIndex(0);
  }, [tracks]);

  const onResetOrder = useCallback(() => {
    setShuffledTracks(null);
    setChunkIndex(0);
  }, []);

  const onLoadNextChunk = useCallback(() => {
    const next = chunkIndex + 1;
    const nextStart = next * CHUNK_SIZE;
    setChunkIndex(next);
    // Focus the first song of the new chunk so browsing continues forward
    // adjacent to the Load Previous boundary at the top.
    setForcedSelectionId(`track-${nextStart}`);
  }, [chunkIndex]);

  const onLoadPrevChunk = useCallback(() => {
    const prev = chunkIndex - 1;
    const prevStart = prev * CHUNK_SIZE;
    const prevEnd = Math.min(prevStart + CHUNK_SIZE, displayTracks.length);
    setChunkIndex(prev);
    // Focus the last song of the previous chunk so the user lands adjacent
    // to the Load Next boundary at the bottom and can continue browsing
    // in either direction.
    setForcedSelectionId(`track-${prevEnd - 1}`);
  }, [chunkIndex, displayTracks.length]);

  // Total is free — the whole playlist is already in memory (displayTracks).
  const totalTracks = displayTracks.length.toLocaleString();
  const prevSubtitle = hasPrevChunk
    ? `Tracks ${((chunkIndex - 1) * CHUNK_SIZE + 1).toLocaleString()} to ${(chunkIndex * CHUNK_SIZE).toLocaleString()} of ${totalTracks}`
    : "";
  const nextChunkStart = chunkEnd + 1;
  const nextChunkEnd = Math.min(chunkEnd + CHUNK_SIZE, displayTracks.length);
  // "Remaining" when the next chunk is the final one (whether partial or full),
  // signalling to the user that there's nothing after it.
  const nextIsFinalChunk = hasNextChunk && chunkIndex + 1 === totalChunks - 1;
  const nextTitle = nextIsFinalChunk ? "Load Remaining Tracks" : "Load Next Tracks";
  const nextSubtitle = hasNextChunk
    ? `Tracks ${nextChunkStart.toLocaleString()} to ${nextChunkEnd.toLocaleString()} of ${totalTracks}`
    : "";

  return (
    <List
      navigationTitle={isShuffled ? `${title} (Shuffled)` : title}
      searchBarAccessory={<ListPlayModeDropdown mode={mode} onChange={setMode} />}
      filtering={false}
      onSearchTextChange={setSearchText}
      selectedItemId={forcedSelectionId}
    >
      {multiDisc ? (
        Array.from(
          visibleTracks.reduce((acc, song) => {
            const disc = song.discNumber || 1;
            if (!acc.has(disc)) acc.set(disc, []);
            acc.get(disc)!.push(song);
            return acc;
          }, new Map<number, SongRow[]>()),
        ).map(([disc, discTracks]) => (
          <List.Section key={disc} title={`Disc ${disc}`}>
            {discTracks.map((song, i) => (
              <UnifiedSongItemBatched
                key={`${song.id}-${i}`}
                song={song}
                mode={mode}
                shortcutInstalled={shortcutInstalled}
                isAlbumView={isAlbumView}
                onShuffle={onShuffle}
                onResetOrder={isShuffled ? onResetOrder : undefined}
                isAlbumLoved={albumLovedMap?.get(song.albumId)}
              />
            ))}
          </List.Section>
        ))
      ) : (
        <>
          {hasPrevChunk && (
            <List.Item
              id="__chunk_prev"
              icon={Icon.ArrowUpCircle}
              title="Load Previous Tracks"
              subtitle={prevSubtitle}
              actions={
                <ActionPanel>
                  <Action title="Load Previous Tracks" icon={Icon.ArrowUpCircle} onAction={onLoadPrevChunk} />
                </ActionPanel>
              }
            />
          )}
          {visibleTracks.map((song, i) => {
            const rowId = `track-${chunkOffset + i}`;
            return (
              <UnifiedSongItemBatched
                key={rowId}
                id={rowId}
                song={song}
                mode={mode}
                shortcutInstalled={shortcutInstalled}
                isAlbumView={isAlbumView}
                onShuffle={isAlbumView ? undefined : onShuffle}
                onResetOrder={!isAlbumView && isShuffled ? onResetOrder : undefined}
                isAlbumLoved={albumLovedMap?.get(song.albumId)}
              />
            );
          })}
          {hasNextChunk && (
            <List.Item
              id="__chunk_next"
              icon={Icon.ArrowDownCircle}
              title={nextTitle}
              subtitle={nextSubtitle}
              actions={
                <ActionPanel>
                  <Action title={nextTitle} icon={Icon.ArrowDownCircle} onAction={onLoadNextChunk} />
                </ActionPanel>
              }
            />
          )}
        </>
      )}
    </List>
  );
}
