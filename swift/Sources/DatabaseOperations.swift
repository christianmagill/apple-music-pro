import Foundation
import RaycastSwiftMacros
import SQLite3

// Schema for the artist-alias link table (M2). One self-referential table
// replaces the former artist_alias_groups + artist_aliases pair: every member
// of an alias group has a row, the DISPLAY member's row is the self-row
// (canonical_id == artist_id), and other members point canonical_id at the
// display member's id. "Group members" = rows sharing a canonical_id; "is
// display" = artist_id == canonical_id. Standalone artists have NO row, so the
// universal group key COALESCE(canonical_id, albums.artistId) yields the
// display member's id for aliased artists and the artist's own id otherwise.
//
// Single-owner: created in migrateArtistLinks (ifNotExists:false) during a
// fresh rebuild, self-healed (ifNotExists:true) inside each alias write
// @raycast func and in importRelationships on legacy DBs predating it.
func createArtistLinksTable(_ db: OpaquePointer, ifNotExists: Bool) throws {
    let modifier = ifNotExists ? "IF NOT EXISTS " : ""
    try exec(db, """
        CREATE TABLE \(modifier)artist_links (
            artist_id    TEXT PRIMARY KEY,
            canonical_id TEXT NOT NULL
        );
    """)
    // Load-bearing: every sibling self-join and the read-model's per-group
    // aggregates scan by canonical_id. (artist_id is covered by the PK.)
    try exec(db, """
        CREATE INDEX \(modifier)idx_artist_links_canonical ON artist_links(canonical_id);
    """)
}

// Resolve the canonical id (display member's id) for an artistId, or nil if it
// has no link row (standalone artist). Used by the alias write bridges, which
// take a member artistId rather than a group id (see M2 plan: the group-UUID
// concept is gone, so callers pass a stable member id and we resolve here).
private func canonicalIdFor(_ db: OpaquePointer, _ artistId: String) -> String? {
    var out: String?
    var stmt: OpaquePointer?
    sqlite3_prepare_v2(db, "SELECT canonical_id FROM artist_links WHERE artist_id = ?;", -1, &stmt, nil)
    if let s = stmt {
        bindText(s, 1, artistId)
        if sqlite3_step(s) == SQLITE_ROW { out = col(s, 0) }
        sqlite3_finalize(s)
    }
    return out
}

// SQL subquery (no outer parens) that expands `id` to itself and every
// alias-equivalent artist id (the members sharing its canonical_id). Mirrors
// aliasExpandSelect in src/lib/db/sql-helpers.ts — used by membership writes to
// stay symmetric with read paths that alias-expand the lhs. The display
// member's self-row makes this work whether `id` is the display or a member.
private func aliasExpandSubquery(_ id: String) -> String {
    let e = id.sqlEscaped
    return """
        SELECT '\(e)' AS id
        UNION SELECT artist_id FROM artist_links
            WHERE canonical_id = (SELECT canonical_id FROM artist_links WHERE artist_id = '\(e)')
    """
}

// Normalizes a freshly-populated artist_links table: repoint any group whose
// canonical_id (display) is not itself a surviving member to MIN(surviving
// member), then dissolve singletons (a lone self-row = standalone artist, which
// carries NO link row). Shared by the migrate-forward and import paths so their
// orphaned-display + singleton rules stay identical.
func repairArtistLinks(_ db: OpaquePointer) throws {
    try exec(db, """
        CREATE TEMP TABLE _canon_fix AS
            SELECT c.canonical_id AS old_canon,
                   CASE WHEN c.canonical_id IN (SELECT artist_id FROM artist_links)
                        THEN c.canonical_id
                        ELSE (SELECT MIN(a2.artist_id) FROM artist_links a2 WHERE a2.canonical_id = c.canonical_id)
                   END AS new_canon
            FROM (SELECT DISTINCT canonical_id FROM artist_links) c;
    """)
    try exec(db, """
        UPDATE artist_links SET canonical_id = (
            SELECT new_canon FROM _canon_fix WHERE old_canon = artist_links.canonical_id
        )
        WHERE canonical_id IN (SELECT old_canon FROM _canon_fix WHERE new_canon IS NOT old_canon);
    """)
    try exec(db, "DROP TABLE _canon_fix;")
    try exec(db, """
        DELETE FROM artist_links WHERE canonical_id IN (
            SELECT canonical_id FROM artist_links GROUP BY canonical_id HAVING COUNT(*) < 2
        );
    """)
}

// Builds artist_links (M2) from the previous library.db's curated alias data
// and applies the survival/cleanup rules:
//   - a member survives if its artist_id is still a real artist (albums.artistId)
//     or a phantom UUID (old phantom_artists)
//   - if the persisted display didn't survive, fall back to MIN(surviving member)
//   - singleton groups (1 surviving member) dissolve to standalone (no row)
// Handles BOTH a pre-M2 source (artist_alias_groups + artist_aliases) and a
// post-M2 source (artist_links already present) so re-rebuilds don't lose data.
// No-op on clean install or when the old DB has no alias data.
func migrateArtistLinks(_ db: OpaquePointer, from oldDbPath: String) throws {
    try createArtistLinksTable(db, ifNotExists: false)

    guard FileManager.default.fileExists(atPath: oldDbPath) else { return }

    try exec(db, "ATTACH DATABASE '\(oldDbPath)' AS old_aliases;")
    defer { try? exec(db, "DETACH DATABASE old_aliases;") }

    if tableExists(db, name: "artist_links", schema: "old_aliases") {
        // Post-M2 source: copy members whose artist_id survives; repair fixes
        // any group whose display no longer survives.
        try exec(db, """
            INSERT OR REPLACE INTO artist_links (artist_id, canonical_id)
                SELECT artist_id, canonical_id FROM old_aliases.artist_links
                WHERE artist_id IN (SELECT artistId FROM albums)
                   OR artist_id IN (SELECT id FROM old_aliases.phantom_artists);
        """)
    } else if tableExists(db, name: "artist_alias_groups", schema: "old_aliases"),
              tableExists(db, name: "artist_aliases", schema: "old_aliases") {
        // Pre-M2 source: each surviving member → its group's display (raw; the
        // display member's own row becomes the self-row, repair handles a dead
        // display). Members whose group row is missing get a NULL canonical and
        // are dropped.
        try exec(db, """
            INSERT OR REPLACE INTO artist_links (artist_id, canonical_id)
                SELECT aa.artist_id,
                       (SELECT g.display_artist_id FROM old_aliases.artist_alias_groups g WHERE g.id = aa.group_id)
                FROM old_aliases.artist_aliases aa
                WHERE aa.artist_id IN (SELECT artistId FROM albums)
                   OR aa.artist_id IN (SELECT id FROM old_aliases.phantom_artists);
        """)
        try exec(db, "DELETE FROM artist_links WHERE canonical_id IS NULL;")
    } else {
        return
    }

    try repairArtistLinks(db)
    let n = countTableRows(db, "artist_links")
    logSyncFromSwift(outputPath: oldDbPath, "[migrate] artist_links: \(n) rows")
}

// MARK: - canonical_artists (derived search read-model)
//
// A materialized, DERIVED table — NOT user-curated. It pre-computes the
// per-canonical-artist aggregation that the search engine used to recompute
// on every keystroke (the old aggSelect projection in fetchArtistCandidates):
// canonical id, display name, full-catalog album/play counts, and the
// char(31)-joined member name lists. The hot read paths (Swift search +
// Browse Artists) read from here instead of re-folding albums + the curated
// identity tables (phantom_artists, artist_links) live.
//
// Because it's a pure cache it is:
//   - NEVER migrated forward (no migrate* fn) and NEVER backed up
//     (excluded from collectRelationshipsSnapshot) — it's rebuilt from source.
//   - rebuilt eagerly at the end of runMigrations (every full rebuild) and
//     lazily on first search if absent (ensureCanonicalArtists in
//     SearchEngine.swift), so no SCHEMA_VERSION bump is needed.
//
// NOTE (M2): the alias_group_id column now holds the group's canonical_id (the
// display member's id), or NULL for standalone artists — it was the opaque
// group UUID pre-M2. group_key/canon_id are also the canonical_id now. All
// consumers treat these as opaque group identifiers, so the shift is safe.
//
// INVALIDATION CONTRACT: the cache reflects albums + phantom_artists +
// artist_links + manual_album_attributions (which rewrites albums.artistId).
// EVERY write bridge that mutates any of those MUST call
// rebuildCanonicalArtists(db) after its COMMIT. The current hooked set lives in
// the alias/phantom/split/roster bridges below and in runMigrations. Lazy-build
// only fires when the table is ABSENT, not stale — a new mutating bridge added
// WITHOUT a rebuild hook will serve stale results until the next hooked edit or
// full rebuild. Keep this list complete.

func createCanonicalArtistsTable(_ db: OpaquePointer, ifNotExists: Bool) throws {
    let modifier = ifNotExists ? "IF NOT EXISTS " : ""
    try exec(db, """
        CREATE TABLE \(modifier)canonical_artists (
            group_key        TEXT PRIMARY KEY,
            canon_id         TEXT NOT NULL,
            display_name     TEXT NOT NULL,
            album_count      INTEGER NOT NULL,
            total_play_count INTEGER NOT NULL,
            alias_group_id   TEXT,
            member_names     TEXT
        );
    """)
    // Supporting index for the rebuild's correlated aggregates and the
    // search-tier group_key mapping subqueries (albums WHERE artistId = ? /
    // JOIN artist_links ON artist_id = albums.artistId). Without it the
    // rebuild full-scans albums per group (~0.9s measured); with it ~15ms.
    // Idempotent, so safe to (re)create wherever the table is built.
    try exec(db, "CREATE INDEX \(modifier)idx_albums_artistId ON albums(artistId);")
}

