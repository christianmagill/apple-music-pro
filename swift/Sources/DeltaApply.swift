import Foundation
import RaycastSwiftMacros
import SQLite3

// Self-hydrating delta writer — the targeted alternative to a full
// resync.
//
// The gate (assets/library-gate.mjs) exits 11 when every difference
// between Music.app and library.db is delta-able — column changes
// (rating / favorited / plays / album-favorited), track adds, removals,
// edits, and playlist membership/blob changes — and writes the exact
// changes to <db>.gate-delta.json. The listener supervisor then runs
// this entry point as a child process (same argv protocol as
// fetchLibrary) under the rebuild lock, instead of a full resync.
//
// Safety model:
//   - Everything happens in ONE transaction on the live db; a crash
//     rolls back to the pre-delta state (journal), which the next gate
//     run re-detects.
//   - The values were diffed against this same db seconds ago; a row
//     that no longer matches (deleted mid-flight) throws → the listener
//     falls back to a full rebuild.
//   - A successful apply ends the cycle. The db IS the
//     gate's baseline, so a bad write surfaces as dirt on any later
//     gate run — the echo notification usually supplies one within
//     seconds, cold-start catch-up re-checks every listener spawn, and
//     the weekly reconciler is the outer bound. The delta path can
//     therefore never silently diverge from Music.
//
// Album aggregation MIRRORS the full-resync engine
// (FullPullIngest.swift group aggregation): totalPlayCount =
// SUM(playCount), lastPlayedDate = MAX(lastPlayedDate) over
// inLibrary=1 member songs (ISO strings — lexical MAX is
// chronological). Keep the two in sync; the resync engine is the
// authority.

private struct GateDelta: Codable {
    let v: Int
    /// [[pid, rating 0-100]] — rating already carries the walk's
    /// computed→0 mapping (gate pulls ratingKind).
    let ratings: [[GateDeltaValue]]
    /// [[pid, 0|1]]
    let favorites: [[GateDeltaValue]]
    /// [[pid, playCount, lastPlayedDate ISO | null]]
    let plays: [[GateDeltaValue]]
    /// Song adds — full row payloads fetched from AppleScript by the
    /// gate's trackinfo mode.
    let adds: [AddedTrack]?
    /// Removals — pids no longer in playlist "Library". The db row is
    /// the payload; a pid still referenced by some user playlist
    /// TRANSITIONS to extended (inLibrary 0, everything else kept —
    /// extended rows keep real albumIds, rebuild parity), otherwise the
    /// row is deleted.
    let removals: [String]?
    /// Extended-track ingestions — playlist members unknown to the db.
    /// Same payload shape as adds; applied with inLibrary=0,
    /// dateAdded ← modifiedDate (the rebuild's extended rule), album
    /// resolved but never created.
    let extendedAdds: [AddedTrack]?
    /// Playlist upserts (add/rename/membership/kind/parent).
    let playlistUpserts: [PlaylistUpsert]?
    /// Playlist deletions (db-backed ids gone from Music).
    let playlistRemovals: [String]?
    /// Album-favorite set changes (albums.isLoved column writes).
    let albumFavAdds: [String]?
    let albumFavRemovals: [String]?
    /// New same-provenance fingerprint baseline, stored atomically with
    /// the playlist writes so blob and trackIds can't diverge.
    let playlistBlob: String?
}

private struct PlaylistUpsert: Codable {
    let id: String
    let name: String
    let kind: String
    let parentId: String?
    let trackIds: [String]
}

/// One added track, everything needed for its songs row plus the album
/// join/create decision. Dates are ISO8601 "Z" strings, already
/// DST-corrected by the gate.
private struct AddedTrack: Codable {
    @NullDefaulted var id: String
    @NullDefaulted var title: String
    @NullDefaulted var artist: String
    @NullDefaulted var album: String
    @NullDefaulted var albumArtist: String
    @NullDefaulted var trackNumber: Int
    @NullDefaulted var discNumber: Int
    // nil-preserving: songs.duration is nullable all the way to the DB.
    var duration: Double?
    @NullDefaulted var rating: Int
    @NullDefaulted var isLoved: Int
    @NullDefaulted var albumFavorited: Int
    @NullDefaulted var playCount: Int
    let lastPlayedDate: String?
    let dateAdded: String?
    let modifiedDate: String?
    let releaseDate: String?
    @NullDefaulted var reportedTrackCount: Int
}

/// Album identity (schema v21): albums are keyed by their normalized
/// (title, resolved album artist) — a deterministic hash, not an
/// Apple-assigned id. The full rebuild uses this same function
/// (FullPullIngest.swift), so a delta-created album lands on exactly
/// the id a rebuild would assign; same-title/artist editions merge by
/// design. Empty-title one-offs are keyed by track pid instead (see
/// the callers).
func synthesizeAlbumId(title: String, artist: String) -> String {
    let normalized = title.lowercased().trimmingCharacters(in: .whitespaces)
        + "\u{1F}" + artist.lowercased().trimmingCharacters(in: .whitespaces)
    return synthesizeStableId(from: normalized)
}

