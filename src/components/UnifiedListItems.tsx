import { Action, ActionPanel, Color, Icon, List } from "@raycast/api";
import { memo, useState } from "react";
import { useQueuedFlash } from "../hooks/useQueuedFlash";
import { SongRow, AlbumRow, PlaylistRow, ArtistRow, UnifiedItem } from "../lib/types";
import type { PlayMode } from "../lib/play-mode";
import { getAlbumArtworkUrl, useArtistArtwork } from "../lib/artwork";
import { DebugActions } from "../lib/debug-log";
import { CacheActions } from "./CacheActions";
import {
  SongItemActions,
  SongItemActionsWithAlbumLovedLookup,
  AlbumItemActions,
  PlaylistItemActions,
  ArtistItemActions,
} from "./ItemActions";
import { fitSongRow, formatAka, formatDuration, pluralize, ratingAccessory } from "../lib/format";
import type { ShortcutInstalledStatus } from "../queue/useShortcutInstalled";

// Rerolls a --sort:random/shuffle browse. ⌘⇧M matches the app-wide shuffle gesture
// (Shuffle Tracks elsewhere); safe here because that action is gated on onShuffle,
// which the unified search view never supplies — so search rows have no ⌘⇧M yet.
// Same key on every row so it's reachable wherever the cursor sits; rendered only
// when the query actually requests shuffle.
function ReshuffleAction({ onReshuffle }: { onReshuffle?: () => void }) {
  if (!onReshuffle) return null;
  return (
    <Action
      title="Reshuffle"
      icon={Icon.Shuffle}
      shortcut={{ modifiers: ["cmd", "shift"], key: "m" }}
      onAction={onReshuffle}
    />
  );
}

export function UnifiedListItem({
  item,
  isSelected,
  mode,
  debugMode,
  playAlbumsInOrder,
  autoShufflePlaylists,
  shortcutInstalled,
  searchText,
  onSnapshot,
  onMarkCutoff,
  onReshuffle,
  onExport,
  rank,
  onTrackSelection,
}: {
  item: UnifiedItem;
  /** True only for the row the cursor is on. Rows mount their (heavy) ActionPanel
   * ONLY when selected — 500 rows × ~12 actions is ~16MB/page otherwise. */
  isSelected: boolean;
  mode: PlayMode;
  /** Hoisted from the view parent so the dispatcher (one instance per row)
   * doesn't repeatedly call getPreferenceValues. */
  debugMode: boolean;
  playAlbumsInOrder: boolean;
  autoShufflePlaylists: boolean;
  shortcutInstalled: ShortcutInstalledStatus;
  searchText: string;
  onSnapshot: () => void;
  /** Stable (debug-only) cutoff recorder + this row's 1-based rank, kept as
   * separate props (not a pre-bound closure) so the memo'd rows stay stable. */
  onMarkCutoff?: (rank: number) => void;
  /** Reroll the shuffle order. Present only when the query requests
   * --sort:random/shuffle; renders a Reshuffle action on every row. */
  onReshuffle?: () => void;
  /** Open the Export Song Results form. Present only when the results contain
   * songs; renders an export action on every row. */
  onExport?: () => void;
  rank: number;
  onTrackSelection: (id: string, type: "song" | "album" | "playlist" | "artist", query: string) => void;
}) {
  switch (item.type) {
    case "song":
      return (
        <UnifiedSongItem
          song={item.data}
          isSelected={isSelected}
          mode={mode}
          shortcutInstalled={shortcutInstalled}
          id={`song-${item.data.id}`}
          showDebugActions={debugMode}
          searchText={searchText}
          onSnapshot={onSnapshot}
          onMarkCutoff={onMarkCutoff}
          onReshuffle={onReshuffle}
          onExport={onExport}
          rank={rank}
          onTrackSelection={onTrackSelection}
        />
      );
    case "album":
      return (
        <UnifiedAlbumItem
          album={item.data}
          isSelected={isSelected}
          mode={mode}
          playAlbumsInOrder={playAlbumsInOrder}
          shortcutInstalled={shortcutInstalled}
          showDebugActions={debugMode}
          searchText={searchText}
          onSnapshot={onSnapshot}
          onMarkCutoff={onMarkCutoff}
          onReshuffle={onReshuffle}
          onExport={onExport}
          rank={rank}
          onTrackSelection={onTrackSelection}
        />
      );
    case "playlist":
      return (
        <UnifiedPlaylistItem
          playlist={item.data}
          isSelected={isSelected}
          mode={mode}
          autoShufflePlaylists={autoShufflePlaylists}
          shortcutInstalled={shortcutInstalled}
          showDebugActions={debugMode}
          searchText={searchText}
          onSnapshot={onSnapshot}
          onMarkCutoff={onMarkCutoff}
          onReshuffle={onReshuffle}
          onExport={onExport}
          rank={rank}
          onTrackSelection={onTrackSelection}
        />
      );
    case "artist":
      return (
        <UnifiedArtistItem
          artist={item.data}
          isSelected={isSelected}
          showDebugActions={debugMode}
          searchText={searchText}
          onSnapshot={onSnapshot}
          onMarkCutoff={onMarkCutoff}
          onReshuffle={onReshuffle}
          onExport={onExport}
          rank={rank}
          onTrackSelection={onTrackSelection}
        />
      );
  }
}

