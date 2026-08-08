import XCTest
import SQLite3
@testable import AppleMusicLibrary

/// End-to-end tests for the `--filter` query path: build a small v18 fixture
/// library.db (real schema via createSchema + hand-inserted rows), then drive
/// the public `searchLibrary` entry point and assert the compiled SQL actually
/// selects the right rows. Complements SearchFiltersTests, which covers the
/// parser and the compiled predicate strings but not their execution.
final class SearchFiltersE2ETests: XCTestCase {
    private var dbPath = ""

    override func setUpWithError() throws {
        dbPath = "\(NSTemporaryDirectory())filters-e2e-\(UUID().uuidString).db"
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        try createSchema(db)

        // (title, rating0-100, duration s, plays, loved, dateAdded, releaseDate)
        let songs: [(String, Int, Int, Int, Int, String, String)] = [
            ("Alpha", 100, 300, 50, 1, "2024-06-01T00:00:00Z", "2019-01-01T00:00:00Z"),
            ("Beta",   40, 120,  2, 0, "2020-01-01T00:00:00Z", "2022-01-01T00:00:00Z"),
            ("Gamma",   0, 600,  0, 0, "2026-07-01T00:00:00Z", "2025-06-01T00:00:00Z"),
        ]
        for (i, s) in songs.enumerated() {
            try exec(db, """
                INSERT INTO songs (id, title, artist, album, albumId, duration, rating, isLoved,
                    playCount, dateAdded, releaseDate)
                VALUES ('s\(i)', '\(s.0)', 'Artist', 'Alb', 'alb\(i)', \(s.2), \(s.1), \(s.4),
                    \(s.3), '\(s.5)', '\(s.6)');
            """)
        }

        // (title, loved, dateAdded, releaseDate)
        let albums: [(String, Int, String, String)] = [
            ("AlphaAlbum", 1, "2024-06-01T00:00:00Z", "2019-01-01T00:00:00Z"),
            ("BetaAlbum",  0, "2020-01-01T00:00:00Z", "2022-01-01T00:00:00Z"),
        ]
        for (i, a) in albums.enumerated() {
            try exec(db, """
                INSERT INTO albums (id, title, artist, artistId, isLoved, dateAdded, releaseDate)
                VALUES ('a\(i)', '\(a.0)', 'Artist', 'art\(i)', \(a.1), '\(a.2)', '\(a.3)');
            """)
        }

        try exec(db, "INSERT INTO playlists (id, title, trackIds, kind) VALUES ('p0', 'MySmart', '[]', 'smart');")
        try exec(db, "INSERT INTO playlists (id, title, trackIds, kind) VALUES ('p1', 'MyManual', '[]', 'regular');")

        // External-content FTS tables need an explicit rebuild to index the rows
        // (the scored path MATCHes them; the browse path doesn't touch them).
        try exec(db, "INSERT INTO songs_fts(songs_fts) VALUES('rebuild');")
        try exec(db, "INSERT INTO albums_fts(albums_fts) VALUES('rebuild');")
        try exec(db, "INSERT INTO playlists_fts(playlists_fts) VALUES('rebuild');")
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(atPath: dbPath)
    }

    // Run a full-library search and return the (type, title) pairs.
    private func search(_ query: String) -> [(type: String, title: String)] {
        let json = searchLibrary(dbPath: dbPath, query: query, limit: 200, offset: 0, useSelectionBoost: false, seed: 1, includeExtended: false)
        guard let data = json.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let results = obj["results"] as? [[String: Any]] else {
            return []
        }
        return results.map { ($0["type"] as? String ?? "", $0["title"] as? String ?? "") }
    }

    private func titles(_ query: String) -> Set<String> {
        Set(search(query).map { $0.title })
    }

    // MARK: - Browse path (filters only, no search text)

    func testFavBrowseReturnsLovedSongsAndAlbums() {
        let r = search("--fav")
        XCTAssertEqual(titles("--fav"), ["Alpha", "AlphaAlbum"])
        // Both loved rows share a dateAdded; ensure only song+album lanes appear.
        XCTAssertEqual(Set(r.map { $0.type }), ["song", "album"])
    }

    func testRatingBrowse() {
        XCTAssertEqual(titles("--5"), ["Alpha"])       // exact 5★ (rating = 100)
        XCTAssertEqual(titles("--4+"), ["Alpha"])      // rating >= 80
        XCTAssertEqual(titles("--2-5"), ["Alpha", "Beta"]) // 2★..5★ → 40 and 100
    }

    func testPlaysAndLengthBrowse() {
        XCTAssertEqual(titles("--plays:10+"), ["Alpha"])
        XCTAssertEqual(titles("--len:5m+"), ["Alpha", "Gamma"])  // >= 300s: 300 and 600
    }

