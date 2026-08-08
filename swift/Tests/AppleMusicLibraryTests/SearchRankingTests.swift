import XCTest
import SQLite3
@testable import AppleMusicLibrary

/// Golden-snapshot regression tests for the search engine's ranking.
///
/// Builds a tiny fixture library DB (≈10 songs across 4 albums/4 artists)
/// covering ranking dimensions we don't want to silently regress:
/// exact match, prefix match, multi-word coverage, typo tolerance, and
/// play-count-driven tiebreaks.
///
/// The exact ranking constants live in `SearchScoring.swift`. These tests
/// don't assert specific scores — they assert *which result is on top* and
/// rough ordering, so the suite tolerates small ranking-constant tweaks
/// while still catching breakage like "exact match no longer wins."
final class SearchRankingTests: XCTestCase {
    var tmpDir: URL!
    var dbPath: String!

    override func setUpWithError() throws {
        tmpDir = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("search-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        dbPath = tmpDir.appendingPathComponent("library.db").path
        try buildFixtureLibrary(at: dbPath)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tmpDir)
    }

    // MARK: - Fixture

    private func buildFixtureLibrary(at path: String) throws {
        let db = try openDatabase(path)
        defer { sqlite3_close(db) }
        try createSchema(db)
        // User-curated tables are normally created at migration time, not in
        // createSchema. The artist-only search LEFT JOINs them, so they must
        // exist (even if empty) for queries to succeed.
        try createArtistLinksTable(db, ifNotExists: true)
        try createPhantomArtistsTable(db, ifNotExists: true)

        let songs: [SongData] = [
            song("S1", "Started From The Bottom", "Drake", "Nothing Was the Same", "AL_NWTS", playCount: 50),
            song("S2", "Hold On, We're Going Home", "Drake", "Nothing Was the Same", "AL_NWTS", playCount: 30),
            song("S3", "Worst Behavior", "Drake", "Nothing Was the Same", "AL_NWTS", playCount: 10),
            song("S4", "Sir Duke", "Stevie Wonder", "Songs in the Key of Life", "AL_SITKOL", playCount: 25),
            song("S5", "I Wish", "Stevie Wonder", "Songs in the Key of Life", "AL_SITKOL", playCount: 40),
            song("S6", "Karma Police", "Radiohead", "OK Computer", "AL_OKC", playCount: 100),
            song("S7", "Paranoid Android", "Radiohead", "OK Computer", "AL_OKC", playCount: 90),
            song("S8", "Rolling in the Deep", "Adele", "21", "AL_21", playCount: 80, isLoved: true),
            song("S9", "Someone Like You", "Adele", "21", "AL_21", playCount: 70),
            // Tiebreak fixture: same title appearing on two different albums
            // with vastly different play counts. Used by the play-count test.
            song("S10", "Reflection", "Drake", "Nothing Was the Same", "AL_NWTS", playCount: 5),
        ]

        let albums: [AlbumData] = [
            album("AL_NWTS", "Nothing Was the Same", "Drake", "AR_DRAKE", totalPlayCount: 100),
            album("AL_SITKOL", "Songs in the Key of Life", "Stevie Wonder", "AR_STEVIE", totalPlayCount: 65),
            album("AL_OKC", "OK Computer", "Radiohead", "AR_RADIOHEAD", totalPlayCount: 200, isLoved: true),
            album("AL_21", "21", "Adele", "AR_ADELE", totalPlayCount: 150),
        ]

        let playlists: [PlaylistData] = [
            playlist("PL_FAV", "Favorites", trackIds: ["S6", "S8", "S1"]),
        ]

        try bulkInsert(
            db,
            songs: songs,
            albums: albums,
            playlists: playlists,
            libraryDbPath: path,
            timer: PhaseTimer()
        )
        // The songs/albums FTS rebuild lives in runMigrations now (after
        // credit-name materialization, v20); fixtures index explicitly.
        try rebuildSearchIndexes(db)
        _ = try writeMetadata(db, songCount: songs.count, playlistFingerprintBlob: nil)
    }

    private func song(
        _ id: String, _ title: String, _ artist: String, _ album: String, _ albumId: String,
        playCount: Int = 0, isLoved: Bool = false, rating: Int = 0
    ) -> SongData {
        return SongData(
            id: id, title: title, artist: artist, album: album, albumId: albumId,
            trackNumber: nil, discNumber: nil, duration: 200,
            rating: rating, isLoved: isLoved,
            playCount: playCount,
            lastPlayedDate: nil, dateAdded: "2025-01-01T00:00:00Z", modifiedDate: nil,
            releaseDate: nil, inLibrary: true
        )
    }

