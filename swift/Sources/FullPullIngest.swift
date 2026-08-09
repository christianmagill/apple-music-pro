import Foundation
import RaycastSwiftMacros
import SQLite3

// Full-AppleScript library engine — the full-resync/rebuild path.
//
// The JXA full pull (assets/gate-reads.jxa.js `fullpull` mode) writes a
// complete library snapshot — every track column, per-playlist
// memberships, extended-track rows, playlist fingerprints — and this
// file turns it into LibraryData: per-group aggregation → artist
// resolution rules 1-3 → merge by synthesized (title, resolved artist)
// identity. These semantics were inherited verbatim from the deleted
// ITLibrary walk (a cross-engine oracle validated the swap before the
// walk and its framework were removed); this engine is now the
// authority the delta path (DeltaApply.swift) must mirror.
//
// Differences from the old ITLibrary engine, by design:
//   - Favorited albums come from the snapshot's albumFavorited column
//     (no separate AppleScript favorites read).
//   - The playlist-fingerprint blob rides the snapshot (no capture
//     subprocess).
//   - Artwork is fetched via AppleScript per MISSING album only
//     (fetchArtworkViaAppleScript) — normal reconciles need ~none.

struct FullPullTracks: Codable {
    @NullPatchedArray var pids: [String]
    @NullPatchedArray var titles: [String]
    @NullPatchedArray var artists: [String]
    @NullPatchedArray var albums: [String]
    let albumArtists: [String?]
    @NullPatchedArray var trackNumbers: [Int]
    @NullPatchedArray var discNumbers: [Int]
    // nil-preserving: songs.duration is nullable all the way to the DB.
    let durations: [Double?]
    @NullPatchedArray var ratings: [Int]
    @NullPatchedArray var ratingKinds: [String]
    @NullPatchedArray var favs: [Bool]
    @NullPatchedArray var albumFavs: [Bool]
    @NullPatchedArray var playCounts: [Int]
    let playDates: [Int?]
    let dateAddeds: [Int?]
    let modDates: [Int?]
    let releaseDates: [Int?]
    @NullPatchedArray var years: [Int]
    @NullPatchedArray var reportedCounts: [Int]
    @NullPatchedArray var mediaKinds: [String]
}

struct FullPullPlaylist: Codable {
    let id: String
    let name: String
    let kind: String
    let parentId: String?
    let trackIds: [String]
}

struct FullPullExtendedRow: Codable {
    @NullDefaulted var title: String
    @NullDefaulted var artist: String
    @NullDefaulted var album: String
    @NullDefaulted var albumArtist: String
    @NullDefaulted var trackNumber: Int
    @NullDefaulted var discNumber: Int
    // nil-preserving: songs.duration is nullable all the way to the DB.
    let duration: Double?
    @NullDefaulted var rating: Int
    @NullDefaulted var isLoved: Int
    @NullDefaulted var playCount: Int
    let playedDate: Int?
    let modifiedDate: Int?
    let releaseDate: Int?
    @NullDefaulted var year: Int
}

struct FullPullSnapshot: Codable {
    let v: Int
    let guardOk: Bool
    let tracks: FullPullTracks
    let playlists: [FullPullPlaylist]
    let extended: [String: FullPullExtendedRow]
    let fingerprints: FingerprintBlob
    /// Pre-serialized fingerprint blob, produced by the SAME JS that the
    /// gate runs. Stored verbatim: the gate's order tripwire reads blob
    /// KEY ORDER as the collection-order baseline, and round-tripping
    /// through Swift Dictionary + JSONEncoder randomizes it — which
    /// planted a guaranteed-spurious playlistOrder=moved delta on the
    /// first gate after every rebuild (found 2026-08-02). Optional so
    /// an older snapshot (or a worker fallback shape) degrades to the
    /// re-encode path instead of failing the rebuild.
    let fingerprintsJson: String?
    struct FingerprintBlob: Codable {
        let v: Int
        // Raw pass-through; stored verbatim as the baseline.
        let playlists: [String: [JSONAny]]
    }
}

