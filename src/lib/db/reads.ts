import { getPreferenceValues } from "@raycast/api";
import { executeSQL } from "@raycast/utils";
import type { AlbumRow, PlaylistRow, Preferences, SongRow } from "../types";
import {
  foldUnicode,
  normalizeForKey,
  stripFeaturedArtists,
  stripMasteringSuffix,
  stripVariantSuffix,
} from "../title-normalize";
import { getLibraryDbPath } from "./paths";
import { escapeSQL } from "./sql-helpers";
import { parsePlaylistTrackIds } from "./parsers";

export async function getAlbumTrackIds(albumId: string): Promise<string[]> {
  const escapedId = escapeSQL(albumId);
  const tracks = await executeSQL<{ id: string }>(
    getLibraryDbPath(),
    `SELECT id FROM songs WHERE albumId = '${escapedId}' AND inLibrary = 1 ORDER BY discNumber, trackNumber`,
  );
  return tracks.map((t) => t.id);
}

// Matches extended tracks too (queue flows handle them: the queue drainer and
// the save-queue fill both resolve source playlists for inLibrary = 0 ids).
export async function lookupPersistentId(title: string, artist: string, album: string): Promise<string | null> {
  const rows = await executeSQL<{ id: string }>(
    getLibraryDbPath(),
    `SELECT id FROM songs WHERE title = '${escapeSQL(title)}' AND artist = '${escapeSQL(artist)}' AND album = '${escapeSQL(album)}' LIMIT 1`,
  );
  return rows.length > 0 ? rows[0].id : null;
}

/** Resolve a library album's persistent ID (albumId) from a queue track's
 * album + artist, for artwork. DACP history entries arrive as cloud-style
 * `ceQP` with no `asai` even when the track is in the library, leaving
 * `albumId` empty and forcing the unreliable cloud-artwork path; this recovers
 * the local albumId. Tries album+artist, then album alone (tolerant of feat./
 * credit drift in the artist string). Extended songs match too — their albumIds
 * have extracted artwork files even though no albums row exists, and every
 * caller is artwork-only. Returns null when the track is entirely unknown
 * (true stream tracks), which keeps those on the cloud-artwork path. */
export async function lookupAlbumId(album: string, artist: string): Promise<string | null> {
  if (!album) return null;
  const esc = escapeSQL(album);
  const withArtist = await executeSQL<{ albumId: string }>(
    getLibraryDbPath(),
    `SELECT albumId FROM songs WHERE album = '${esc}' COLLATE NOCASE AND artist = '${escapeSQL(artist)}' COLLATE NOCASE AND albumId IS NOT NULL AND albumId != '' LIMIT 1`,
  );
  if (withArtist.length > 0) return withArtist[0].albumId;
  const byAlbum = await executeSQL<{ albumId: string }>(
    getLibraryDbPath(),
    `SELECT albumId FROM songs WHERE album = '${esc}' COLLATE NOCASE AND albumId IS NOT NULL AND albumId != '' LIMIT 1`,
  );
  return byAlbum.length > 0 ? byAlbum[0].albumId : null;
}

/** Same match shape as lookupPersistentId, but returns the full SongRow for
 * callers (e.g. the queue view) that want to surface library actions on
 * tracks they only know by (title, artist, album). Matches extended rows too
 * (callers gate per-action on `inLibrary`); returns null only for tracks the
 * db has never seen (true stream tracks). */
export async function lookupLibraryTrack(title: string, artist: string, album: string): Promise<SongRow | null> {
  const rows = await executeSQL<SongRow>(
    getLibraryDbPath(),
    `SELECT * FROM songs WHERE title = '${escapeSQL(title)}' AND artist = '${escapeSQL(artist)}' AND album = '${escapeSQL(album)}' LIMIT 1`,
  );
  return rows.length > 0 ? rows[0] : null;
}