    func testPlaylistKindBrowse() {
        XCTAssertEqual(titles("--smart"), ["MySmart"])
        XCTAssertEqual(titles("--manual"), ["MyManual"])
    }

    func testReleasedRangeBrowse() {
        // [2019, 2021) → the 2019 song + 2019 album; excludes 2022 and 2025.
        XCTAssertEqual(titles("--released:2019-2020"), ["Alpha", "AlphaAlbum"])
    }

    func testEntityOnlyBrowsesWholeLane() {
        XCTAssertEqual(titles("--albums"), ["AlphaAlbum", "BetaAlbum"])
    }

    func testBrowseNewestAddedFirst() {
        // songs only, ordered by dateAdded DESC: Gamma(2026) > Alpha(2024) > Beta(2020).
        let ordered = search("--songs").map { $0.title }
        XCTAssertEqual(ordered, ["Gamma", "Alpha", "Beta"])
    }

    func testUnsatisfiableCombinationReturnsNothing() {
        XCTAssertTrue(titles("--artists --fav").isEmpty)
    }

    // MARK: - Scored path (search text + filter as an AND gate)

    func testTextPlusFilterAndsTogether() {
        // "a" prefix-matches Alpha; --fav keeps only the loved one. Beta/Gamma
        // aren't loved; the album AlphaAlbum matches too (loved + "a" prefix).
        let r = titles("alpha --fav")
        XCTAssertTrue(r.contains("Alpha"))
        XCTAssertFalse(r.contains("Beta"))
        XCTAssertFalse(r.contains("Gamma"))
    }

    func testTextPlusRatingExcludesLowRated() {
        // Both Alpha and Beta could match a broad text query, but --4+ drops Beta.
        let r = titles("a --4+")
        XCTAssertTrue(r.contains("Alpha"))
        XCTAssertFalse(r.contains("Beta"))
    }

    // MARK: - Browse pagination (regression for the whole-library OOM)