// The projection that defines a canonical_artists row. Materializes ALL
// canonical identities (no tier WHERE, no LIMIT). The GROUP BY key
// COALESCE(link.canonical_id, a.artistId) yields the display member's id for
// aliased artists and the artist's own id otherwise — one row per group. The
// album/play aggregates are full-catalog (CASE grouped/solo over the whole
// albums table — the Rakim shared-id invariant) because there is no tier WHERE
// to restrict them. char(31) + DISTINCT-inside / GROUP_CONCAT-outside is the
// SQLite 3.43-compatible member-list pattern (do NOT switch to
// GROUP_CONCAT(DISTINCT x, sep), which is 3.44+).
private let canonicalArtistsRebuildSQL = """
    INSERT INTO canonical_artists
        (group_key, canon_id, display_name, album_count, total_play_count,
         alias_group_id, member_names)
    SELECT
        COALESCE(link.canonical_id, a.artistId) AS group_key,
        COALESCE(link.canonical_id, a.artistId) AS canon_id,
        COALESCE(
            (SELECT pa.name FROM phantom_artists pa
              WHERE pa.id = COALESCE(link.canonical_id, a.artistId)),
            (SELECT a2.artist FROM albums a2
              WHERE a2.artistId = COALESCE(link.canonical_id, a.artistId)
              GROUP BY a2.artist
              ORDER BY COUNT(*) DESC, LENGTH(a2.artist) ASC LIMIT 1),
            a.artist
        ) AS display_name,
        CASE WHEN link.canonical_id IS NOT NULL THEN
            (SELECT COUNT(*) FROM albums grp_a
             JOIN artist_links grp_l ON grp_l.artist_id = grp_a.artistId
             WHERE grp_l.canonical_id = link.canonical_id)
        ELSE
            (SELECT COUNT(*) FROM albums solo_a WHERE solo_a.artistId = a.artistId)
        END AS album_count,
        CASE WHEN link.canonical_id IS NOT NULL THEN
            (SELECT IFNULL(SUM(grp_a.totalPlayCount), 0) FROM albums grp_a
             JOIN artist_links grp_l ON grp_l.artist_id = grp_a.artistId
             WHERE grp_l.canonical_id = link.canonical_id)
        ELSE
            (SELECT IFNULL(SUM(solo_a.totalPlayCount), 0) FROM albums solo_a WHERE solo_a.artistId = a.artistId)
        END AS total_play_count,
        link.canonical_id AS alias_group_id,
        CASE WHEN link.canonical_id IS NOT NULL THEN
            (SELECT GROUP_CONCAT(name, char(31)) FROM (
                SELECT DISTINCT grp_a.artist AS name FROM albums grp_a
                 JOIN artist_links grp_l ON grp_l.artist_id = grp_a.artistId
                 WHERE grp_l.canonical_id = link.canonical_id
                UNION
                SELECT DISTINCT pa.name AS name FROM phantom_artists pa
                 JOIN artist_links pa_l ON pa_l.artist_id = pa.id
                 WHERE pa_l.canonical_id = link.canonical_id AND pa.name != ''
            ))
        ELSE
            (SELECT GROUP_CONCAT(name, char(31)) FROM (
                SELECT DISTINCT solo_a.artist AS name FROM albums solo_a WHERE solo_a.artistId = a.artistId
            ))
        END AS member_names
    FROM albums a
    LEFT JOIN artist_links link ON link.artist_id = a.artistId
    GROUP BY COALESCE(link.canonical_id, a.artistId);
    """

// Full rebuild of the derived read-model. Self-heals the table + index, then
// atomically replaces all rows. Callers MUST NOT hold an open transaction
// (this opens its own). Cheap (~15ms with idx_albums_artistId) so a full
// rebuild on every curated edit is fine — see the invalidation contract above.
func rebuildCanonicalArtists(_ db: OpaquePointer) throws {
    try createCanonicalArtistsTable(db, ifNotExists: true)
    try exec(db, "BEGIN IMMEDIATE TRANSACTION;")
    do {
        try exec(db, "DELETE FROM canonical_artists;")
        try exec(db, canonicalArtistsRebuildSQL)
        try exec(db, "COMMIT;")
    } catch {
        try? exec(db, "ROLLBACK;")
        throw error
    }
}

