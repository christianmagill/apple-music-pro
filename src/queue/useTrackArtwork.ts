import { getAlbumArtworkUrl } from "../lib/artwork";
import { useCloudArtwork } from "./useCloudArtwork";

/** Resolve a track's artwork URL from its metadata — local album artwork when
 * `albumId` is known, otherwise the iTunes cloud lookup. Source-agnostic: it
 * only takes already-resolved metadata, so it's shared by the DACP queue
 * (QueueTrackItem) and the AppleScript menu bar (menu-bar-player) without
 * coupling them. Recovering a missing `albumId` from the DB is each caller's
 * own data-layer concern (enrichAlbumIds / getMenuBarState); by the time it
 * reaches here, `albumId` is authoritative.
 *
 * Returns `isCloud` too so callers can pick a fallback icon (Cloud vs Music)
 * when no artwork resolves. */
export function useTrackArtwork(
  title: string,
  artist: string,
  album: string,
  albumId: string | undefined,
): { artworkUrl: string | undefined; isCloud: boolean } {
  const isCloud = !albumId;
  const localArtwork = getAlbumArtworkUrl(albumId);
  const cloudArtwork = useCloudArtwork(title, artist, album, isCloud);
  return { artworkUrl: localArtwork || cloudArtwork, isCloud };
}
