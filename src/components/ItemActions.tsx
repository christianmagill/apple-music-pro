import { Action, Icon, showToast, Toast, useNavigation } from "@raycast/api";
import { usePromise, executeSQL } from "@raycast/utils";
import { useState } from "react";
import { SongRow, AlbumRow, PlaylistRow, ArtistRow } from "../lib/types";
import { ManageAliasesView } from "../artists/ManageAliasesView";
import { ManageMembershipsView } from "../artists/ManageMembershipsView";
import { SplitArtistView } from "../artists/SplitArtistView";
import type { PlayMode } from "../lib/play-mode";
import { getLibraryDbPath, escapeSQL, getAlbumTrackIds, getPlaylistTrackIds, loadSongsByIds } from "../lib/db";
import {
  playSongRow,
  playPlaylistByName,
  revealTrackInMusic,
  revealExtendedTrackInMusic,
  revealAlbumInMusic,
  revealPlaylistInMusic,
} from "../lib/applescript";
import { toggleAlbumFavorited } from "../lib/album-actions";
import { RatingSubmenu, FavoriteAction } from "./RatingActions";
import {
  queueTrackNext,
  queueTrackLater,
  queueAlbumNext,
  queueAlbumLater,
  queuePlaylistNext,
  queuePlaylistLater,
  playAlbumQueued,
  fireQueueDispatch,
} from "../queue/operations";
import { ShareActions } from "../lib/share";
import { TrackList, getAlbumTracks } from "../lib/shared-components";
import { PlaylistPicker } from "./PlaylistPicker";
import { ArtistAlbumsView } from "../browse-artists";
import { SongDetail } from "../view-current-song";

import type { ShortcutInstalledStatus } from "../queue/useShortcutInstalled";
import { showInstallAlert, showUpdateAlert } from "../queue/play-next-later-state";
import { confirmPlayWillClearQueue } from "../queue/play-warning";

// Freezes the current search's song results into a new playlist. Set-level (not
// row-scoped) — the same action rides every row so it's reachable wherever the
// cursor sits; the view supplies `onExport` only when the results contain songs.
// Placed just before the Share actions on song/album rows per the panel ordering.
function ExportSongResultsAction({ onExport }: { onExport?: () => void }) {
  if (!onExport) return null;
  return <Action title="Export Song Results to Playlist…" icon={Icon.SaveDocument} onAction={onExport} />;
}

const dbPath = getLibraryDbPath();

// --- Helpers ---

function modeOrderedActions(
  mode: PlayMode,
  playAction: React.JSX.Element,
  playNextAction: React.JSX.Element,
  playLaterAction: React.JSX.Element,
): React.JSX.Element[] {
  if (mode === "play-next") return [playNextAction, playAction, playLaterAction];
  if (mode === "play-later") return [playLaterAction, playAction, playNextAction];
  return [playAction, playNextAction, playLaterAction];
}

function enablePlayNextLaterAction() {
  return (
    <Action
      key="enable-queue-shortcut"
      title="Enable Play Next & Play Later"
      icon={Icon.PlusCircle}
      onAction={() => showInstallAlert()}
    />
  );
}

function updatePlayNextLaterAction() {
  return (
    <Action
      key="update-queue-shortcut"
      title="Update Play Next & Play Later Shortcut"
      icon={Icon.Download}
      onAction={() => showUpdateAlert()}
    />
  );
}

function playActions(
  installed: ShortcutInstalledStatus,
  mode: PlayMode,
  playAction: React.JSX.Element,
  playNextAction: React.JSX.Element,
  playLaterAction: React.JSX.Element,
): React.JSX.Element[] {
  // During "loading" we render Play Next/Later optimistically — the brief flash
  // of the un-installed Enable fallback would be more disruptive than showing
  // actions that briefly do nothing if the user clicks before the check resolves.
  if (installed === "not-installed") return [playAction, enablePlayNextLaterAction()];
  // "outdated" hides Play Next/Later: with versioned shortcut names, the
  // older copy in Shortcuts.app no longer matches UNIFIED_SHORTCUT, so a
  // queue invocation would fail with "shortcut not found". Force the user
  // through the Update flow before they can use Play Next/Later again.
  if (installed === "outdated") return [playAction, updatePlayNextLaterAction()];
  return modeOrderedActions(mode, playAction, playNextAction, playLaterAction);
}