/// Heterogeneous JSON array cell: string, int, or null.
private enum GateDeltaValue: Codable {
    case string(String)
    case int(Int)
    case null

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() {
            self = .null
        } else if let i = try? c.decode(Int.self) {
            self = .int(i)
        } else {
            self = .string(try c.decode(String.self))
        }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .int(let i): try c.encode(i)
        case .null: try c.encodeNil()
        }
    }

    var asString: String? {
        if case .string(let s) = self { return s }
        return nil
    }
    var asInt: Int? {
        if case .int(let i) = self { return i }
        return nil
    }
}

/// Fetch a delta-created album's artwork through AppleScript (measured
/// 2026-07-28: `raw data of artwork 1` returns the original full-res
/// image bytes in ~30ms) and store it resized to the 150px keeper size
/// under the album's id — the same file convention the rebuild uses.
/// Best-effort: false on any failure (no artwork yet cached, Music gone,
/// timeout), logged but never fatal to the delta.
func fetchArtworkViaAppleScript(trackPid: String, albumId: String, artworkDir: String, outputPath: String) -> Bool {
    let tmpPath = NSTemporaryDirectory() + "gate-artwork-\(albumId).bin"
    defer { try? FileManager.default.removeItem(atPath: tmpPath) }
    // `raw data` = original format bytes (JPEG for catalog artwork);
    // fall back to `data` (rendered) when raw is unavailable.
    let script = """
    with timeout of 15 seconds
      tell application "Music"
        set t to (first track of playlist "Library" whose persistent ID is "\(trackPid)")
        try
          set d to raw data of artwork 1 of t
        on error
          set d to data of artwork 1 of t
        end try
      end tell
    end timeout
    set f to open for access POSIX file "\(tmpPath)" with write permission
    set eof f to 0
    write d to f
    close access f
    """
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
    p.arguments = ["-e", script]
    p.standardOutput = Pipe()
    p.standardError = Pipe()
    do {
        try p.run()
    } catch {
        logSyncFromSwift(outputPath: outputPath, "[delta] artwork spawn failed for \(albumId): \(error)")
        return false
    }
    let deadline = Date().addingTimeInterval(18)
    while p.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
    }
    if p.isRunning {
        p.terminate()
        Thread.sleep(forTimeInterval: 0.2)
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        p.waitUntilExit()
        logSyncFromSwift(outputPath: outputPath, "[delta] artwork fetch timed out for \(albumId)")
        return false
    }
    p.waitUntilExit()
    guard p.terminationStatus == 0,
          let raw = FileManager.default.contents(atPath: tmpPath), !raw.isEmpty else {
        logSyncFromSwift(outputPath: outputPath, "[delta] no artwork for album \(albumId) (track \(trackPid))")
        return false
    }
    let resized = resizeImageData(raw, maxDimension: 150)
    let filePath = "\(artworkDir)/\(albumId).jpg"
    return (resized as NSData).write(toFile: filePath, atomically: true)
}

/// Prepare-bind-step a statement with one text parameter, without
/// requiring a row hit. Used for the id-keyed one-off writes: the ids
/// come from our own db and gate, but binding (rather than string
/// interpolation) keeps every write quoting-proof and consistent with
/// the prepared statements used elsewhere in this file.
private func execBind(_ db: OpaquePointer, _ sql: String, _ value: String) throws {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let s = stmt else {
        throw "prepare failed: \(sql)"
    }
    defer { sqlite3_finalize(s) }
    bindText(s, 1, value)
    guard sqlite3_step(s) == SQLITE_DONE else {
        throw "write failed for \(value): \(String(cString: sqlite3_errmsg(db)))"
    }
}

/// Execute a prepared single-row UPDATE and require exactly one row hit.
/// The gate diffed these ids against this db moments ago — a miss means
/// the db moved under us; throw so the listener rebuilds instead.
private func stepRequiringOneChange(_ db: OpaquePointer, _ stmt: OpaquePointer, pid: String) throws {
    guard sqlite3_step(stmt) == SQLITE_DONE else {
        throw "delta update failed for \(pid): \(String(cString: sqlite3_errmsg(db)))"
    }
    guard sqlite3_changes(db) == 1 else {
        throw "delta update matched \(sqlite3_changes(db)) rows for \(pid) (expected 1)"
    }
    sqlite3_reset(stmt)
    sqlite3_clear_bindings(stmt)
}