// Invalidation hook for the write bridges (the invalidation contract above).
// Call AFTER the bridge's own COMMIT, never inside an open transaction. Logs on
// failure but never turns an already-committed curated edit into an "error:"
// return — the cache self-heals via ensureCanonicalArtists on the next search.
//
// Also re-materializes the alias credit-name columns + FTS (schema v20) —
// member_names feed songs.creditNames / albums.memberNames, so any edit that
// changes the alias graph must reflow them. Full re-materialize by design
// (decision #7 in ALIAS-ARTIST-SEARCH.md); the timing log is the bench.
func refreshCanonicalArtistsAfterEdit(_ db: OpaquePointer, dbPath: String) {
    do {
        try rebuildCanonicalArtists(db)
    } catch {
        logSyncFromSwift(outputPath: dbPath, "[canonical_artists] rebuild after curated edit failed: \(error)")
        return
    }
    do {
        let start = DispatchTime.now()
        try materializeCreditNames(db)
        try rebuildSearchIndexes(db)
        let ms = Double(DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000
        logSyncFromSwift(outputPath: dbPath, "[credit_names] re-materialized + FTS rebuilt after curated edit in \(Int(ms))ms")
    } catch {
        // Same self-heal contract: search still works off the raw credit
        // strings; the next full rebuild re-materializes.
        logSyncFromSwift(outputPath: dbPath, "[credit_names] re-materialize after curated edit failed: \(error)")
    }
}

// MARK: - Phantom artists, memberships, merge-suppressions schema
//
// Three user-curated tables that support the artist memberships feature:
//
//   phantom_artists           — user-created artist records with no direct
//                                music attribution; UUID-keyed
//   artist_memberships        — directional group↔member edges; either side
//                                can reference an iTunes artistId OR a
//                                phantom UUID
//   artist_merge_suppressions — "Keep Separate" decisions from the lazy
//                                phantom→real same-name detection prompt;
//                                stops re-prompting for the same pair
//
// Created inside migrateMemberships (the same convention used for selection
// and alias tables — see migrateSelections / migrateArtistLinks), NOT in
// createSchema. Each helper takes ifNotExists for self-heal in write
// bridges on legacy DBs predating these tables.

func createPhantomArtistsTable(_ db: OpaquePointer, ifNotExists: Bool) throws {
    let modifier = ifNotExists ? "IF NOT EXISTS " : ""
    try exec(db, """
        CREATE TABLE \(modifier)phantom_artists (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            created_at TEXT
        );
    """)
}

func createMembershipTables(_ db: OpaquePointer, ifNotExists: Bool) throws {
    let modifier = ifNotExists ? "IF NOT EXISTS " : ""
    try exec(db, """
        CREATE TABLE \(modifier)artist_memberships (
            group_id TEXT NOT NULL,
            member_id TEXT NOT NULL,
            created_at TEXT,
            PRIMARY KEY (group_id, member_id),
            CHECK (group_id != member_id)
        );
    """)
    try exec(db, """
        CREATE INDEX \(modifier)idx_memberships_member ON artist_memberships(member_id);
    """)
}

func createMergeSuppressionsTable(_ db: OpaquePointer, ifNotExists: Bool) throws {
    let modifier = ifNotExists ? "IF NOT EXISTS " : ""
    try exec(db, """
        CREATE TABLE \(modifier)artist_merge_suppressions (
            phantom_id TEXT NOT NULL,
            real_artist_id TEXT NOT NULL,
            PRIMARY KEY (phantom_id, real_artist_id)
        );
    """)
}

// Migrates phantom_artists / artist_memberships / artist_merge_suppressions
// across a library rebuild. Mirrors the migrateArtistLinks pattern: one
// ATTACH, copy surviving rows under explicit endpoint-existence rules,
// final cleanup of orphan phantoms.
//
// Survival rules:
//   - Phantoms always survive (not derived from iTunes).
//   - Memberships survive only when BOTH endpoints still exist (phantom
//     row OR present in the rebuilt albums table).
//   - Suppressions survive only when the phantom still exists AND the
//     real artist still exists in albums.
//   - Phantoms with zero memberships post-migration are auto-deleted
//     (same rule as removeMembership — a bare phantom is meaningless).
func migrateMemberships(_ db: OpaquePointer, from oldDbPath: String) throws {
    try createPhantomArtistsTable(db, ifNotExists: false)
    try createMembershipTables(db, ifNotExists: false)
    try createMergeSuppressionsTable(db, ifNotExists: false)

    guard FileManager.default.fileExists(atPath: oldDbPath) else { return }

    try exec(db, "ATTACH DATABASE '\(oldDbPath)' AS old_mem;")
    defer { try? exec(db, "DETACH DATABASE old_mem;") }

    let oldPhantomN = tableExists(db, name: "phantom_artists", schema: "old_mem") ? countTableRows(db, "old_mem.phantom_artists") : 0
    let oldMembershipN = tableExists(db, name: "artist_memberships", schema: "old_mem") ? countTableRows(db, "old_mem.artist_memberships") : 0
    let oldSuppressionN = tableExists(db, name: "artist_merge_suppressions", schema: "old_mem") ? countTableRows(db, "old_mem.artist_merge_suppressions") : 0

    // 1) Phantoms: copy verbatim.
    if tableExists(db, name: "phantom_artists", schema: "old_mem") {
        try exec(db, "INSERT INTO phantom_artists SELECT id, name, created_at FROM old_mem.phantom_artists;")
    }

    // 2) Memberships: copy edges where BOTH endpoints survive. Each endpoint
    //    is a phantom UUID or a real artist's synthesized artistId. In a PRE-M2
    //    source an endpoint could also be an alias-GROUP UUID — those no longer
    //    exist under artist_links, so we first translate any group-UUID endpoint
    //    to that group's canonical id (the id its members landed on in the
    //    already-built artist_links), BEFORE the survival check. Otherwise such
    //    edges would dangle. OR IGNORE absorbs PK collisions + the
    //    (group_id != member_id) CHECK.
    if tableExists(db, name: "artist_memberships", schema: "old_mem") {
        let legacyGroups = tableExists(db, name: "artist_alias_groups", schema: "old_mem")
            && tableExists(db, name: "artist_aliases", schema: "old_mem")
        if legacyGroups {
            // group UUID → canonical id (via any member's new artist_links row).
            try exec(db, """
                CREATE TEMP TABLE _grp_canon AS
                    SELECT g.id AS group_uuid,
                           (SELECT al.canonical_id FROM artist_links al
                              WHERE al.artist_id IN (SELECT artist_id FROM old_mem.artist_aliases WHERE group_id = g.id)
                              LIMIT 1) AS canonical_id
                    FROM old_mem.artist_alias_groups g;
            """)
            try exec(db, "DELETE FROM _grp_canon WHERE canonical_id IS NULL;")
            try exec(db, """
                INSERT OR IGNORE INTO artist_memberships (group_id, member_id, created_at)
                    SELECT COALESCE(gc1.canonical_id, m.group_id),
                           COALESCE(gc2.canonical_id, m.member_id),
                           m.created_at
                    FROM old_mem.artist_memberships m
                    LEFT JOIN _grp_canon gc1 ON gc1.group_uuid = m.group_id
                    LEFT JOIN _grp_canon gc2 ON gc2.group_uuid = m.member_id
                    WHERE (COALESCE(gc1.canonical_id, m.group_id) IN (SELECT id FROM phantom_artists)
                        OR COALESCE(gc1.canonical_id, m.group_id) IN (SELECT DISTINCT artistId FROM albums))
                      AND (COALESCE(gc2.canonical_id, m.member_id) IN (SELECT id FROM phantom_artists)
                        OR COALESCE(gc2.canonical_id, m.member_id) IN (SELECT DISTINCT artistId FROM albums));
            """)
            try exec(db, "DROP TABLE _grp_canon;")
        } else {
            // Post-M2 source: endpoints are already canonical ids / phantoms.
            try exec(db, """
                INSERT OR IGNORE INTO artist_memberships (group_id, member_id, created_at)
                    SELECT group_id, member_id, created_at
                    FROM old_mem.artist_memberships
                    WHERE (group_id IN (SELECT id FROM phantom_artists)
                           OR group_id IN (SELECT DISTINCT artistId FROM albums))
                      AND (member_id IN (SELECT id FROM phantom_artists)
                           OR member_id IN (SELECT DISTINCT artistId FROM albums));
            """)
        }
    }

    // 3) Suppressions: keep rows whose phantom + real-artist endpoints
    //    both still exist.
    if tableExists(db, name: "artist_merge_suppressions", schema: "old_mem") {
        try exec(db, """
            INSERT OR IGNORE INTO artist_merge_suppressions
                SELECT phantom_id, real_artist_id FROM old_mem.artist_merge_suppressions
                WHERE phantom_id IN (SELECT id FROM phantom_artists)
                  AND real_artist_id IN (SELECT DISTINCT artistId FROM albums);
        """)
    }

    // Phantom GC (drop phantoms with no remaining edges) is deferred to
    // cleanupOrphanPhantoms, called at the END of the migration chain —
    // after migrateAlbumAttributions populates the manual_album_attributions
    // table. Doing it here would incorrectly drop phantoms that only have
    // attribution edges (no memberships).

    let newPhantomN = countTableRows(db, "phantom_artists")
    let newMembershipN = countTableRows(db, "artist_memberships")
    let newSuppressionN = countTableRows(db, "artist_merge_suppressions")
    logSyncFromSwift(outputPath: oldDbPath, "[migrate] phantoms: \(oldPhantomN) → \(newPhantomN); memberships: \(oldMembershipN) → \(newMembershipN) (dropped \(max(0, oldMembershipN - newMembershipN))); suppressions: \(oldSuppressionN) → \(newSuppressionN) (dropped \(max(0, oldSuppressionN - newSuppressionN)))")
}

// MARK: - Manual album link sets (user-curated multi-version-album groups)
//
// User-curated "this album is the same release as that one" claims that
// the title-normalization heuristics in getMultiVersionAlbums can't catch
// (e.g. "The Mouse and the Mask (Metalface Edition)" vs "The Mouse & the
// Mask"). PK on album_id enforces "an album belongs to at most one manual
// set" — picker-side exclusion logic relies on this.
//
// Created inside migrateManualAlbumLinks, same convention as the alias /
// membership / selection tables. Write @raycast funcs self-heal via
// createManualAlbumLinksTable(ifNotExists: true) on legacy DBs.

func createManualAlbumLinksTable(_ db: OpaquePointer, ifNotExists: Bool) throws {
    let modifier = ifNotExists ? "IF NOT EXISTS " : ""
    try exec(db, """
        CREATE TABLE \(modifier)manual_album_links (
            album_id TEXT PRIMARY KEY,
            group_id TEXT NOT NULL,
            created_at TEXT
        );
    """)
    try exec(db, """
        CREATE INDEX \(modifier)idx_manual_album_links_group ON manual_album_links(group_id);
    """)
}

// Migrates user-curated manual album link sets across a library rebuild.
// Mirrors migrateArtistLinks: copy surviving rows, dissolve singleton
// groups (<2 surviving members), drop orphan rows.
func migrateManualAlbumLinks(_ db: OpaquePointer, from oldDbPath: String) throws {
    try createManualAlbumLinksTable(db, ifNotExists: false)

    guard FileManager.default.fileExists(atPath: oldDbPath) else { return }

    try exec(db, "ATTACH DATABASE '\(oldDbPath)' AS old_mal;")
    defer { try? exec(db, "DETACH DATABASE old_mal;") }

    guard tableExists(db, name: "manual_album_links", schema: "old_mal") else { return }

    let oldN = countTableRows(db, "old_mal.manual_album_links")

    // Copy rows whose album_id still exists in the rebuilt albums table.
    try exec(db, """
        INSERT INTO manual_album_links (album_id, group_id, created_at)
            SELECT album_id, group_id, created_at FROM old_mal.manual_album_links
            WHERE album_id IN (SELECT id FROM albums);
    """)

    // Dissolve singleton groups — a 1-member "set" is meaningless.
    try exec(db, """
        DELETE FROM manual_album_links WHERE group_id IN (
            SELECT group_id FROM manual_album_links GROUP BY group_id HAVING COUNT(*) < 2
        );
    """)

    let newN = countTableRows(db, "manual_album_links")
    logSyncFromSwift(outputPath: oldDbPath, "[migrate] manual_album_links: \(oldN) → \(newN) (dropped \(max(0, oldN - newN)))")
}

// MARK: - Suggested Roster suppressions
//
// Two user-curated tables backing the Suggested Rosters feature in Manage
// Relationships. Detection runs against `albums.artist` strings looking
// for collab patterns ("X & Y", "X feat Y", Oxford-comma triples, etc.);
// these tables record the user's decisions about which suggestions to
// hide, so the detector doesn't keep re-surfacing the same noise.
//
//   dismissed_roster_suggestions       — whole-suggestion dismissals
//                                        (collab_artist_id PK)
//   roster_suggestion_exclusions       — per-suggestion member pruning
//                                        (collab_artist_id, excluded_name_lower PK)
//
// Both keyed on `collab_artist_id` — the iTunes artistId of the collab
// credit string itself (e.g. the artistId iTunes created for "Black
// Thought & Danger Mouse"). Migration drops rows whose collab artistId
// no longer exists in the rebuilt albums table.

func createSuggestedRosterTables(_ db: OpaquePointer, ifNotExists: Bool) throws {
    let modifier = ifNotExists ? "IF NOT EXISTS " : ""
    try exec(db, """
        CREATE TABLE \(modifier)dismissed_roster_suggestions (
            collab_artist_id TEXT PRIMARY KEY,
            dismissed_at TEXT
        );
    """)
    try exec(db, """
        CREATE TABLE \(modifier)roster_suggestion_exclusions (
            collab_artist_id TEXT NOT NULL,
            excluded_name_lower TEXT NOT NULL,
            created_at TEXT,
            PRIMARY KEY (collab_artist_id, excluded_name_lower)
        );
    """)
}

func migrateSuggestedRosterTables(_ db: OpaquePointer, from oldDbPath: String) throws {
    try createSuggestedRosterTables(db, ifNotExists: false)

    guard FileManager.default.fileExists(atPath: oldDbPath) else { return }

    try exec(db, "ATTACH DATABASE '\(oldDbPath)' AS old_srs;")
    defer { try? exec(db, "DETACH DATABASE old_srs;") }

    let oldDismissedN = tableExists(db, name: "dismissed_roster_suggestions", schema: "old_srs") ? countTableRows(db, "old_srs.dismissed_roster_suggestions") : 0
    let oldExclusionN = tableExists(db, name: "roster_suggestion_exclusions", schema: "old_srs") ? countTableRows(db, "old_srs.roster_suggestion_exclusions") : 0

    if tableExists(db, name: "dismissed_roster_suggestions", schema: "old_srs") {
        try exec(db, """
            INSERT INTO dismissed_roster_suggestions (collab_artist_id, dismissed_at)
                SELECT collab_artist_id, dismissed_at
                FROM old_srs.dismissed_roster_suggestions
                WHERE collab_artist_id IN (SELECT DISTINCT artistId FROM albums);
        """)
    }
    if tableExists(db, name: "roster_suggestion_exclusions", schema: "old_srs") {
        try exec(db, """
            INSERT INTO roster_suggestion_exclusions (collab_artist_id, excluded_name_lower, created_at)
                SELECT collab_artist_id, excluded_name_lower, created_at
                FROM old_srs.roster_suggestion_exclusions
                WHERE collab_artist_id IN (SELECT DISTINCT artistId FROM albums);
        """)
    }

    let newDismissedN = countTableRows(db, "dismissed_roster_suggestions")
    let newExclusionN = countTableRows(db, "roster_suggestion_exclusions")
    logSyncFromSwift(outputPath: oldDbPath, "[migrate] dismissed_roster_suggestions: \(oldDismissedN) → \(newDismissedN) (dropped \(max(0, oldDismissedN - newDismissedN))); roster_suggestion_exclusions: \(oldExclusionN) → \(newExclusionN) (dropped \(max(0, oldExclusionN - newExclusionN)))")
}

// Drops any phantom_artists row that has zero remaining edges across all
// the relationship tables that can reference a phantom: artist_memberships
// (group_id or member_id) and manual_album_attributions (target_artist_id).
// Called at the END of the migration chain so it can see the final state
// of every related table.
func cleanupOrphanPhantoms(_ db: OpaquePointer) throws {
    try exec(db, """
        DELETE FROM phantom_artists
            WHERE id NOT IN (
                SELECT group_id FROM artist_memberships
                UNION
                SELECT member_id FROM artist_memberships
                UNION
                SELECT target_artist_id FROM manual_album_attributions
            );
    """)
}

// MARK: - Daily relationship backups
//
// Defense-in-depth against silent migration data loss (see the
// 2026-05-18 incident where the alias filter dropped every row).
// Runs after migrations succeed in each rebuild. If today's snapshot
// doesn't exist on disk yet, dump every user-curated table to a JSON
// file at <library.db dir>/relationship-backups/relationships-YYYY-MM-DD.json.
// Sweep anything older than 30 days in the same pass.
//
// JSON shape mirrors what Phase 3's `Export All Relationships` will
// produce, so each daily backup is restorable via the matching Import
// action — no separate restore path.

// Build a JSON-serializable dictionary of every relationship row.
// Tables that don't exist yet (early-schema DBs) contribute empty
// arrays so the shape is stable for the import side.
private func collectRelationshipsSnapshot(_ db: OpaquePointer, schemaVersion: Int) -> [String: Any] {
    let tables: [(name: String, columns: [String])] = [
        ("phantom_artists",              ["id", "name", "created_at"]),
        ("artist_links",                 ["artist_id", "canonical_id"]),
        ("artist_memberships",           ["group_id", "member_id", "created_at"]),
        ("artist_merge_suppressions",    ["phantom_id", "real_artist_id"]),
        ("manual_album_links",           ["album_id", "group_id", "created_at"]),
        ("manual_album_attributions",    ["album_id", "target_artist_id", "created_at"]),
        ("dismissed_roster_suggestions", ["collab_artist_id", "dismissed_at"]),
        ("roster_suggestion_exclusions", ["collab_artist_id", "excluded_name_lower", "created_at"]),
    ]
    var dump: [String: Any] = [:]
    for table in tables {
        guard tableExists(db, name: table.name) else { dump[table.name] = []; continue }
        let cols = table.columns.joined(separator: ", ")
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT \(cols) FROM \(table.name);", -1, &stmt, nil) == SQLITE_OK,
              let s = stmt else { dump[table.name] = []; continue }
        var rows: [[String: Any]] = []
        while sqlite3_step(s) == SQLITE_ROW {
            var row: [String: Any] = [:]
            for (idx, col) in table.columns.enumerated() {
                let i = Int32(idx)
                if sqlite3_column_type(s, i) == SQLITE_NULL {
                    row[col] = NSNull()
                } else if let cstr = sqlite3_column_text(s, i) {
                    row[col] = String(cString: cstr)
                } else {
                    row[col] = NSNull()
                }
            }
            rows.append(row)
        }
        sqlite3_finalize(s)
        dump[table.name] = rows
    }
    let isoFormatter = ISO8601DateFormatter()
    isoFormatter.formatOptions = [.withInternetDateTime]
    return [
        "version": 2,
        "createdAt": isoFormatter.string(from: Date()),
        "schemaVersion": schemaVersion,
        "tables": dump,
    ]
}

// Writes today's snapshot if it doesn't already exist, then sweeps files
// older than 30 days. Idempotent — safe to call once per rebuild even
// when N rebuilds fire on the same day. `dbPath` is the live library.db
// path; the backup directory hangs off the same parent.
func writeDailyRelationshipsBackup(_ db: OpaquePointer, libraryDbPath: String, schemaVersion: Int) {
    let dir = (libraryDbPath as NSString).deletingLastPathComponent
    let backupDir = (dir as NSString).appendingPathComponent("relationship-backups")
    do {
        try FileManager.default.createDirectory(atPath: backupDir, withIntermediateDirectories: true)
    } catch {
        logSyncFromSwift(outputPath: libraryDbPath, "[backup] failed to create backup dir: \(error)")
        return
    }

    let dateFormatter = DateFormatter()
    dateFormatter.dateFormat = "yyyy-MM-dd"
    dateFormatter.timeZone = TimeZone.current
    let today = dateFormatter.string(from: Date())
    let todayPath = (backupDir as NSString).appendingPathComponent("relationships-\(today).json")

    if !FileManager.default.fileExists(atPath: todayPath) {
        let snapshot = collectRelationshipsSnapshot(db, schemaVersion: schemaVersion)
        do {
            let data = try JSONSerialization.data(withJSONObject: snapshot, options: [.prettyPrinted, .sortedKeys])
            try data.write(to: URL(fileURLWithPath: todayPath))
            logSyncFromSwift(outputPath: libraryDbPath, "[backup] wrote daily relationships snapshot: \(todayPath) (\(data.count) bytes)")
        } catch {
            logSyncFromSwift(outputPath: libraryDbPath, "[backup] failed to write \(todayPath): \(error)")
        }
    }

    // Sweep files older than 30 days.
    let cutoff = Date().addingTimeInterval(-30 * 24 * 60 * 60)
    guard let entries = try? FileManager.default.contentsOfDirectory(atPath: backupDir) else { return }
    var swept = 0
    for entry in entries where entry.hasPrefix("relationships-") && entry.hasSuffix(".json") {
        let p = (backupDir as NSString).appendingPathComponent(entry)
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: p),
              let mtime = attrs[.modificationDate] as? Date else { continue }
        if mtime < cutoff {
            try? FileManager.default.removeItem(atPath: p)
            swept += 1
        }
    }
    if swept > 0 {
        logSyncFromSwift(outputPath: libraryDbPath, "[backup] swept \(swept) backup file(s) older than 30 days")
    }
}