    func testLargeBrowseIsWindowedNotUnbounded() throws {
        // A bare `--songs` over a large library must NOT return every row (that
        // OOMed the extension at 38k songs) — it returns only the requested
        // [offset, offset+limit) window, newest-added first, and reports hasMore.
        let path = "\(NSTemporaryDirectory())filters-page-\(UUID().uuidString).db"
        defer { try? FileManager.default.removeItem(atPath: path) }
        let db = try openDatabase(path)
        try createSchema(db)
        try exec(db, "BEGIN;")
        for i in 0..<1200 {
            // dateAdded strictly increasing so newest-first order is verifiable.
            let day = String(format: "%04d", i + 1)  // 0001..1200 → lexical == numeric
            try exec(db, """
                INSERT INTO songs (id, title, artist, album, albumId, duration, rating, dateAdded)
                VALUES ('s\(i)', 'Song \(i)', 'Artist', 'Alb', 'alb', 200, 0, '2020-01-01T00:00:\(day)Z');
            """)
        }
        try exec(db, "COMMIT;")
        try exec(db, "INSERT INTO songs_fts(songs_fts) VALUES('rebuild');")
        sqlite3_close(db)

        func page(limit: Int, offset: Int) throws -> (titles: [String], hasMore: Bool, total: Int) {
            let json = searchLibrary(dbPath: path, query: "--songs", limit: limit, offset: offset, useSelectionBoost: false, seed: 1, includeExtended: false)
            let obj = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(json.data(using: .utf8))) as? [String: Any])
            let results = try XCTUnwrap(obj["results"] as? [[String: Any]])
            return (results.map { $0["title"] as? String ?? "" }, obj["hasMore"] as? Bool ?? false, obj["totalCount"] as? Int ?? -1)
        }

        // Page 0: newest 50, top row is the highest-numbered (latest dateAdded).
        // totalCount is the FULL match count (all 1200), not the window size.
        let p0 = try page(limit: 50, offset: 0)
        XCTAssertEqual(p0.titles.count, 50, "browse returns only the window, not all 1200")
        XCTAssertEqual(p0.titles.first, "Song 1199")
        XCTAssertTrue(p0.hasMore)
        XCTAssertEqual(p0.total, 1200, "totalCount must be the full match count for the range display")

        // Page 1: the next window continues where page 0 left off, no overlap.
        let p1 = try page(limit: 50, offset: 50)
        XCTAssertEqual(p1.titles.count, 50)
        XCTAssertEqual(p1.titles.first, "Song 1149")
        XCTAssertTrue(p1.hasMore)

        // Last page: the final rows, hasMore false.
        let pLast = try page(limit: 50, offset: 1150)
        XCTAssertEqual(pLast.titles.count, 50)
        XCTAssertEqual(pLast.titles.last, "Song 0")
        XCTAssertFalse(pLast.hasMore)
    }

    // MARK: - Sort (browse ORDER BY)

    private func ordered(_ query: String) -> [String] { search(query).map { $0.title } }

    func testSortDefaultsAreDescending() {
        // plays desc, rating desc — Alpha(most) → Gamma(least).
        XCTAssertEqual(ordered("--songs --sort:plays"), ["Alpha", "Beta", "Gamma"])
        XCTAssertEqual(ordered("--songs --sort:rating"), ["Alpha", "Beta", "Gamma"])
    }

    func testSortAscendingSuffix() {
        XCTAssertEqual(ordered("--songs --sort:plays+"), ["Gamma", "Beta", "Alpha"])
    }

    func testSortByDates() {
        // added desc = newest: Gamma(2026) → Beta(2020).
        XCTAssertEqual(ordered("--songs --sort:added"), ["Gamma", "Alpha", "Beta"])
        // added asc = oldest first.
        XCTAssertEqual(ordered("--songs --sort:added+"), ["Beta", "Alpha", "Gamma"])
        // released desc = newest release: Gamma(2025) → Alpha(2019).
        XCTAssertEqual(ordered("--songs --sort:released"), ["Gamma", "Beta", "Alpha"])
    }

    func testSortByTitle() {
        // Names default ascending (A→Z); `-` flips to Z→A.
        XCTAssertEqual(ordered("--songs --sort:title"), ["Alpha", "Beta", "Gamma"])
        XCTAssertEqual(ordered("--songs --sort:title-"), ["Gamma", "Beta", "Alpha"])
    }

    func testArtistAlbumTrackOrder() throws {
        // The canonical library order: artist → album → track, all natural ascending.
        let path = "\(NSTemporaryDirectory())sort-aat-\(UUID().uuidString).db"
        defer { try? FileManager.default.removeItem(atPath: path) }
        let db = try openDatabase(path)
        try createSchema(db)
        // (title, artist, album, track)
        let rows: [(String, String, String, Int)] = [
            ("BeatlesOne", "Beatles", "Help", 1),
            ("AbbaTwoTrk2", "ABBA", "Voulez", 2),
            ("AbbaTwoTrk1", "ABBA", "Voulez", 1),
            ("AbbaOne", "ABBA", "Arrival", 5),
        ]
        for (i, r) in rows.enumerated() {
            try exec(db, """
                INSERT INTO songs (id, title, artist, album, albumId, trackNumber, dateAdded)
                VALUES ('s\(i)', '\(r.0)', '\(r.1)', '\(r.2)', 'alb', \(r.3), '2020-01-01T00:00:00Z');
            """)
        }
        try exec(db, "INSERT INTO songs_fts(songs_fts) VALUES('rebuild');")
        sqlite3_close(db)

        let json = searchLibrary(dbPath: path, query: "--songs --sort:artist --sort:album --sort:track",
                                 limit: 200, offset: 0, useSelectionBoost: false, seed: 1, includeExtended: false)
        let obj = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(json.data(using: .utf8))) as? [String: Any])
        let titles = try XCTUnwrap(obj["results"] as? [[String: Any]]).map { $0["title"] as? String ?? "" }
        // ABBA/Arrival, ABBA/Voulez(t1), ABBA/Voulez(t2), Beatles/Help.
        XCTAssertEqual(titles, ["AbbaOne", "AbbaTwoTrk1", "AbbaTwoTrk2", "BeatlesOne"])
    }

    func testDefaultBrowseOrderUnchangedWithoutSort() {
        // No --sort: → still newest-added first, as before.
        XCTAssertEqual(ordered("--songs"), ["Gamma", "Alpha", "Beta"])
    }

    func testMultiLaneSortMerges() {
        // --fav = loved songs + albums (Alpha song plays 50, AlphaAlbum plays 0);
        // sorted by plays desc the song leads. Exercises the cross-lane merge.
        XCTAssertEqual(ordered("--fav --sort:plays"), ["Alpha", "AlphaAlbum"])
        // Albums by release date, newest first.
        XCTAssertEqual(ordered("--albums --sort:released"), ["BetaAlbum", "AlphaAlbum"])
    }

    func testBrowseSongIdsExportsAllMatchingInSortOrder() {
        // browseSongIds backs "Export Song Results": every matching song id in sort
        // order, unbounded, songs-only. Fixture ids: s0=Alpha(50 plays), s1=Beta(2),
        // s2=Gamma(0).
        func ids(_ q: String) -> [String] {
            let json = browseSongIds(dbPath: dbPath, query: q, seed: 1, includeExtended: false)
            return (try? JSONDecoder().decode([String].self, from: Data(json.utf8))) ?? []
        }
        XCTAssertEqual(ids("--songs --sort:plays"), ["s0", "s1", "s2"])  // 50, 2, 0
        XCTAssertEqual(ids("--songs --sort:plays+"), ["s2", "s1", "s0"]) // ascending
        XCTAssertEqual(ids("--4+"), ["s0"])                               // song-only filter, no --songs needed
        XCTAssertEqual(ids("--albums"), [])                               // song lane excluded → nothing to export
        XCTAssertEqual(ids(""), [])                                       // no filters → not a browse
    }

    func testSortReordersTextQueryResults() {
        // A --sort: on a TEXT query orders the relevant set (scored path), not just
        // the browse path. "Artist" matches all three songs by artist; --songs keeps
        // the song lane. The ascending / title cases differ from the relevance
        // default (which surfaces the most-played Alpha first), so they prove the
        // re-sort actually ran rather than coinciding with the ranked order.
        XCTAssertEqual(ordered("Artist --songs --sort:plays+"), ["Gamma", "Beta", "Alpha"]) // 0,2,50
        XCTAssertEqual(ordered("Artist --songs --sort:title-"), ["Gamma", "Beta", "Alpha"]) // Z→A
        XCTAssertEqual(ordered("Artist --songs --sort:plays"), ["Alpha", "Beta", "Gamma"])  // 50,2,0
    }

    // MARK: - Shuffle (--sort:random / --sort:shuffle)

    // The shuffle order is a seeded permutation baked into the SQL ORDER BY, so it
    // must be (a) a true permutation of the matched set, (b) stable for a given seed
    // across paginated windows, and (c) sensitive to the seed. Build a large enough
    // fixture that a random permutation coinciding with insertion order is vanishing.
    func testShuffleSeededPermutationStableAndPaged() throws {
        let path = "\(NSTemporaryDirectory())filters-shuffle-\(UUID().uuidString).db"
        defer { try? FileManager.default.removeItem(atPath: path) }
        let db = try openDatabase(path)
        try createSchema(db)
        try exec(db, "BEGIN;")
        let count = 200
        for i in 0..<count {
            let day = String(format: "%04d", i + 1)
            try exec(db, """
                INSERT INTO songs (id, title, artist, album, albumId, duration, rating, dateAdded)
                VALUES ('s\(i)', 'Song \(i)', 'Artist', 'Alb', 'alb', 200, 0, '2020-01-01T00:00:\(day)Z');
            """)
        }
        try exec(db, "COMMIT;")
        try exec(db, "INSERT INTO songs_fts(songs_fts) VALUES('rebuild');")
        sqlite3_close(db)

        func run(_ query: String, seed: Int, limit: Int = count, offset: Int = 0) throws -> [String] {
            let json = searchLibrary(dbPath: path, query: query, limit: limit, offset: offset,
                                     useSelectionBoost: false, seed: seed, includeExtended: false)
            let obj = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(json.data(using: .utf8))) as? [String: Any])
            return try XCTUnwrap(obj["results"] as? [[String: Any]]).map { $0["title"] as? String ?? "" }
        }

        // Seeds are the large random integers the client generates at mount time.
        // (A tiny seed like 7 wouldn't scramble: rowid*7 never wraps the modulus, so
        // the multiplicative permutation would collapse to insertion order.)
        let seedA = 1_103_515_245
        let seedB = 214_013_631
        let all = Set((0..<count).map { "Song \($0)" })

        // (a) Permutation: every row present exactly once, none dropped or duplicated.
        let sA = try run("--songs --sort:shuffle", seed: seedA)
        XCTAssertEqual(sA.count, count)
        XCTAssertEqual(Set(sA), all, "shuffle must return the whole set, no drops/dupes")

        // (b) Stable for a given seed: a second run with the same seed matches order.
        XCTAssertEqual(try run("--songs --sort:random", seed: seedA), sA, "same seed → same order")

        // (c) Seed-sensitive: a different seed reorders (and differs from insertion order).
        let sB = try run("--songs --sort:shuffle", seed: seedB)
        XCTAssertNotEqual(sB, sA, "different seeds should produce different orders")
        let defaultOrder = try run("--songs", seed: seedA)  // seed ignored without --sort:random
        XCTAssertNotEqual(sA, defaultOrder, "shuffle should not coincide with newest-first order")

        // (d) Pagination consistency: windows are stable slices of the one seeded order.
        let page0 = try run("--songs --sort:shuffle", seed: seedA, limit: 50, offset: 0)
        let page1 = try run("--songs --sort:shuffle", seed: seedA, limit: 50, offset: 50)
        XCTAssertEqual(Array(sA.prefix(50)), page0, "page 0 is the head of the full shuffled order")
        XCTAssertEqual(Array(sA[50..<100]), page1, "page 1 continues the same order, no overlap")
    }
}
