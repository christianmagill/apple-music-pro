import { executeSQL } from "@raycast/utils";
import { getLibraryDbPath } from "../lib/db";
import { dedupeNames } from "./name-utils";

// Suggested Roster detection: regex-driven parsing of `albums.artist`
// strings to find collab credits like "Black Thought & Danger Mouse"
// that aren't yet wired up as a member roster, and which can be
// decomposed into 2+ known artists. Surfaced as suggestions in the
// Manage Relationships dashboard.
//
// All detection runs TS-side: a handful of SELECT queries plus client-
// side string manipulation. Cheap to recompute on every dashboard
// mount; no need for a Swift bridge.

export interface SuggestedRosterMember {
  /** Raw parsed name as it appears in the collab string. */
  name: string;
  /** artistId when the name matches an existing real or phantom artist;
   * null when approving the suggestion would create a new phantom for
   * this name. */
  artistId: string | null;
  /** True when the matched artistId belongs to a phantom row. */
  isPhantom: boolean;
  /** Album count for the matched real artist (0 for phantoms and for
   * names with no existing match). */
  albumCount: number;
  /** A representative album title for the matched real artist, useful
   * in the Confirmation View to prove the algorithm picked the right
   * entity ("Matches artist with 12 albums, including 'Streams of
   * Thought'"). Null for phantoms and unmatched names. */
  sampleAlbumTitle: string | null;
  /** True when this parsed member is already wired up as a member of
   * the collab's roster (via artist_memberships, comparing canonical
   * ids on both sides). Drives the "Suggested Roster Additions" UX —
   * already-present members don't appear in the missing list and
   * aren't acted on by the Approve action. */
  inRoster: boolean;
}

export interface SuggestedRoster {
  /** iTunes artistId of the collab credit string itself ("Black
   * Thought & Danger Mouse" has its own ITLibArtist + artistId because
   * every distinct credit string in iTunes does). */
  collabArtistId: string;
  /** The credit string as tagged in the library. */
  collabName: string;
  /** Parsed members surviving the exclusion + blocklist + matching
   * pipeline. Always length ≥ 2 (suggestions below that floor are
   * filtered out before being returned). */
  members: SuggestedRosterMember[];
}

// Hardcoded false-positive band names. Lowercased exact-match against
// the collab string; we don't want to suggest splitting these into
// constituent artists. Easy to extend — a future feature could let
// users add to this list, or move it to a DB table for editing.
const BAND_BLOCKLIST = new Set<string>([
  "earth, wind & fire",
  "earth wind & fire",
  "crosby, stills & nash",
  "crosby, stills, nash & young",
  "kool & the gang",
  "hall & oates",
  "huey lewis & the news",
  "edward sharpe & the magnetic zeros",
  "echo & the bunnymen",
  "florence & the machine",
  "mike & the mechanics",
  "blood, sweat & tears",
  "captain & tennille",
  "peaches & herb",
  "the mamas & the papas",
  "iron & wine",
  "sly & the family stone",
  "siouxsie & the banshees",
  "tom petty & the heartbreakers",
  "bob marley & the wailers",
  "selena & los dinos",
  "diana ross & the supremes",
  "smokey robinson & the miracles",
  "martha & the vandellas",
  "gladys knight & the pips",
  "derek & the dominos",
  "katrina & the waves",
  "george thorogood & the destroyers",
  "frankie valli & the four seasons",
  "creedence clearwater revival",
  "buddy holly & the crickets",
  "mitch ryder & the detroit wheels",
]);

// Trying patterns in order of specificity: featuring-words normalize to
// "&" first so the "&" splitter handles everything uniformly.
function splitCollab(s: string): string[] | null {
  // Replace "feat.|feat|ft.|ft|featuring" with "&" so a string like
  // "A feat. B & C" decomposes to ["A", "B", "C"] in one pass.
  const normalized = s.replace(/\s+(?:featuring|feat\.?|ft\.?)\s+/gi, " & ");

  // Require at least one "&" — pure comma-separated lists like
  // "Smith, Jones" are too risky (could be a single artist whose
  // stage name contains a comma).
  if (!/\s+&\s+/.test(normalized)) return null;

  // Split by "&", then split each part further on comma. Handles
  // "A & B", "A, B & C", "A, B, C & D", "A feat. B & C" uniformly.
  // dedupeNames collapses case-insensitive duplicates so malformed
  // tags like "Blu, Exile & Blu & Exile" resolve to [Blu, Exile].
  const collected: string[] = [];
  for (const part of normalized.split(/\s+&\s+/).map((p) => p.trim())) {
    if (/,/.test(part)) {
      for (const sub of part.split(/,\s*/)) collected.push(sub);
    } else {
      collected.push(part);
    }
  }
  const result = dedupeNames(collected);
  return result.length >= 2 ? result : null;
}

