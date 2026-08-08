import XCTest
import SQLite3
@testable import AppleMusicLibrary

/// Regression tests for the user-curated relationship-table migrations.
/// Inputs are pre-M2 fixtures (artist_alias_groups + artist_aliases); the
/// migration translates them into the M2 artist_links table, so assertions
/// target artist_links. Covers survival, phantom members, singleton
/// dissolution, orphaned-display fallback, and group-UUID membership rewrite.
final class MigrationTests: XCTestCase {
    var tmpDir: URL!
    var oldDbPath: String!
    var newDbPath: String!

    override func setUpWithError() throws {
        tmpDir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("mig-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        oldDbPath = tmpDir.appendingPathComponent("old.db").path
        newDbPath = tmpDir.appendingPathComponent("new.db").path
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tmpDir)
    }

    // MARK: - Helpers

    /// Open a DB, run a block on its connection, close.
    private func withDb(_ path: String, _ block: (OpaquePointer) throws -> Void) throws {
        let db = try openDatabase(path)
        defer { sqlite3_close(db) }
        try block(db)
    }

    /// Count rows in `table` of `dbPath`.
    private func count(_ dbPath: String, _ table: String) throws -> Int {
        var result = -1
        try withDb(dbPath) { db in
            var stmt: OpaquePointer?
            defer { if stmt != nil { sqlite3_finalize(stmt) } }
            guard sqlite3_prepare_v2(db, "SELECT COUNT(*) FROM \(table)", -1, &stmt, nil) == SQLITE_OK,
                  let s = stmt else { throw "prepare failed" }
            if sqlite3_step(s) == SQLITE_ROW {
                result = Int(sqlite3_column_int(s, 0))
            }
        }
        return result
    }

    /// Fetch a single string value from a SELECT that returns 0-1 rows.
    private func scalar(_ dbPath: String, _ sql: String) throws -> String? {
        var result: String? = nil
        try withDb(dbPath) { db in
            var stmt: OpaquePointer?
            defer { if stmt != nil { sqlite3_finalize(stmt) } }
            guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK,
                  let s = stmt else { throw "prepare failed" }
            if sqlite3_step(s) == SQLITE_ROW, let cStr = sqlite3_column_text(s, 0) {
                result = String(cString: cStr)
            }
        }
        return result
    }

    /// Build the "new" DB with the minimum schema migrateArtistLinks needs
    /// to read (albums) and then translate the old alias data into artist_links.
    private func buildNewDbAndMigrate(albumsSql: String) throws {
        try withDb(newDbPath) { db in
            try exec(db, "CREATE TABLE albums (id TEXT PRIMARY KEY, artist TEXT, artistId TEXT);")
            try exec(db, albumsSql)
            try migrateArtistLinks(db, from: oldDbPath)
        }
    }

    /// Like buildNewDbAndMigrate but also runs migrateMemberships afterward
    /// (which depends on artist_links existing) — for the membership rewrite.
    private func buildNewDbAndMigrateFull(albumsSql: String) throws {
        try withDb(newDbPath) { db in
            try exec(db, "CREATE TABLE albums (id TEXT PRIMARY KEY, artist TEXT, artistId TEXT);")
            try exec(db, albumsSql)
            try migrateArtistLinks(db, from: oldDbPath)
            try migrateMemberships(db, from: oldDbPath)
        }
    }

    // MARK: - Tests

    /// Case 1: alias rows for two real artists survive a rebuild as links.
    func testAliasesRealArtistsPreserved() throws {
        try withDb(oldDbPath) { db in
            try exec(db, "CREATE TABLE albums (id TEXT PRIMARY KEY, artist TEXT, artistId TEXT);")
            try exec(db, """
                INSERT INTO albums VALUES ('A1','Mos Def','42682563619649C2');
                INSERT INTO albums VALUES ('A2','Mos Def','42682563619649C2');
                INSERT INTO albums VALUES ('A3','Yasiin Bey','5CC61A5ABFBC35F2');
            """)
            try exec(db, """
                CREATE TABLE artist_alias_groups (id TEXT PRIMARY KEY, display_artist_id TEXT NOT NULL, created_at TEXT);
                INSERT INTO artist_alias_groups VALUES ('G_MOS','42682563619649C2','2026-04-01');
                CREATE TABLE artist_aliases (artist_id TEXT PRIMARY KEY, group_id TEXT NOT NULL);
                INSERT INTO artist_aliases VALUES ('42682563619649C2','G_MOS');
                INSERT INTO artist_aliases VALUES ('5CC61A5ABFBC35F2','G_MOS');
                CREATE TABLE phantom_artists (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT);
            """)
        }

        try buildNewDbAndMigrate(albumsSql: """
            INSERT INTO albums VALUES ('A1','Mos Def','42682563619649C2');
            INSERT INTO albums VALUES ('A2','Mos Def','42682563619649C2');
            INSERT INTO albums VALUES ('A3','Yasiin Bey','5CC61A5ABFBC35F2');
        """)

        XCTAssertEqual(try count(newDbPath, "artist_links"), 2)
        // Display member's row is the self-row.
        XCTAssertEqual(
            try scalar(newDbPath, "SELECT canonical_id FROM artist_links WHERE artist_id='42682563619649C2'"),
            "42682563619649C2"
        )
        // Other member points at the display.
        XCTAssertEqual(
            try scalar(newDbPath, "SELECT canonical_id FROM artist_links WHERE artist_id='5CC61A5ABFBC35F2'"),
            "42682563619649C2"
        )
    }