/** Expand a queried artist name to every alias-sibling name the user has
 * declared via artist_links. Bridges identity-change aliases like
 * "Mos Def" ↔ "Yasiin Bey" or "Cat Stevens" ↔ "Yusuf Islam" — pairs
 * that share no lexical substring and so can't be matched by string
 * tricks alone.
 *
 * Returns:
 *   - The full alias-group name list when the queried artist is part of
 *     a user-declared group (looked up via albums.artist or
 *     phantom_artists.name, then expanded through artist_links).
 *   - An empty array when the artist isn't in any alias group; caller
 *     falls back to the original name.
 *
 * Cost: one SQL query per call, bounded by alias-group size (typically
 * 2–5 names). Cheap even when run once per Genius hit. */
async function expandArtistAliases(artist: string): Promise<string[]> {
  const escaped = escapeSQL(artist);
  const rows = await executeSQL<{ artist: string }>(
    getLibraryDbPath(),
    `
    WITH matched_ids AS (
      SELECT artistId AS id FROM albums WHERE artist = '${escaped}' COLLATE NOCASE
      UNION SELECT id FROM phantom_artists WHERE name = '${escaped}' COLLATE NOCASE
    ),
    expanded_ids AS (
      SELECT id FROM matched_ids
      UNION SELECT al.artist_id FROM artist_links al
        WHERE al.canonical_id IN (
          SELECT canonical_id FROM artist_links WHERE artist_id IN (SELECT id FROM matched_ids)
        )
    )
    SELECT DISTINCT artist FROM albums
      WHERE artistId IN (SELECT id FROM expanded_ids) AND artist IS NOT NULL AND artist != ''
    UNION
    SELECT DISTINCT name AS artist FROM phantom_artists
      WHERE id IN (SELECT id FROM expanded_ids) AND name IS NOT NULL AND name != ''
    `,
  );
  return rows.map((r) => r.artist).filter((a) => a && a.trim().length > 0);
}