/// Minimal any-JSON cell for the fingerprint arrays (string|number).
struct JSONAny: Codable {
    let string: String?
    let number: Double?
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let s = try? c.decode(String.self) {
            string = s
            number = nil
        } else {
            number = try? c.decode(Double.self)
            string = nil
        }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        if let s = string { try c.encode(s) } else if let n = number { try c.encode(n) } else { try c.encodeNil() }
    }
}

private func isoFromEpoch(_ epoch: Int?, _ fmt: ISO8601DateFormatter) -> String? {
    guard let epoch = epoch else { return nil }
    return fmt.string(from: Date(timeIntervalSince1970: TimeInterval(epoch)))
}

/// Round an AppleScript duration to ms precision: AS returns 32-bit
/// float noise (237.7729949951172 for a true 237.773), and delta rows
/// must be byte-identical to rebuild rows or the gate would see drift.
private func roundMs(_ d: Double) -> Double {
    return (d * 1000).rounded() / 1000
}

/// Build LibraryData from a full-pull snapshot via two-phase
/// aggregation: phase 1 groups by raw (albumTitle, explicit album-artist
/// tag), phase 2 merges groups that resolve to the same synthesized
/// album identity. `artworkSamplePids` maps each album id to one member
/// track pid, for the per-missing-album AppleScript artwork pass.
func readLibraryFromSnapshot(_ snap: FullPullSnapshot, dbPath: String, timer: PhaseTimer)
    -> (LibraryData, favoritedAlbumCount: Int, artworkSamplePids: [String: String])
{
    let fmt = ISO8601DateFormatter()
    let t = snap.tracks
    let n = t.pids.count

    // Sticky dateAdded: a handful of cloud tracks (5/38.9k measured)
    // return NO dateAdded via AppleScript even though ITLibrary knew it —
    // carry the previous db's value forward rather than losing it (same
    // sticky policy §7 used for explicitness). Missing old db (first
    // hydration) → stays null, sorts last, honest absence.
    var stickyDateAdded: [String: String] = [:]
    if FileManager.default.fileExists(atPath: dbPath), let oldDb = try? openDatabase(dbPath) {
        var q: OpaquePointer?
        sqlite3_prepare_v2(oldDb, "SELECT id, dateAdded FROM songs WHERE dateAdded IS NOT NULL AND inLibrary = 1;", -1, &q, nil)
        if let q = q {
            while sqlite3_step(q) == SQLITE_ROW {
                if let i = sqlite3_column_text(q, 0), let d = sqlite3_column_text(q, 1) {
                    stickyDateAdded[String(cString: i)] = String(cString: d)
                }
            }
            sqlite3_finalize(q)
        }
        sqlite3_close(oldDb)
    }

    var songs: [SongData] = []
    songs.reserveCapacity(n + snap.extended.count)
    var songFallbackAlbumIds: [String] = []
    songFallbackAlbumIds.reserveCapacity(n)

    // Phase 1: aggregate per raw group key (albumTitle + explicit tag).
    // Same-album tracks share both; differently-tagged editions of one
    // title stay separate here and MERGE in phase 2 iff they resolve to
    // the same artist.
    var albumMap: [String: AlbumAggregateData] = [:]
    var groupLoved = Set<String>()
    var groupSamplePid: [String: String] = [:]

    for i in 0..<n {
        guard t.mediaKinds[i] == "song" else { continue }
        // A pid-less row is unidentifiable — skip it rather than keying
        // albums/songs on an empty id (null-patched from a ghost track).
        guard !t.pids[i].isEmpty else { continue }
        let albumTitle = t.albums[i]
        guard albumTitle != "Voice Memos" else { continue }
        let artistName = t.artists[i]
        let albumArtistTag = t.albumArtists[i] ?? ""
        let groupKey = albumTitle.isEmpty ? "\u{2}pid:\(t.pids[i])" : albumTitle.lowercased() + "\u{1F}" + albumArtistTag.lowercased()

        let releaseDateStr: String? = isoFromEpoch(t.releaseDates[i], fmt)
            ?? (t.years[i] > 0 ? String(format: "%04d-01-01T00:00:00Z", t.years[i]) : nil)
        let playedStr = isoFromEpoch(t.playDates[i], fmt)
        let addedStr = isoFromEpoch(t.dateAddeds[i], fmt) ?? stickyDateAdded[t.pids[i]]
        let modStr = isoFromEpoch(t.modDates[i], fmt)

        if albumMap[groupKey] == nil {
            albumMap[groupKey] = AlbumAggregateData(
                title: albumTitle, artist: "", artistId: "", totalCount: 0,
                reportedTrackCountByDisc: [:], isLoved: false, totalPlayCount: 0,
                lastPlayedDate: nil, dateAdded: nil, releaseDate: nil,
                explicitAlbumArtist: nil, trackArtistsStripped: [:]
            )
        }
        var entry = albumMap[groupKey]!
        entry.totalCount += 1
        entry.totalPlayCount += t.playCounts[i]
        let disc = t.discNumbers[i]
        entry.reportedTrackCountByDisc[disc] = max(entry.reportedTrackCountByDisc[disc] ?? 0, t.reportedCounts[i])
        if let pd = t.playDates[i] {
            let d = Date(timeIntervalSince1970: TimeInterval(pd))
            if entry.lastPlayedDate == nil || d > entry.lastPlayedDate! { entry.lastPlayedDate = d }
        }
        if let da = t.dateAddeds[i] {
            let d = Date(timeIntervalSince1970: TimeInterval(da))
            if entry.dateAdded == nil || d < entry.dateAdded! { entry.dateAdded = d }
        }
        if let rd = releaseDateStr {
            if entry.releaseDate == nil || rd < entry.releaseDate! { entry.releaseDate = rd }
        }
        if entry.explicitAlbumArtist == nil, !albumArtistTag.isEmpty {
            entry.explicitAlbumArtist = albumArtistTag
        }
        if !artistName.isEmpty {
            let stripped = stripFeaturedArtists(artistName)
            if !stripped.isEmpty, entry.trackArtistsStripped[stripped.lowercased()] == nil {
                entry.trackArtistsStripped[stripped.lowercased()] = stripped
            }
        }
        albumMap[groupKey] = entry
        if t.albumFavs[i] { groupLoved.insert(groupKey) }
        if groupSamplePid[groupKey] == nil { groupSamplePid[groupKey] = t.pids[i] }

        songs.append(SongData(
            id: t.pids[i], title: t.titles[i], artist: artistName, album: albumTitle,
            albumId: groupKey, // placeholder → remapped post-merge
            trackNumber: t.trackNumbers[i], discNumber: disc,
            duration: t.durations[i].map(roundMs),
            rating: t.ratingKinds[i] == "computed" ? 0 : t.ratings[i],
            isLoved: t.favs[i],
            playCount: t.playCounts[i], lastPlayedDate: playedStr,
            dateAdded: addedStr, modifiedDate: modStr,
            releaseDate: releaseDateStr, inLibrary: true
        ))
        songFallbackAlbumIds.append(
            albumTitle.isEmpty
                ? "\u{2}pid:\(t.pids[i])"
                : synthesizeAlbumId(title: albumTitle, artist: {
                    if !albumArtistTag.isEmpty { return albumArtistTag }
                    return stripFeaturedArtists(artistName)
                }())
        )
    }
    timer.mark("aggregate")

    // Album-artist resolution rules 1-3: explicit tag wins, else the
    // single distinct (featured-stripped) track artist, else "Various
    // Artists". The delta path mirrors these (DeltaApply.swift).
    for (key, var info) in albumMap {
        let resolvedName: String
        if let explicit = info.explicitAlbumArtist, !explicit.isEmpty {
            resolvedName = explicit
        } else if info.trackArtistsStripped.count == 1, let single = info.trackArtistsStripped.values.first {
            resolvedName = single
        } else if info.trackArtistsStripped.count > 1 {
            resolvedName = "Various Artists"
        } else {
            resolvedName = ""
        }
        info.artist = resolvedName
        info.artistId = resolvedName.isEmpty ? "" : synthesizeArtistId(resolvedName)
        albumMap[key] = info
    }

    // Phase 2: merge by synthesized identity.
    var groupToSynthId: [String: String] = [:]
    var merged: [String: AlbumAggregateData] = [:]
    var mergedLoved = Set<String>()
    var mergedSamplePid: [String: String] = [:]
    for (key, info) in albumMap {
        let synthId: String
        if info.title.isEmpty {
            // Untitled one-offs keep a per-track key: strip the sentinel
            // prefix to the bare pid.
            synthId = String(key.dropFirst("\u{2}pid:".count))
        } else {
            synthId = synthesizeAlbumId(title: info.title, artist: info.artist)
        }
        groupToSynthId[key] = synthId
        if groupLoved.contains(key) { mergedLoved.insert(synthId) }
        if mergedSamplePid[synthId] == nil { mergedSamplePid[synthId] = groupSamplePid[key] }
        if var existing = merged[synthId] {
            existing.totalCount += info.totalCount
            existing.totalPlayCount += info.totalPlayCount
            for (disc, cnt) in info.reportedTrackCountByDisc {
                existing.reportedTrackCountByDisc[disc] = max(existing.reportedTrackCountByDisc[disc] ?? 0, cnt)
            }
            if let lpd = info.lastPlayedDate, existing.lastPlayedDate == nil || lpd > existing.lastPlayedDate! {
                existing.lastPlayedDate = lpd
            }
            if let da = info.dateAdded, existing.dateAdded == nil || da < existing.dateAdded! {
                existing.dateAdded = da
            }
            if let rd = info.releaseDate, existing.releaseDate == nil || rd < existing.releaseDate! {
                existing.releaseDate = rd
            }
            merged[synthId] = existing
        } else {
            merged[synthId] = info
        }
    }
    for i in songs.indices {
        songs[i].albumId = groupToSynthId[songs[i].albumId] ?? songFallbackAlbumIds[i]
    }
    timer.mark("mergeResolve")

    // Extended rows (inLibrary = 0; dateAdded ← modificationDate —
    // extended tracks have no addedDate, and modificationDate records
    // first entry into the cloud library; album resolved but never
    // aggregated).
    var memberIds = Set<String>()
    for p in snap.playlists { memberIds.formUnion(p.trackIds) }
    for (pid, e) in snap.extended {
        guard memberIds.contains(pid) else { continue } // junk rule
        guard e.album != "Voice Memos" else { continue }
        let modStr = isoFromEpoch(e.modifiedDate, fmt)
        let releaseStr: String? = isoFromEpoch(e.releaseDate, fmt)
            ?? (e.year > 0 ? String(format: "%04d-01-01T00:00:00Z", e.year) : nil)
        let fallbackArtist = !e.albumArtist.isEmpty ? e.albumArtist : stripFeaturedArtists(e.artist)
        let albumId = e.album.isEmpty ? pid : synthesizeAlbumId(title: e.album, artist: fallbackArtist)
        songs.append(SongData(
            id: pid, title: e.title, artist: e.artist, album: e.album,
            albumId: albumId, trackNumber: e.trackNumber, discNumber: e.discNumber,
            duration: e.duration.map(roundMs), rating: e.rating, isLoved: e.isLoved == 1,
            playCount: e.playCount, lastPlayedDate: isoFromEpoch(e.playedDate, fmt),
            dateAdded: modStr, modifiedDate: modStr,
            releaseDate: releaseStr, inLibrary: false
        ))
    }
    timer.mark("extended")

    var albums: [AlbumData] = []
    var favoritedAlbumCount = 0
    for (synthId, info) in merged {
        let isLoved = mergedLoved.contains(synthId)
        if isLoved { favoritedAlbumCount += 1 }
        albums.append(AlbumData(
            id: synthId, title: info.title, artist: info.artist, artistId: info.artistId,
            trackCount: info.totalCount,
            reportedTrackCount: info.reportedTrackCountByDisc.values.reduce(0, +),
            isLoved: isLoved, totalPlayCount: info.totalPlayCount,
            lastPlayedDate: info.lastPlayedDate.map { fmt.string(from: $0) },
            dateAdded: info.dateAdded.map { fmt.string(from: $0) },
            releaseDate: info.releaseDate
        ))
    }
    albums.sort { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }

    var playlists: [PlaylistData] = []
    for p in snap.playlists {
        playlists.append(PlaylistData(id: p.id, title: p.name, trackIds: p.kind == "folder" ? [] : p.trackIds, parentId: p.parentId, kind: p.kind))
    }
    playlists.sort { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }
    timer.mark("build")

    return (
        LibraryData(songs: songs, albums: albums, playlists: playlists, artworkCount: 0),
        favoritedAlbumCount,
        mergedSamplePid
    )
}