/** Common props shared between UnifiedSongItem (does its own album-isLoved
 * lookup per row) and UnifiedSongItemBatched (consumes a pre-resolved
 * value). Split exists so long lists like TrackList can avoid the per-row
 * usePromise that's expensive at 1000s of rows. */
type UnifiedSongItemCommonProps = {
  song: SongRow;
  /** Gate the ActionPanel: mount it only for the selected row. Optional so
   * callers that don't track selection (TrackList's batched rows) keep showing
   * actions — undefined is treated as "show". */
  isSelected?: boolean;
  mode: PlayMode;
  shortcutInstalled: ShortcutInstalledStatus;
  id?: string;
  isAlbumView?: boolean;
  showDebugActions?: boolean;
  searchText?: string;
  onSnapshot?: () => void;
  onMarkCutoff?: (rank: number) => void;
  onReshuffle?: () => void;
  onExport?: () => void;
  rank?: number;
  onTrackSelection?: (id: string, type: "song", query: string) => void;
  onShuffle?: () => void;
  onResetOrder?: () => void;
};

// memo gates the re-render that happens on every parent re-render (pagination
// tick, search keystroke, mode change, shuffle toggle). Rows whose props are
// shallow-equal to the previous render skip allocating a fresh ActionPanel
// tree + closures — the biggest churn lever against Raycast's 100MB
// pagination throttle on long tracklists. All props passed by callers are
// either primitives, useCallback-stable, or references that survive across
// renders (song from a stable tracks array, isAlbumLoved from a memoized
// map), so the default shallow comparison is correct.
export const UnifiedSongItem = memo(function UnifiedSongItem(props: UnifiedSongItemCommonProps) {
  return <UnifiedSongItemInner {...props} actionsRenderer="lookup" />;
});

/** Long-list variant — caller passes pre-resolved `isAlbumLoved` so we can
 * use SongItemActions directly with no per-row usePromise. */
export const UnifiedSongItemBatched = memo(function UnifiedSongItemBatched({
  isAlbumLoved,
  ...rest
}: UnifiedSongItemCommonProps & { isAlbumLoved: boolean | undefined }) {
  return <UnifiedSongItemInner {...rest} actionsRenderer="batched" isAlbumLoved={isAlbumLoved} />;
});

