import { Action, Icon, useNavigation } from "@raycast/api";
import { usePromise, executeSQL } from "@raycast/utils";
import { useState } from "react";
import { escapeSQL, getLibraryDbPath, lookupLibraryTrack } from "../lib/db";
import { revealExtendedTrackInMusic, revealTrackInMusic } from "../lib/applescript";
import { toggleAlbumFavorited } from "../lib/album-actions";
import { RatingSubmenu, FavoriteAction } from "../components/RatingActions";
import { TrackList, getAlbumTracks } from "../lib/shared-components";
import { SongDetail, ViewCurrentSongInner } from "../view-current-song";

const dbPath = getLibraryDbPath();

/** Track-scoped action set for a queue entry identified only by (title,
 * artist, album). Library tracks get the full set; extended tracks (playlist
 * members with inLibrary = 0) get the subset that applies to them (Details /
 * Favorite / Open in Music — rating and album actions are library concepts;
 * favoriting works via source-playlist scoping).
 * Renders nothing only for tracks the db has never seen (true stream tracks).
 * Share Song is rendered separately at the call site so it's available for
 * every entry.
 *
 * `isNowPlaying` swaps View Song Details over to the live polling component
 * so synced lyrics highlight and the position counter ticks — the static
 * SongDetail would otherwise show "Mode: Static (track not playing)". */
export function LibraryTrackActions({
  title,
  artist,
  album,
  isNowPlaying = false,
}: {
  title: string;
  artist: string;
  album: string;
  isNowPlaying?: boolean;
}) {
  const { push } = useNavigation();

  const { data: song } = usePromise(
    async (t: string, ar: string, al: string) => lookupLibraryTrack(t, ar, al),
    [title, artist, album],
  );

  // Album-loved lookup, mirroring the pattern in ItemActions/view-current-song.
  const { data: albumLovedData } = usePromise(
    async (id: string) => {
      const rows = await executeSQL<{ isLoved: number }>(
        dbPath,
        `SELECT isLoved FROM albums WHERE id = '${escapeSQL(id)}'`,
      );
      return rows[0]?.isLoved === 1;
    },
    [song?.albumId ?? ""],
    { execute: !!song?.albumId },
  );

  const [isLovedLocal, setIsLovedLocal] = useState<boolean | undefined>(undefined);
  const [ratingLocal, setRatingLocal] = useState<number | undefined>(undefined);
  const [isAlbumLovedLocal, setIsAlbumLovedLocal] = useState<boolean | undefined>(undefined);

  if (!song) return null;

  const isExtended = song.inLibrary === 0;
  const isLoved = isLovedLocal ?? song.isLoved === 1;
  const rating = ratingLocal ?? song.rating ?? 0;
  const isAlbumLoved = isAlbumLovedLocal ?? albumLovedData;

  return (
    <>
      <Action
        title="View Song Details"
        icon={Icon.Eye}
        shortcut={{ modifiers: ["cmd", "shift"], key: "d" }}
        onAction={() => push(isNowPlaying ? <ViewCurrentSongInner /> : <SongDetail song={song} livePosition={false} />)}
      />
      {song.album && !isExtended && (
        <Action
          title="View Album"
          icon={Icon.Cd}
          shortcut={{ modifiers: ["cmd", "shift"], key: "a" }}
          onAction={async () => {
            const tracks = await getAlbumTracks(song.albumId, song.album);
            push(<TrackList tracks={tracks} title={song.album} />);
          }}
        />
      )}
      {!isExtended && <RatingSubmenu songId={song.id} rating={rating} onRated={setRatingLocal} />}
      <FavoriteAction songId={song.id} isLoved={isLoved} isExtended={isExtended} onChanged={setIsLovedLocal} />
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
    </>
  );
}