/// Spawn the JXA full pull (assets/gate-reads.jxa.js fullpull) and wait.
/// Requires Music running (§11.4: sync defers while closed — callers see
/// the throw and retry later). Returns the snapshot path.
func runFullPull(outputPath: String, assetsDir: String) throws -> String {
    guard musicAppRunning() else {
        throw "Music.app must be running for a library sync (deferred until launch)"
    }
    let jxaPath = (assetsDir as NSString).appendingPathComponent("gate-reads.jxa.js")
    guard FileManager.default.fileExists(atPath: jxaPath) else {
        throw "gate-reads.jxa.js missing at \(jxaPath)"
    }
    let snapshotPath = NSTemporaryDirectory() + "fullpull-\(ProcessInfo.processInfo.processIdentifier).json"
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
    p.arguments = ["-l", "JavaScript", jxaPath, "fullpull", snapshotPath]
    let outPipe = Pipe()
    let errPipe = Pipe()
    p.standardOutput = outPipe
    p.standardError = errPipe
    var outData = Data()
    var errData = Data()
    let ioGroup = DispatchGroup()
    ioGroup.enter()
    DispatchQueue.global().async { outData = outPipe.fileHandleForReading.readDataToEndOfFile(); ioGroup.leave() }
    ioGroup.enter()
    DispatchQueue.global().async { errData = errPipe.fileHandleForReading.readDataToEndOfFile(); ioGroup.leave() }
    try p.run()
    // Full pull measured ~27s idle; Music-busy degradation observed up to
    // ~3x on the gate's smaller sweeps. 240s = genuinely stuck.
    let deadline = Date().addingTimeInterval(240)
    while p.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.2) }
    if p.isRunning {
        p.terminate()
        Thread.sleep(forTimeInterval: 0.5)
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        p.waitUntilExit()
        _ = ioGroup.wait(timeout: .now() + 2)
        throw "full pull exceeded 240s (Music unresponsive)"
    }
    p.waitUntilExit()
    _ = ioGroup.wait(timeout: .now() + 2)
    guard p.terminationStatus == 0 else {
        let err = String(data: errData, encoding: .utf8) ?? ""
        throw "full pull failed: \(err.prefix(300))"
    }
    let summary = String(data: outData, encoding: .utf8) ?? ""
    logSyncFromSwift(outputPath: outputPath, "[fullpull] \(summary.trimmingCharacters(in: .whitespacesAndNewlines))")
    return snapshotPath
}

