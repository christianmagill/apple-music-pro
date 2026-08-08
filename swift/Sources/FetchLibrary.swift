import CryptoKit
import Foundation
import ObjectiveC
import RaycastSwiftMacros
import SQLite3

// Internal Raycast-managed playlists that should NOT appear in our cached
// playlists table — "Raycast Queue" is queue scratch space; surfacing it in
// View Playlists / search would just confuse users.
let INTERNAL_PLAYLIST_NAMES: Set<String> = [
    "Raycast Queue",
]

/// Transient worker staging playlists (shadow swaps, export builds) —
/// excluded from ingestion so a rebuild racing a job can't cache
/// plumbing rows (the §11.6 exclusion; the gate/blob side lives in
/// assets/gate-reads.jxa.js — keep the two lists in sync). A ghost
/// "Raycast Export (building) …" row from a pre-exclusion rebuild was
/// found anchoring phantom extended tracks on 2026-07-29.
let INTERNAL_PLAYLIST_PREFIXES = [
    "Raycast Duplicate #",
    "Raycast Export",
]

func isInternalPlaylistName(_ name: String) -> Bool {
    if INTERNAL_PLAYLIST_NAMES.contains(name) { return true }
    return INTERNAL_PLAYLIST_PREFIXES.contains { name.hasPrefix($0) }
}

// MARK: - Phase timing
//
// Lightweight wall-clock breakdown of a rebuild. Written to
// <libraryDb>.phase-timings as JSON on every rebuild. Profile Rebuild
// surfaces it in the markdown report; other callers (background-library-sync,
// rebuild-cache) just ignore the side file.
//
// Each call to `mark(name)` records the elapsed time since the previous
// mark (or since init) and resets the cursor. Cost per mark is one
// CFAbsoluteTimeGetCurrent() call — sub-microsecond on macOS.

final class PhaseTimer {
    private var entries: [(String, Double)] = []
    private var cursor: CFAbsoluteTime
    private let startedAt: CFAbsoluteTime

    init() {
        let now = CFAbsoluteTimeGetCurrent()
        startedAt = now
        cursor = now
    }

    func mark(_ name: String) {
        let now = CFAbsoluteTimeGetCurrent()
        let elapsedMs = (now - cursor) * 1000
        entries.append((name, elapsedMs))
        cursor = now
    }

    var totalMs: Int {
        Int((CFAbsoluteTimeGetCurrent() - startedAt) * 1000)
    }

    var phasesDict: [String: Int] {
        var d: [String: Int] = [:]
        for (name, ms) in entries {
            d[name, default: 0] += Int(ms)
        }
        return d
    }

    /// Human-readable single-line summary in mark order. Used in sync.log.
    var summaryString: String {
        entries.map { "\($0.0)=\(Int($0.1))ms" }.joined(separator: " ")
    }
}

struct PhaseTimings: Codable {
    let recordedAt: String
    let totalMs: Int
    let phases: [String: Int]
    // Legacy field from the ITLibrary-era engine's concurrent favorites
    // read; the AS engine always writes 0. Optional + retained so older
    // timing files still decode.
    let favoritesReadMs: Int?

    static func filePath(libraryDbPath: String) -> String {
        return libraryDbPath + ".phase-timings"
    }

    func writeAtomic(to path: String) -> Bool {
        guard let data = try? JSONEncoder().encode(self) else { return false }
        return atomicWriteData(data, to: path)
    }
}

// MARK: - LibraryData

struct LibraryData {
    let songs: [SongData]
    let albums: [AlbumData]
    let playlists: [PlaylistData]
    let artworkCount: Int
}

// Deterministic 16-char hex id from a normalized string — the shared
// body behind synthesizeArtistId and synthesizeAlbumId. Matches the
// shape of real Apple persistent IDs so downstream code can treat
// synthesized and real ids the same way. MD5 isn't used for security
// here — just for a well-distributed 64-bit value from a string.
func synthesizeStableId(from normalized: String) -> String {
    let digest = Insecure.MD5.hash(data: Data(normalized.utf8))
    var value: UInt64 = 0
    for byte in Array(digest).prefix(8) {
        value = (value << 8) | UInt64(byte)
    }
    return String(format: "%016llX", value)
}

// Stable id for an artist name that doesn't appear as a song-artist
// credit (compilations, album-only artists).
func synthesizeArtistId(_ name: String) -> String {
    return synthesizeStableId(from: name.lowercased().trimmingCharacters(in: .whitespaces))
}

// MARK: - Library engine
//
// The library is read entirely via AppleScript — see
// FullPullIngest.swift (the engine) and assets/gate-reads.jxa.js
// `fullpull` (the reader). An ITLibrary-based walk lived here until
// 2026-07-29; its aggregation semantics moved to FullPullIngest
// verbatim, validated equivalent by a cross-engine oracle before the
// deletion.