function UnifiedSongItemInner({
  song,
  isSelected,
  mode,
  shortcutInstalled,
  id,
  isAlbumView = false,
  showDebugActions = false,
  searchText,
  onSnapshot,
  onMarkCutoff,
  onReshuffle,
  onExport,
  rank,
  onTrackSelection,
  onShuffle,
  onResetOrder,
  actionsRenderer,
  isAlbumLoved,
}: UnifiedSongItemCommonProps & {
  actionsRenderer: "lookup" | "batched";
  isAlbumLoved?: boolean | undefined;
}) {
  const [isLoved, setIsLoved] = useState(!!song.isLoved);
  const { isQueued, flashQueued: onQueued } = useQueuedFlash();
  const artworkUrl = getAlbumArtworkUrl(song.albumId);

  // Extended tracks (playlist members not in the library) trade the "Song"
  // entity tag for "Extended", keeping the loved heart \u2014 favoriting works on
  // them (source-scoped) and round-trips through the Favorite Songs playlist.
  const isExtended = song.inLibrary === 0;
  const tagText = isQueued
    ? "\u2713 Queued"
    : isExtended
      ? isLoved
        ? "\u2665 Extended"
        : "Extended"
      : isLoved
        ? "\u2665 Song"
        : "Song";

  // Search view shows the album accessory, which Raycast V2 won't truncate \u2014 so
  // fit title/artist/album to the row width ourselves (display-only) to keep the
  // trailing duration + tag on-screen. Album view has no album accessory and
  // more room, so it renders raw. See fitSongRow.
  const display = isAlbumView ? null : fitSongRow(song.title, song.artist, song.album, tagText);
  const displayTitle = display?.title ?? song.title;
  const displayArtist = display?.artist ?? song.artist;

  const accessories: List.Item.Accessory[] = [];
  if (!isAlbumView) {
    const albumAccessory: List.Item.Accessory = { text: display?.album ?? song.album };
    // debugMode: hover the album to read the fit math. The decisive line is
    // FULL vs TRIMMED — FULL means we emitted the album at full width, so any
    // on-screen clip is Raycast truncating the accessory, not us. All in
    // glyph-width units (lowercase "n" = 1.0). See fitSongRow / FitDebug.
    const fit = display?.debug;
    if (showDebugActions && fit) {
      const used = fit.wantTitle + fit.wantArtist + fit.albumGrant;
      albumAccessory.tooltip =
        `${fit.trimmed ? "TRIMMED by us" : "FULL — any clip is Raycast"}\n` +
        `used ${used.toFixed(1)} / budget ${fit.budget.toFixed(1)}  reserved ${fit.reserved.toFixed(1)}\n` +
        `title ${fit.wantTitle.toFixed(1)}  artist ${fit.wantArtist.toFixed(1)}\n` +
        `album want ${fit.wantAlbum.toFixed(1)}  grant ${fit.albumGrant.toFixed(1)}`;
    }
    accessories.push(albumAccessory);
  }
  accessories.push({ text: formatDuration(song.duration) });
  if (isAlbumView && song.rating > 0) {
    accessories.push({ text: ratingAccessory(song.rating) });
  }
  if (isQueued) {
    accessories.push({ tag: { value: "\u2713 Queued", color: Color.Green } });
  } else if (isExtended) {
    accessories.push({
      tag: { value: isLoved ? "♥ Extended" : "Extended", color: Color.Purple },
      tooltip: "Extended: lives in your playlists but not in your library",
    });
  } else {
    accessories.push({ tag: { value: isLoved ? "\u2665 Song" : "Song", color: Color.Blue } });
  }

  const trackPrefix =
    isAlbumView && song.trackNumber && song.trackNumber > 0 ? `${String(song.trackNumber).padStart(2, "0")}. ` : "";

  return (
    <List.Item
      id={id}
      key={song.id}
      icon={artworkUrl ? { source: artworkUrl } : Icon.Music}
      title={`${trackPrefix}${displayTitle}`}
      subtitle={displayArtist}
      accessories={accessories}
      actions={
        isSelected === false ? undefined : (
          <ActionPanel>
            {actionsRenderer === "batched" ? (
              <SongItemActions
                song={song}
                mode={mode}
                shortcutInstalled={shortcutInstalled}
                isAlbumLoved={isAlbumLoved}
                searchText={searchText}
                onTrackSelection={onTrackSelection}
                onFavoriteChange={setIsLoved}
                onQueued={onQueued}
                hideViewAlbum={isAlbumView}
                onShuffle={onShuffle}
                onResetOrder={onResetOrder}
                onExport={onExport}
              />
            ) : (
              <SongItemActionsWithAlbumLovedLookup
                song={song}
                mode={mode}
                shortcutInstalled={shortcutInstalled}
                searchText={searchText}
                onTrackSelection={onTrackSelection}
                onFavoriteChange={setIsLoved}
                onQueued={onQueued}
                hideViewAlbum={isAlbumView}
                onShuffle={onShuffle}
                onResetOrder={onResetOrder}
                onExport={onExport}
              />
            )}
            <ReshuffleAction onReshuffle={onReshuffle} />
            {showDebugActions && onSnapshot && (
              <DebugActions onSnapshot={onSnapshot} onMarkCutoff={onMarkCutoff} cutoffRank={rank} />
            )}
            {showDebugActions && <CacheActions />}
          </ActionPanel>
        )
      }
    />
  );
}

