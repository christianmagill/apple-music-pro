import XCTest
import Foundation
import SQLite3
@testable import AppleMusicLibrary

/// The aliasing invariant, made executable: any two names of the same alias
/// group are interchangeable — a query using an alias name must surface the
/// group's OWN albums and songs with the same match score as the same query
/// using the canonical name (docs/ALIAS-ARTIST-SEARCH.md).
///
/// Content-agnostic: alias groups, their albums, and their songs are read from
/// the library.db under test, so the assertions hold for whatever aliases the
/// user has actually configured. Skips when the library (or any alias group)
/// isn't present. Requires a v20 library (materialized creditNames) — run a
/// rebuild first if the battery was last run pre-v20.
///
///   cd swift && swift test --filter AliasEquivalenceTests
///   LIBRARY_DB=/path/to/library.db swift test --filter AliasEquivalenceTests
final class AliasEquivalenceTests: XCTestCase {

    struct Result: Decodable {
        let type: String
        let id: String
        let title: String
        let artist: String
        let score: Double
        let boosts: BoostDTO
    }
    struct BoostDTO: Decodable { let matchScore: Double }
    struct Response: Decodable { let results: [Result] }

    private func libraryPath() throws -> String {
        let defaultPath = "\(NSHomeDirectory())/Library/Application Support/com.raycast-x.macos/extensions/apple-music-pro/library.db"
        let path = ProcessInfo.processInfo.environment["LIBRARY_DB"] ?? defaultPath
        guard FileManager.default.fileExists(atPath: path) else {
            throw XCTSkip("Library DB not found at \(path). Set LIBRARY_DB to point at one.")
        }
        return path
    }

    private func search(_ db: String, _ query: String) -> [Result] {
        let json = searchLibrary(dbPath: db, query: query, limit: 60, offset: 0,
                                 useSelectionBoost: false, seed: 1, includeExtended: false)
        return (try? JSONDecoder().decode(Response.self, from: Data(json.utf8)))?.results ?? []
    }

    /// Alias groups (≥2 distinct member names) with one album + one song of
    /// the group, read straight from the DB under test.
    private struct AliasGroup {
        let names: [String]
        let albumTitle: String?
        let songTitle: String?
    }

    private func loadAliasGroups(_ path: String) throws -> [AliasGroup] {
        var db: OpaquePointer?
        guard sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let d = db else {
            throw XCTSkip("Cannot open \(path)")
        }
        defer { sqlite3_close(d) }

        // Pre-v20 libraries have no materialized creditNames — the engine's
        // SELECT would error and every probe would come back empty. Skip
        // instead of failing; a rebuild brings the library to v20.
        var vstmt: OpaquePointer?
        if sqlite3_prepare_v2(d, "SELECT value FROM metadata WHERE key = 'schemaVersion';", -1, &vstmt, nil) == SQLITE_OK,
           let v = vstmt {
            defer { sqlite3_finalize(v) }
            if sqlite3_step(v) == SQLITE_ROW, let c = sqlite3_column_text(v, 0),
               Int(String(cString: c)) ?? 0 < 20 {
                throw XCTSkip("Library at \(path) is pre-v20 (schemaVersion \(String(cString: c))) — rebuild before running alias-equivalence probes.")
            }
        }

        var groups: [AliasGroup] = []
        var stmt: OpaquePointer?
        let sql = """
            SELECT ca.member_names,
                   (SELECT a.title FROM albums a
                     JOIN artist_links l ON l.artist_id = a.artistId
                     WHERE l.canonical_id = ca.group_key ORDER BY a.totalPlayCount DESC LIMIT 1),
                   (SELECT s.title FROM songs s
                     JOIN albums a ON a.id = s.albumId
                     JOIN artist_links l ON l.artist_id = a.artistId
                     WHERE l.canonical_id = ca.group_key AND s.inLibrary = 1
                     ORDER BY s.playCount DESC LIMIT 1)
            FROM canonical_artists ca
            WHERE ca.alias_group_id IS NOT NULL;
        """
        guard sqlite3_prepare_v2(d, sql, -1, &stmt, nil) == SQLITE_OK, let s = stmt else {
            throw XCTSkip("alias tables absent")
        }
        defer { sqlite3_finalize(s) }
        while sqlite3_step(s) == SQLITE_ROW {
            let members = String(cString: sqlite3_column_text(s, 0))
            let names = members.components(separatedBy: CREDIT_NAMES_SEPARATOR).filter { !$0.isEmpty }
            // Distinct after normalization — "Malik B" / "Malik B." can't
            // distinguish anything.
            var distinct: [String] = []
            for n in names where !distinct.contains(where: { normalizeCreditName($0) == normalizeCreditName(n) }) {
                distinct.append(n)
            }
            guard distinct.count >= 2 else { continue }
            let albumTitle = sqlite3_column_text(s, 1).map { String(cString: $0) }
            let songTitle = sqlite3_column_text(s, 2).map { String(cString: $0) }
            groups.append(AliasGroup(names: distinct, albumTitle: albumTitle, songTitle: songTitle))
        }
        return groups
    }