// --- Song Actions ---

export function SongItemActions({
  song,
  mode,
  shortcutInstalled,
  isAlbumLoved: isAlbumLovedProp,
  searchText,
  onTrackSelection,
  onFavoriteChange,
  onQueued,
  hideViewDetails,
  hidePlayActions,
  hideViewAlbum,
  onShuffle,
  onResetOrder,
  onExport,
}: {
  song: SongRow;
  mode: PlayMode;
  /** Hoisted so the same global shortcut-install lookup isn't repeated as a
   * useState+useEffect pair per row. */
  shortcutInstalled: ShortcutInstalledStatus;
  /** Pre-resolved album-favorited state. Callers either batch via a single
   * SELECT at the view level (TrackList does this — albums.id IN (…)) or
   * use SongItemActionsWithAlbumLovedLookup which wraps a per-row
   * usePromise. Passing undefined just means the Favorite/Unfavorite label
   * shows the un-favorited state until the user toggles it. */
  isAlbumLoved: boolean | undefined;
  searchText?: string;
  onTrackSelection?: (id: string, type: "song", query: string) => void;
  onFavoriteChange?: (isLoved: boolean) => void;
  onQueued?: () => void;
  hideViewDetails?: boolean;
  hidePlayActions?: boolean;
  hideViewAlbum?: boolean;
  onShuffle?: () => void;
  onResetOrder?: () => void;
  /** Present only in the search results view, and only when the results contain
   * songs — opens the Export Song Results form. */
  onExport?: () => void;
}) {
  const [isLoved, setIsLoved] = useState(!!song.isLoved);
  const [rating, setRating] = useState(song.rating ?? 0);
  const { push } = useNavigation();
  // Optimistic local override so the icon flips immediately on toggle without
  // waiting for the parent to refetch.
  const [isAlbumLovedLocal, setIsAlbumLovedLocal] = useState<boolean | undefined>(undefined);
  const isAlbumLoved = isAlbumLovedLocal ?? isAlbumLovedProp;
  // Extended tracks (playlist members not in the library): rating and album
  // actions don't apply — rating is scripting-refused on shared tracks and the
  // album only exists as metadata. Favoriting DOES work (source-scoped, see
  // setExtendedSongFavorited); play / reveal / add-to-playlist route through
  // source-playlist scoping too, and Play Next/Later work as-is (the queue
  // drainer resolves the source itself).
  const isExtended = song.inLibrary === 0;

  function track() {
    if (onTrackSelection && searchText) onTrackSelection(song.id, "song", searchText);
  }

  const playAction = (
    <Action
      key="play"
      title="Play"
      icon={Icon.Play}
      shortcut={mode !== "play" ? { modifiers: ["cmd", "shift"], key: "p" } : undefined}
      onAction={async () => {
        if (!(await confirmPlayWillClearQueue())) return;
        track();
        await playSongRow(song);
        await showToast({ style: Toast.Style.Success, title: `Playing: ${song.title}` });
      }}
    />
  );
  const playNextAction = (
    <Action
      key="play-next"
      title="Play Next"
      icon={Icon.Forward}
      shortcut={mode !== "play-next" ? { modifiers: ["cmd", "shift"], key: "n" } : undefined}
      onAction={() => {
        track();
        if (onQueued) {
          onQueued();
        }
        fireQueueDispatch(() => queueTrackNext(song.id));
      }}
    />
  );
  const playLaterAction = (
    <Action
      key="play-later"
      title="Play Later"
      icon={Icon.Clock}
      shortcut={mode !== "play-later" ? { modifiers: ["cmd", "shift"], key: "l" } : undefined}
      onAction={() => {
        track();
        if (onQueued) {
          onQueued();
        }
        fireQueueDispatch(() => queueTrackLater(song.id));
      }}
    />
  );

  return (
    <>
      {!hidePlayActions && playActions(shortcutInstalled, mode, playAction, playNextAction, playLaterAction)}
      {!hideViewDetails && (
        <Action
          title="View Song Details"
          icon={Icon.Eye}
          shortcut={{ modifiers: ["cmd", "shift"], key: "d" }}
          onAction={() => {
            track();
            push(<SongDetail song={song} livePosition={false} />);
          }}
        />
      )}
      {!hideViewAlbum && song.album && !isExtended && (
        <Action
          title="View Album"
          icon={Icon.Cd}
          shortcut={{ modifiers: ["cmd", "shift"], key: "a" }}
          onAction={async () => {
            track();
            const tracks = await getAlbumTracks(song.albumId, song.album);
            push(<TrackList tracks={tracks} title={song.album} />);
          }}
        />
      )}

      {!isExtended && <RatingSubmenu songId={song.id} rating={rating} onRated={setRating} />}
      <FavoriteAction
        songId={song.id}
        isLoved={isLoved}
        isExtended={isExtended}
        onChanged={(newValue) => {
          setIsLoved(newValue);
          onFavoriteChange?.(newValue);
        }}
      />
      {song.albumId && !isExtended && (
        <Action
          title={isAlbumLoved ? "Unfavorite Album" : "Favorite Album"}
          icon={isAlbumLoved ? Icon.HeartDisabled : Icon.Heart}
          onAction={async () => {
            const newState = !isAlbumLoved;
            setIsAlbumLovedLocal(newState);
            await toggleAlbumFavorited(song.albumId, newState);
          }}
        />
      )}
      <Action
        title="Open in Music"
        icon={Icon.Music}
        shortcut={{ modifiers: ["cmd", "shift"], key: "o" }}
        onAction={async () => {
          await (isExtended ? revealExtendedTrackInMusic(song.id) : revealTrackInMusic(song.id));
        }}
      />
      <Action
        title="Add to Playlist"
        icon={Icon.PlusCircle}
        shortcut={{ modifiers: ["cmd", "shift"], key: "+" }}
        onAction={() => push(<PlaylistPicker song={song} />)}
      />
      <ExportSongResultsAction onExport={onExport} />
      <ShareActions title={song.title} artist={song.artist} type="song" albumTitle={song.album} />
      {onShuffle && (
        <Action
          title="Shuffle Tracks"
          icon={Icon.Shuffle}
          shortcut={{ modifiers: ["cmd", "shift"], key: "m" }}
          onAction={onShuffle}
        />
      )}
      {onResetOrder && <Action title="Restore Original Order" icon={Icon.List} onAction={onResetOrder} />}
    </>
  );
}