// Relaxed library lookup for the Find Song by Lyrics flow: external sources
// (Genius, iTunes Search API) hand us title + artist but with inconsistent
// decoration — they may include or omit `(feat. X)` credits, `[Explicit]` /
// `(Clean)` content-rating tags, remaster suffixes, generic-subtitle
// parentheticals (Genius's "Party Up (Up in Here)" vs library's "Party Up"),
// OR have different unicode punctuation (curly vs straight apostrophes /
// quotes / dashes). Five-stage match:
//
//   1. Exact NOCASE match on title + artist. Cheap, hits the clean case.
//   1.5. Expand the queried artist via artist_links. Identity-change
//      aliases the user has declared ("Mos Def" ↔ "Yasiin Bey") only
//      get bridged here — passes 2/3/4 can't reach them otherwise.
//   2. NOCASE artist-scoped scan (using the alias-expanded name set)
//      with featured-artist + mastering-suffix stripped AND
//      unicode-folded on both sides. Catches char drift (Genius's
//      "What's" with U+2019 vs library's U+0027) and content-rating
//      decorations.
//   3. Loose-parens fallback: strip ALL parentheticals on both sides and
//      compare. Catches the "subtitle gap" — e.g. Genius's "Party Up (Up
//      in Here)" vs library's "Party Up" — without conflating
//      different-recording variants. Skipped when EITHER side has a
//      `(Live)` / `(Remix)` / `(Acoustic)` / similar marker (per
//      stripVariantSuffix).
//   4. Artist-fuzzy fallback (only when the alias-expanded candidate
//      query returned ZERO rows): title-prefix SQL search + substring
//      artist containment. Catches lexical-subset variants like "Big
//      Pun" ↔ "Big Punisher" without requiring artist_links.
//
// Limitation: if the *artist* itself has unicode drift between sources
// (e.g. "Beyoncé" precomposed vs decomposed), the NOCASE artist filter
// will miss it and we'll return null. A full-table scan would catch it
// but pulling 35k SongRows over the executeSQL bridge OOMs the extension's
// 100MB heap. Acceptable until we hit real cases.
export async function findLibraryMatch(title: string, artist: string): Promise<SongRow | null> {
  const exact = await executeSQL<SongRow>(
    getLibraryDbPath(),
    `SELECT * FROM songs WHERE title = '${escapeSQL(title)}' COLLATE NOCASE AND artist = '${escapeSQL(artist)}' COLLATE NOCASE AND inLibrary = 1 LIMIT 1`,
  );
  if (exact[0]) return exact[0];

  const tightNormalize = (t: string) =>
    foldUnicode(stripFeaturedArtists(stripMasteringSuffix(t)))
      .toLowerCase()
      .trim();
  const looseNormalize = (t: string) =>
    foldUnicode(t.replace(/\s*[[(][^)\]]*[\])]/g, ""))
      .toLowerCase()
      .trim();
  const tightTarget = tightNormalize(title);
  const looseTarget = looseNormalize(title);
  if (!tightTarget) return null;

  // Stage 1.5: expand artist via the user-declared alias system. When the
  // artist isn't aliased, expandArtistAliases returns an empty array and
  // we fall back to the original single name — preserving the exact
  // pre-existing behavior for non-aliased queries.
  const aliasNames = await expandArtistAliases(artist);
  const namesToCheck = aliasNames.length > 0 ? aliasNames : [artist];
  const artistInList = namesToCheck.map((n) => `'${escapeSQL(n)}'`).join(",");

  const candidates = await executeSQL<SongRow>(
    getLibraryDbPath(),
    `SELECT * FROM songs WHERE artist COLLATE NOCASE IN (${artistInList}) AND inLibrary = 1`,
  );
  // Pass 2: tight match.
  for (const c of candidates) {
    if (tightNormalize(c.title) === tightTarget) return c;
  }
  // Pass 3: loose match — strip all parentheticals, but only when neither
  // side has a "different recording" variant marker. Variant-marked tracks
  // are intentionally distinct (e.g. studio vs live), so stripping their
  // markers would conflate them.
  if (stripVariantSuffix(title) === title && looseTarget) {
    for (const c of candidates) {
      if (stripVariantSuffix(c.title) !== c.title) continue;
      if (looseNormalize(c.title) === looseTarget) return c;
    }
  }

  // Pass 4: artist-fuzzy fallback. Triggered only when the exact-artist
  // pre-filter returned ZERO candidates — at that point we know no track
  // in the library uses this artist's exact name. Search by title prefix
  // instead and accept candidates whose tight-normalized title matches
  // AND whose artist is a substring of the queried artist (or vice
  // versa). Catches name variants where one form is a lexical subset of
  // the other: "Big Pun" ↔ "Big Punisher", "Beatles" ↔ "The Beatles",
  // "Doom" ↔ "MF DOOM", etc. Cross-identity aliases that share no
  // substring ("Mos Def" ↔ "Yasiin Bey", "Cat Stevens" ↔ "Yusuf
  // Islam") still require the artist_links system — there's no
  // algorithmic shortcut for those.
  //
  // The substring check is safe under the tight-title gate: two tracks
  // with identical normalized titles where one artist is a substring of
  // the other are overwhelmingly the same song. Min-length 3 on the
  // shorter artist string keeps very-short common-word artist tokens
  // from producing false positives.
  //
  // LIMIT 100 caps the cost on common short titles like "Yes" or "Go"
  // where the LIKE prefix matches thousands of rows. The TS-side
  // tight-normalize filter then narrows that down to actual matches.
  const queryArtistLower = foldUnicode(artist).toLowerCase().trim();
  if (candidates.length === 0 && looseTarget && queryArtistLower.length >= 3) {
    const titleCandidates = await executeSQL<SongRow>(
      getLibraryDbPath(),
      `SELECT * FROM songs WHERE title LIKE '${escapeSQL(looseTarget)}%' COLLATE NOCASE AND inLibrary = 1 LIMIT 100`,
    );
    const sourceHasVariant = stripVariantSuffix(title) !== title;
    for (const c of titleCandidates) {
      if (tightNormalize(c.title) !== tightTarget) continue;
      // Don't bridge variant-marked tracks unless both sides are marked
      // — mirrors the constraint from Pass 3.
      if ((stripVariantSuffix(c.title) !== c.title) !== sourceHasVariant) continue;
      const candidateArtistLower = foldUnicode(c.artist).toLowerCase().trim();
      if (candidateArtistLower.length < 3) continue;
      if (candidateArtistLower.includes(queryArtistLower) || queryArtistLower.includes(candidateArtistLower)) {
        return c;
      }
    }
  }

  return null;
}