/// Pre-swap drift summary: diff the freshly built db against the prior
/// live db and log what the incremental path (gate + deltas) let drift.
/// This is the "is the weekly reconciler earning its keep" instrument
/// (2026-07-31) — a persistent `drift: none` across reconciles is the
/// evidence that would justify stretching the 7-day cadence; nonzero
/// counts name the gate blind spot that leaked. Diagnostic only: any
/// failure here logs and returns — it must never fail the rebuild.
///
/// Tolerances mirror the gate/oracle equivalence rules, NOT exact
/// compares: date columns tolerate the ±3600s JXA date-bridge artifact
/// (direction-nondeterministic, raw values written — two AS pulls of
/// the SAME unchanged track can legitimately differ by exactly 1h);
/// playlist parentId compares ''-as-NULL (the two styles are one
/// state). CAVEAT for reading results: changes landing mid-rebuild
/// (after the prior db's last delta but visible to the full pull) count
/// as "drift" here even though the delta path simply hadn't seen them
/// yet — on a busy library, read nonzero counts alongside sync.log
/// timing before blaming the gate.
private func summarizeDriftFromPrior(newDb: OpaquePointer, priorDbPath: String, outputPath: String) {
    guard FileManager.default.fileExists(atPath: priorDbPath) else { return }
    let escapedPath = priorDbPath.replacingOccurrences(of: "'", with: "''")
    do {
        try exec(newDb, "ATTACH DATABASE '\(escapedPath)' AS prior;")
    } catch {
        logSyncFromSwift(outputPath: outputPath, "[drift] prior db attach failed — summary skipped: \(error)")
        return
    }
    defer { try? exec(newDb, "DETACH DATABASE prior;") }

    /// Run a single-row query and return its integer columns (nil on any error).
    func intRow(_ sql: String) -> [Int]? {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(newDb, sql, -1, &stmt, nil) == SQLITE_OK, let s = stmt else { return nil }
        defer { sqlite3_finalize(s) }
        guard sqlite3_step(s) == SQLITE_ROW else { return nil }
        return (0..<sqlite3_column_count(s)).map { Int(sqlite3_column_int64(s, $0)) }
    }

    // Exact column: NULL-safe inequality. Date column: equal when both
    // NULL, both parse within 3600s, or the raw strings match; drift when
    // exactly one side is NULL or the parsed gap exceeds the bridge hour.
    func exactExpr(_ col: String) -> String { "SUM(m.\(col) IS NOT o.\(col))" }
    func dateExpr(_ col: String) -> String {
        """
        SUM(CASE WHEN m.\(col) IS o.\(col) THEN 0 \
        WHEN m.\(col) IS NULL OR o.\(col) IS NULL THEN 1 \
        WHEN abs(strftime('%s', m.\(col)) - strftime('%s', o.\(col))) <= 3600 THEN 0 \
        ELSE 1 END)
        """
    }

    struct TableSpec {
        let table: String
        let exact: [String]
        let dates: [String]
        let parentIdStyle: Bool // playlists: compare NULLIF(parentId,'')
    }
    let specs = [
        TableSpec(table: "songs",
                  exact: ["title", "artist", "album", "albumId", "trackNumber", "discNumber",
                          "duration", "rating", "isLoved", "playCount", "inLibrary", "creditNames"],
                  dates: ["lastPlayedDate", "dateAdded", "modifiedDate", "releaseDate"],
                  parentIdStyle: false),
        TableSpec(table: "albums",
                  exact: ["title", "artist", "artistId", "trackCount", "reportedTrackCount",
                          "isLoved", "totalPlayCount", "memberNames"],
                  dates: ["lastPlayedDate", "dateAdded", "releaseDate"],
                  parentIdStyle: false),
        TableSpec(table: "playlists",
                  exact: ["title", "trackIds", "kind"],
                  dates: [],
                  parentIdStyle: true),
    ]

    var total = 0
    var parts: [String] = []
    var colDiffs: [String: Int] = [:]
    var rowChurn: [String: Int] = [:]

    for spec in specs {
        let added = intRow("""
            SELECT COUNT(*) FROM main.\(spec.table) m \
            WHERE NOT EXISTS (SELECT 1 FROM prior.\(spec.table) o WHERE o.id = m.id)
            """)?.first ?? -1
        let removed = intRow("""
            SELECT COUNT(*) FROM prior.\(spec.table) o \
            WHERE NOT EXISTS (SELECT 1 FROM main.\(spec.table) m WHERE m.id = o.id)
            """)?.first ?? -1

        var exprs = spec.exact.map(exactExpr) + spec.dates.map(dateExpr)
        if spec.parentIdStyle {
            exprs.append("SUM(NULLIF(m.parentId,'') IS NOT NULLIF(o.parentId,''))")
        }
        let colNames = spec.exact + spec.dates + (spec.parentIdStyle ? ["parentId"] : [])
        let sums = intRow("""
            SELECT \(exprs.joined(separator: ", ")) \
            FROM main.\(spec.table) m JOIN prior.\(spec.table) o ON o.id = m.id
            """) ?? []

        if added != 0 || removed != 0 {
            rowChurn["\(spec.table)Added"] = added
            rowChurn["\(spec.table)Removed"] = removed
        }
        total += max(added, 0) + max(removed, 0)
        var tableParts: [String] = []
        if added != 0 || removed != 0 { tableParts.append("+\(added)/-\(removed) rows") }
        for (i, name) in colNames.enumerated() where i < sums.count && sums[i] != 0 {
            colDiffs["\(spec.table).\(name)"] = sums[i]
            total += sums[i]
            tableParts.append("\(name)=\(sums[i])")
        }
        if !tableParts.isEmpty { parts.append("\(spec.table): \(tableParts.joined(separator: " "))") }
    }

    let summary = total == 0 ? "none" : parts.joined(separator: "; ")
    logSyncFromSwift(outputPath: outputPath, "[drift] vs prior db: \(summary)")
    var event: [String: Any] = ["type": "drift", "total": total]
    if !colDiffs.isEmpty { event["cols"] = colDiffs }
    if !rowChurn.isEmpty { event["rows"] = rowChurn }
    appendSyncEvent(outputPath: outputPath, event)
}