/** SongItemActions consumer that pre-resolves `isAlbumLoved` via a per-row
 * `usePromise`. For single-row contexts (e.g. find-song-by-lyrics) where
 * batching at the view level would be overkill but we still want the
 * Favorite/Unfavorite label to reflect the album's current state.
 *
 * Do NOT use this in long lists. The per-row usePromise is exactly what
 * TrackList was paying for before — see commit history. */
export function SongItemActionsWithAlbumLovedLookup(
  props: Omit<Parameters<typeof SongItemActions>[0], "isAlbumLoved">,
) {
  const { data: isAlbumLoved } = usePromise(
    async (id: string | undefined): Promise<boolean | undefined> => {
      if (!id) return undefined;
      const rows = await executeSQL<{ isLoved: number }>(
        dbPath,
        `SELECT isLoved FROM albums WHERE id = '${escapeSQL(id)}'`,
      );
      return rows[0]?.isLoved === 1;
    },
    [props.song.albumId],
    { execute: !!props.song.albumId },
  );
  return <SongItemActions {...props} isAlbumLoved={isAlbumLoved} />;
}

// --- Album Actions ---

export function AlbumItemActions({
  album,
  mode,
  playAlbumsInOrder,
  shortcutInstalled,
  searchText,
  onTrackSelection,
  onFavoriteChange,
  onQueued,
  onExport,
}: {
  album: AlbumRow;
  mode: PlayMode;
  /** Hoisted from parent — see SongItemActions for rationale. */
  playAlbumsInOrder: boolean;
  shortcutInstalled: ShortcutInstalledStatus;
  searchText?: string;
  onTrackSelection?: (id: string, type: "album", query: string) => void;
  onFavoriteChange?: () => void;
  onQueued?: () => void;
  onExport?: () => void;
}) {
  const [isLoved, setIsLoved] = useState(!!album.isLoved);
  const { push } = useNavigation();
  const shuffle: "off" | "current" = playAlbumsInOrder ? "off" : "current";

  function track() {
    if (onTrackSelection && searchText) onTrackSelection(album.id, "album", searchText);
  }

  const playAction = (
    <Action
      key="play"
      title="Play Album"
      icon={Icon.Play}
      shortcut={mode !== "play" ? { modifiers: ["cmd", "shift"], key: "p" } : undefined}
      onAction={async () => {
        if (!(await confirmPlayWillClearQueue())) return;
        track();
        await playAlbumQueued(await getAlbumTrackIds(album.id), shuffle);
        await showToast({ style: Toast.Style.Success, title: `Playing: ${album.title}` });
      }}
    />
  );
  const playNextAction = (
    <Action
      key="play-next"
      title="Play Next"
      icon={Icon.Forward}
      shortcut={mode !== "play-next" ? { modifiers: ["cmd", "shift"], key: "n" } : undefined}
      onAction={() => {
        track();
        if (onQueued) {
          onQueued();
        }
        // Selector hand-off: pass the albumId + known trackCount; the detached
        // drainer resolves the tracks (no blocking in-view DB read → the next
        // rapid keypress isn't dropped). See queueAlbumNext.
        fireQueueDispatch(() => queueAlbumNext(album.id, album.trackCount));
      }}
    />
  );
  const playLaterAction = (
    <Action
      key="play-later"
      title="Play Later"
      icon={Icon.Clock}
      shortcut={mode !== "play-later" ? { modifiers: ["cmd", "shift"], key: "l" } : undefined}
      onAction={() => {
        track();
        if (onQueued) {
          onQueued();
        }
        fireQueueDispatch(() => queueAlbumLater(album.id, album.trackCount));
      }}
    />
  );

  return (
    <>
      {playActions(shortcutInstalled, mode, playAction, playNextAction, playLaterAction)}
      <Action
        title="View Tracklist"
        icon={Icon.List}
        shortcut={{ modifiers: ["cmd", "shift"], key: "a" }}
        onAction={async () => {
          track();
          const tracks = await getAlbumTracks(album.id, album.title);
          push(<TrackList tracks={tracks} title={album.title} />);
        }}
      />
      <Action
        title={isLoved ? "Unfavorite Album" : "Favorite Album"}
        icon={isLoved ? Icon.HeartDisabled : Icon.Heart}
        shortcut={{ modifiers: ["cmd", "shift"], key: "f" }}
        onAction={async () => {
          const newState = !isLoved;
          setIsLoved(newState);
          if (await toggleAlbumFavorited(album.id, newState)) {
            onFavoriteChange?.();
          }
        }}
      />
      <Action
        title="Open in Music"
        icon={Icon.Music}
        shortcut={{ modifiers: ["cmd", "shift"], key: "o" }}
        onAction={async () => {
          await revealAlbumInMusic(album.title, album.artist);
        }}
      />
      <Action
        title="Move to Separate Artist"
        icon={Icon.PersonLines}
        onAction={() => push(<SplitArtistView sourceArtistName={album.artist} focusAlbumId={album.id} />)}
      />
      <ExportSongResultsAction onExport={onExport} />
      <ShareActions title={album.title} artist={album.artist} type="album" />
    </>
  );
}

