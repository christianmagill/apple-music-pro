import { executeSQL } from "@raycast/utils";
import { AlbumRow } from "./types";
import { getLibraryDbPath, albumDisplayColumns, ALBUM_DISPLAY_JOIN } from "./db";

/** Query DB for favorite albums. `albums.isLoved` is populated by
 * fetchLibrary on every rebuild, read live from Music via AppleScript
 * (iTunesLibrary doesn't expose album-favorited status). The artist is resolved
 * to its canonical display name (alias/phantom-aware) via albumDisplayColumns. */
export async function getFavoriteAlbumsFromDb(): Promise<AlbumRow[]> {
  return executeSQL<AlbumRow>(
    getLibraryDbPath(),
    `SELECT ${albumDisplayColumns()} FROM albums a${ALBUM_DISPLAY_JOIN} WHERE a.isLoved = 1 ORDER BY a.title`,
  );
}
