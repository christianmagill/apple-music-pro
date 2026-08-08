import { executeSQL } from "@raycast/utils";
import { escapeSQL, getLibraryDbPath } from "../lib/db";

// Resolves a batch of bare artist names to library entities. Each
// input is normalized (lowercase, strip diacritics + punctuation,
// collapse whitespace) and matched against:
//
//   1. albums.artist (real artists with at least one album)
//   2. phantom_artists.name
//   3. artist_aliases — if the input matches the name of any alias
//      group member, return the alias group's canonical artistId so
//      the caller wires up against the canonical identity rather
//      than a sibling variant.
//
// Returns one ResolvedName per input. artistId is null when nothing
// matched — caller decides whether to mint a phantom or skip.
// Used by the AI Suggest Members flow but generic enough for any
// "we have a list of names from somewhere external" use case.

export type ResolvedName = {
  /** Original input name as supplied to the resolver. */
  name: string;
  /** Matched real or phantom artistId; null when nothing matched. */
  artistId: string | null;
  /** True when matched to a phantom_artists row. */
  isPhantom: boolean;
  /** Album count for the matched real artist (0 for phantoms / unmatched). */
  albumCount: number;
  /** Library's canonical form of the matched entity — set ONLY when
   * it differs from the input. E.g. AI input "Malik B" resolving to
   * library artist "Malik B." sets displayName = "Malik B." so the
   * UI can show the canonical form alongside the original input.
   * Undefined when the input already matches the library form exactly. */
  displayName?: string;
};

// Normalization for cross-database name matching. Strips diacritics
// ("Beyoncé" → "beyonce"), common punctuation, and collapses
// whitespace. NFD decomposition + combining-mark strip handles most
// non-ASCII accent cases.
function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[.,'`"!?:;()[\]{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export async function resolveArtistNames(names: string[]): Promise<ResolvedName[]> {
  if (names.length === 0) return [];
  const dbPath = getLibraryDbPath();

  // Build a deduped Set of normalized lookup keys so we can skip
  // album rows that aren't candidates during the scan.
  const lookupKeys = new Set(names.map(normalize));

  // 1) Real artists. Aggregate by (artistId, artist) so each row's
  //    artist string is exactly what's in albums.artist.
  const realRows = await executeSQL<{ artist: string; artistId: string; albumCount: number }>(
    dbPath,
    `SELECT artist, artistId, COUNT(*) AS albumCount
       FROM albums
       WHERE artist IS NOT NULL AND artist != ''
       GROUP BY artistId, artist`,
  );
  const realByNorm = new Map<string, { artistId: string; albumCount: number; libraryName: string }>();
  for (const r of realRows) {
    const key = normalize(r.artist);
    if (!lookupKeys.has(key)) continue;
    if (!realByNorm.has(key)) {
      realByNorm.set(key, { artistId: r.artistId, albumCount: r.albumCount, libraryName: r.artist });
    }
  }

  // 2) Phantoms.
  const phantomRows = await executeSQL<{ id: string; name: string }>(dbPath, `SELECT id, name FROM phantom_artists`);
  const phantomByNorm = new Map<string, { artistId: string; libraryName: string }>();
  for (const r of phantomRows) {
    const key = normalize(r.name);
    if (!lookupKeys.has(key)) continue;
    if (!phantomByNorm.has(key)) {
      phantomByNorm.set(key, { artistId: r.id, libraryName: r.name });
    }
  }

  // 3) Alias variants. Every member of every alias group contributes
  //    a (normalized member name → canonical artistId) mapping. The
  //    canonical is the group's canonical_id (the display member's id; aliased
  //    via artist_links). Each member's name is looked up in albums or
  //    phantom_artists. (Column aliased to display_artist_id so the downstream
  //    code below is unchanged.)
  type AliasMemberRow = { artist_id: string; display_artist_id: string };
  const aliasRows = await executeSQL<AliasMemberRow>(
    dbPath,
    `SELECT artist_id, canonical_id AS display_artist_id FROM artist_links`,
  );
  // Resolve member artist_id → (name, isCanonical). albums.artist
  // first, phantom_artists.name as fallback for phantom members.
  // Also stash each canonical's "display name" so we can produce
  // ResolvedName.displayName.
  const aliasByNorm = new Map<
    string,
    { canonicalArtistId: string; canonicalName: string; isCanonicalPhantom: boolean }
  >();
  if (aliasRows.length > 0) {
    const memberIds = Array.from(new Set(aliasRows.flatMap((r) => [r.artist_id, r.display_artist_id])));
    const escaped = memberIds.map((id) => `'${escapeSQL(id)}'`).join(",");
    type IdName = { id: string; name: string };
    const albumNameRows =
      memberIds.length > 0
        ? await executeSQL<IdName>(
            dbPath,
            `SELECT artistId AS id, artist AS name FROM albums WHERE artistId IN (${escaped}) GROUP BY artistId, artist`,
          )
        : [];
    const phantomNameRows =
      memberIds.length > 0
        ? await executeSQL<IdName>(dbPath, `SELECT id, name FROM phantom_artists WHERE id IN (${escaped})`)
        : [];
    const nameById = new Map<string, { name: string; isPhantom: boolean }>();
    for (const r of albumNameRows) {
      if (!nameById.has(r.id)) nameById.set(r.id, { name: r.name, isPhantom: false });
    }
    for (const r of phantomNameRows) {
      if (!nameById.has(r.id)) nameById.set(r.id, { name: r.name, isPhantom: true });
    }
    for (const row of aliasRows) {
      const memberInfo = nameById.get(row.artist_id);
      const canonicalInfo = nameById.get(row.display_artist_id);
      if (!memberInfo || !canonicalInfo) continue;
      const norm = normalize(memberInfo.name);
      if (!lookupKeys.has(norm)) continue;
      if (!aliasByNorm.has(norm)) {
        aliasByNorm.set(norm, {
          canonicalArtistId: row.display_artist_id,
          canonicalName: canonicalInfo.name,
          isCanonicalPhantom: canonicalInfo.isPhantom,
        });
      }
    }
  }

  return names.map((name) => {
    const key = normalize(name);

    const real = realByNorm.get(key);
    if (real) {
      return {
        name,
        artistId: real.artistId,
        isPhantom: false,
        albumCount: real.albumCount,
        displayName: real.libraryName !== name ? real.libraryName : undefined,
      };
    }
    const phantom = phantomByNorm.get(key);
    if (phantom) {
      return {
        name,
        artistId: phantom.artistId,
        isPhantom: true,
        albumCount: 0,
        displayName: phantom.libraryName !== name ? phantom.libraryName : undefined,
      };
    }
    const alias = aliasByNorm.get(key);
    if (alias) {
      return {
        name,
        artistId: alias.canonicalArtistId,
        isPhantom: alias.isCanonicalPhantom,
        albumCount: 0,
        displayName: alias.canonicalName !== name ? alias.canonicalName : undefined,
      };
    }
    return { name, artistId: null, isPhantom: false, albumCount: 0 };
  });
}