// Memoized like UnifiedSongItem — WITHOUT this, every parent re-render (e.g. a
// selection change) re-renders ALL album rows synchronously, and that burst
// blocks the event loop long enough to drop the user's next rapid keypress
// (queueing albums in quick succession only registered the first; songs were
// memoized so they were immune). The dispatcher passes stable prop refs, so the
// shallow memo compare skips all but the ~2 rows whose isSelected actually flips.
const UnifiedAlbumItem = memo(function UnifiedAlbumItem({
  album,
  isSelected,
  mode,
  playAlbumsInOrder,
  shortcutInstalled,
  showDebugActions = false,
  searchText,
  onSnapshot,
  onMarkCutoff,
  onReshuffle,
  onExport,
  rank,
  onTrackSelection,
}: {
  album: AlbumRow;
  isSelected: boolean;
  mode: PlayMode;
  playAlbumsInOrder: boolean;
  shortcutInstalled: ShortcutInstalledStatus;
  showDebugActions?: boolean;
  searchText: string;
  onSnapshot: () => void;
  onMarkCutoff?: (rank: number) => void;
  onReshuffle?: () => void;
  onExport?: () => void;
  rank?: number;
  onTrackSelection: (id: string, type: "album", query: string) => void;
}) {
  const [isLoved, setIsLoved] = useState(!!album.isLoved);
  const { isQueued, flashQueued: onQueued } = useQueuedFlash();
  const artworkUrl = getAlbumArtworkUrl(album.id);

  return (
    <List.Item
      id={`album-${album.id}`}
      key={album.id}
      icon={artworkUrl ? { source: artworkUrl } : Icon.Cd}
      title={album.title}
      subtitle={album.artist}
      accessories={[
        { text: `${album.trackCount} tracks` },
        isQueued
          ? { tag: { value: "\u2713 Queued", color: Color.Green } }
          : { tag: { value: isLoved ? "\u2665 Album" : "Album", color: Color.Purple } },
      ]}
      actions={
        isSelected === false ? undefined : (
          <ActionPanel>
            <AlbumItemActions
              album={album}
              mode={mode}
              playAlbumsInOrder={playAlbumsInOrder}
              shortcutInstalled={shortcutInstalled}
              searchText={searchText}
              onTrackSelection={onTrackSelection}
              onFavoriteChange={() => setIsLoved((prev) => !prev)}
              onQueued={onQueued}
              onExport={onExport}
            />
            <ReshuffleAction onReshuffle={onReshuffle} />
            {showDebugActions && onSnapshot && (
              <DebugActions onSnapshot={onSnapshot} onMarkCutoff={onMarkCutoff} cutoffRank={rank} />
            )}
            {showDebugActions && <CacheActions />}
          </ActionPanel>
        )
      }
    />
  );
});