// Surfaces every detectable collab string that has at least one
// parsed member who isn't yet wired up as a member of the collab's
// roster. The dashboard renders these under "Suggested Roster
// Additions" — a unified section for both brand-new rosters (no
// memberships yet) and existing rosters that are missing one or
// more of their parsed members. Pure-speculation collabs (zero
// known members) are included too; they sink to the bottom of the
// list via the existing sort.
export async function getSuggestedRosters(): Promise<SuggestedRoster[]> {
  const dbPath = getLibraryDbPath();

  // 1. Every distinct (artistId, artist) pair from albums — these are
  //    candidate collab strings. Cheap because there's only one row
  //    per distinct artist string.
  const candidates = await executeSQL<{ artistId: string; artist: string }>(
    dbPath,
    `SELECT DISTINCT artistId, artist FROM albums WHERE artist IS NOT NULL AND artist != ''`,
  );

  // 2. Filters: user-dismissed collab strings (alias-expanded so an
  //    aliased collab's dismissal applies to every sibling string).
  //    The previous "wiredUp" set is GONE — a collab having some
  //    memberships no longer hides the suggestion; we now compare
  //    parsed members against current members and surface anything
  //    still missing.
  const aliasExpand = `
    SELECT id FROM raw_set
    UNION SELECT artist_id FROM artist_links WHERE canonical_id IN (
      SELECT canonical_id FROM artist_links WHERE artist_id IN (SELECT id FROM raw_set)
    )
  `;
  const dismissed = new Set(
    (
      await executeSQL<{ id: string }>(
        dbPath,
        `WITH raw_set AS (SELECT collab_artist_id AS id FROM dismissed_roster_suggestions) ${aliasExpand}`,
      )
    ).map((r) => r.id),
  );

  // 2b. Current roster map: collab artistId → set of member artistIds
  //     (both canonicalized via resolveCanonical below for alias-aware
  //     comparison). Built after aliasRows/groupRows below so we have
  //     the resolver available — populate later.
  const membershipRows = await executeSQL<{ group_id: string; member_id: string }>(
    dbPath,
    `SELECT group_id, member_id FROM artist_memberships`,
  );

  // 3. Per-suggestion member exclusions: collab_artist_id → set of
  //    lowercased names the user pruned for that collab.
  const exclusionRows = await executeSQL<{ collab_artist_id: string; excluded_name_lower: string }>(
    dbPath,
    `SELECT collab_artist_id, excluded_name_lower FROM roster_suggestion_exclusions`,
  );
  const exclusionsByCollab = new Map<string, Set<string>>();
  for (const r of exclusionRows) {
    let set = exclusionsByCollab.get(r.collab_artist_id);
    if (!set) {
      set = new Set();
      exclusionsByCollab.set(r.collab_artist_id, set);
    }
    set.add(r.excluded_name_lower);
  }

  // 3b. Alias resolution: every aliased artistId folds to its group's
  //     canonical_id (the display member's id). Used to (a) collapse multiple
  //     alias-sibling credit strings into one suggestion, (b) display the
  //     canonical alias name as the suggestion title instead of the malformed
  //     variant ("Blu & Exile" instead of "Blu, Exile & Blu & Exile"), and
  //     (c) treat membership/dismissal state of the canonical as authoritative
  //     for every alias sibling.
  const aliasRows = await executeSQL<{ artist_id: string; canonical_id: string }>(
    dbPath,
    `SELECT artist_id, canonical_id FROM artist_links`,
  );
  const linkMap = new Map(aliasRows.map((r) => [r.artist_id, r.canonical_id]));
  function resolveCanonical(artistId: string): string {
    return linkMap.get(artistId) ?? artistId;
  }

  // Roster map built now that resolveCanonical is defined. Key: the
  // collab's canonical artistId. Value: set of canonical member ids.
  // Both sides canonicalized so an aliased member matches an aliased
  // collab regardless of which sibling string is being scanned.
  const rosterByCollab = new Map<string, Set<string>>();
  for (const row of membershipRows) {
    const canonicalCollab = resolveCanonical(row.group_id);
    let set = rosterByCollab.get(canonicalCollab);
    if (!set) {
      set = new Set();
      rosterByCollab.set(canonicalCollab, set);
    }
    set.add(resolveCanonical(row.member_id));
  }

  // 4. Real-artist lookup by lowercased name → {artistId, albumCount,
  //    sampleAlbumTitle}. Group by artistId so each artist contributes
  //    one row regardless of how many albums they have.
  const realArtistRows = await executeSQL<{
    artist: string;
    artistId: string;
    albumCount: number;
    sampleAlbumTitle: string;
  }>(
    dbPath,
    // Sample title is the artist's MOST-PLAYED album, falling back to
    // alphabetical title only when totalPlayCount ties (typical for
    // libraries with un-played tracks). Most-played reads as more
    // representative in the Confirmation View — picks a flagship album
    // over an obscure single when both share an artist.
    `SELECT artist, artistId, COUNT(*) AS albumCount,
            (SELECT title FROM albums a2 WHERE a2.artistId = a.artistId
              ORDER BY a2.totalPlayCount DESC, a2.title COLLATE NOCASE LIMIT 1) AS sampleAlbumTitle
       FROM albums a
       GROUP BY artistId, artist`,
  );
  const realByLowerName = new Map<string, { artistId: string; albumCount: number; sampleAlbumTitle: string }>();
  const artistNameById = new Map<string, string>();
  for (const r of realArtistRows) {
    const key = r.artist.toLowerCase().trim();
    // First match wins — if two artistIds happen to share the same
    // lowercased name (unusual but not impossible with whitespace
    // quirks), the one with more albums tends to be the "real" one;
    // not worth a tiebreak for the rare edge case.
    if (!realByLowerName.has(key)) {
      realByLowerName.set(key, {
        artistId: r.artistId,
        albumCount: r.albumCount,
        sampleAlbumTitle: r.sampleAlbumTitle ?? "",
      });
    }
    artistNameById.set(r.artistId, r.artist);
  }

  // 5. Phantom lookup by lowercased name.
  const phantomRows = await executeSQL<{ id: string; name: string }>(dbPath, `SELECT id, name FROM phantom_artists`);
  const phantomByLowerName = new Map<string, string>();
  for (const r of phantomRows) {
    phantomByLowerName.set(r.name.toLowerCase().trim(), r.id);
  }

  // 6. Run the detection loop.
  const suggestions: SuggestedRoster[] = [];
  const seenCanonical = new Set<string>();
  for (const c of candidates) {
    // Resolve to alias-canonical so multiple credit-string variants in
    // the same alias group surface as one suggestion under the canonical
    // name, and so dismissal/wired-up state on the canonical applies to
    // every variant.
    const canonicalArtistId = resolveCanonical(c.artistId);
    if (seenCanonical.has(canonicalArtistId)) continue;
    const canonicalName = artistNameById.get(canonicalArtistId) ?? c.artist;

    if (dismissed.has(canonicalArtistId)) continue;
    if (BAND_BLOCKLIST.has(canonicalName.toLowerCase().trim())) continue;

    // Split on the canonical name (cleaner than the alias variant) when
    // it's still a collab pattern; fall back to the candidate's own
    // string only if the canonical isn't itself splittable (rare — the
    // canonical is usually the cleanest form).
    const parsedNames = splitCollab(canonicalName) ?? splitCollab(c.artist);
    if (!parsedNames) continue;

    const excluded = exclusionsByCollab.get(canonicalArtistId) ?? new Set<string>();
    const currentRosterCanonicals = rosterByCollab.get(canonicalArtistId) ?? new Set<string>();
    const members: SuggestedRosterMember[] = [];

    for (const name of parsedNames) {
      const lower = name.toLowerCase().trim();
      if (excluded.has(lower)) continue;
      const realMatch = realByLowerName.get(lower);
      if (realMatch) {
        members.push({
          name,
          artistId: realMatch.artistId,
          isPhantom: false,
          albumCount: realMatch.albumCount,
          sampleAlbumTitle: realMatch.sampleAlbumTitle || null,
          inRoster: currentRosterCanonicals.has(resolveCanonical(realMatch.artistId)),
        });
        continue;
      }
      const phantomId = phantomByLowerName.get(lower);
      if (phantomId) {
        members.push({
          name,
          artistId: phantomId,
          isPhantom: true,
          albumCount: 0,
          sampleAlbumTitle: null,
          inRoster: currentRosterCanonicals.has(resolveCanonical(phantomId)),
        });
        continue;
      }
      members.push({
        name,
        artistId: null,
        isPhantom: false,
        albumCount: 0,
        sampleAlbumTitle: null,
        inRoster: false, // unmatched names can't be in any roster
      });
    }

    // iTunes anchors collab credits on the lead artist's persistentID
    // (e.g. "Busta Rhymes, Big Daddy Kane & Conway the Machine" shares
    // Busta Rhymes' artistId, since the album row was tagged with him
    // as the primary artist). When one of the parsed members resolves
    // to the candidate's own artistId, the credit doesn't represent a
    // distinct entity worth a roster — it's just an alternate display
    // string on the lead's catalog. Suppress the suggestion.
    if (members.some((m) => m.artistId === canonicalArtistId)) continue;

    // Two-Artist Floor — a parsed collab must yield ≥2 surviving
    // members to be a valid roster.
    if (members.length < 2) continue;

    // Only surface when there's something to add. A suggestion whose
    // parsed members are ALL already in the roster is fully wired up
    // — no addition needed.
    if (!members.some((m) => !m.inRoster)) continue;

    seenCanonical.add(canonicalArtistId);
    suggestions.push({ collabArtistId: canonicalArtistId, collabName: canonicalName, members });
  }

  // Sort so the most "trustworthy" suggestions (more known members,
  // then more albums) bubble up.
  suggestions.sort((a, b) => {
    const aKnown = a.members.filter((m) => m.artistId !== null).length;
    const bKnown = b.members.filter((m) => m.artistId !== null).length;
    if (bKnown !== aKnown) return bKnown - aKnown;
    const aAlbums = a.members.reduce((s, m) => s + m.albumCount, 0);
    const bAlbums = b.members.reduce((s, m) => s + m.albumCount, 0);
    return bAlbums - aAlbums;
  });

  return suggestions;
}
