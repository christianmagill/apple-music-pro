import { showToast, Toast } from "@raycast/api";
import { executeSQL } from "@raycast/utils";
import { setAlbumFavorited } from "./applescript";
import { escapeSQL, getLibraryDbPath, updateAlbumFavoritedInDb } from "./db";

/** Toggle an album's favorited state across Music.app + the local DB cache,
 * with a success toast. setAlbumFavorited needs a track persistent-id, so we
 * pick one track from the album first. Returns false when the album has no
 * tracks in the library (caller can decide whether to show an error). */
export async function toggleAlbumFavorited(albumId: string, newState: boolean): Promise<boolean> {
  const trackRows = await executeSQL<{ id: string }>(
    getLibraryDbPath(),
    `SELECT id FROM songs WHERE albumId = '${escapeSQL(albumId)}' AND inLibrary = 1 LIMIT 1`,
  );
  if (trackRows.length === 0) return false;
  await setAlbumFavorited(
    trackRows.map((t) => t.id),
    newState,
  );
  updateAlbumFavoritedInDb(albumId, newState).catch(() => {});
  await showToast({
    style: Toast.Style.Success,
    title: newState ? "Album favorited" : "Album unfavorited",
  });
  return true;
}