export async function playlistExistsByName(name: string): Promise<boolean> {
  const rows = await executeSQL<{ id: string }>(
    getLibraryDbPath(),
    `SELECT id FROM playlists WHERE kind = 'regular' AND title = '${escapeSQL(name)}' COLLATE NOCASE LIMIT 1`,
  );
  return rows.length > 0;
}

// Rows don't carry the trackIds blob anymore (PlaylistRow is by-reference), so
// this is always a fresh DB read.
export async function getPlaylistTrackIds(playlistId: string): Promise<string[]> {
  const rows = await executeSQL<{ trackIds: string }>(
    getLibraryDbPath(),
    `SELECT trackIds FROM playlists WHERE id = '${escapeSQL(playlistId)}'`,
  );
  return parsePlaylistTrackIds(rows[0]?.trackIds);
}

/** Every playlist containing this track, for source-playlist-scoped actions on
 * extended songs (which AppleScript can only reach via a containing playlist —
 * they don't exist in `playlist "Library"`). Returns ALL candidates, regular
 * playlists first, so callers can try each until one resolves in live Music
 * (the db snapshot may be stale for any single playlist). The json_each scan
 * over every playlist blob measures instant on a ~700-playlist library. */
export async function findSourcePlaylistIds(trackId: string): Promise<string[]> {
  const rows = await executeSQL<{ id: string }>(
    getLibraryDbPath(),
    `SELECT p.id FROM playlists p, json_each(p.trackIds) je
     WHERE je.value = '${escapeSQL(trackId)}' AND p.kind != 'folder'
     ORDER BY CASE p.kind WHEN 'regular' THEN 0 ELSE 1 END`,
  );
  return rows.map((r) => r.id);
}

/** pid → first source-playlist id for the EXTENDED tracks among `ids`
 * (inLibrary = 0). Library ids stay out of the map. Mirrors the queue
 * drainer's resolveExtendedSources (runner.mjs) for TS-side AppleScript fills
 * that duplicate tracks — extended ones must come from a containing playlist,
 * not `playlist "Library"`. */
export async function resolveExtendedSourceMap(ids: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  const inList = ids.map((id) => `'${escapeSQL(id)}'`).join(",");
  const extended = await executeSQL<{ id: string }>(
    getLibraryDbPath(),
    `SELECT id FROM songs WHERE id IN (${inList}) AND inLibrary = 0`,
  );
  for (const { id } of extended) {
    const sources = await findSourcePlaylistIds(id);
    if (sources[0]) map.set(id, sources[0]);
  }
  return map;
}

// Recently-added songs ordered newest-first. `dateAdded` is stored as ISO8601
// (e.g. 2024-03-15T12:34:56Z), so lexical comparison works as chronological.
// Pass `days = null` for all-time. Songs with NULL dateAdded are excluded
// from time-bounded queries since we can't tell when they came in.
// Extended songs (dateAdded = when they first joined a playlist) are gated by
// the includeExtendedSongs preference, same as search — Recently Added is a
// discovery surface, not a container view.
export async function getRecentlyAddedSongs(days: number | null, limit: number): Promise<SongRow[]> {
  const { includeExtendedSongs } = getPreferenceValues<Preferences>();
  const extendedGate = includeExtendedSongs ? "" : " AND inLibrary = 1";
  const cap = Math.max(0, Math.floor(limit));
  let where = `WHERE dateAdded IS NOT NULL${extendedGate}`;
  if (days !== null) {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    where = `WHERE dateAdded >= '${escapeSQL(cutoff)}'${extendedGate}`;
  }
  return executeSQL<SongRow>(getLibraryDbPath(), `SELECT * FROM songs ${where} ORDER BY dateAdded DESC LIMIT ${cap}`);
}

// --- Library-health helpers (used by find-duplicates) ---

export interface MultiVersionAlbumGroup {
  key: string;
  albums: AlbumRow[];
  /** When true, this group was created via "Create Custom Duplicate Set"
   * (rows in manual_album_links). Drives the manual-only UI affordances:
   * "Edit Duplicate Set" + "Remove Album from Set" actions on each row.
   * Auto-detected (title-normalization) groups have isManual=false. */
  isManual: boolean;
  /** UUID of the manual_album_links group when isManual=true. Undefined
   * for auto-detected groups. */
  manualGroupId?: string;
}