// MARK: - Manual album attributions (Split Artist feature)
//
// User-curated "this album actually belongs to a separate artist identity"
// overrides — the escape hatch for cases where synthesize-by-name collapses
// two distinct artists into one row (e.g. two unrelated bands both named
// "Sun", or two solo artists named "John Smith"). The user splits one or
// more albums off to a fresh phantom artist that they name themselves
// ("John Smith (Jazz)").
//
// PK on album_id enforces "an album belongs to at most one manual
// attribution" — moving an album to a new target replaces the row.
// target_artist_id always references phantom_artists.id (UUID), never a
// real synthesized artistId — the feature's contract is "splits go to
// fresh phantoms only" (real-artist destinations would be a separate
// future feature).
//
// How the override actually takes effect: when a row is inserted, the
// caller ALSO updates albums.artistId = target_artist_id for that album.
// This means every existing read path ("albums by artistId", "browse
// artists", find-duplicates, search artist scoring, etc.) honors the
// split without needing to teach each one a new JOIN. On rebuild,
// FetchLibrary recomputes albums.artistId from synthesis (back to the
// source), and migrateAlbumAttributions re-applies the override.

func createManualAlbumAttributionsTable(_ db: OpaquePointer, ifNotExists: Bool) throws {
    let modifier = ifNotExists ? "IF NOT EXISTS " : ""
    try exec(db, """
        CREATE TABLE \(modifier)manual_album_attributions (
            album_id TEXT PRIMARY KEY,
            target_artist_id TEXT NOT NULL,
            created_at TEXT
        );
    """)
    try exec(db, """
        CREATE INDEX \(modifier)idx_manual_album_attributions_target
            ON manual_album_attributions(target_artist_id);
    """)
}

// Migrates user-curated manual album attributions across a library rebuild.
// Carries rows where the album_id still exists in the new albums table
// AND the target_artist_id still exists in phantom_artists (which is
// populated earlier in the migrate chain by migrateMemberships). For each
// carried row, also UPDATEs albums.artistId = target_artist_id so the
// override takes effect immediately for downstream read paths.
func migrateAlbumAttributions(_ db: OpaquePointer, from oldDbPath: String) throws {
    try createManualAlbumAttributionsTable(db, ifNotExists: false)

    guard FileManager.default.fileExists(atPath: oldDbPath) else { return }

    try exec(db, "ATTACH DATABASE '\(oldDbPath)' AS old_maa;")
    defer { try? exec(db, "DETACH DATABASE old_maa;") }

    guard tableExists(db, name: "manual_album_attributions", schema: "old_maa") else { return }

    let oldN = countTableRows(db, "old_maa.manual_album_attributions")

    // Copy rows whose album_id + target phantom both still exist.
    try exec(db, """
        INSERT INTO manual_album_attributions (album_id, target_artist_id, created_at)
            SELECT album_id, target_artist_id, created_at
            FROM old_maa.manual_album_attributions
            WHERE album_id IN (SELECT id FROM albums)
              AND target_artist_id IN (SELECT id FROM phantom_artists);
    """)

    // Re-apply the override to albums.artistId. FetchLibrary's bulkInsert
    // populated artistId from synthesis; this restores the user's choice.
    try exec(db, """
        UPDATE albums SET artistId = (
            SELECT target_artist_id FROM manual_album_attributions
                WHERE manual_album_attributions.album_id = albums.id
        )
        WHERE id IN (SELECT album_id FROM manual_album_attributions);
    """)

    let newN = countTableRows(db, "manual_album_attributions")
    logSyncFromSwift(outputPath: oldDbPath, "[migrate] manual_album_attributions: \(oldN) → \(newN) (dropped \(max(0, oldN - newN)))")
}

// Schema for the two selection tables. Used by recordSelection() (which
// must self-heal on legacy DBs created before these tables existed) and by
// migrateSelections() during a full library rebuild (where the DB is fresh
// and the tables don't exist yet).
func createSelectionTables(_ db: OpaquePointer, ifNotExists: Bool) throws {
    let modifier = ifNotExists ? "IF NOT EXISTS " : ""
    try exec(db, """
        CREATE TABLE \(modifier)selections (
            id TEXT PRIMARY KEY, type TEXT NOT NULL, count INTEGER DEFAULT 0
        );
    """)
    try exec(db, """
        CREATE TABLE \(modifier)query_selections (
            normalized_query TEXT NOT NULL,
            item_id TEXT NOT NULL,
            item_type TEXT NOT NULL,
            count INTEGER DEFAULT 0,
            last_selected TEXT,
            PRIMARY KEY (normalized_query, item_id)
        );
    """)
}

// Copies the selections / query_selections tables from a previous library.db
// (at `oldDbPath`) into the freshly-built `db`, so selection-boost history
// survives a full cache rebuild. No-op when the old DB file doesn't exist or
// doesn't have the tables (clean install). Handles the pre-last_selected
// column shape too, since older DBs may predate that field.
func migrateSelections(_ db: OpaquePointer, from oldDbPath: String) throws {
    try createSelectionTables(db, ifNotExists: false)

    guard FileManager.default.fileExists(atPath: oldDbPath) else { return }

    try exec(db, "ATTACH DATABASE '\(oldDbPath)' AS sel;")
    defer { try? exec(db, "DETACH DATABASE sel;") }

    let oldSelectionN = tableExists(db, name: "selections", schema: "sel") ? countTableRows(db, "sel.selections") : 0
    let oldQuerySelectionN = tableExists(db, name: "query_selections", schema: "sel") ? countTableRows(db, "sel.query_selections") : 0

    if tableExists(db, name: "selections", schema: "sel") {
        try exec(db, """
            INSERT INTO selections SELECT id, type, count FROM sel.selections;
        """)
    }
    if tableExists(db, name: "query_selections", schema: "sel") {
        if columnExists(db, table: "query_selections", column: "last_selected", schema: "sel") {
            try exec(db, """
                INSERT INTO query_selections SELECT normalized_query, item_id, item_type, count, last_selected
                    FROM sel.query_selections;
            """)
        } else {
            try exec(db, """
                INSERT INTO query_selections (normalized_query, item_id, item_type, count)
                    SELECT normalized_query, item_id, item_type, count FROM sel.query_selections;
            """)
        }
    }

    let newSelectionN = countTableRows(db, "selections")
    let newQuerySelectionN = countTableRows(db, "query_selections")
    logSyncFromSwift(outputPath: oldDbPath, "[migrate] selections: \(oldSelectionN) → \(newSelectionN) (dropped \(max(0, oldSelectionN - newSelectionN))); query_selections: \(oldQuerySelectionN) → \(newQuerySelectionN) (dropped \(max(0, oldQuerySelectionN - newQuerySelectionN)))")
}

