import Foundation
import SQLite3

// Run the full migration chain against a freshly-built tmp DB. Each step
// copies a category of user-curated data from the previous library.db
// (at `oldDbPath`), with explicit per-table filters that decide what
// survives across rebuilds (see migrateArtistLinks etc. in
// DatabaseOperations.swift for the survival rules per table).
//
// Order matters:
//   migrateAlbumAttributions runs LATE because it depends on
//   - phantom_artists being populated (migrateMemberships does that), and
//   - albums.artistId being populated (bulkInsert does that, before this
//     orchestrator is called)
//   …since it overrides albums.artistId for split-attributed albums.
//
//   cleanupOrphanPhantoms runs LAST so it can see the final state of every
//   table that references phantom IDs after every migration has landed.
//
// `timer` is marked after each step so phase-timings JSON shows the per-
// migration wall-clock breakdown in Profile Rebuild.

func runMigrations(db: OpaquePointer, oldDbPath: String, timer: PhaseTimer) throws {
    try migrateSelections(db, from: oldDbPath)
    timer.mark("migrateSelections")

    try migrateArtistLinks(db, from: oldDbPath)
    timer.mark("migrateArtistLinks")

    try migrateMemberships(db, from: oldDbPath)
    timer.mark("migrateMemberships")

    try migrateManualAlbumLinks(db, from: oldDbPath)
    timer.mark("migrateManualAlbumLinks")

    try migrateSuggestedRosterTables(db, from: oldDbPath)
    timer.mark("migrateSuggestedRosterTables")

    // Must run AFTER migrateMemberships (which populates phantom_artists,
    // referenced as the FK-like target of every manual_album_attributions
    // row) and AFTER bulkInsert (which populates albums with synthesis-
    // derived artistIds that this migration overrides).
    try migrateAlbumAttributions(db, from: oldDbPath)
    timer.mark("migrateAlbumAttributions")

    // Final pass: drop phantoms that lost their last edge during migration.
    // Must run AFTER both migrateMemberships and migrateAlbumAttributions
    // so it can see the final state of every table that references phantom IDs.
    try cleanupOrphanPhantoms(db)
    timer.mark("cleanupOrphanPhantoms")

    // Build the derived search read-model AFTER every curated table is finalized
    // (cleanupOrphanPhantoms is the last pass that mutates phantom edges, and
    // migrateAlbumAttributions has already re-applied albums.artistId overrides).
    // A freshly-rebuilt library.db then ships with a populated canonical_artists
    // so the search subprocess never has to lazy-build on first query. NOT part
    // of the backup snapshot below — it's a pure cache, rebuildable from source.
    try rebuildCanonicalArtists(db)
    timer.mark("rebuildCanonicalArtists")

    // Materialize alias credit names (songs.creditNames / albums.memberNames)
    // from the just-rebuilt canonical_artists, then build the songs/albums FTS
    // indexes — deferred to here (not bulkInsert) because the FTS content must
    // include the materialized names, which need canonical_artists final.
    try materializeCreditNames(db)
    timer.mark("materializeCreditNames")
    try rebuildSearchIndexes(db)
    timer.mark("ftsRebuild")

    // Once per day, snapshot the relationship tables to JSON next to the
    // library.db. Defense-in-depth against silent migration data loss —
    // the file is restorable via the Import action. No-op when today's
    // snapshot already exists (most rebuilds).
    writeDailyRelationshipsBackup(db, libraryDbPath: oldDbPath, schemaVersion: SCHEMA_VERSION)
    timer.mark("dailyBackup")
}