// Memoized like the song + album rows — same re-render-storm keypress-drop bug.
const UnifiedPlaylistItem = memo(function UnifiedPlaylistItem({
  playlist,
  isSelected,
  mode,
  autoShufflePlaylists,
  shortcutInstalled,
  showDebugActions = false,
  searchText,
  onSnapshot,
  onMarkCutoff,
  onReshuffle,
  onExport,
  rank,
  onTrackSelection,
}: {
  playlist: PlaylistRow;
  isSelected: boolean;
  mode: PlayMode;
  autoShufflePlaylists: boolean;
  shortcutInstalled: ShortcutInstalledStatus;
  showDebugActions?: boolean;
  searchText: string;
  onSnapshot: () => void;
  onMarkCutoff?: (rank: number) => void;
  onReshuffle?: () => void;
  onExport?: () => void;
  rank?: number;
  onTrackSelection: (id: string, type: "playlist", query: string) => void;
}) {
  const { isQueued, flashQueued: onQueued } = useQueuedFlash();
  const artworkUrl = getAlbumArtworkUrl(playlist.artworkAlbumId ?? undefined);

  return (
    <List.Item
      id={`playlist-${playlist.id}`}
      key={playlist.id}
      icon={artworkUrl ? { source: artworkUrl } : playlist.kind === "smart" ? Icon.Gear : Icon.List}
      title={playlist.title}
      accessories={[
        { text: `${playlist.trackCount} track${playlist.trackCount === 1 ? "" : "s"}` },
        isQueued
          ? { tag: { value: "\u2713 Queued", color: Color.Green } }
          : { tag: { value: playlist.kind === "smart" ? "\u2699 Smart Playlist" : "Playlist", color: Color.Orange } },
      ]}
      actions={
        isSelected === false ? undefined : (
          <ActionPanel>
            <PlaylistItemActions
              playlist={playlist}
              mode={mode}
              autoShufflePlaylists={autoShufflePlaylists}
              shortcutInstalled={shortcutInstalled}
              searchText={searchText}
              onTrackSelection={onTrackSelection}
              onQueued={onQueued}
              onExport={onExport}
            />
            <ReshuffleAction onReshuffle={onReshuffle} />
            {showDebugActions && onSnapshot && (
              <DebugActions onSnapshot={onSnapshot} onMarkCutoff={onMarkCutoff} cutoffRank={rank} />
            )}
            {showDebugActions && <CacheActions />}
          </ActionPanel>
        )
      }
    />
  );
});

// Memoized like the song + album rows — same re-render-storm keypress-drop bug.
export const UnifiedArtistItem = memo(function UnifiedArtistItem({
  artist,
  isSelected,
  showDebugActions = false,
  searchText,
  onSnapshot,
  onMarkCutoff,
  onReshuffle,
  onExport,
  rank,
  onTrackSelection,
}: {
  artist: ArtistRow;
  isSelected?: boolean;
  showDebugActions?: boolean;
  searchText?: string;
  onSnapshot?: () => void;
  onMarkCutoff?: (rank: number) => void;
  onReshuffle?: () => void;
  onExport?: () => void;
  rank?: number;
  onTrackSelection?: (id: string, type: "artist", query: string) => void;
}) {
  const artworkUrl = useArtistArtwork(artist.artist, artist.aliasNames);

  // `aliasNames` is server-filtered (Swift's meaningfullyDifferentAliases)
  // so we only get real stage-name variants here — formatting drift like
  // "Malik B." / "Malik B" has already been dropped upstream.
  const aka = formatAka(artist.aliasNames ?? []);

  return (
    <List.Item
      id={`artist-${artist.artistId}`}
      key={artist.artistId}
      icon={artworkUrl ? { source: artworkUrl } : Icon.Person}
      title={artist.artist}
      subtitle={aka}
      accessories={[{ text: pluralize(artist.albumCount, "album") }, { tag: { value: "Artist", color: Color.Green } }]}
      actions={
        isSelected === false ? undefined : (
          <ActionPanel>
            <ArtistItemActions
              artist={artist}
              searchText={searchText}
              onTrackSelection={onTrackSelection}
              onExport={onExport}
            />
            <ReshuffleAction onReshuffle={onReshuffle} />
            {showDebugActions && onSnapshot && (
              <DebugActions onSnapshot={onSnapshot} onMarkCutoff={onMarkCutoff} cutoffRank={rank} />
            )}
            {showDebugActions && <CacheActions />}
          </ActionPanel>
        )
      }
    />
  );
});