// MARK: - Bulk Insert

// Quick row-count probe used by the bulkInsert sanity logs. Returns -1
// on any error (caller logs "?" in that case).
func countTableRows(_ db: OpaquePointer, _ table: String) -> Int {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, "SELECT COUNT(*) FROM \(table)", -1, &stmt, nil) == SQLITE_OK, let s = stmt else { return -1 }
    defer { sqlite3_finalize(s) }
    if sqlite3_step(s) == SQLITE_ROW {
        return Int(sqlite3_column_int(s, 0))
    }
    return -1
}

func bulkInsert(_ db: OpaquePointer, songs: [SongData], albums: [AlbumData], playlists: [PlaylistData], libraryDbPath: String, timer: PhaseTimer) throws {
    try exec(db, "BEGIN TRANSACTION;")

    // Insert songs
    var stmt: OpaquePointer?
    sqlite3_prepare_v2(db, """
        INSERT INTO songs (id, title, artist, album, albumId, trackNumber, discNumber, duration, rating, isLoved, playCount, lastPlayedDate, dateAdded, modifiedDate, releaseDate, inLibrary)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    """, -1, &stmt, nil)
    guard let songStmt = stmt else { throw "Failed to prepare song insert statement" }
    for song in songs {
        sqlite3_reset(songStmt)
        bindText(songStmt, 1, song.id)
        bindText(songStmt, 2, song.title)
        bindText(songStmt, 3, song.artist)
        bindText(songStmt, 4, song.album)
        bindText(songStmt, 5, song.albumId)
        if let tn = song.trackNumber { bindInt(songStmt, 6, tn) } else { sqlite3_bind_null(songStmt, 6) }
        if let dn = song.discNumber { bindInt(songStmt, 7, dn) } else { sqlite3_bind_null(songStmt, 7) }
        if let dur = song.duration { bindDouble(songStmt, 8, dur) } else { sqlite3_bind_null(songStmt, 8) }
        bindInt(songStmt, 9, song.rating)
        bindInt(songStmt, 10, song.isLoved ? 1 : 0)
        bindInt(songStmt, 11, song.playCount)
        if let lpd = song.lastPlayedDate { bindText(songStmt, 12, lpd) } else { sqlite3_bind_null(songStmt, 12) }
        if let da = song.dateAdded { bindText(songStmt, 13, da) } else { sqlite3_bind_null(songStmt, 13) }
        if let md = song.modifiedDate { bindText(songStmt, 14, md) } else { sqlite3_bind_null(songStmt, 14) }
        if let rd = song.releaseDate { bindText(songStmt, 15, rd) } else { sqlite3_bind_null(songStmt, 15) }
        bindInt(songStmt, 16, song.inLibrary ? 1 : 0)
        sqlite3_step(songStmt)
    }
    sqlite3_finalize(songStmt)
    timer.mark("insertSongs")

    // Insert albums
    sqlite3_prepare_v2(db, """
        INSERT INTO albums (id, title, artist, artistId, trackCount, reportedTrackCount, isLoved, totalPlayCount, lastPlayedDate, dateAdded, releaseDate)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
    """, -1, &stmt, nil)
    guard let albumStmt = stmt else { throw "Failed to prepare album insert statement" }
    for album in albums {
        sqlite3_reset(albumStmt)
        bindText(albumStmt, 1, album.id)
        bindText(albumStmt, 2, album.title)
        bindText(albumStmt, 3, album.artist)
        bindText(albumStmt, 4, album.artistId)
        bindInt(albumStmt, 5, album.trackCount)
        bindInt(albumStmt, 6, album.reportedTrackCount)
        bindInt(albumStmt, 7, album.isLoved ? 1 : 0)
        bindInt(albumStmt, 8, album.totalPlayCount)
        if let lpd = album.lastPlayedDate { bindText(albumStmt, 9, lpd) } else { sqlite3_bind_null(albumStmt, 9) }
        if let da = album.dateAdded { bindText(albumStmt, 10, da) } else { sqlite3_bind_null(albumStmt, 10) }
        if let rd = album.releaseDate { bindText(albumStmt, 11, rd) } else { sqlite3_bind_null(albumStmt, 11) }
        let rc = sqlite3_step(albumStmt)
        if rc != SQLITE_DONE {
            // Constraint violation, etc — silently dropping these is how the
            // earlier Phase 2B bug went undetected. Surface immediately.
            logSyncFromSwift(outputPath: libraryDbPath, "[rebuild] db write FAILED — album INSERT rc=\(rc) id=\(album.id)")
        }
    }
    sqlite3_finalize(albumStmt)
    let albumsAfterInsert = countTableRows(db, "albums")
    logSyncFromSwift(outputPath: libraryDbPath, "[rebuild] db write: inserted \(albumsAfterInsert)/\(albums.count) albums")
    timer.mark("insertAlbums")

    // Insert playlists
    let encoder = JSONEncoder()
    sqlite3_prepare_v2(db, """
        INSERT INTO playlists (id, title, trackIds, parentId, kind)
        VALUES (?, ?, ?, ?, ?);
    """, -1, &stmt, nil)
    guard let playlistStmt = stmt else { throw "Failed to prepare playlist insert statement" }
    for playlist in playlists {
        sqlite3_reset(playlistStmt)
        bindText(playlistStmt, 1, playlist.id)
        bindText(playlistStmt, 2, playlist.title)
        let trackIdsJson = String(data: (try? encoder.encode(playlist.trackIds)) ?? Data("[]".utf8), encoding: .utf8) ?? "[]"
        bindText(playlistStmt, 3, trackIdsJson)
        bindText(playlistStmt, 4, playlist.parentId ?? "")
        bindText(playlistStmt, 5, playlist.kind)
        sqlite3_step(playlistStmt)
    }
    sqlite3_finalize(playlistStmt)
    timer.mark("insertPlaylists")

    try exec(db, "COMMIT;")
    let songsAfterCommit = countTableRows(db, "songs")
    let albumsAfterCommit = countTableRows(db, "albums")
    logSyncFromSwift(outputPath: libraryDbPath, "[rebuild] db write: committed \(songsAfterCommit) songs, \(albumsAfterCommit) albums")
    timer.mark("txCommit")

    // Rebuild the playlists FTS index (content-backed). The songs/albums FTS
    // rebuilds moved to runMigrations (rebuildSearchIndexes) — their content
    // includes the materialized credit names, which need canonical_artists,
    // which is only final at the end of the migration pass.
    try exec(db, "INSERT INTO playlists_fts(playlists_fts) VALUES('rebuild');")
    timer.mark("playlistsFtsRebuild")

    // Index for tracklist queries
    try exec(db, "CREATE INDEX idx_songs_albumId ON songs(albumId);")
    timer.mark("createIndex")
}

