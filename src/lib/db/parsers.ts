import type { SongRow } from "../types";
import { stripFeaturedArtists, stripMasteringSuffix } from "../title-normalize";

// Playlist trackIds are stored as a JSON-encoded array in the `trackIds` column.
// parsePlaylistTrackIds is the pure JSON.parse + null/empty/malformed handler.
// getPlaylistTrackIds (in reads.ts) wraps this with a DB fallback for callers
// that have a row loaded without the trackIds column.
export function parsePlaylistTrackIds(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export interface AlbumTrackMatch {
  /** Track in the keeper album. */
  keeper: SongRow;
  /** Track in the source (non-keeper) album that matches the keeper by
   * mastering-only-stripped title. */
  source: SongRow;
}

export interface AlbumMatchResult {
  /** Same-recording pairs ready to consolidate. */
  matches: AlbumTrackMatch[];
  /** Tracks unique to the keeper (no match in source). */
  keeperOnly: SongRow[];
  /** Tracks unique to the source — typically instrumentals, remixes,
   * acoustic / demo versions, or bonus content that genuinely don't have
   * an equivalent in the keeper album. These will NOT be touched by
   * consolidation. */
  sourceOnly: SongRow[];
}

/** Match tracks across two albums for consolidation. Uses the conservative
 * `stripMasteringSuffix` so only "same recording, different release"
 * variants pair up — instrumental, remix, acoustic, demo, etc. variants
 * are intentionally left as orphans (`sourceOnly`) so a 5★ rating on
 * the original doesn't propagate to a fundamentally different version.
 *
 * Featured-artist credits are also stripped from the title before keying
 * so reorderings like "(feat. A, B & C)" vs. "(feat. B, C & A)" — and
 * presence-vs-absence of any feat. parenthetical — don't prevent a match.
 * Disc/track number remains as the tiebreaker so this doesn't conflate
 * unrelated tracks that happen to share a base title.
 *
 * Match key is `(normalizedTitle, discNumber, trackNumber)`. When either
 * side lacks track numbers, falls back to title-only matching. */
export function matchAlbumTracks(keeper: SongRow[], source: SongRow[]): AlbumMatchResult {
  const normalizeTitle = (title: string): string =>
    stripFeaturedArtists(stripMasteringSuffix(title)).toLowerCase().trim();
  const matchKey = (s: SongRow): string => {
    const disc = s.discNumber ?? 1;
    const track = s.trackNumber ?? 0;
    return `${normalizeTitle(s.title)}|${disc}|${track}`;
  };
  const titleOnlyKey = (s: SongRow): string => normalizeTitle(s.title);

  const keeperByFull = new Map<string, SongRow>();
  const keeperByTitle = new Map<string, SongRow>();
  for (const k of keeper) {
    keeperByFull.set(matchKey(k), k);
    // Title-only fallback: only register if we don't already have one with
    // this title (otherwise duplicates within the keeper album would lose
    // information).
    if (!keeperByTitle.has(titleOnlyKey(k))) keeperByTitle.set(titleOnlyKey(k), k);
  }

  const matches: AlbumTrackMatch[] = [];
  const sourceOnly: SongRow[] = [];
  const matchedKeeperIds = new Set<string>();

  for (const s of source) {
    const fullKey = matchKey(s);
    const titleKey = titleOnlyKey(s);
    const k = keeperByFull.get(fullKey) ?? keeperByTitle.get(titleKey);
    if (k && !matchedKeeperIds.has(k.id)) {
      matches.push({ keeper: k, source: s });
      matchedKeeperIds.add(k.id);
    } else {
      sourceOnly.push(s);
    }
  }

  const keeperOnly = keeper.filter((k) => !matchedKeeperIds.has(k.id));
  return { matches, keeperOnly, sourceOnly };
}