// --- Playlist Actions ---

export function PlaylistItemActions({
  playlist,
  mode,
  autoShufflePlaylists,
  shortcutInstalled,
  searchText,
  onTrackSelection,
  onQueued,
  onExport,
}: {
  playlist: PlaylistRow;
  mode: PlayMode;
  /** Hoisted from parent — see SongItemActions for rationale. */
  autoShufflePlaylists: boolean;
  shortcutInstalled: ShortcutInstalledStatus;
  searchText?: string;
  onTrackSelection?: (id: string, type: "playlist", query: string) => void;
  onQueued?: () => void;
  onExport?: () => void;
}) {
  const { push } = useNavigation();
  // When Auto-Shuffle Playlists is on, force shuffle on for `Play`; otherwise
  // leave Music's current shuffle setting alone.
  const playShuffleMode: "on" | "current" = autoShufflePlaylists ? "on" : "current";

  function track() {
    if (onTrackSelection && searchText) onTrackSelection(playlist.id, "playlist", searchText);
  }

  const playAction = (
    <Action
      key="play"
      title="Play Playlist"
      icon={Icon.Play}
      shortcut={mode !== "play" ? { modifiers: ["cmd", "shift"], key: "p" } : undefined}
      onAction={async () => {
        if (!(await confirmPlayWillClearQueue())) return;
        track();
        await playPlaylistByName(playlist.title, playShuffleMode);
        await showToast({ style: Toast.Style.Success, title: `Playing: ${playlist.title}` });
      }}
    />
  );
  // Queue by reference (same hand-off as albums): pass only the playlistId +
  // the row's trackCount (large-queue confirm) + the auto-shuffle preference.
  // The detached drainer resolves and orders the ids itself — the row no
  // longer carries them.
  const playNextAction = (
    <Action
      key="play-next"
      title="Play Next"
      icon={Icon.Forward}
      shortcut={mode !== "play-next" ? { modifiers: ["cmd", "shift"], key: "n" } : undefined}
      onAction={() => {
        track();
        if (playlist.trackCount === 0) {
          void showToast({ style: Toast.Style.Failure, title: "Playlist is empty" });
          return;
        }
        if (onQueued) {
          onQueued();
        }
        fireQueueDispatch(() => queuePlaylistNext(playlist.id, playlist.trackCount, autoShufflePlaylists));
      }}
    />
  );
  const playLaterAction = (
    <Action
      key="play-later"
      title="Play Later"
      icon={Icon.Clock}
      shortcut={mode !== "play-later" ? { modifiers: ["cmd", "shift"], key: "l" } : undefined}
      onAction={() => {
        track();
        if (playlist.trackCount === 0) {
          void showToast({ style: Toast.Style.Failure, title: "Playlist is empty" });
          return;
        }
        if (onQueued) {
          onQueued();
        }
        fireQueueDispatch(() => queuePlaylistLater(playlist.id, playlist.trackCount, autoShufflePlaylists));
      }}
    />
  );

  return (
    <>
      {playActions(shortcutInstalled, mode, playAction, playNextAction, playLaterAction)}
      <Action
        title="View Tracklist"
        icon={Icon.List}
        shortcut={{ modifiers: ["cmd", "shift"], key: "a" }}
        onAction={async () => {
          const ids = await getPlaylistTrackIds(playlist.id);
          if (ids.length === 0) return;
          const ordered = await loadSongsByIds(ids);
          push(<TrackList tracks={ordered} title={playlist.title} isAlbumView={false} />);
        }}
      />
      <Action
        title="Open in Music"
        icon={Icon.Music}
        shortcut={{ modifiers: ["cmd", "shift"], key: "o" }}
        onAction={async () => {
          await revealPlaylistInMusic(playlist.title);
        }}
      />
      <ExportSongResultsAction onExport={onExport} />
    </>
  );
}

// --- Artist Actions ---

export function ArtistItemActions({
  artist,
  searchText,
  onTrackSelection,
  onExport,
}: {
  artist: ArtistRow;
  searchText?: string;
  onTrackSelection?: (id: string, type: "artist", query: string) => void;
  onExport?: () => void;
}) {
  const { push } = useNavigation();

  return (
    <>
      <Action
        title="View Albums"
        icon={Icon.Cd}
        onAction={() => {
          if (onTrackSelection && searchText) onTrackSelection(artist.artistId, "artist", searchText);
          push(<ArtistAlbumsView artist={artist} />);
        }}
      />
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
      <ExportSongResultsAction onExport={onExport} />
    </>
  );
}