// MARK: - Write Metadata

func writeMetadata(_ db: OpaquePointer, songCount: Int, playlistFingerprintBlob: String?) throws -> Int {
    // Diagnostic: count albums where mapped song count != album.trackCount
    var trackCountMismatches = 0
    var diagStmt: OpaquePointer?
    sqlite3_prepare_v2(db, """
        SELECT COUNT(*) FROM albums a
        WHERE a.trackCount != (SELECT COUNT(*) FROM songs s WHERE s.albumId = a.id AND s.inLibrary = 1)
          AND a.id IN (SELECT DISTINCT albumId FROM songs WHERE albumId != '' AND inLibrary = 1);
    """, -1, &diagStmt, nil)
    if let ds = diagStmt {
        if sqlite3_step(ds) == SQLITE_ROW {
            trackCountMismatches = Int(sqlite3_column_int(ds, 0))
        }
        sqlite3_finalize(ds)
    }

    // Insert metadata
    let dateFormatter = ISO8601DateFormatter()
    let lastUpdated = dateFormatter.string(from: Date())
    try exec(db, "INSERT INTO metadata (key, value) VALUES ('lastUpdated', '\(lastUpdated)');")
    try exec(db, "INSERT INTO metadata (key, value) VALUES ('songCount', '\(songCount)');")
    try exec(db, "INSERT INTO metadata (key, value) VALUES ('schemaVersion', '\(SCHEMA_VERSION)');")

    // Playlist baseline for the change gate (library-gate.mjs diffs
    // the live sweep against this key). Bound, not interpolated —
    // playlist names contain arbitrary quoting. Absent when the blob
    // couldn't be produced; the gate reads absence as "dirty" so the
    // next rebuild retries stamping it.
    if let blob = playlistFingerprintBlob {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "INSERT INTO metadata (key, value) VALUES ('asPlaylistFingerprints', ?);", -1, &stmt, nil) == SQLITE_OK, let s = stmt else {
            throw "Failed to prepare asPlaylistFingerprints insert"
        }
        bindText(s, 1, blob)
        let rc = sqlite3_step(s)
        sqlite3_finalize(s)
        guard rc == SQLITE_DONE else {
            throw "Failed to write asPlaylistFingerprints (rc=\(rc))"
        }
    }

    return trackCountMismatches
}

// MARK: - Coordinator

/// Library sync entry point — delegates to the full-AppleScript engine
/// (FullPullIngest.swift). Callers: listener child argv, background
/// tick fallback, Rebuild Music Cache, Profile Rebuild.
@raycast func fetchLibrary(outputPath: String, artworkDir: String, skipExistingArtwork: Bool, skipAllArtwork: Bool) async throws -> String {
    return try await runASLibraryEngine(
        outputPath: outputPath, artworkDir: artworkDir,
        skipExistingArtwork: skipExistingArtwork, skipAllArtwork: skipAllArtwork
    )
}