    private func album(
        _ id: String, _ title: String, _ artist: String, _ artistId: String,
        totalPlayCount: Int = 0, isLoved: Bool = false
    ) -> AlbumData {
        return AlbumData(
            id: id, title: title, artist: artist, artistId: artistId,
            trackCount: 10, reportedTrackCount: 10,
            isLoved: isLoved, totalPlayCount: totalPlayCount,
            lastPlayedDate: nil, dateAdded: "2025-01-01T00:00:00Z",
            releaseDate: nil
        )
    }

    private func playlist(_ id: String, _ title: String, trackIds: [String]) -> PlaylistData {
        return PlaylistData(
            id: id, title: title, trackIds: trackIds,
            parentId: nil, kind: "user"
        )
    }

    // MARK: - Search helpers

    private struct SimpleResult: Decodable {
        let type: String
        let id: String
        let title: String
        let artist: String
        let score: Double
    }

    private struct SimpleResponse: Decodable {
        let results: [SimpleResult]
    }

    private func search(_ query: String, limit: Int = 20) throws -> [SimpleResult] {
        let json = searchLibrary(dbPath: dbPath, query: query, limit: limit, offset: 0, useSelectionBoost: false, seed: 1, includeExtended: false)
        let data = Data(json.utf8)
        let response = try JSONDecoder().decode(SimpleResponse.self, from: data)
        return response.results
    }

    // MARK: - Tests

    func testExactSongTitleMatchWins() throws {
        let results = try search("Rolling in the Deep")
        XCTAssertFalse(results.isEmpty, "should return results for an exact song title")
        XCTAssertEqual(results.first?.title, "Rolling in the Deep")
        XCTAssertEqual(results.first?.type, "song")
    }

    func testArtistPrefixSurfacesTheArtist() throws {
        let results = try search("rad")
        XCTAssertFalse(results.isEmpty)
        // The artist Radiohead, the album OK Computer (by Radiohead), or
        // songs by Radiohead should dominate the top — at least one of the
        // first 3 results should reference Radiohead.
        let topThree = results.prefix(3).map { "\($0.title) \($0.artist)".lowercased() }
        XCTAssertTrue(
            topThree.contains(where: { $0.contains("radiohead") }),
            "expected Radiohead in top 3 for 'rad' prefix, got: \(topThree)"
        )
    }

    func testTypoTolerantArtistSearch() throws {
        // Common typo: missing letter. The bigram fuzzy tier should catch this.
        let results = try search("radiohad")
        XCTAssertFalse(results.isEmpty, "fuzzy fallback should still find Radiohead")
        let topThree = results.prefix(3).map { "\($0.title) \($0.artist)".lowercased() }
        XCTAssertTrue(
            topThree.contains(where: { $0.contains("radiohead") }),
            "expected Radiohead in top 3 for 'radiohad' typo, got: \(topThree)"
        )
    }

    func testMultiWordQueryFindsSong() throws {
        let results = try search("started bottom")
        XCTAssertFalse(results.isEmpty)
        XCTAssertEqual(results.first?.title, "Started From The Bottom")
        XCTAssertEqual(results.first?.artist, "Drake")
    }

    func testArtistOnlySearchReturnsOnlyArtists() throws {
        let json = searchLibraryArtistsOnly(dbPath: dbPath, query: "drake", limit: 20, useSelectionBoost: false)
        let response = try JSONDecoder().decode(SimpleResponse.self, from: Data(json.utf8))
        XCTAssertFalse(response.results.isEmpty)
        XCTAssertEqual(response.results.first?.type, "artist")
        XCTAssertEqual(response.results.first?.artist, "Drake")
        XCTAssertTrue(
            response.results.allSatisfy { $0.type == "artist" },
            "artist-only search should only return artists, got types: \(response.results.map { $0.type })"
        )
    }

    func testEmptyQueryReturnsEmpty() throws {
        let results = try search("")
        XCTAssertTrue(results.isEmpty, "empty query should return no results")
    }

    func testFavoritedSongStillFindable() throws {
        // Adele's "Rolling in the Deep" is marked isLoved. Ensure favorited
        // tracks still rank — the favorite-boost should not suppress them.
        let results = try search("rolling")
        XCTAssertFalse(results.isEmpty)
        XCTAssertEqual(results.first?.title, "Rolling in the Deep")
    }

    func testPlaylistsAreSearchable() throws {
        let results = try search("Favorites")
        XCTAssertFalse(results.isEmpty)
        XCTAssertTrue(
            results.prefix(3).contains(where: { $0.type == "playlist" && $0.title == "Favorites" }),
            "Favorites playlist should appear in top 3"
        )
    }
}