    /// Case 2: alias row referencing a phantom (track-only artist) survives.
    func testAliasesPhantomMemberPreserved() throws {
        try withDb(oldDbPath) { db in
            try exec(db, "CREATE TABLE albums (id TEXT PRIMARY KEY, artist TEXT, artistId TEXT);")
            try exec(db, "INSERT INTO albums VALUES ('A1','Mos Def','42682563619649C2');")
            try exec(db, """
                CREATE TABLE artist_alias_groups (id TEXT PRIMARY KEY, display_artist_id TEXT NOT NULL, created_at TEXT);
                INSERT INTO artist_alias_groups VALUES ('G_MOS','42682563619649C2','2026-04-01');
                CREATE TABLE artist_aliases (artist_id TEXT PRIMARY KEY, group_id TEXT NOT NULL);
                INSERT INTO artist_aliases VALUES ('42682563619649C2','G_MOS');
                INSERT INTO artist_aliases VALUES ('PHANTOM-YASIIN-UUID','G_MOS');
                CREATE TABLE phantom_artists (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT);
                INSERT INTO phantom_artists VALUES ('PHANTOM-YASIIN-UUID','Yasiin Bey','2026-04-01');
            """)
        }

        try buildNewDbAndMigrate(albumsSql: "INSERT INTO albums VALUES ('A1','Mos Def','42682563619649C2');")

        XCTAssertEqual(try count(newDbPath, "artist_links"), 2)
        XCTAssertEqual(
            try count(newDbPath, "artist_links WHERE artist_id='PHANTOM-YASIIN-UUID'"),
            1,
            "phantom-aliased row must survive"
        )
        XCTAssertEqual(
            try scalar(newDbPath, "SELECT canonical_id FROM artist_links WHERE artist_id='PHANTOM-YASIIN-UUID'"),
            "42682563619649C2"
        )
    }

    /// Singleton dissolution: a group whose membership drops to 1 surviving
    /// artist should leave NO link rows (a group of one is just an artist).
    func testSingletonGroupDissolved() throws {
        try withDb(oldDbPath) { db in
            try exec(db, "CREATE TABLE albums (id TEXT PRIMARY KEY, artist TEXT, artistId TEXT);")
            try exec(db, "INSERT INTO albums VALUES ('A1','Mos Def','42682563619649C2');")
            try exec(db, """
                CREATE TABLE artist_alias_groups (id TEXT PRIMARY KEY, display_artist_id TEXT NOT NULL, created_at TEXT);
                INSERT INTO artist_alias_groups VALUES ('G_MOS','42682563619649C2','2026-04-01');
                CREATE TABLE artist_aliases (artist_id TEXT PRIMARY KEY, group_id TEXT NOT NULL);
                INSERT INTO artist_aliases VALUES ('42682563619649C2','G_MOS');
                INSERT INTO artist_aliases VALUES ('5CC61A5ABFBC35F2','G_MOS');
                CREATE TABLE phantom_artists (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT);
            """)
        }

        // Only Mos Def's artist survives in albums (Yasiin Bey's id is gone),
        // so the group drops to one member and dissolves entirely.
        try buildNewDbAndMigrate(albumsSql: "INSERT INTO albums VALUES ('A1','Mos Def','42682563619649C2');")

        XCTAssertEqual(try count(newDbPath, "artist_links"), 0, "singleton group leaves no link rows")
    }