@raycast func recordSelection(dbPath: String, itemId: String, itemType: String, query: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }

        try createSelectionTables(db, ifNotExists: true)
        // Idempotent migration: `try?` swallows the "duplicate column" error on
        // DBs that already have it. Cheaper than a PRAGMA table_info round trip
        // and safe because we never care which case actually happened.
        try? exec(db, "ALTER TABLE query_selections ADD COLUMN last_selected TEXT;")
        // Write to global selections table (backward compat)
        try run(db, """
            INSERT INTO selections (id, type, count) VALUES (?, ?, 1)
            ON CONFLICT(id) DO UPDATE SET count = count + 1;
        """, [.text(itemId), .text(itemType)])
        // Write to query_selections table if query is long enough
        let normalized = query.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        if normalized.count >= 2 {
            try run(db, """
                INSERT INTO query_selections (normalized_query, item_id, item_type, count, last_selected) VALUES (?, ?, ?, 1, datetime('now'))
                ON CONFLICT(normalized_query, item_id) DO UPDATE SET count = count + 1, last_selected = datetime('now');
            """, [.text(normalized), .text(itemId), .text(itemType)])
        }
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

@raycast func updateSongField(dbPath: String, songId: String, field: String, value: Int) -> String {
    let allowed: Set<String> = ["rating", "isLoved"]
    guard allowed.contains(field) else { return "error: disallowed field" }
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }

        try run(db, "UPDATE songs SET \(field) = ? WHERE id = ?", [.int(value), .text(songId)])
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

@raycast func updateAlbumField(dbPath: String, albumId: String, field: String, value: Int) -> String {
    let allowed: Set<String> = ["isLoved"]
    guard allowed.contains(field) else { return "error: disallowed field" }
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }

        try run(db, "UPDATE albums SET \(field) = ? WHERE id = ?", [.int(value), .text(albumId)])
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

@raycast func updatePlaylistTrackIds(dbPath: String, playlistId: String, trackIdsJson: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }

        try run(db, "UPDATE playlists SET trackIds = ? WHERE id = ?", [.text(trackIdsJson), .text(playlistId)])
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// MARK: - Artist alias bridge functions
//
// Return-string contract for the alias bridge:
//   "ok"           — success, no payload
//   "dissolved"    — removeArtistFromAliasGroup specifically; the removal
//                    left ≤1 member, so the group was auto-dissolved.
//                    TS uses this to pop the manage-aliases view.
//   "<groupId>"    — createAliasGroup; the returned UUID identifies the
//                    new group so TS can navigate to it immediately.
//   "error: ..."   — any failure, mirrors the existing convention.
//
// All write functions self-heal via createArtistLinksTable(ifNotExists: true)
// so calling code doesn't have to care whether the rebuild has run yet. Under
// the artist_links model (M2) bridges take a member artistId rather than a
// group id — there is no group UUID — and resolve the canonical_id internally.

@raycast func createAliasGroup(dbPath: String, displayArtistId: String, aliasArtistId: String) -> String {
    guard displayArtistId != aliasArtistId else { return "error: cannot alias an artist to itself" }
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createArtistLinksTable(db, ifNotExists: true)

        try exec(db, "BEGIN TRANSACTION;")
        // Display member's self-row (canonical_id == artist_id), then the alias
        // pointing at it. Returns the display id as the group key.
        try run(db, "INSERT OR IGNORE INTO artist_links (artist_id, canonical_id) VALUES (?, ?);", [.text(displayArtistId), .text(displayArtistId)])
        try run(db, "INSERT OR REPLACE INTO artist_links (artist_id, canonical_id) VALUES (?, ?);", [.text(aliasArtistId), .text(displayArtistId)])

        try exec(db, "COMMIT;")
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return displayArtistId
    } catch {
        return "error: \(error)"
    }
}

@raycast func addArtistToAlias(dbPath: String, anchorArtistId: String, artistId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createArtistLinksTable(db, ifNotExists: true)

        // Resolve the group's canonical from the anchor (an existing member or
        // the display). If the anchor isn't aliased yet, treat it as its own
        // canonical (so the first add bootstraps the group).
        let canon = canonicalIdFor(db, anchorArtistId) ?? anchorArtistId

        try run(db, "INSERT OR IGNORE INTO artist_links (artist_id, canonical_id) VALUES (?, ?);", [.text(canon), .text(canon)])
        try run(db, "INSERT OR REPLACE INTO artist_links (artist_id, canonical_id) VALUES (?, ?);", [.text(artistId), .text(canon)])
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

@raycast func removeArtistFromAlias(dbPath: String, artistId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createArtistLinksTable(db, ifNotExists: true)

        // Not aliased → nothing to remove.
        guard let canon = canonicalIdFor(db, artistId) else { return "ok" }
        // Refuse to remove the display member (its self-row). UI should
        // setDisplayName to another member first; this is defensive.
        if artistId == canon {
            return "error: cannot remove display name; set another member as display first"
        }

        try exec(db, "BEGIN TRANSACTION;")

        try run(db, "DELETE FROM artist_links WHERE artist_id = ?;", [.text(artistId)])

        // Auto-dissolve when fewer than 2 members remain (only the display
        // self-row is left): a group of one is just a standalone artist, so we
        // delete its lone row too (standalone artists carry NO link row).
        var remaining = 0
        var countStmt: OpaquePointer?
        sqlite3_prepare_v2(db, "SELECT COUNT(*) FROM artist_links WHERE canonical_id = ?;", -1, &countStmt, nil)
        if let s = countStmt {
            bindText(s, 1, canon)
            if sqlite3_step(s) == SQLITE_ROW { remaining = Int(sqlite3_column_int(s, 0)) }
            sqlite3_finalize(s)
        }
        if remaining < 2 {
            try run(db, "DELETE FROM artist_links WHERE canonical_id = ?;", [.text(canon)])
        }

        try exec(db, "COMMIT;")
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return remaining < 2 ? "dissolved" : "ok"
    } catch {
        return "error: \(error)"
    }
}

// Promote `artistId` to be the group's display. Repoints every sibling's
// canonical_id to the new display, making the new display the self-row.
@raycast func setDisplayName(dbPath: String, artistId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createArtistLinksTable(db, ifNotExists: true)

        guard let oldCanon = canonicalIdFor(db, artistId) else {
            return "error: artist is not a member of an alias group"
        }
        if artistId == oldCanon { return "ok" }  // already the display — no-op

        try exec(db, "BEGIN TRANSACTION;")
        // Repoint all members (including the old display's self-row and
        // artistId's own row) to the new canonical.
        try run(db, "UPDATE artist_links SET canonical_id = ? WHERE canonical_id = ?;", [.text(artistId), .text(oldCanon)])
        try exec(db, "COMMIT;")
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

@raycast func dissolveAlias(dbPath: String, artistId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createArtistLinksTable(db, ifNotExists: true)

        guard let canon = canonicalIdFor(db, artistId) else { return "ok" }
        try run(db, "DELETE FROM artist_links WHERE canonical_id = ?;", [.text(canon)])
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// Atomic set-union: re-parent secondary's members to primary's canonical.
// Primary's display is preserved (secondary's old display becomes a normal
// member). Takes member ids from each group, not group ids.
@raycast func mergeAliases(dbPath: String, primaryArtistId: String, secondaryArtistId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createArtistLinksTable(db, ifNotExists: true)

        let primaryCanon = canonicalIdFor(db, primaryArtistId) ?? primaryArtistId
        let secondaryCanon = canonicalIdFor(db, secondaryArtistId) ?? secondaryArtistId
        guard primaryCanon != secondaryCanon else { return "error: cannot merge a group with itself" }

        try exec(db, "BEGIN TRANSACTION;")
        // Ensure primary's display self-row exists.
        try run(db, "INSERT OR IGNORE INTO artist_links (artist_id, canonical_id) VALUES (?, ?);", [.text(primaryCanon), .text(primaryCanon)])
        // If secondary was standalone (no row), give it a self-row first so the
        // re-parent UPDATE below catches it.
        try run(db, "INSERT OR IGNORE INTO artist_links (artist_id, canonical_id) VALUES (?, ?);", [.text(secondaryCanon), .text(secondaryCanon)])
        try run(db, "UPDATE artist_links SET canonical_id = ? WHERE canonical_id = ?;", [.text(primaryCanon), .text(secondaryCanon)])
        try exec(db, "COMMIT;")
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// MARK: - Artist membership bridge functions
//
// Return-string contract for the membership bridge:
//   "ok"                          — success, no payload
//   "<uuid>"                      — createPhantomArtist; the new phantom's ID
//   "phantom-deleted:<id>"        — removeMembership; the named side was a
//                                    phantom and got auto-deleted because
//                                    that removal left it with zero edges
//   "phantoms-deleted:<id>,<id>"  — both sides were phantoms and both got
//                                    auto-deleted (rare; possible when a
//                                    phantom group has only one phantom
//                                    member and that edge is removed)
//   "error: ..."                  — any failure
//
// All write functions self-heal via createXxxTable(ifNotExists: true) so
// calling code doesn't have to care whether the rebuild has run yet.

@raycast func createPhantomArtist(dbPath: String, name: String) -> String {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "error: name is required" }
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createPhantomArtistsTable(db, ifNotExists: true)

        let id = UUID().uuidString

        try run(db, "INSERT INTO phantom_artists (id, name, created_at) VALUES (?, ?, datetime('now'));", [.text(id), .text(trimmed)])
        // A bare phantom has no albums/aliases yet so it isn't in the read-model
        // (only aliased/display phantoms are), making this a no-op for the table
        // today — but we rebuild to keep the invalidation rule uniform and cheap.
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return id
    } catch {
        return "error: \(error)"
    }
}

// NOTE: addMembership is intentionally NOT a canonical_artists invalidation
// point — membership edges (artist_memberships) feed Browse Artists'
// member/affiliation COUNTS, which are computed by live subqueries, not stored
// in the read-model. It touches no albums/aliases/phantoms, so no rebuild.
@raycast func addMembership(dbPath: String, groupId: String, memberId: String) -> String {
    guard groupId != memberId else { return "error: cannot add an artist as a member of itself" }
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createMembershipTables(db, ifNotExists: true)

        try run(db, "INSERT OR IGNORE INTO artist_memberships (group_id, member_id, created_at) VALUES (?, ?, datetime('now'));", [.text(groupId), .text(memberId)])
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

@raycast func removeMembership(dbPath: String, groupId: String, memberId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createMembershipTables(db, ifNotExists: true)
        try createArtistLinksTable(db, ifNotExists: true)
        try createPhantomArtistsTable(db, ifNotExists: true)

        try exec(db, "BEGIN TRANSACTION;")

        // Alias-expand both sides so the delete is symmetric with the
        // read query (which alias-expands the lhs). Without this, a row
        // stored against one alias sibling can't be removed when the
        // user is looking at it through another sibling.
        try exec(db, """
            DELETE FROM artist_memberships
            WHERE group_id IN (\(aliasExpandSubquery(groupId)))
              AND member_id IN (\(aliasExpandSubquery(memberId)));
        """)

        // For each side, if it's a phantom AND now has zero edges, delete it.
        var deletedPhantoms: [String] = []
        for candidate in [groupId, memberId] {
            if isPhantomWithZeroEdges(db, id: candidate) {
                try run(db, "DELETE FROM phantom_artists WHERE id = ?;", [.text(candidate)])
                deletedPhantoms.append(candidate)
            }
        }

        try exec(db, "COMMIT;")
        // Cascade may have deleted phantoms, changing alias-group member lists.
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)

        switch deletedPhantoms.count {
        case 0: return "ok"
        case 1: return "phantom-deleted:\(deletedPhantoms[0])"
        default: return "phantoms-deleted:\(deletedPhantoms.joined(separator: ","))"
        }
    } catch {
        return "error: \(error)"
    }
}

