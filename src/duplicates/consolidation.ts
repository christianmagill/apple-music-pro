import type { AlbumRow, SongRow } from "../lib/types";

/** One per-track consolidation action — keeper gets the union of its own and
 * the source's rating / loved flag. The source itself is deleted separately
 * after every keeper-side update lands. */
export type Change = {
  keeper: SongRow;
  source: SongRow;
  newRating: number;
  newLoved: boolean;
};

/** Compute the set of keeper-side rating / loved updates implied by the
 * matched (keeper, source) pairs from `matchAlbumTracks`.
 *
 * Conservative folds:
 *   - rating: only update when source.rating > keeper.rating (max-fold).
 *   - isLoved: only update when source.isLoved && !keeper.isLoved (OR-fold).
 *   - playCount: NOT touched — Music.app owns it; we'd just overwrite our own
 *     write on the next sync.
 *
 * Pairs where the keeper already wins on both dimensions are excluded — the
 * returned array is the actual change set, not a one-per-match enumeration. */
export function computeMetadataChanges(matches: { keeper: SongRow; source: SongRow }[]): Change[] {
  const changes: Change[] = [];
  for (const { keeper, source } of matches) {
    const newRating = Math.max(keeper.rating, source.rating);
    const newLoved = !!keeper.isLoved || !!source.isLoved;
    if (newRating !== keeper.rating || newLoved !== !!keeper.isLoved) {
      changes.push({ keeper, source, newRating, newLoved });
    }
  }
  return changes;
}

/** Album-level isLoved transfer is independent of per-song matching: even
 * when no tracks match (all sourceOnly variants), the user may still have
 * hearted the duplicate album and want that flag carried over to keeper. */
export function shouldTransferAlbumFavorite(keeperAlbum: AlbumRow, sourceAlbum: AlbumRow): boolean {
  return !keeperAlbum.isLoved && !!sourceAlbum.isLoved;
}
