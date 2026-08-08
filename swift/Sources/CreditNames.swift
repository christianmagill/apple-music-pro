import Foundation
import SQLite3

// MARK: - Credit-name materialization (schema v20)
//
// Makes album/song search alias-aware by materializing, per row, the alias
// names its credit string resolves to. `songs.creditNames` / `albums.memberNames`
// hold a list joined on U+001F (ASCII unit separator — the
// canonical_artists.member_names convention; shells render it as "^_"). Real
// names contain "," and "&", so those can't be the separator; FTS5's unicode61
// tokenizer treats control characters as separators, so the stored form
// indexes cleanly.
//
// The materialization is ADDITIVE: the raw credit string stays stored, indexed,
// and displayed. The names column only ever widens the match surface — a name
// that fails to resolve is a no-op (its literal text is already searchable in
// the raw string), and scoring takes the best single name (never a sum), so
// duplication between the two columns is harmless. See
// docs/ALIAS-ARTIST-SEARCH.md for the invariant and decisions.
//
// Resolution is NORMALIZED EXACT-MATCH only — never fuzzy. A fuzzy mis-link
// would inject a *wrong* artist's aliases (surfacing rows under an unrelated
// alias), which is precisely the overpowering bug the invariant forbids; a
// miss costs nothing. Typo tolerance is the query engine's job, not identity
// resolution's.
//
// Per-credit algorithm (decision #8 in the design doc):
//   1. Whole-string lookup first — protects delimiter-bearing band names
//      ("Earth, Wind & Fire") and lets any alias spelling of a group match
//      whole (the map is keyed by ALL member names, not just display names).
//   2. Only unknown-as-a-whole strings split, via provSplitNames — the SAME
//      function the scorer's name-list model uses, so the rebuild parse and
//      scoring-time split can never disagree. Each fragment resolves or is
//      dropped (its literal is already in the raw string).
//   3. The stored value is the union of resolved groups' member names, minus
//      any name equal (normalized) to the whole raw credit — so the common
//      case (known artist, no aliases) stores '' and adds no index weight.

// U+001F — the same joiner canonicalArtistsRebuildSQL uses for member_names
// (GROUP_CONCAT(name, char(31))). Explicit escape, never a literal control
// char in source.
let CREDIT_NAMES_SEPARATOR = "\u{1F}"

// Case/punctuation/whitespace fold for identity lookup. Deliberately light:
// exact-after-normalize catches "JAY Z" vs "Jay-Z"-style variance is NOT the
// goal here (hyphens stay significant); this only folds case, periods,
// apostrophes/quotes, and whitespace runs.
func normalizeCreditName(_ s: String) -> String {
    var out = s.lowercased().precomposedStringWithCanonicalMapping
    out.removeAll(where: { ".'\u{2018}\u{2019}`\u{201C}\u{201D}\"".contains($0) })
    return out.split(separator: " ").joined(separator: " ")
}

// name (normalized) → index into the group-names array. Built once per
// materialization pass from canonical_artists (display_name + member_names —
// which already carries every alias spelling, kept fresh by
// rebuildCanonicalArtists).
struct CreditNameResolver {
    private var nameToGroup: [String: Int] = [:]
    private var groupNames: [[String]] = []

    init(db: OpaquePointer) {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(
            db, "SELECT display_name, member_names FROM canonical_artists;", -1, &stmt, nil
        ) == SQLITE_OK, let s = stmt else { return }
        defer { sqlite3_finalize(s) }
        while sqlite3_step(s) == SQLITE_ROW {
            let display = col(s, 0)
            let members = col(s, 1)
            var names: [String] = display.isEmpty ? [] : [display]
            for m in members.components(separatedBy: CREDIT_NAMES_SEPARATOR) where !m.isEmpty {
                if !names.contains(where: { normalizeCreditName($0) == normalizeCreditName(m) }) {
                    names.append(m)
                }
            }
            guard !names.isEmpty else { continue }
            let idx = groupNames.count
            groupNames.append(names)
            for n in names {
                nameToGroup[normalizeCreditName(n)] = idx
            }
        }
    }