// Helper: is `id` a phantom AND does it have zero membership edges
// (neither group nor member side)?
private func isPhantomWithZeroEdges(_ db: OpaquePointer, id: String) -> Bool {
    var isPhantom = false
    var checkStmt: OpaquePointer?
    sqlite3_prepare_v2(db, "SELECT 1 FROM phantom_artists WHERE id = ?;", -1, &checkStmt, nil)
    if let s = checkStmt {
        bindText(s, 1, id)
        if sqlite3_step(s) == SQLITE_ROW { isPhantom = true }
        sqlite3_finalize(s)
    }
    guard isPhantom else { return false }

    var edgeCount = 0
    var countStmt: OpaquePointer?
    sqlite3_prepare_v2(db, "SELECT COUNT(*) FROM artist_memberships WHERE group_id = ? OR member_id = ?;", -1, &countStmt, nil)
    if let s = countStmt {
        bindText(s, 1, id)
        bindText(s, 2, id)
        if sqlite3_step(s) == SQLITE_ROW { edgeCount = Int(sqlite3_column_int(s, 0)) }
        sqlite3_finalize(s)
    }
    return edgeCount == 0
}

// Phantom→Real consolidation. Triggered by the user accepting the lazy
// detection prompt that fires when a phantom's name matches a real
// artistId. Names are identical by definition of the trigger, so no new
// alias row is created — but any existing alias edges that referenced the
// phantom (added via Manage Aliases before the real artist had music) get
// rewritten to the real ID so they don't dangle after the phantom is gone.
@raycast func mergePhantomIntoReal(dbPath: String, phantomId: String, realArtistId: String) -> String {
    guard phantomId != realArtistId else { return "error: phantomId and realArtistId must differ" }
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createMembershipTables(db, ifNotExists: true)
        try createArtistLinksTable(db, ifNotExists: true)
        try createPhantomArtistsTable(db, ifNotExists: true)
        try createMergeSuppressionsTable(db, ifNotExists: true)

        try exec(db, "BEGIN TRANSACTION;")

        // Rewrite group-side edges. INSERT OR IGNORE handles the case where
        // the real artist was already paired with the phantom's counterpart
        // (PRIMARY KEY collision). The alias-expanded NOT IN guard skips
        // rewrites that would land on one of real's alias siblings — those
        // edges would be meaningless (between two aliased identities) and
        // would render as phantom self-membership in the roster view.
        try exec(db, """
            INSERT OR IGNORE INTO artist_memberships (group_id, member_id, created_at)
                SELECT '\(realArtistId.sqlEscaped)', member_id, created_at
                FROM artist_memberships
                WHERE group_id = '\(phantomId.sqlEscaped)'
                  AND member_id NOT IN (\(aliasExpandSubquery(realArtistId)));
        """)
        try exec(db, "DELETE FROM artist_memberships WHERE group_id = '\(phantomId.sqlEscaped)';")

        // Rewrite member-side edges, same dedupe + alias-sibling guard.
        try exec(db, """
            INSERT OR IGNORE INTO artist_memberships (group_id, member_id, created_at)
                SELECT group_id, '\(realArtistId.sqlEscaped)', created_at
                FROM artist_memberships
                WHERE member_id = '\(phantomId.sqlEscaped)'
                  AND group_id NOT IN (\(aliasExpandSubquery(realArtistId)));
        """)
        try exec(db, "DELETE FROM artist_memberships WHERE member_id = '\(phantomId.sqlEscaped)';")

        // Rewrite artist_links edges off the phantom onto real.
        // 1. If the phantom was a group's DISPLAY (canonical), repoint every
        //    member to real and ensure real has a self-row. (Otherwise the
        //    group would lose its display and render NULL in ManageAliasesView.)
        try exec(db, "UPDATE artist_links SET canonical_id = '\(realArtistId.sqlEscaped)' WHERE canonical_id = '\(phantomId.sqlEscaped)';")
        try exec(db, """
            INSERT OR IGNORE INTO artist_links (artist_id, canonical_id)
                SELECT '\(realArtistId.sqlEscaped)', '\(realArtistId.sqlEscaped)'
                WHERE EXISTS (SELECT 1 FROM artist_links WHERE canonical_id = '\(realArtistId.sqlEscaped)');
        """)
        // 2. If the phantom was a non-display MEMBER, give real the phantom's
        //    link (unless real is already a sibling), then drop the phantom row.
        try exec(db, """
            INSERT OR IGNORE INTO artist_links (artist_id, canonical_id)
                SELECT '\(realArtistId.sqlEscaped)', canonical_id FROM artist_links
                WHERE artist_id = '\(phantomId.sqlEscaped)'
                  AND '\(realArtistId.sqlEscaped)' NOT IN (
                    SELECT artist_id FROM artist_links
                    WHERE canonical_id = (SELECT canonical_id FROM artist_links WHERE artist_id = '\(phantomId.sqlEscaped)'));
        """)
        try exec(db, "DELETE FROM artist_links WHERE artist_id = '\(phantomId.sqlEscaped)';")

        // 3. Collapse any group reduced to a single member (only its self-row):
        //    a group of one is just a standalone artist (carries NO link row).
        try exec(db, """
            DELETE FROM artist_links WHERE canonical_id IN (
                SELECT canonical_id FROM artist_links GROUP BY canonical_id HAVING COUNT(*) < 2
            );
        """)

        // Delete the phantom row.
        try run(db, "DELETE FROM phantom_artists WHERE id = ?;", [.text(phantomId)])

        // Clean any pending suppressions for this phantom.
        try run(db, "DELETE FROM artist_merge_suppressions WHERE phantom_id = ?;", [.text(phantomId)])

        try exec(db, "COMMIT;")
        // Rewrote alias edges off the phantom and deleted it.
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// NOTE: suppressPhantomMerge is intentionally NOT an invalidation point — it
// only writes artist_merge_suppressions (a "Keep Separate" UI decision), which
// the read-model doesn't reference.
@raycast func suppressPhantomMerge(dbPath: String, phantomId: String, realArtistId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createMergeSuppressionsTable(db, ifNotExists: true)

        try run(db, "INSERT OR IGNORE INTO artist_merge_suppressions (phantom_id, real_artist_id) VALUES (?, ?);", [.text(phantomId), .text(realArtistId)])
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// MARK: - Manual album link writes

// Create a new manual album link group seeded with the given first album.
// Returns the new group's UUID so the caller can pass it to subsequent
// addAlbumToManualLinkGroup calls. The group exists with a single member
// after this call; the (<2 members) rule that hides singletons from
// getMultiVersionAlbums means it stays invisible until a second album
// joins. Migration auto-dissolves any singletons on the next rebuild.
@raycast func createManualAlbumLinkGroup(dbPath: String, firstAlbumId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createManualAlbumLinksTable(db, ifNotExists: true)

        let groupId = UUID().uuidString

        // INSERT OR REPLACE: if firstAlbumId was already in another manual
        // group, this re-homes it. Combined with the singleton-dissolution
        // on the next rebuild, the prior group cleans itself up if it
        // dropped below 2 members.
        try run(db, "INSERT OR REPLACE INTO manual_album_links (album_id, group_id, created_at) VALUES (?, ?, datetime('now'));", [.text(firstAlbumId), .text(groupId)])
        return groupId
    } catch {
        return "error: \(error)"
    }
}

// Add an album to an existing manual link group. INSERT OR REPLACE so the
// album moves cleanly even if it was in a different manual group before.
@raycast func addAlbumToManualLinkGroup(dbPath: String, groupId: String, albumId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createManualAlbumLinksTable(db, ifNotExists: true)

        try run(db, "INSERT OR REPLACE INTO manual_album_links (album_id, group_id, created_at) VALUES (?, ?, datetime('now'));", [.text(albumId), .text(groupId)])
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// Remove an album from whichever manual link group it belongs to. If the
// removal leaves the group with <2 members, dissolve the remaining row
// too — a singleton "set" is meaningless and would just clutter the
// table until the next rebuild's migration sweep.
@raycast func removeAlbumFromManualLinkGroup(dbPath: String, albumId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createManualAlbumLinksTable(db, ifNotExists: true)

        try exec(db, "BEGIN TRANSACTION;")

        // Look up the album's current group before deletion.
        var lookupStmt: OpaquePointer?
        var groupId = ""
        sqlite3_prepare_v2(db, "SELECT group_id FROM manual_album_links WHERE album_id = ?;", -1, &lookupStmt, nil)
        if let s = lookupStmt {
            bindText(s, 1, albumId)
            if sqlite3_step(s) == SQLITE_ROW, let cstr = sqlite3_column_text(s, 0) {
                groupId = String(cString: cstr)
            }
            sqlite3_finalize(s)
        }

        // Delete this album's row.
        try run(db, "DELETE FROM manual_album_links WHERE album_id = ?;", [.text(albumId)])

        // If the group dropped to <2 members, dissolve the remaining row(s).
        if !groupId.isEmpty {
            var countStmt: OpaquePointer?
            var remaining = 0
            sqlite3_prepare_v2(db, "SELECT COUNT(*) FROM manual_album_links WHERE group_id = ?;", -1, &countStmt, nil)
            if let s = countStmt {
                bindText(s, 1, groupId)
                if sqlite3_step(s) == SQLITE_ROW { remaining = Int(sqlite3_column_int(s, 0)) }
                sqlite3_finalize(s)
            }
            if remaining < 2 {
                try run(db, "DELETE FROM manual_album_links WHERE group_id = ?;", [.text(groupId)])
            }
        }

        try exec(db, "COMMIT;")
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// MARK: - Suggested Roster writes

// Shared phantom resolution used by approveRosterSuggestion AND
// approveRosterSuggestionsBulk. Returns the id of an existing phantom
// with this (case-insensitive) name, creating a fresh one only when
// no match exists. `cache` is an in-call dedup so the same name
// appearing twice in one call hits the DB lookup once.
//
// Both code paths going through here means: approving suggestion #2
// fast enough to fall inside the revalidate race window (where #2's
// stale snapshot still has artistId=null for a name #1 just created
// a phantom for) still reuses the just-created phantom rather than
// minting a duplicate, because the SELECT below sees #1's row.
private func resolveOrCreatePhantomForName(_ db: OpaquePointer, name: String, cache: inout [String: String]) throws -> String? {
    let trimmed = name.trimmingCharacters(in: .whitespaces)
    guard !trimmed.isEmpty else { return nil }
    let key = trimmed.lowercased()
    if let cached = cache[key] { return cached }

    var lookupStmt: OpaquePointer?
    var existing: String? = nil
    sqlite3_prepare_v2(db, "SELECT id FROM phantom_artists WHERE LOWER(name) = ? LIMIT 1;", -1, &lookupStmt, nil)
    if let s = lookupStmt {
        bindText(s, 1, key)
        if sqlite3_step(s) == SQLITE_ROW, let cstr = sqlite3_column_text(s, 0) {
            existing = String(cString: cstr)
        }
        sqlite3_finalize(s)
    }
    if let existing {
        cache[key] = existing
        return existing
    }

    let phantomId = UUID().uuidString
    try run(db, "INSERT INTO phantom_artists (id, name, created_at) VALUES (?, ?, datetime('now'));", [.text(phantomId), .text(trimmed)])
    cache[key] = phantomId
    return phantomId
}

// Approve a suggested roster: create memberships from the collab artist
// to each listed member, and create phantoms inline for any member that
// doesn't have an existing artistId yet.
//
// `membersJson` is a JSON array of objects, each carrying either an `id`
// (existing real artistId OR existing phantom UUID) OR a `name` (phantom
// to be created or reused — see resolveOrCreatePhantomForName for the
// dedup behavior). Entries with neither are skipped silently. Whole
// thing wrapped in one transaction so a failure mid-loop doesn't leave
// a half-built roster.
@raycast func approveRosterSuggestion(dbPath: String, collabArtistId: String, membersJson: String) -> String {
    do {
        guard let data = membersJson.data(using: .utf8),
              let entries = try JSONSerialization.jsonObject(with: data) as? [[String: String]]
        else {
            return "error: invalid membersJson"
        }

        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createMembershipTables(db, ifNotExists: true)
        try createPhantomArtistsTable(db, ifNotExists: true)

        try exec(db, "BEGIN TRANSACTION;")

        var nameCache: [String: String] = [:]
        for entry in entries {
            var memberId: String
            if let id = entry["id"], !id.isEmpty {
                memberId = id
            } else if let name = entry["name"], let resolved = try resolveOrCreatePhantomForName(db, name: name, cache: &nameCache) {
                memberId = resolved
            } else {
                continue
            }

            // Guard against the CHECK constraint (group_id != member_id) in
            // case the caller accidentally passes the collab artistId as a
            // member (would happen if iTunes somehow returned the collab
            // string under its own normalized name in the split).
            guard memberId != collabArtistId else { continue }

            try run(db, "INSERT OR IGNORE INTO artist_memberships (group_id, member_id, created_at) VALUES (?, ?, datetime('now'));", [.text(collabArtistId), .text(memberId)])
        }

        try exec(db, "COMMIT;")
        // May have created phantoms (resolveOrCreatePhantomForName); rebuild to
        // keep the invalidation rule uniform across all phantom-creating bridges.
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// Bulk variant of approveRosterSuggestion. Takes a JSON array of
// `{ collabArtistId, members: [{id?, name?}, ...] }` entries and
// approves every one inside a single DB open + transaction. Used by
// the Bulk Approve action on the Manage Relationships dashboard when
// the user has hundreds-to-thousands of fully-matched suggestions —
// looping the per-row bridge would be 10s+ for 500 entries because
// of per-call DB-open + transaction + IPC overhead.
//
// Per-entry semantics match approveRosterSuggestion: skip members
// with neither id nor name, skip when memberId equals the collab's
// group_id (CHECK constraint guard), INSERT OR IGNORE on the
// membership row so re-running is idempotent.
//
// Phantom dedup is in resolveOrCreatePhantomForName — same code path
// the single-suggestion bridge uses, just with the cache spanning
// the whole batch so a name appearing in N suggestions only hits
// the DB lookup on the first occurrence.
@raycast func approveRosterSuggestionsBulk(dbPath: String, batchJson: String) -> String {
    do {
        guard let data = batchJson.data(using: .utf8),
              let batch = try JSONSerialization.jsonObject(with: data) as? [[String: Any]]
        else {
            return "error: invalid batchJson"
        }

        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createMembershipTables(db, ifNotExists: true)
        try createPhantomArtistsTable(db, ifNotExists: true)

        try exec(db, "BEGIN TRANSACTION;")

        var nameCache: [String: String] = [:]
        var approved = 0
        var skipped = 0
        for entry in batch {
            guard let collabArtistId = entry["collabArtistId"] as? String, !collabArtistId.isEmpty,
                  let members = entry["members"] as? [[String: String]] else {
                skipped += 1
                continue
            }

            for member in members {
                var memberId: String
                if let id = member["id"], !id.isEmpty {
                    memberId = id
                } else if let name = member["name"], let resolved = try resolveOrCreatePhantomForName(db, name: name, cache: &nameCache) {
                    memberId = resolved
                } else {
                    continue
                }

                guard memberId != collabArtistId else { continue }

                try run(db, "INSERT OR IGNORE INTO artist_memberships (group_id, member_id, created_at) VALUES (?, ?, datetime('now'));", [.text(collabArtistId), .text(memberId)])
            }
            approved += 1
        }

        try exec(db, "COMMIT;")
        // One rebuild for the whole batch (NOT per entry — the bulk path exists
        // to avoid per-row overhead); may have created phantoms.
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return "ok: approved \(approved), skipped \(skipped)"
    } catch {
        return "error: \(error)"
    }
}

@raycast func dismissRosterSuggestion(dbPath: String, collabArtistId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createSuggestedRosterTables(db, ifNotExists: true)

        try run(db, "INSERT OR IGNORE INTO dismissed_roster_suggestions (collab_artist_id, dismissed_at) VALUES (?, datetime('now'));", [.text(collabArtistId)])
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

@raycast func excludeRosterSuggestionMember(dbPath: String, collabArtistId: String, excludedNameLower: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createSuggestedRosterTables(db, ifNotExists: true)

        try run(db, "INSERT OR IGNORE INTO roster_suggestion_exclusions (collab_artist_id, excluded_name_lower, created_at) VALUES (?, ?, datetime('now'));", [.text(collabArtistId), .text(excludedNameLower)])
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// MARK: - Manual album attribution writes (Split Artist feature)

// Create a fresh phantom artist intended to receive manually-attributed
// albums (the "Split Artist" feature). Distinct from createPhantomArtist
// (which is for member-roster phantoms) only in intent — same underlying
// table. The caller decides whether to also wire up an initial album
// move via moveAlbumToProfile.
@raycast func createSplitProfile(dbPath: String, name: String) -> String {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "error: name is required" }
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createPhantomArtistsTable(db, ifNotExists: true)
        try createManualAlbumAttributionsTable(db, ifNotExists: true)

        let id = UUID().uuidString

        try run(db, "INSERT INTO phantom_artists (id, name, created_at) VALUES (?, ?, datetime('now'));", [.text(id), .text(trimmed)])
        // Bare split phantom isn't in the read-model until an album is moved to
        // it (moveAlbumToProfile rebuilds then); rebuild here too for uniformity.
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return id
    } catch {
        return "error: \(error)"
    }
}

// Move an album under a different artist profile. Writes the attribution
// row AND updates albums.artistId so every existing read path sees the
// new attribution immediately without needing to learn a new JOIN.
// INSERT OR REPLACE because an album can be re-attributed at any time.
@raycast func moveAlbumToProfile(dbPath: String, albumId: String, targetPhantomId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createManualAlbumAttributionsTable(db, ifNotExists: true)

        try exec(db, "BEGIN TRANSACTION;")

        try run(db, "INSERT OR REPLACE INTO manual_album_attributions (album_id, target_artist_id, created_at) VALUES (?, ?, datetime('now'));", [.text(albumId), .text(targetPhantomId)])
        try run(db, "UPDATE albums SET artistId = ? WHERE id = ?;", [.text(targetPhantomId), .text(albumId)])

        try exec(db, "COMMIT;")
        // Rewrote albums.artistId — changes which group an album rolls up to
        // and the group's album/play aggregates.
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// Revert a single album's manual attribution. Deletes the attribution row
// and restores albums.artistId to the synthesis-derived ID for that album's
// `albums.artist` (the iTunes credit string, never touched by attributions).
// No-op if the album has no attribution.
@raycast func revertAlbumAttribution(dbPath: String, albumId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createManualAlbumAttributionsTable(db, ifNotExists: true)

        // Look up the album's iTunes credit string so we can re-synthesize
        // its default artistId. If the album row is gone (rebuild dropped
        // it) we still clean up the orphan attribution row.
        var albumArtist = ""
        var lookupStmt: OpaquePointer?
        sqlite3_prepare_v2(db, "SELECT artist FROM albums WHERE id = ?;", -1, &lookupStmt, nil)
        if let s = lookupStmt {
            bindText(s, 1, albumId)
            if sqlite3_step(s) == SQLITE_ROW, let cstr = sqlite3_column_text(s, 0) {
                albumArtist = String(cString: cstr)
            }
            sqlite3_finalize(s)
        }

        try exec(db, "BEGIN TRANSACTION;")

        try run(db, "DELETE FROM manual_album_attributions WHERE album_id = ?;", [.text(albumId)])

        if !albumArtist.isEmpty {
            let defaultId = synthesizeArtistId(albumArtist)
            try run(db, "UPDATE albums SET artistId = ? WHERE id = ?;", [.text(defaultId), .text(albumId)])
        }

        try exec(db, "COMMIT;")
        // Restored albums.artistId for the reverted album.
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// Remove a split profile entirely. Reverts every album currently attributed
// to it (albums.artistId snaps back to the synthesis-derived default for
// each album's iTunes credit string), deletes the attribution rows, and
// deletes the phantom — unless the phantom is also a member-roster edge,
// in which case the phantom stays and only the attribution side is torn
// down.
@raycast func removeSplitProfile(dbPath: String, phantomId: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createManualAlbumAttributionsTable(db, ifNotExists: true)
        try createPhantomArtistsTable(db, ifNotExists: true)
        try createMembershipTables(db, ifNotExists: true)

        // Gather the (album_id, albums.artist) pairs we'll need for the
        // synthesis-on-revert step. Do this before BEGIN so we don't hold
        // a write tx open during the read.
        var pairs: [(albumId: String, artistName: String)] = []
        var listStmt: OpaquePointer?
        sqlite3_prepare_v2(db, """
            SELECT a.id, a.artist FROM albums a
                JOIN manual_album_attributions maa ON maa.album_id = a.id
                WHERE maa.target_artist_id = ?;
        """, -1, &listStmt, nil)
        if let s = listStmt {
            bindText(s, 1, phantomId)
            while sqlite3_step(s) == SQLITE_ROW {
                let aid = sqlite3_column_text(s, 0).map { String(cString: $0) } ?? ""
                let aname = sqlite3_column_text(s, 1).map { String(cString: $0) } ?? ""
                if !aid.isEmpty { pairs.append((aid, aname)) }
            }
            sqlite3_finalize(s)
        }

        try exec(db, "BEGIN TRANSACTION;")

        for pair in pairs {
            let defaultId = synthesizeArtistId(pair.artistName)
            try run(db, "UPDATE albums SET artistId = ? WHERE id = ?;", [.text(defaultId), .text(pair.albumId)])
        }

        try run(db, "DELETE FROM manual_album_attributions WHERE target_artist_id = ?;", [.text(phantomId)])

        // Delete the phantom only if it has no remaining membership edges.
        // If it does (i.e. the user wired this phantom into a member roster
        // separately), preserve it — they may still want the membership.
        var keepPhantom = false
        var checkStmt: OpaquePointer?
        sqlite3_prepare_v2(db, "SELECT 1 FROM artist_memberships WHERE group_id = ? OR member_id = ? LIMIT 1;", -1, &checkStmt, nil)
        if let s = checkStmt {
            bindText(s, 1, phantomId)
            bindText(s, 2, phantomId)
            if sqlite3_step(s) == SQLITE_ROW { keepPhantom = true }
            sqlite3_finalize(s)
        }

        if !keepPhantom {
            try run(db, "DELETE FROM phantom_artists WHERE id = ?;", [.text(phantomId)])
        }

        try exec(db, "COMMIT;")
        // Reverted albums.artistId for all attributed albums and possibly
        // deleted the phantom.
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)
        return keepPhantom ? "ok-phantom-kept" : "ok"
    } catch {
        return "error: \(error)"
    }
}

// MARK: - Relationships export / import (Phase 3)

// Reads the current schemaVersion from the metadata table. Returns 0 if
// the row is missing — used in export to stamp the snapshot so the
// import side can refuse mismatched-schema files.
private func readSchemaVersion(_ db: OpaquePointer) -> Int {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, "SELECT value FROM metadata WHERE key='schemaVersion';", -1, &stmt, nil) == SQLITE_OK,
          let s = stmt else { return 0 }
    defer { sqlite3_finalize(s) }
    if sqlite3_step(s) == SQLITE_ROW, let cstr = sqlite3_column_text(s, 0) {
        return Int(String(cString: cstr)) ?? 0
    }
    return 0
}

@raycast func exportRelationships(dbPath: String, outputPath: String) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }

        let snapshot = collectRelationshipsSnapshot(db, schemaVersion: readSchemaVersion(db))
        let data = try JSONSerialization.data(withJSONObject: snapshot, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: URL(fileURLWithPath: outputPath))
        return "ok"
    } catch {
        return "error: \(error)"
    }
}

// Mode is "merge" (preserve existing rows; imported rows win on PK
// collision via OR REPLACE / OR IGNORE per table semantics) or
// "replace" (DELETE FROM every relationship table first, then import).
//
// Returns "ok: <per-table summary>" so the UI toast can surface what
// actually happened, e.g. "ok: aliases +3, memberships +5".
@raycast func importRelationships(dbPath: String, inputPath: String, mode: String) -> String {
    guard mode == "merge" || mode == "replace" else { return "error: mode must be merge or replace" }
    do {
        let url = URL(fileURLWithPath: inputPath)
        let data = try Data(contentsOf: url)
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let tables = root["tables"] as? [String: Any] else {
            return "error: JSON missing 'tables' key"
        }
        // Only v2 snapshots (artist_links). Pre-M2 v1 backups (artist_alias_groups
        // + artist_aliases) are not importable — they age out of the daily-backup
        // sweep; the schema-bump rebuild already carried that data into artist_links.
        if let v = root["version"] as? Int, v != 2 {
            return "error: unsupported export version \(v) (only v2 is supported)"
        }

        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }

        // Make sure every relationship table exists. Self-heal on legacy
        // DBs that predate one or more of these tables.
        try createPhantomArtistsTable(db, ifNotExists: true)
        try createArtistLinksTable(db, ifNotExists: true)
        try createMembershipTables(db, ifNotExists: true)
        try createMergeSuppressionsTable(db, ifNotExists: true)
        try createManualAlbumLinksTable(db, ifNotExists: true)
        try createManualAlbumAttributionsTable(db, ifNotExists: true)
        try createSuggestedRosterTables(db, ifNotExists: true)

        try exec(db, "BEGIN TRANSACTION;")

        if mode == "replace" {
            // Order matters: clear the dependent tables before the
            // tables they reference, otherwise FK constraints (if
            // enabled) could complain. We don't actually have FKs
            // declared on most of these, but the conservative order
            // is harmless.
            try exec(db, "DELETE FROM manual_album_attributions;")
            try exec(db, "DELETE FROM manual_album_links;")
            try exec(db, "DELETE FROM artist_merge_suppressions;")
            try exec(db, "DELETE FROM artist_memberships;")
            try exec(db, "DELETE FROM artist_links;")
            try exec(db, "DELETE FROM dismissed_roster_suggestions;")
            try exec(db, "DELETE FROM roster_suggestion_exclusions;")
            try exec(db, "DELETE FROM phantom_artists;")
            // Restore albums.artistId for any rows that had been manually
            // attributed — synthesize back to the iTunes credit string's
            // default. New attribution rows below re-apply overrides.
            try exec(db, """
                UPDATE albums SET artistId = (
                    SELECT artistId FROM albums a2
                        WHERE a2.artist = albums.artist
                        AND a2.id NOT IN (SELECT album_id FROM manual_album_attributions)
                        LIMIT 1
                ) WHERE id IN (
                    SELECT album_id FROM manual_album_attributions
                );
            """)
        }

        // Helper: bulk-insert rows for a table. cols is the ordered column
        // list; conflictClause is "OR REPLACE" or "OR IGNORE" (or "" for
        // plain INSERT).
        func ingest(table: String, cols: [String], conflict: String, rows: Any?) -> Int {
            guard let array = rows as? [[String: Any]] else { return 0 }
            let placeholders = Array(repeating: "?", count: cols.count).joined(separator: ", ")
            let colsList = cols.joined(separator: ", ")
            let sql = "INSERT \(conflict) INTO \(table) (\(colsList)) VALUES (\(placeholders));"
            var inserted = 0
            for row in array {
                var stmt: OpaquePointer?
                if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let s = stmt {
                    for (i, col) in cols.enumerated() {
                        let idx = Int32(i + 1)
                        if let v = row[col] as? String {
                            bindText(s, idx, v)
                        } else {
                            sqlite3_bind_null(s, idx)
                        }
                    }
                    if sqlite3_step(s) == SQLITE_DONE {
                        inserted += Int(sqlite3_changes(db))
                    }
                    sqlite3_finalize(s)
                }
            }
            return inserted
        }

        // Order matters: import phantom_artists + alias_groups first so
        // child tables (aliases, memberships, attributions, suppressions)
        // can reference them. INSERT OR IGNORE for child tables in merge
        // mode preserves the existing local row when there's a PK
        // collision; OR REPLACE would clobber it. For replace mode we
        // already cleared the destination, so both behave identically.
        let phantomInserted = ingest(
            table: "phantom_artists", cols: ["id", "name", "created_at"],
            conflict: "OR IGNORE", rows: tables["phantom_artists"])

        let artistLinkInserted = ingest(
            table: "artist_links", cols: ["artist_id", "canonical_id"],
            conflict: "OR REPLACE", rows: tables["artist_links"])
        let memberInserted = ingest(
            table: "artist_memberships", cols: ["group_id", "member_id", "created_at"],
            conflict: "OR IGNORE", rows: tables["artist_memberships"])
        let supprInserted = ingest(
            table: "artist_merge_suppressions", cols: ["phantom_id", "real_artist_id"],
            conflict: "OR IGNORE", rows: tables["artist_merge_suppressions"])
        let linkInserted = ingest(
            table: "manual_album_links", cols: ["album_id", "group_id", "created_at"],
            conflict: "OR REPLACE", rows: tables["manual_album_links"])
        let attrInserted = ingest(
            table: "manual_album_attributions", cols: ["album_id", "target_artist_id", "created_at"],
            conflict: "OR REPLACE", rows: tables["manual_album_attributions"])
        let dismInserted = ingest(
            table: "dismissed_roster_suggestions", cols: ["collab_artist_id", "dismissed_at"],
            conflict: "OR IGNORE", rows: tables["dismissed_roster_suggestions"])
        let exclInserted = ingest(
            table: "roster_suggestion_exclusions", cols: ["collab_artist_id", "excluded_name_lower", "created_at"],
            conflict: "OR IGNORE", rows: tables["roster_suggestion_exclusions"])

        // Re-apply attribution overrides to albums.artistId. Same logic
        // as migrateAlbumAttributions but operating on the just-imported
        // rows so the override takes effect immediately.
        try exec(db, """
            UPDATE albums SET artistId = (
                SELECT target_artist_id FROM manual_album_attributions
                    WHERE manual_album_attributions.album_id = albums.id
            )
            WHERE id IN (SELECT album_id FROM manual_album_attributions);
        """)

        try exec(db, "COMMIT;")
        // Replaced/merged the curated identity tables and re-applied
        // albums.artistId overrides — the read-model is now stale and the
        // lazy-build won't fire (the table still exists), so rebuild explicitly.
        refreshCanonicalArtistsAfterEdit(db, dbPath: dbPath)

        return "ok: phantoms +\(phantomInserted), links +\(artistLinkInserted), memberships +\(memberInserted), suppressions +\(supprInserted), manual_links +\(linkInserted), attributions +\(attrInserted), dismissed +\(dismInserted), exclusions +\(exclInserted)"
    } catch {
        return "error: \(error)"
    }
}

// Returns the path of the relationship-backups directory next to the
// given library.db. Convenience for the UI so it knows where to point
// the file picker. Always returns a path even if the directory doesn't
// yet exist on disk — caller can mkdir on demand.
@raycast func getRelationshipBackupsDir(dbPath: String) -> String {
    let dir = (dbPath as NSString).deletingLastPathComponent
    return (dir as NSString).appendingPathComponent("relationship-backups")
}

private extension String {
    /// SQL-escape single quotes for inline interpolation. Use for internal
    /// identifiers only — never for user input.
    var sqlEscaped: String { replacingOccurrences(of: "'", with: "''") }
}