    /// Orphaned display_artist_id: if the persisted display artist no longer
    /// exists as a member, the migration falls back to MIN(artist_id) of
    /// surviving members as the canonical.
    func testOrphanedDisplayArtistFallsBack() throws {
        try withDb(oldDbPath) { db in
            try exec(db, "CREATE TABLE albums (id TEXT PRIMARY KEY, artist TEXT, artistId TEXT);")
            try exec(db, """
                INSERT INTO albums VALUES ('A1','Mos Def','42682563619649C2');
                INSERT INTO albums VALUES ('A2','Yasiin Bey','5CC61A5ABFBC35F2');
            """)
            try exec(db, """
                CREATE TABLE artist_alias_groups (id TEXT PRIMARY KEY, display_artist_id TEXT NOT NULL, created_at TEXT);
                INSERT INTO artist_alias_groups VALUES ('G_MOS','GONE-FROM-LIBRARY','2026-04-01');
                CREATE TABLE artist_aliases (artist_id TEXT PRIMARY KEY, group_id TEXT NOT NULL);
                INSERT INTO artist_aliases VALUES ('42682563619649C2','G_MOS');
                INSERT INTO artist_aliases VALUES ('5CC61A5ABFBC35F2','G_MOS');
                INSERT INTO artist_aliases VALUES ('GONE-FROM-LIBRARY','G_MOS');
                CREATE TABLE phantom_artists (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT);
            """)
        }

        try buildNewDbAndMigrate(albumsSql: """
            INSERT INTO albums VALUES ('A1','Mos Def','42682563619649C2');
            INSERT INTO albums VALUES ('A2','Yasiin Bey','5CC61A5ABFBC35F2');
        """)

        XCTAssertEqual(try count(newDbPath, "artist_links"), 2)
        // MIN(artist_id) of survivors: "42682563619649C2" < "5CC61A5ABFBC35F2".
        XCTAssertEqual(
            try scalar(newDbPath, "SELECT canonical_id FROM artist_links WHERE artist_id='5CC61A5ABFBC35F2'"),
            "42682563619649C2",
            "orphan display falls back to lex-min surviving member"
        )
        XCTAssertEqual(
            try scalar(newDbPath, "SELECT canonical_id FROM artist_links WHERE artist_id='42682563619649C2'"),
            "42682563619649C2",
            "fallback canonical is its own self-row"
        )
    }

    /// A membership edge whose endpoint stored a pre-M2 alias-GROUP UUID must
    /// be rewritten to that group's canonical id (group UUIDs no longer exist).
    func testMembershipGroupUuidRewritten() throws {
        try withDb(oldDbPath) { db in
            try exec(db, "CREATE TABLE albums (id TEXT PRIMARY KEY, artist TEXT, artistId TEXT);")
            try exec(db, """
                INSERT INTO albums VALUES ('A1','Mos Def','42682563619649C2');
                INSERT INTO albums VALUES ('A2','Yasiin Bey','5CC61A5ABFBC35F2');
                INSERT INTO albums VALUES ('A3','Slick Rick','SLICKRICKID00001');
            """)
            try exec(db, """
                CREATE TABLE artist_alias_groups (id TEXT PRIMARY KEY, display_artist_id TEXT NOT NULL, created_at TEXT);
                INSERT INTO artist_alias_groups VALUES ('G_MOS','42682563619649C2','2026-04-01');
                CREATE TABLE artist_aliases (artist_id TEXT PRIMARY KEY, group_id TEXT NOT NULL);
                INSERT INTO artist_aliases VALUES ('42682563619649C2','G_MOS');
                INSERT INTO artist_aliases VALUES ('5CC61A5ABFBC35F2','G_MOS');
                CREATE TABLE phantom_artists (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT);
                -- Membership stored against the GROUP UUID (the pre-M2 form when
                -- the edge was added from an aliased artist's page).
                CREATE TABLE artist_memberships (group_id TEXT NOT NULL, member_id TEXT NOT NULL, created_at TEXT, PRIMARY KEY (group_id, member_id));
                INSERT INTO artist_memberships VALUES ('G_MOS','SLICKRICKID00001','2026-04-01');
                CREATE TABLE artist_merge_suppressions (phantom_id TEXT NOT NULL, real_artist_id TEXT NOT NULL, PRIMARY KEY (phantom_id, real_artist_id));
            """)
        }

        try buildNewDbAndMigrateFull(albumsSql: """
            INSERT INTO albums VALUES ('A1','Mos Def','42682563619649C2');
            INSERT INTO albums VALUES ('A2','Yasiin Bey','5CC61A5ABFBC35F2');
            INSERT INTO albums VALUES ('A3','Slick Rick','SLICKRICKID00001');
        """)

        // The group-UUID endpoint is rewritten to the group's canonical id.
        XCTAssertEqual(
            try count(newDbPath, "artist_memberships WHERE group_id='42682563619649C2' AND member_id='SLICKRICKID00001'"),
            1,
            "group UUID endpoint rewritten to canonical id"
        )
        XCTAssertEqual(
            try count(newDbPath, "artist_memberships WHERE group_id='G_MOS'"),
            0,
            "no dangling group-UUID endpoint remains"
        )
    }

    /// Clean install (no old DB): migration is a no-op.
    func testCleanInstallIsNoOp() throws {
        try buildNewDbAndMigrate(albumsSql: "INSERT INTO albums VALUES ('A1','Mos Def','42682563619649C2');")
        XCTAssertEqual(try count(newDbPath, "artist_links"), 0)
    }
}