// Lowercases each part AND normalizes punctuation/whitespace so that
// trivial separator differences ("Title: Subtitle" vs "Title Subtitle",
// "A - B" vs "A B", curly vs straight apostrophes, etc.) don't fork
// otherwise-identical albums into separate buckets.
function normalizeGroupKey(parts: string[]): string {
  return parts.map((p) => normalizeForKey(p).toLowerCase()).join("|");
}

// Two-pass design avoids the OOM of loading every song with every column
// (the Swift-only search-index columns alone push 35k-track libraries past the
// 100 MB JS heap limit Raycast enforces). Pass 1 scans only the columns needed for grouping;
// pass 2 hydrates full rows for the small subset that's actually duplicates.

/** Find albums that share a normalized title with the same artist. Two-pass
 * approach — pass 1 scans minimal columns, pass 2 hydrates only variants.
 *
 * Artist identity is folded through `artist_links` so two copies of the
 * same album credited to different aliased artist names (e.g. "Black on
 * Both Sides" by Mos Def vs Yasiin Bey, once the user aliases them) group
 * as one multi-version cluster. Non-aliased artists key on raw `artistId`.
 *
 * Manual sets (user-curated via "Create Custom Duplicate Set") fold in on
 * top of auto-detection: when an album has a row in `manual_album_links`,
 * its `manualGroupId` overrides the title-normalized auto key entirely.
 * That means an album in a manual set is grouped ONLY with its manual
 * peers — even when it would otherwise auto-pair with a similarly-titled
 * album. The other auto-bucket members stay grouped with each other,
 * just without the moved-out album. */
export async function getMultiVersionAlbums(): Promise<MultiVersionAlbumGroup[]> {
  const slim = await executeSQL<{ id: string; title: string; artistKey: string; manualGroupId: string | null }>(
    getLibraryDbPath(),
    `SELECT a.id, a.title, COALESCE(al.canonical_id, a.artistId) AS artistKey, ml.group_id AS manualGroupId
       FROM albums a
       LEFT JOIN artist_links al ON al.artist_id = a.artistId
       LEFT JOIN manual_album_links ml ON ml.album_id = a.id`,
  );
  const groupedIds = new Map<string, { ids: string[]; isManual: boolean; manualGroupId?: string }>();
  for (const row of slim) {
    // Manual set wins over auto-detection: an album with a manual_album_links
    // row buckets ONLY with its manual peers, never with auto-pair siblings.
    const key = row.manualGroupId
      ? `manual:${row.manualGroupId}`
      : normalizeGroupKey([stripVariantSuffix(stripFeaturedArtists(row.title)), row.artistKey]);
    const arr = groupedIds.get(key);
    if (arr) arr.ids.push(row.id);
    else
      groupedIds.set(key, {
        ids: [row.id],
        isManual: row.manualGroupId != null,
        manualGroupId: row.manualGroupId ?? undefined,
      });
  }

  const variantGroups: Array<{ key: string; ids: string[]; isManual: boolean; manualGroupId?: string }> = [];
  const allVariantIds: string[] = [];
  for (const [key, g] of groupedIds) {
    if (g.ids.length >= 2) {
      variantGroups.push({ key, ids: g.ids, isManual: g.isManual, manualGroupId: g.manualGroupId });
      allVariantIds.push(...g.ids);
    }
  }
  if (allVariantIds.length === 0) return [];

  // Hydrate full album rows in batches.
  const BATCH = 500;
  const fullAlbums: AlbumRow[] = [];
  for (let i = 0; i < allVariantIds.length; i += BATCH) {
    const batch = allVariantIds.slice(i, i + BATCH);
    const placeholders = batch.map((id) => `'${escapeSQL(id)}'`).join(",");
    const rows = await executeSQL<AlbumRow>(getLibraryDbPath(), `SELECT * FROM albums WHERE id IN (${placeholders})`);
    fullAlbums.push(...rows);
  }
  const byId = new Map(fullAlbums.map((a) => [a.id, a]));

  const result: MultiVersionAlbumGroup[] = [];
  for (const g of variantGroups) {
    const albums = g.ids.map((id) => byId.get(id)).filter((a): a is AlbumRow => a !== undefined);
    if (albums.length >= 2) result.push({ key: g.key, albums, isManual: g.isManual, manualGroupId: g.manualGroupId });
  }
  result.sort((a, b) => b.albums.length - a.albums.length);
  return result;
}

