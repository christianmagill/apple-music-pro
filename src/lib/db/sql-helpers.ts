export function escapeSQL(value: string): string {
  return value.replace(/'/g, "''");
}

/** Album SELECT column list with the artist resolved to its canonical DISPLAY
 * name — alias/phantom-aware, the same `canonical_artists.display_name` that
 * search and Browse Artists show — falling back to the raw `artist` tag when
 * there's no curated mapping. So album grids render "Yasiin Bey", not the raw
 * "Mos Def" tag. `a` is the `albums` table alias; pair with ALBUM_DISPLAY_JOIN.
 * The columns match AlbumRow, so consumers need no changes. */
export function albumDisplayColumns(a = "a"): string {
  return `${a}.id, ${a}.title, COALESCE(ca_disp.display_name, ${a}.artist) AS artist, ${a}.artistId, ${a}.trackCount, ${a}.reportedTrackCount, ${a}.isLoved, ${a}.totalPlayCount, ${a}.lastPlayedDate, ${a}.dateAdded`;
}

/** JOINs that expose `ca_disp.display_name` for an `albums` row aliased `a`.
 * 1:1 (artist_links keyed on artist_id, canonical_artists PK on group_key), so
 * it never multiplies rows or defeats DISTINCT. Uses distinct aliases so it
 * composes with alias-expansion CTEs. */
export const ALBUM_DISPLAY_JOIN = `
  LEFT JOIN artist_links al_disp ON al_disp.artist_id = a.artistId
  LEFT JOIN canonical_artists ca_disp ON ca_disp.group_key = COALESCE(al_disp.canonical_id, a.artistId)`;

/** SQL subquery that resolves an artistId to its canonical credit name.
 *
 * iTunes anchors multi-artist credits on the lead artist's persistentID:
 * an album credited to "Rakim, Kurupt & Masta Killa" carries Rakim's
 * artistId, the same id that his solo "Rakim" albums use. A naive
 * `(SELECT artist FROM albums WHERE artistId = X LIMIT 1)` can return
 * either credit string — SQLite picks arbitrarily — so a roster row for
 * Rakim's artistId might display as the collab credit instead of his
 * canonical name.
 *
 * Resolution: prefer the credit string with the most album rows (the
 * lead's main name almost always dominates), with shortest-string as a
 * tiebreaker for cases where two credit strings have equal counts.
 *
 * `idExpr` is a SQL expression that evaluates to the artistId — typically
 * a column reference like `aa.member_id` or a constant. Caller is
 * responsible for parameterization / escaping. */
export function canonicalArtistNameSubquery(idExpr: string): string {
  return `(SELECT artist FROM albums WHERE artistId = ${idExpr} GROUP BY artist ORDER BY COUNT(*) DESC, LENGTH(artist) ASC LIMIT 1)`;
}

/** SELECT body that expands `artistId` to every id it's equivalent to under
 * the alias system: itself and every member sharing its canonical_id. Wrap the
 * result in `WITH lhs_ids AS (...)` at the call site.
 *
 * Under artist_links (M2) the display member's self-row (canonical_id ==
 * artist_id) makes this work whether `artistId` is the display or a member.
 *
 * Necessary anywhere membership / suggestion / dismissal lookups need to be
 * alias-aware — without this, edges keyed on one alias sibling don't appear
 * when querying via another sibling or the group's canonical id. */
export function aliasExpandSelect(artistId: string): string {
  const e = escapeSQL(artistId);
  return `
    SELECT '${e}' AS id
    UNION SELECT artist_id FROM artist_links
      WHERE canonical_id = (SELECT canonical_id FROM artist_links WHERE artist_id = '${e}')
  `;
}

/** Expand a base set of artist ids to ALSO include every alias sibling (members
 * sharing a canonical_id). `baseSelect` is a single-column SELECT producing the
 * base ids (e.g. "SELECT id FROM target_groups"); it's referenced twice, so keep
 * it cheap — typically a CTE read. The result column is named by baseSelect, so
 * keep it `id` for `SELECT id FROM <cte>` downstream. */
export function aliasSiblingsExpand(baseSelect: string): string {
  return `${baseSelect}
    UNION SELECT artist_id FROM artist_links WHERE canonical_id IN (
      SELECT canonical_id FROM artist_links WHERE artist_id IN (${baseSelect})
    )`;
}

/** SQL expression that resolves a membership-endpoint artistId to a display
 * name. An endpoint can be:
 *   (a) a phantom UUID         → look up in phantom_artists
 *   (b) a raw iTunes artistId  → look up in albums (canonicalArtistNameSubquery)
 *   (c) an aliased member id   → resolve to its group's display via
 *                                artist_links.canonical_id, then name that
 * Case (c): callers may pass an aliased member's id; we surface the group's
 * display name. (Pre-M2 this handled alias-group UUIDs; group UUIDs no longer
 * exist, and migrate rewrote membership endpoints to canonical ids.) */
export function resolveArtistNameExpr(idExpr: string): string {
  return `
    COALESCE(
      (SELECT name FROM phantom_artists WHERE id = ${idExpr}),
      ${canonicalArtistNameSubquery(idExpr)},
      (SELECT COALESCE(
         (SELECT pa.name FROM phantom_artists pa WHERE pa.id = l.canonical_id),
         ${canonicalArtistNameSubquery("l.canonical_id")}
       ) FROM artist_links l WHERE l.artist_id = ${idExpr}),
      'Unknown'
    )
  `;
}