    /// For every alias group and every pair of its names: querying
    /// "<entity title> <name>" must surface the entity with the SAME match
    /// score regardless of which name was used.
    func testAliasNamesAreInterchangeable() throws {
        let path = try libraryPath()
        let groups = try loadAliasGroups(path)
        guard !groups.isEmpty else {
            throw XCTSkip("No alias groups with ≥2 distinct names in this library.")
        }

        var checked = 0
        for group in groups {
            let probes: [(title: String, type: String)] =
                [(group.albumTitle, "album"), (group.songTitle, "song")].compactMap { t, ty in
                    t.map { ($0, ty) }
                }
            for (entityTitle, entityType) in probes {
                // Fold the title the way a user would type it (strip
                // parenthesized edition tags: "The Ecstatic (Deluxe)" → the
                // user types "the ecstatic").
                let typedTitle = entityTitle
                    .replacingOccurrences(of: #"\s*[\(\[].*[\)\]]"#, with: "", options: .regularExpression)
                    .trimmingCharacters(in: .whitespaces)
                guard !typedTitle.isEmpty else { continue }

                var found: [(name: String, matchScore: Double)] = []
                for name in group.names {
                    let results = search(path, "\(typedTitle) \(name)")
                    let hit = results.first {
                        $0.type == entityType && $0.title.lowercased().hasPrefix(typedTitle.lowercased())
                    }
                    if let hit { found.append((name, hit.boosts.matchScore)) }
                }

                // Interchangeability: if ANY name surfaces the entity, EVERY
                // name must. Presence is the hard invariant (fetch + gate).
                guard let first = found.first else { continue }
                checked += 1
                XCTAssertEqual(
                    found.count, group.names.count,
                    "\(entityType) \"\(entityTitle)\" surfaced under \(found.map(\.name)) but not under all of \(group.names)"
                )
                // Scores must be in the same band, not bit-identical: different
                // name spellings are different QUERY TEXTS, and token-level
                // dynamics (apostrophes, name length, punctuation) legitimately
                // move precision a little — e.g. "…Rag'n'Bone Man" scores the
                // row 0.83 where the clean short name scores 1.0, alias or no
                // alias. The tolerance catches the real failure mode: an alias
                // name matching only partially/fuzzily (≈0.3–0.6) instead of
                // as a first-class name.
                for f in found.dropFirst() {
                    XCTAssertEqual(
                        f.matchScore, first.matchScore, accuracy: 0.25,
                        "\(entityType) \"\(entityTitle)\": matchScore \(f.matchScore) via \"\(f.name)\" ≠ \(first.matchScore) via \"\(first.name)\" — gap exceeds query-text dynamics; alias likely not scoring as a name"
                    )
                }
            }
        }
        print("[alias-equivalence] verified \(checked) entity/name-set probes across \(groups.count) alias groups")
        XCTAssertGreaterThan(checked, 0, "No group surfaced any probe — likely a pre-v20 library (no materialized creditNames). Rebuild and re-run.")
    }
}