/** Load the full song rows for an album, ordered by disc/track number.
 * Used by the multi-version album consolidation flow to pull side-by-side
 * track lists for matching. */
export async function loadAlbumSongs(albumId: string): Promise<SongRow[]> {
  const escaped = escapeSQL(albumId);
  return executeSQL<SongRow>(
    getLibraryDbPath(),
    `SELECT * FROM songs WHERE albumId = '${escaped}' AND inLibrary = 1 ORDER BY discNumber, trackNumber`,
  );
}

/** Reverse-index playlists by track ID, restricted to the supplied set of
 * `targetIds` so we don't allocate Map entries for tracks the caller doesn't
 * care about (a "Music" smart playlist with 35k tracks would otherwise turn
 * into 35k Map entries with empty arrays). Smart playlists are excluded
 * from the scan since their membership is dynamic and replacing a track
 * inside one wouldn't be meaningful.
 *
 * Returns minimal `PlaylistRow` shells (no `trackIds` JSON, no artwork) —
 * the caller only needs name/id/parent for display. */
export async function buildPlaylistMembershipIndex(targetIds: Set<string>): Promise<Map<string, PlaylistRow[]>> {
  const idx = new Map<string, PlaylistRow[]>();
  if (targetIds.size === 0) return idx;
  const playlists = await executeSQL<{
    id: string;
    title: string;
    trackIds: string;
    parentId: string | null;
    kind: string;
  }>(getLibraryDbPath(), `SELECT id, title, trackIds, parentId, kind FROM playlists WHERE kind = 'regular'`);
  for (const p of playlists) {
    const trackIds = parsePlaylistTrackIds(p.trackIds);
    for (const tid of trackIds) {
      if (!targetIds.has(tid)) continue;
      const arr = idx.get(tid);
      const minimal: PlaylistRow = {
        id: p.id,
        title: p.title,
        trackCount: trackIds.length,
        artworkAlbumId: null,
        parentId: p.parentId,
        kind: p.kind,
      };
      if (arr) arr.push(minimal);
      else idx.set(tid, [minimal]);
    }
    // The parsed trackIds array drops out of scope here; the next iteration
    // can reuse the heap.
  }
  return idx;
}

// Loads songs whose persistent IDs are in `ids`, returned in the same order as `ids`.
// Batches the SQL IN clause to avoid hitting SQLite's 999-parameter ceiling and
// to keep query strings reasonable in size. Missing IDs are dropped silently.
//
// Explicit column list (not SELECT *) so we don't materialize Swift-only
// Swift-only search-index columns.
// Each unused string saves ~50–60B/row of retained heap and per-row
// allocation pressure — matters on long playlist tracklists that hit
// Raycast's 100MB pagination throttle.
const SONG_ROW_COLUMNS =
  "id, title, artist, album, albumId, trackNumber, discNumber, duration, rating, isLoved, playCount, lastPlayedDate, dateAdded, inLibrary";

export async function loadSongsByIds(ids: string[]): Promise<SongRow[]> {
  if (ids.length === 0) return [];
  const BATCH = 500;
  const allTracks: SongRow[] = [];
  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const placeholders = batch.map((id) => `'${escapeSQL(id)}'`).join(",");
    const rows = await executeSQL<SongRow>(
      getLibraryDbPath(),
      `SELECT ${SONG_ROW_COLUMNS} FROM songs WHERE id IN (${placeholders})`,
    );
    allTracks.push(...rows);
  }
  const trackMap = new Map(allTracks.map((t) => [t.id, t]));
  return ids.map((id) => trackMap.get(id)).filter((t): t is SongRow => t !== undefined);
}