    /// U+001F-joined alias names this credit string gains beyond its raw text,
    /// or "" when resolution adds nothing.
    func creditNames(for credit: String) -> String {
        let whole = normalizeCreditName(credit)
        guard !whole.isEmpty else { return "" }

        var groups: [Int] = []
        if let g = nameToGroup[whole] {
            groups = [g]
        } else {
            let fragments = provSplitNames(credit)
            guard fragments.count > 1 else { return "" }
            for f in fragments {
                if let g = nameToGroup[normalizeCreditName(f)], !groups.contains(g) {
                    groups.append(g)
                }
            }
        }

        var out: [String] = []
        var seen = Set<String>()
        for g in groups {
            for name in groupNames[g] {
                let norm = normalizeCreditName(name)
                if norm == whole || seen.contains(norm) { continue }
                seen.insert(norm)
                out.append(name)
            }
        }
        return out.joined(separator: CREDIT_NAMES_SEPARATOR)
    }
}

/// Recompute songs.creditNames + albums.memberNames from the current
/// canonical_artists state. Full pass (decision #7: simple full re-materialize;
/// distinct-credit count is small — ~8K credits over ~45K songs — and the
/// census benched parse+resolve at ~13 ms). Uses a temp map table so the
/// per-row UPDATE is one indexed lookup instead of 8K table scans.
///
/// Does NOT rebuild the FTS indexes — external-content FTS tables don't see
/// content UPDATEs. Callers must follow with rebuildSearchIndexes() once the
/// materialized columns are final.
func materializeCreditNames(_ db: OpaquePointer) throws {
    let resolver = CreditNameResolver(db: db)

    for (table, creditCol, namesCol) in [("songs", "artist", "creditNames"), ("albums", "artist", "memberNames")] {
        try exec(db, "CREATE TEMP TABLE credit_map (credit TEXT PRIMARY KEY, names TEXT NOT NULL);")

        var read: OpaquePointer?
        guard sqlite3_prepare_v2(
            db, "SELECT DISTINCT \(creditCol) FROM \(table) WHERE \(creditCol) != '';", -1, &read, nil
        ) == SQLITE_OK, let readStmt = read else {
            try? exec(db, "DROP TABLE credit_map;")
            throw "materializeCreditNames: failed to prepare \(table) credit read"
        }

        var insert: OpaquePointer?
        sqlite3_prepare_v2(db, "INSERT INTO credit_map (credit, names) VALUES (?, ?);", -1, &insert, nil)
        guard let insertStmt = insert else {
            sqlite3_finalize(readStmt)
            try? exec(db, "DROP TABLE credit_map;")
            throw "materializeCreditNames: failed to prepare credit_map insert"
        }

        try exec(db, "BEGIN;")
        while sqlite3_step(readStmt) == SQLITE_ROW {
            let credit = col(readStmt, 0)
            let names = resolver.creditNames(for: credit)
            guard !names.isEmpty else { continue }
            sqlite3_reset(insertStmt)
            bindText(insertStmt, 1, credit)
            bindText(insertStmt, 2, names)
            sqlite3_step(insertStmt)
        }
        sqlite3_finalize(readStmt)
        sqlite3_finalize(insertStmt)

        // Blanket assignment (not just resolved credits): an alias edit can
        // REMOVE names, so rows whose credit no longer resolves must reset to ''.
        try exec(db, """
            UPDATE \(table) SET \(namesCol) = COALESCE(
                (SELECT names FROM credit_map WHERE credit_map.credit = \(table).\(creditCol)), ''
            );
        """)
        try exec(db, "COMMIT;")
        try exec(db, "DROP TABLE credit_map;")
    }
}

/// Split a stored creditNames/memberNames value back into its name list for
/// the scorer's `aliases` parameter. nil for the common empty case so scoring
/// skips the alias branches entirely.
func storedCreditNames(_ stored: String) -> [String]? {
    if stored.isEmpty { return nil }
    let names = stored.components(separatedBy: CREDIT_NAMES_SEPARATOR).filter { !$0.isEmpty }
    return names.isEmpty ? nil : names
}

/// Rebuild the songs/albums FTS indexes from their content tables. Required
/// after materializeCreditNames (external-content FTS sees no UPDATEs), and
/// the rebuild-time indexing of these two tables lives here too — they must
/// index AFTER materialization, which needs canonical_artists, which is only
/// final at the end of runMigrations.
func rebuildSearchIndexes(_ db: OpaquePointer) throws {
    try exec(db, "INSERT INTO songs_fts(songs_fts) VALUES('rebuild');")
    try exec(db, "INSERT INTO albums_fts(albums_fts) VALUES('rebuild');")
}