/// The full-AppleScript library engine — fetchLibrary's body: full
/// pull → aggregate → build a fresh db beside the live one → verify →
/// atomic swap → artwork backfill.
func runASLibraryEngine(outputPath: String, artworkDir: String, skipExistingArtwork: Bool, skipAllArtwork: Bool) async throws -> String {
    let prefs = ListenerPrefs.read(from: ListenerPrefs.filePath(libraryDbPath: outputPath))
    setSwiftLoggingEnabled(prefs.debugModeOrFalse)
    guard let assetsDir = prefs.assetsDir, !assetsDir.isEmpty else {
        throw "assetsDir missing from listener prefs — cannot run the AS engine"
    }

    let lockPath = outputPath + ".lock"
    let heartbeat = RebuildHeartbeat(lockPath: lockPath)
    heartbeat.start()
    defer { heartbeat.stop() }

    let phaseTimer = PhaseTimer()
    let snapshotPath = try runFullPull(outputPath: outputPath, assetsDir: assetsDir)
    defer { try? FileManager.default.removeItem(atPath: snapshotPath) }
    phaseTimer.mark("fullPull")

    let rawData = try Data(contentsOf: URL(fileURLWithPath: snapshotPath))
    let snap = try JSONDecoder().decode(FullPullSnapshot.self, from: rawData)
    guard snap.guardOk else {
        throw "full pull guard failed (library changed mid-read) — retry later"
    }
    phaseTimer.mark("decode")

    // Fingerprint blob: prefer the JS-serialized string VERBATIM — key
    // order is the gate's collection-order baseline, and a Swift
    // Dictionary re-encode randomizes it (one spurious order-moved
    // delta per rebuild; fixed 2026-08-02). Fallback re-encode kept for
    // old snapshots; representation nuances (94 vs 94.0) are moot
    // either way: the gate compares PARSED values, never strings —
    // only KEY ORDER is order-sensitive.
    var blobString: String? = snap.fingerprintsJson
    if blobString == nil, let fpData = try? JSONEncoder().encode(snap.fingerprints) {
        blobString = String(data: fpData, encoding: .utf8)
    }

    let (data, favoritedAlbumCount, samplePids) = readLibraryFromSnapshot(snap, dbPath: outputPath, timer: phaseTimer)

    let tmpPath = outputPath + ".tmp"
    try? FileManager.default.removeItem(atPath: tmpPath)
    let db = try openDatabase(tmpPath)
    try exec(db, "PRAGMA journal_mode=DELETE;")
    try exec(db, "PRAGMA synchronous=NORMAL;")
    try createSchema(db)
    phaseTimer.mark("dbSetup")
    try bulkInsert(db, songs: data.songs, albums: data.albums, playlists: data.playlists, libraryDbPath: outputPath, timer: phaseTimer)
    try runMigrations(db: db, oldDbPath: outputPath, timer: phaseTimer)
    let trackCountMismatches = try writeMetadata(db, songCount: data.songs.count, playlistFingerprintBlob: blobString)
    phaseTimer.mark("writeMetadata")

    let expectedSongs = data.songs.count
    let expectedAlbums = data.albums.count
    let actualSongs = countTableRows(db, "songs")
    let actualAlbums = countTableRows(db, "albums")
    logSyncFromSwift(outputPath: outputPath, "[rebuild-as] verified before swap — songs=\(actualSongs)/\(expectedSongs), albums=\(actualAlbums)/\(expectedAlbums)")
    if actualSongs != expectedSongs || actualAlbums != expectedAlbums {
        sqlite3_close(db)
        try? FileManager.default.removeItem(atPath: tmpPath)
        throw "AS-engine sanity check failed: songs=\(actualSongs)/\(expectedSongs) albums=\(actualAlbums)/\(expectedAlbums). Old DB preserved."
    }
    // Drift instrument (2026-07-31, remove once the cadence question is
    // answered): both dbs exist right here — the prior live db still at
    // outputPath, the verified new one open at tmpPath — so this is the
    // one free moment to measure what the incremental path missed.
    summarizeDriftFromPrior(newDb: db, priorDbPath: outputPath, outputPath: outputPath)
    phaseTimer.mark("driftSummary")
    sqlite3_close(db)
    try? FileManager.default.removeItem(atPath: outputPath)
    try FileManager.default.moveItem(atPath: tmpPath, toPath: outputPath)
    phaseTimer.mark("finalize")

    // Artwork: AS reads for MISSING albums only (≈0 on routine
    // reconciles; bounded per run so a cold artwork dir converges over a
    // few reconciles instead of wedging one).
    var artworkFetched = 0
    if !skipAllArtwork {
        try? FileManager.default.createDirectory(atPath: artworkDir, withIntermediateDirectories: true)
        var missing = data.albums.filter { album in
            findArtworkPath(albumId: album.id, artworkDir: artworkDir) == nil || !skipExistingArtwork
        }
        let cap = 500
        if missing.count > cap {
            logSyncFromSwift(outputPath: outputPath, "[rebuild-as] artwork backfill capped at \(cap)/\(missing.count) this run")
            missing = Array(missing.prefix(cap))
        }
        for album in missing {
            guard let samplePid = samplePids[album.id] else { continue }
            if fetchArtworkViaAppleScript(trackPid: samplePid, albumId: album.id, artworkDir: artworkDir, outputPath: outputPath) {
                artworkFetched += 1
            }
        }
        // Orphan prune (same rule as the walk's).
        let validIds = Set(data.albums.map { $0.id })
        if let files = try? FileManager.default.contentsOfDirectory(atPath: artworkDir) {
            for f in files where f.hasSuffix(".jpg") && !validIds.contains(String(f.dropLast(4))) {
                try? FileManager.default.removeItem(atPath: "\(artworkDir)/\(f)")
            }
        }
    }
    phaseTimer.mark("artwork")
    heartbeat.stop()

    // Phase-timings side file — Profile Rebuild renders this.
    let timings = PhaseTimings(
        recordedAt: ISO8601DateFormatter().string(from: Date()),
        totalMs: phaseTimer.totalMs,
        phases: phaseTimer.phasesDict,
        favoritesReadMs: 0
    )
    _ = timings.writeAtomic(to: PhaseTimings.filePath(libraryDbPath: outputPath))

    let lovedSongCount = data.songs.filter { $0.isLoved }.count
    let result = "AS-engine: cached \(data.songs.count) songs, \(data.albums.count) albums, \(data.playlists.count) playlists (\(lovedSongCount) loved songs, \(favoritedAlbumCount) loved albums, \(artworkFetched) artwork fetched, \(trackCountMismatches) trackCount mismatches)"
    logSyncFromSwift(outputPath: outputPath, "[rebuild-as] \(result) — phases: \(phaseTimer.summaryString)")
    return result
}