@raycast func applyLibraryDeltas(outputPath: String, deltaPath: String) async throws -> String {
    let prefs = ListenerPrefs.read(from: ListenerPrefs.filePath(libraryDbPath: outputPath))
    setSwiftLoggingEnabled(prefs.debugModeOrFalse)

    let data = try Data(contentsOf: URL(fileURLWithPath: deltaPath))
    let delta = try JSONDecoder().decode(GateDelta.self, from: data)
    guard delta.v == 1 else { throw "unsupported delta version \(delta.v)" }

    let db = try openDatabase(outputPath)
    defer { sqlite3_close(db) }
    try exec(db, "PRAGMA busy_timeout=5000;")

    let adds = delta.adds ?? []
    let removals = delta.removals ?? []
    let extendedAdds = delta.extendedAdds ?? []
    let playlistUpserts = delta.playlistUpserts ?? []
    let playlistRemovals = delta.playlistRemovals ?? []
    let albumFavAdds = delta.albumFavAdds ?? []
    let albumFavRemovals = delta.albumFavRemovals ?? []
    var createdAlbums: [(albumId: String, samplePid: String)] = []
    var joinedAlbumCount = 0
    var transitionedCount = 0
    var deletedCount = 0
    var emptiedAlbums: [String] = []
    var extendedJunkCount = 0

    try exec(db, "BEGIN IMMEDIATE;")
    do {
        var affectedAlbumIds = Set<String>()

        // --- Playlist upserts + removals (FIRST: later stages —
        // removal transition decisions, the extended-junk pass — read
        // memberships from these rows) ---------------------------------------
        if !playlistUpserts.isEmpty {
            var plUpsert: OpaquePointer?
            sqlite3_prepare_v2(
                db,
                "INSERT OR REPLACE INTO playlists (id, title, trackIds, parentId, kind) VALUES (?, ?, ?, ?, ?);",
                -1, &plUpsert, nil
            )
            guard let plUpsert = plUpsert else { throw "prepare playlist upsert failed" }
            defer { sqlite3_finalize(plUpsert) }
            for p in playlistUpserts {
                guard let idsData = try? JSONEncoder().encode(p.trackIds),
                      let idsJson = String(data: idsData, encoding: .utf8) else {
                    throw "trackIds encode failed for \(p.id)"
                }
                bindText(plUpsert, 1, p.id)
                bindText(plUpsert, 2, p.name)
                bindText(plUpsert, 3, idsJson)
                if let parent = p.parentId { bindText(plUpsert, 4, parent) } else { sqlite3_bind_null(plUpsert, 4) }
                bindText(plUpsert, 5, p.kind)
                guard sqlite3_step(plUpsert) == SQLITE_DONE else {
                    throw "playlist upsert failed for \(p.id): \(String(cString: sqlite3_errmsg(db)))"
                }
                sqlite3_reset(plUpsert)
                sqlite3_clear_bindings(plUpsert)
            }
        }
        for pid in playlistRemovals {
            try execBind(db, "DELETE FROM playlists WHERE id = ?;", pid)
        }

        // --- Extended-track ingestions --------------------------------------
        // inLibrary=0 rows: dateAdded ← modifiedDate (the rebuild's
        // extended rule — extended tracks have no addedDate;
        // modificationDate records first entry into the cloud library).
        // Album resolved by title for future in-library transitions but
        // NEVER created, and never aggregated (albums are library-only,
        // rebuild parity).
        if !extendedAdds.isEmpty {
            var extExists: OpaquePointer?
            sqlite3_prepare_v2(db, "SELECT 1 FROM songs WHERE id = ?;", -1, &extExists, nil)
            guard let extExists = extExists else { throw "prepare extended exists failed" }
            defer { sqlite3_finalize(extExists) }
            var extAlbumLookup: OpaquePointer?
            sqlite3_prepare_v2(db, "SELECT id FROM albums WHERE title = ? LIMIT 1;", -1, &extAlbumLookup, nil)
            guard let extAlbumLookup = extAlbumLookup else { throw "prepare extended album lookup failed" }
            defer { sqlite3_finalize(extAlbumLookup) }
            var extInsert: OpaquePointer?
            sqlite3_prepare_v2(
                db,
                """
                INSERT INTO songs (id, title, artist, album, albumId, trackNumber, discNumber, duration,
                                   rating, isLoved, playCount, lastPlayedDate,
                                   dateAdded, modifiedDate, releaseDate, inLibrary, creditNames)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '');
                """,
                -1, &extInsert, nil
            )
            guard let extInsert = extInsert else { throw "prepare extended insert failed" }
            defer { sqlite3_finalize(extInsert) }

            for t in extendedAdds {
                // Null-patched ghost rows decode with an empty id — skip
                // rather than upsert an unidentifiable track.
                guard !t.id.isEmpty else { continue }
                bindText(extExists, 1, t.id)
                let exists = sqlite3_step(extExists) == SQLITE_ROW
                sqlite3_reset(extExists)
                sqlite3_clear_bindings(extExists)
                if exists { continue }

                var albumId = ""
                bindText(extAlbumLookup, 1, t.album)
                if sqlite3_step(extAlbumLookup) == SQLITE_ROW,
                   let c = sqlite3_column_text(extAlbumLookup, 0) {
                    albumId = String(cString: c)
                }
                sqlite3_reset(extAlbumLookup)
                sqlite3_clear_bindings(extAlbumLookup)
                if albumId.isEmpty {
                    let artistForKey = !t.albumArtist.isEmpty ? t.albumArtist : stripFeaturedArtists(t.artist)
                    albumId = synthesizeAlbumId(title: t.album, artist: artistForKey)
                }

                bindText(extInsert, 1, t.id)
                bindText(extInsert, 2, t.title)
                bindText(extInsert, 3, t.artist)
                bindText(extInsert, 4, t.album)
                bindText(extInsert, 5, albumId)
                bindInt(extInsert, 6, t.trackNumber)
                bindInt(extInsert, 7, t.discNumber)
                if let d = t.duration { bindDouble(extInsert, 8, d) } else { sqlite3_bind_null(extInsert, 8) }
                bindInt(extInsert, 9, t.rating)
                bindInt(extInsert, 10, t.isLoved)
                bindInt(extInsert, 11, t.playCount)
                if let v = t.lastPlayedDate { bindText(extInsert, 12, v) } else { sqlite3_bind_null(extInsert, 12) }
                if let v = t.modifiedDate { bindText(extInsert, 13, v) } else { sqlite3_bind_null(extInsert, 13) }
                if let v = t.modifiedDate { bindText(extInsert, 14, v) } else { sqlite3_bind_null(extInsert, 14) }
                if let v = t.releaseDate { bindText(extInsert, 15, v) } else { sqlite3_bind_null(extInsert, 15) }
                guard sqlite3_step(extInsert) == SQLITE_DONE else {
                    throw "extended insert failed for \(t.id): \(String(cString: sqlite3_errmsg(db)))"
                }
                sqlite3_reset(extInsert)
                sqlite3_clear_bindings(extInsert)
            }
        }

        // Full playlist-membership scan, computed at most once per delta
        // (removals AND the junk pass both need it — previously two full
        // scans when a delta carried both). Safe to cache: playlist
        // upserts/removals apply FIRST in this transaction, so every
        // caller sees the same post-write table state.
        var cachedPlaylistMemberIds: Set<String>? = nil
        func allPlaylistMemberIds() throws -> Set<String> {
            if let cached = cachedPlaylistMemberIds { return cached }
            var ids = Set<String>()
            var plStmt: OpaquePointer?
            sqlite3_prepare_v2(db, "SELECT trackIds FROM playlists;", -1, &plStmt, nil)
            guard let plStmt = plStmt else { throw "prepare playlist scan failed" }
            while sqlite3_step(plStmt) == SQLITE_ROW {
                if let c = sqlite3_column_text(plStmt, 0),
                   let rowIds = try? JSONDecoder().decode([String].self, from: Data(String(cString: c).utf8)) {
                    ids.formUnion(rowIds)
                }
            }
            sqlite3_finalize(plStmt)
            cachedPlaylistMemberIds = ids
            return ids
        }

        // --- Removals -------------------------------------------------------
        // Processed before adds so a same-batch replacement (remove old
        // pid + add new) composes; album aggregates and the empty-album
        // check run once at the end over the union of affected albums.
        // Playlist memberships are trustworthy inputs here because the
        // playlist axis applied first.
        if !removals.isEmpty {
            let memberIds = try allPlaylistMemberIds()

            var rowLookup: OpaquePointer?
            sqlite3_prepare_v2(db, "SELECT albumId, inLibrary FROM songs WHERE id = ?;", -1, &rowLookup, nil)
            guard let rowLookup = rowLookup else { throw "prepare removal lookup failed" }
            defer { sqlite3_finalize(rowLookup) }
            var transitionStmt: OpaquePointer?
            sqlite3_prepare_v2(db, "UPDATE songs SET inLibrary = 0 WHERE id = ?;", -1, &transitionStmt, nil)
            guard let transitionStmt = transitionStmt else { throw "prepare transition failed" }
            defer { sqlite3_finalize(transitionStmt) }
            var deleteStmt: OpaquePointer?
            sqlite3_prepare_v2(db, "DELETE FROM songs WHERE id = ?;", -1, &deleteStmt, nil)
            guard let deleteStmt = deleteStmt else { throw "prepare song delete failed" }
            defer { sqlite3_finalize(deleteStmt) }

            for pid in removals {
                bindText(rowLookup, 1, pid)
                guard sqlite3_step(rowLookup) == SQLITE_ROW else {
                    sqlite3_reset(rowLookup)
                    throw "removal target \(pid) not found (db moved under us)"
                }
                let albumId = sqlite3_column_text(rowLookup, 0).map { String(cString: $0) } ?? ""
                let inLibrary = sqlite3_column_int(rowLookup, 1)
                sqlite3_reset(rowLookup)
                sqlite3_clear_bindings(rowLookup)
                guard inLibrary == 1 else {
                    throw "removal target \(pid) is not a library row (db moved under us)"
                }

                if memberIds.contains(pid) {
                    bindText(transitionStmt, 1, pid)
                    try stepRequiringOneChange(db, transitionStmt, pid: pid)
                    transitionedCount += 1
                } else {
                    bindText(deleteStmt, 1, pid)
                    try stepRequiringOneChange(db, deleteStmt, pid: pid)
                    deletedCount += 1
                }
                if !albumId.isEmpty { affectedAlbumIds.insert(albumId) }
            }
        }

        // --- Song adds ------------------------------------------------------
        // Grouped per album title; join an existing album when the title
        // (disambiguated by resolved artist) matches, otherwise create a
        // synthetic-id album (see synthesizeAlbumId). Derived state
        // (creditNames, canonical artists, FTS) is refreshed wholesale
        // after COMMIT via refreshCanonicalArtistsAfterEdit — no surgical
        // index maintenance here.
        if !adds.isEmpty {
            var albumLookup: OpaquePointer?
            sqlite3_prepare_v2(db, "SELECT id, artist FROM albums WHERE title = ?;", -1, &albumLookup, nil)
            guard let albumLookup = albumLookup else { throw "prepare album lookup failed" }
            defer { sqlite3_finalize(albumLookup) }

            var songExists: OpaquePointer?
            sqlite3_prepare_v2(db, "SELECT inLibrary, albumId FROM songs WHERE id = ?;", -1, &songExists, nil)
            guard let songExists = songExists else { throw "prepare song exists failed" }
            defer { sqlite3_finalize(songExists) }

            var songInsert: OpaquePointer?
            sqlite3_prepare_v2(
                db,
                """
                INSERT INTO songs (id, title, artist, album, albumId, trackNumber, discNumber, duration,
                                   rating, isLoved, playCount, lastPlayedDate,
                                   dateAdded, modifiedDate, releaseDate, inLibrary, creditNames)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '');
                """,
                -1, &songInsert, nil
            )
            guard let songInsert = songInsert else { throw "prepare song insert failed" }
            defer { sqlite3_finalize(songInsert) }

            // Extended→library transition: the pid already
            // has a row from a playlist scan — refresh every metadata
            // column and lift it into the library.
            var songUpdate: OpaquePointer?
            sqlite3_prepare_v2(
                db,
                """
                UPDATE songs SET title = ?, artist = ?, album = ?, albumId = ?, trackNumber = ?,
                                 discNumber = ?, duration = ?, rating = ?, isLoved = ?, playCount = ?,
                                 lastPlayedDate = ?, dateAdded = ?, modifiedDate = ?, releaseDate = ?,
                                 inLibrary = 1
                WHERE id = ?;
                """,
                -1, &songUpdate, nil
            )
            guard let songUpdate = songUpdate else { throw "prepare song update failed" }
            defer { sqlite3_finalize(songUpdate) }

            var albumInsert: OpaquePointer?
            sqlite3_prepare_v2(
                db,
                """
                INSERT INTO albums (id, title, artist, artistId, trackCount, reportedTrackCount, isLoved,
                                    totalPlayCount, lastPlayedDate, dateAdded, releaseDate)
                VALUES (?, ?, ?, ?, 0, ?, ?, 0, NULL, NULL, NULL);
                """,
                -1, &albumInsert, nil
            )
            guard let albumInsert = albumInsert else { throw "prepare album insert failed" }
            defer { sqlite3_finalize(albumInsert) }

            var groups: [String: [AddedTrack]] = [:]
            for a in adds { groups[a.album, default: []].append(a) }

            for (albumTitle, tracks) in groups {
                // Album-artist resolution, mirroring the rebuild's rules
                // 1-3 (FullPullIngest.swift). On JOIN the existing
                // albums.artist is kept — the rebuild honors the first
                // explicit tag seen, which the existing row already
                // embodies; rule flips from late-arriving artists are
                // corrected by the next rebuild.
                let explicitAA = tracks.first(where: { !$0.albumArtist.isEmpty })?.albumArtist
                var stripped: [String: String] = [:]
                for t in tracks where !t.artist.isEmpty {
                    let s = stripFeaturedArtists(t.artist)
                    if !s.isEmpty, stripped[s.lowercased()] == nil { stripped[s.lowercased()] = s }
                }
                let resolvedName: String
                if let e = explicitAA {
                    resolvedName = e
                } else if stripped.count == 1, let single = stripped.values.first {
                    resolvedName = single
                } else if stripped.count > 1 {
                    resolvedName = "Various Artists"
                } else {
                    resolvedName = ""
                }

                var matches: [(id: String, artist: String)] = []
                bindText(albumLookup, 1, albumTitle)
                while sqlite3_step(albumLookup) == SQLITE_ROW {
                    let id = sqlite3_column_text(albumLookup, 0).map { String(cString: $0) } ?? ""
                    let artist = sqlite3_column_text(albumLookup, 1).map { String(cString: $0) } ?? ""
                    matches.append((id, artist))
                }
                sqlite3_reset(albumLookup)
                sqlite3_clear_bindings(albumLookup)

                var albumId: String
                if matches.count == 1 {
                    albumId = matches[0].id
                } else if let hit = matches.first(where: { $0.artist == resolvedName }) {
                    albumId = hit.id
                } else if matches.isEmpty {
                    albumId = ""
                } else {
                    // Same title, different artists, none matching — treat
                    // as a new album rather than guessing.
                    albumId = ""
                }

                // Batch-derived reportedTrackCount: per-disc max, summed
                // (rebuild semantics).
                var perDisc: [Int: Int] = [:]
                for t in tracks { perDisc[t.discNumber] = max(perDisc[t.discNumber] ?? 0, t.reportedTrackCount) }
                let batchReported = perDisc.values.reduce(0, +)
                let anyAlbumFavorited = tracks.contains(where: { $0.albumFavorited == 1 })

                if albumId.isEmpty {
                    albumId = synthesizeAlbumId(title: albumTitle, artist: resolvedName)
                    bindText(albumInsert, 1, albumId)
                    bindText(albumInsert, 2, albumTitle)
                    bindText(albumInsert, 3, resolvedName)
                    bindText(albumInsert, 4, resolvedName.isEmpty ? "" : synthesizeArtistId(resolvedName))
                    bindInt(albumInsert, 5, batchReported)
                    bindInt(albumInsert, 6, anyAlbumFavorited ? 1 : 0)
                    guard sqlite3_step(albumInsert) == SQLITE_DONE else {
                        throw "album insert failed for \(albumTitle): \(String(cString: sqlite3_errmsg(db)))"
                    }
                    sqlite3_reset(albumInsert)
                    sqlite3_clear_bindings(albumInsert)
                    createdAlbums.append((albumId, tracks[0].id))
                } else {
                    joinedAlbumCount += 1
                    // Join ripple the aggregates below don't cover:
                    // reportedTrackCount can only grow (max of old sum and
                    // batch sum — exact when whole discs arrive, corrected
                    // by the next rebuild otherwise), and album favorites
                    // stick if any incoming track carries the flag.
                    try execBind(db, "UPDATE albums SET reportedTrackCount = MAX(reportedTrackCount, \(batchReported)) WHERE id = ?;", albumId)
                    if anyAlbumFavorited {
                        try execBind(db, "UPDATE albums SET isLoved = 1 WHERE id = ?;", albumId)
                    }
                }

                for t in tracks {
                    guard !t.id.isEmpty else { continue }
                    bindText(songExists, 1, t.id)
                    var exists = false
                    var oldAlbumId = ""
                    if sqlite3_step(songExists) == SQLITE_ROW {
                        exists = true
                        oldAlbumId = sqlite3_column_text(songExists, 1).map { String(cString: $0) } ?? ""
                    }
                    sqlite3_reset(songExists)
                    sqlite3_clear_bindings(songExists)

                    // A metadata EDIT that changed the album key (album /
                    // albumArtist fields) reads as remove-from-old +
                    // add-to-new (the most ripple-heavy delta class):
                    // the old album re-aggregates and, if abandoned, gets
                    // the emptied-album treatment below.
                    if exists && !oldAlbumId.isEmpty && oldAlbumId != albumId {
                        affectedAlbumIds.insert(oldAlbumId)
                    }

                    if exists {
                        bindText(songUpdate, 1, t.title)
                        bindText(songUpdate, 2, t.artist)
                        bindText(songUpdate, 3, t.album)
                        bindText(songUpdate, 4, albumId)
                        bindInt(songUpdate, 5, t.trackNumber)
                        bindInt(songUpdate, 6, t.discNumber)
                        if let d = t.duration { bindDouble(songUpdate, 7, d) } else { sqlite3_bind_null(songUpdate, 7) }
                        bindInt(songUpdate, 8, t.rating)
                        bindInt(songUpdate, 9, t.isLoved)
                        bindInt(songUpdate, 10, t.playCount)
                        if let v = t.lastPlayedDate { bindText(songUpdate, 11, v) } else { sqlite3_bind_null(songUpdate, 11) }
                        if let v = t.dateAdded { bindText(songUpdate, 12, v) } else { sqlite3_bind_null(songUpdate, 12) }
                        if let v = t.modifiedDate { bindText(songUpdate, 13, v) } else { sqlite3_bind_null(songUpdate, 13) }
                        if let v = t.releaseDate { bindText(songUpdate, 14, v) } else { sqlite3_bind_null(songUpdate, 14) }
                        bindText(songUpdate, 15, t.id)
                        try stepRequiringOneChange(db, songUpdate, pid: t.id)
                    } else {
                        bindText(songInsert, 1, t.id)
                        bindText(songInsert, 2, t.title)
                        bindText(songInsert, 3, t.artist)
                        bindText(songInsert, 4, t.album)
                        bindText(songInsert, 5, albumId)
                        bindInt(songInsert, 6, t.trackNumber)
                        bindInt(songInsert, 7, t.discNumber)
                        if let d = t.duration { bindDouble(songInsert, 8, d) } else { sqlite3_bind_null(songInsert, 8) }
                        bindInt(songInsert, 9, t.rating)
                        bindInt(songInsert, 10, t.isLoved)
                        bindInt(songInsert, 11, t.playCount)
                        if let v = t.lastPlayedDate { bindText(songInsert, 12, v) } else { sqlite3_bind_null(songInsert, 12) }
                        if let v = t.dateAdded { bindText(songInsert, 13, v) } else { sqlite3_bind_null(songInsert, 13) }
                        if let v = t.modifiedDate { bindText(songInsert, 14, v) } else { sqlite3_bind_null(songInsert, 14) }
                        if let v = t.releaseDate { bindText(songInsert, 15, v) } else { sqlite3_bind_null(songInsert, 15) }
                        guard sqlite3_step(songInsert) == SQLITE_DONE else {
                            throw "song insert failed for \(t.id): \(String(cString: sqlite3_errmsg(db)))"
                        }
                        sqlite3_reset(songInsert)
                        sqlite3_clear_bindings(songInsert)
                    }
                }
                affectedAlbumIds.insert(albumId)
            }
        }

        // Ratings
        var ratingStmt: OpaquePointer?
        sqlite3_prepare_v2(db, "UPDATE songs SET rating = ? WHERE id = ? AND inLibrary = 1;", -1, &ratingStmt, nil)
        guard let ratingStmt = ratingStmt else { throw "prepare ratings failed" }
        defer { sqlite3_finalize(ratingStmt) }
        for row in delta.ratings {
            guard row.count == 2, let pid = row[0].asString, let rating = row[1].asInt else {
                throw "malformed rating row"
            }
            bindInt(ratingStmt, 1, rating)
            bindText(ratingStmt, 2, pid)
            try stepRequiringOneChange(db, ratingStmt, pid: pid)
        }

        // Favorites (track-level isLoved only — album favorites are
        // their own delta axis, applied as albums.isLoved column writes
        // further down)
        var favStmt: OpaquePointer?
        sqlite3_prepare_v2(db, "UPDATE songs SET isLoved = ? WHERE id = ? AND inLibrary = 1;", -1, &favStmt, nil)
        guard let favStmt = favStmt else { throw "prepare favorites failed" }
        defer { sqlite3_finalize(favStmt) }
        for row in delta.favorites {
            guard row.count == 2, let pid = row[0].asString, let loved = row[1].asInt else {
                throw "malformed favorite row"
            }
            bindInt(favStmt, 1, loved)
            bindText(favStmt, 2, pid)
            try stepRequiringOneChange(db, favStmt, pid: pid)
        }

        // Plays — and remember the albums whose aggregates must move
        var playStmt: OpaquePointer?
        sqlite3_prepare_v2(
            db,
            "UPDATE songs SET playCount = ?, lastPlayedDate = ? WHERE id = ? AND inLibrary = 1;",
            -1, &playStmt, nil
        )
        guard let playStmt = playStmt else { throw "prepare plays failed" }
        defer { sqlite3_finalize(playStmt) }
        var albumStmt: OpaquePointer?
        sqlite3_prepare_v2(db, "SELECT albumId FROM songs WHERE id = ?;", -1, &albumStmt, nil)
        guard let albumStmt = albumStmt else { throw "prepare album lookup failed" }
        defer { sqlite3_finalize(albumStmt) }
        for row in delta.plays {
            guard row.count == 3, let pid = row[0].asString, let playCount = row[1].asInt else {
                throw "malformed play row"
            }
            bindInt(playStmt, 1, playCount)
            if let iso = row[2].asString {
                bindText(playStmt, 2, iso)
            } else {
                sqlite3_bind_null(playStmt, 2)
            }
            bindText(playStmt, 3, pid)
            try stepRequiringOneChange(db, playStmt, pid: pid)

            bindText(albumStmt, 1, pid)
            if sqlite3_step(albumStmt) == SQLITE_ROW, let c = sqlite3_column_text(albumStmt, 0) {
                let albumId = String(cString: c)
                if !albumId.isEmpty { affectedAlbumIds.insert(albumId) }
            }
            sqlite3_reset(albumStmt)
            sqlite3_clear_bindings(albumStmt)
        }

        // Recompute aggregates for affected albums (rebuild mirror:
        // totalPlayCount = SUM, lastPlayedDate = MAX, trackCount = COUNT
        // of inLibrary members, dateAdded = earliest, releaseDate =
        // earliest; MIN/MAX on ISO strings are chronological and ignore
        // NULLs, matching the rebuild's nil-skipping fold)
        var aggStmt: OpaquePointer?
        sqlite3_prepare_v2(
            db,
            """
            UPDATE albums SET
              trackCount = (SELECT COUNT(*) FROM songs
                            WHERE albumId = albums.id AND inLibrary = 1),
              totalPlayCount = (SELECT COALESCE(SUM(playCount), 0) FROM songs
                                WHERE albumId = albums.id AND inLibrary = 1),
              lastPlayedDate = (SELECT MAX(lastPlayedDate) FROM songs
                                WHERE albumId = albums.id AND inLibrary = 1),
              dateAdded = (SELECT MIN(dateAdded) FROM songs
                           WHERE albumId = albums.id AND inLibrary = 1),
              releaseDate = (SELECT MIN(releaseDate) FROM songs
                             WHERE albumId = albums.id AND inLibrary = 1)
            WHERE id = ?;
            """,
            -1, &aggStmt, nil
        )
        guard let aggStmt = aggStmt else { throw "prepare album aggregate failed" }
        defer { sqlite3_finalize(aggStmt) }
        for albumId in affectedAlbumIds {
            bindText(aggStmt, 1, albumId)
            guard sqlite3_step(aggStmt) == SQLITE_DONE else {
                throw "album aggregate update failed for \(albumId)"
            }
            sqlite3_reset(aggStmt)
            sqlite3_clear_bindings(aggStmt)
        }

        // Album-emptied deletion: an album whose last
        // library track was removed — or edited away to another album —
        // disappears; a rebuild would never have built it. Extended rows
        // may still carry the dangling albumId; that matches the rebuild
        // (albums are built from library items only). Checked after
        // aggregates so a same-batch add that repopulated the album
        // keeps it alive.
        if !removals.isEmpty || !adds.isEmpty {
            var countStmt: OpaquePointer?
            sqlite3_prepare_v2(db, "SELECT trackCount FROM albums WHERE id = ?;", -1, &countStmt, nil)
            guard let countStmt = countStmt else { throw "prepare album count failed" }
            defer { sqlite3_finalize(countStmt) }
            for albumId in affectedAlbumIds {
                bindText(countStmt, 1, albumId)
                if sqlite3_step(countStmt) == SQLITE_ROW, sqlite3_column_int(countStmt, 0) == 0 {
                    try execBind(db, "DELETE FROM albums WHERE id = ?;", albumId)
                    emptiedAlbums.append(albumId)
                }
                sqlite3_reset(countStmt)
                sqlite3_clear_bindings(countStmt)
            }
        }

        // --- Album-favorite column writes (no ripple into derived
        // state). Deleted/emptied albums tolerate a 0-row hit.
        for albumId in albumFavAdds {
            try execBind(db, "UPDATE albums SET isLoved = 1 WHERE id = ?;", albumId)
        }
        for albumId in albumFavRemovals {
            try execBind(db, "UPDATE albums SET isLoved = 0 WHERE id = ?;", albumId)
        }

        // --- Extended-junk pass (rebuild parity): an extended row kept
        // by ZERO playlists is unreachable and gets dropped, exactly
        // like the rebuild's post-filter. Runs only when memberships
        // moved.
        if !playlistUpserts.isEmpty || !playlistRemovals.isEmpty {
            let memberIds = try allPlaylistMemberIds()

            var extScan: OpaquePointer?
            sqlite3_prepare_v2(db, "SELECT id FROM songs WHERE inLibrary = 0;", -1, &extScan, nil)
            guard let extScan = extScan else { throw "prepare extended scan failed" }
            var junk: [String] = []
            while sqlite3_step(extScan) == SQLITE_ROW {
                if let c = sqlite3_column_text(extScan, 0) {
                    let id = String(cString: c)
                    if !memberIds.contains(id) { junk.append(id) }
                }
            }
            sqlite3_finalize(extScan)
            for id in junk {
                try execBind(db, "DELETE FROM songs WHERE id = ?;", id)
            }
            extendedJunkCount = junk.count
        }

        // --- New fingerprint baseline, atomic with the playlist writes.
        if let blob = delta.playlistBlob {
            var blobStmt: OpaquePointer?
            guard sqlite3_prepare_v2(db, "INSERT OR REPLACE INTO metadata (key, value) VALUES ('asPlaylistFingerprints', ?);", -1, &blobStmt, nil) == SQLITE_OK, let blobStmt = blobStmt else {
                throw "prepare blob write failed"
            }
            bindText(blobStmt, 1, blob)
            let rc = sqlite3_step(blobStmt)
            sqlite3_finalize(blobStmt)
            guard rc == SQLITE_DONE else { throw "blob write failed (rc=\(rc))" }
        }

        // Informational stamp (rebuilds recreate metadata without it;
        // that's fine — it only says "a delta ran after the last rebuild")
        let now = ISO8601DateFormatter().string(from: Date())
        try exec(db, "INSERT OR REPLACE INTO metadata (key, value) VALUES ('lastDeltaAt', '\(now)');")

        try exec(db, "COMMIT;")

        // Consumed — remove so a later listener bug can't re-apply stale rows.
        try? FileManager.default.removeItem(atPath: deltaPath)

        // Artwork for CREATED albums: without this, new albums would
        // never get covers, since adds no longer trigger a rebuild.
        // Best-effort, outside the transaction — a miss just leaves the
        // album coverless until a later rebuild's missing-artwork pass
        // retries it.
        var artworkCount = 0
        if !createdAlbums.isEmpty {
            let dir = (outputPath as NSString).deletingLastPathComponent
            let artworkDir = (dir as NSString).appendingPathComponent("artwork")
            try? FileManager.default.createDirectory(atPath: artworkDir, withIntermediateDirectories: true)
            for (albumId, samplePid) in createdAlbums {
                if fetchArtworkViaAppleScript(trackPid: samplePid, albumId: albumId,
                                              artworkDir: artworkDir, outputPath: outputPath) {
                    artworkCount += 1
                }
            }
        }

        // Emptied albums lose their artwork file too (one file per
        // album id). Best-effort, post-commit.
        if !emptiedAlbums.isEmpty {
            let dir = (outputPath as NSString).deletingLastPathComponent
            let artworkDir = (dir as NSString).appendingPathComponent("artwork")
            for albumId in emptiedAlbums {
                try? FileManager.default.removeItem(atPath: "\(artworkDir)/\(albumId).jpg")
            }
        }

        // Wholesale derived-state refresh (creditNames, canonical artists,
        // song/album FTS) — only needed when song rows changed
        // structurally; pure column deltas (ratings/favorites/plays)
        // touch no index by design. Runs its own transactions;
        // failure self-heals per its contract.
        if !adds.isEmpty || !removals.isEmpty || !extendedAdds.isEmpty || extendedJunkCount > 0 {
            refreshCanonicalArtistsAfterEdit(db, dbPath: outputPath)
        }
        // playlists_fts is external-content like the others; one rebuild
        // statement re-derives it after playlist row changes.
        if !playlistUpserts.isEmpty || !playlistRemovals.isEmpty {
            try? exec(db, "INSERT INTO playlists_fts(playlists_fts) VALUES('rebuild');")
        }

        var summary = "applied deltas: \(delta.ratings.count) ratings, \(delta.favorites.count) favorites, "
            + "\(delta.plays.count) plays, \(affectedAlbumIds.count) album aggregates"
        if !adds.isEmpty {
            summary += ", \(adds.count) adds (\(joinedAlbumCount) albums joined, \(createdAlbums.count) created, \(artworkCount) artwork)"
        }
        if !removals.isEmpty {
            summary += ", \(removals.count) removals (\(deletedCount) deleted, \(transitionedCount) → extended, \(emptiedAlbums.count) albums emptied)"
        }
        if !playlistUpserts.isEmpty || !playlistRemovals.isEmpty {
            summary += ", \(playlistUpserts.count) playlist upserts, \(playlistRemovals.count) playlist removals"
                + ", \(extendedAdds.count) extended ingested, \(extendedJunkCount) extended junk pruned"
        }
        if !albumFavAdds.isEmpty || !albumFavRemovals.isEmpty {
            summary += ", album favorites +\(albumFavAdds.count)/-\(albumFavRemovals.count)"
        }
        logSyncFromSwift(outputPath: outputPath, "[delta] \(summary)")
        return summary
    } catch {
        try? exec(db, "ROLLBACK;")
        logSyncFromSwift(outputPath: outputPath, "[delta] FAILED (rolled back): \(error)")
        throw error
    }
}
