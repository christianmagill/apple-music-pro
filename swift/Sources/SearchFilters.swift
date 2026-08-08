import Foundation

// MARK: - Search Filters — grammar & parser (Stage 1)
//
// Typed inline filters (`--albums`, `--4+`, `--plays:5-20`, `--added:30d-`,
// `--released:2019-2025`) that NARROW search results. They are subtractive and
// orthogonal to scoring — parsed out of the raw query here, compiled to SQL
// `WHERE` predicates in Stage 2. See docs/FILTERS.md.
//
// This file is pure parsing: raw query string → (remaining text, [Filter]).
// It resolves NO dates (relative durations stay symbolic — "now" is applied at
// SQL-compile time) and touches no database.

// A numeric bound shared by rating / plays / length. Values are Doubles so the
// same bound serves integer counts and second-valued lengths.
enum NumBound: Equatable {
    case exact(Double)
    case atLeast(Double)          // N+
    case atMost(Double)           // N-
    case between(Double, Double)  // N-M  (inclusive)
}

// A partial-ISO calendar point: the span it denotes is "the whole <precision>".
struct ISODate: Equatable {
    let year: Int
    let month: Int?   // nil → year precision
    let day: Int?     // nil → month (or year) precision
}

// A single date value: an absolute partial-ISO point, or a relative duration
// ("30 days") whose anchor (now − duration) is resolved at compile time.
enum DateValue: Equatable {
    case iso(ISODate)
    case relative(amount: Int, unit: Character)  // unit ∈ {d, m, y}
}

// A date constraint. `.from`/`.through` record the operator AS TYPED (+ / −);
// the SQL compiler applies direction, which differs for absolute vs. relative
// (for a duration, `+` = older and `−` = newer — see docs/FILTERS.md). A bare
// absolute value is `.exact` (the whole span); a bare *relative* value is
// `.through` ("within the last N"), since an exact instant-in-the-past is useless.
enum DateBound: Equatable {
    case exact(DateValue)                 // absolute only
    case from(DateValue)                  // +
    case through(DateValue)               // −
    case range(DateValue, DateValue)      // A-B
}

enum Filter: Equatable {
    case entity(EntityType)               // --songs --albums --playlists --artists
    case loved(Bool)                      // --fav / --unfav
    case playlistKind(smart: Bool)        // --smart / --manual
    case library(Bool)                    // --library (true) / --extended (false)
    case rating(NumBound)                 // --5 --4+ --3-4 --0
    case plays(NumBound)                  // --plays:25+
    case length(NumBound)                 // --len:5m+   (stored as seconds)
    case dateAdded(DateBound)             // --added:2024-06+ / --new
    case lastPlayed(DateBound)            // --played:2023-
    case released(DateBound)              // --released:2019-2025
}

// MARK: - Sort spec
//
// `--sort:<field>[+/-]` reorders results — orthogonal to filters (which narrow)
// and text (which matches). `+` = ascending, `-`/none = descending (the useful
// default for a music browse: most/newest/highest first). Multiple `--sort:`
// tokens compose by precedence, first = primary. `random` (alias `shuffle`) is a
// seeded random ordering.

enum SortField: String, Equatable {
    case added, released, plays, played, rating, title, artist, album, track, random
}

enum SortDirection: Equatable { case asc, desc }

struct SortKey: Equatable {
    let field: SortField
    let direction: SortDirection
}

// Field aliases mirror the filter keys where they overlap (release/year → released,
// lastplayed → played) so the two halves of the grammar stay consistent.
private let sortFieldAliases: [String: SortField] = [
    "added": .added,
    "released": .released, "release": .released, "year": .released,
    "plays": .plays,
    "played": .played, "lastplayed": .played,
    "rating": .rating,
    "title": .title, "name": .title,
    "artist": .artist,
    "album": .album,
    "track": .track, "tracknumber": .track, "trackno": .track,
    "random": .random, "shuffle": .random,
]

// The direction a field takes when no +/- is given: the *obvious* one for that
// field. Names + track order run ascending (A→Z, 1→N); magnitudes + dates run
// descending (most / newest / highest). Keeps `--sort:artist --sort:album
// --sort:track` reading as the classic library order with no suffixes, while
// `--sort:plays` still means most-played. `+`/`-` override.
private func naturalDirection(_ field: SortField) -> SortDirection {
    switch field {
    case .title, .artist, .album, .track: return .asc
    default: return .desc
    }
}

// Parse a `--sort:` value ("plays", "artist", "plays+", "rating-"). Direction is
// the field's natural default unless an explicit +/- is present. nil if the field
// is unknown.
func parseSortValue(_ value: String) -> SortKey? {
    var v = value.lowercased()
    var explicit: SortDirection?
    if v.hasSuffix("+") {
        explicit = .asc
        v = String(v.dropLast())
    } else if v.hasSuffix("-") {
        explicit = .desc
        v = String(v.dropLast())
    }
    guard let field = sortFieldAliases[v] else { return nil }
    return SortKey(field: field, direction: explicit ?? naturalDirection(field))
}

// MARK: - Public entry

struct ParsedFilters: Equatable {
    let remaining: String     // query text with filter/sort tokens stripped out
    let filters: [Filter]
    let sort: [SortKey]       // ordered; first = primary. Empty = default order.
    let invalid: [String]     // filter-shaped tokens that failed to parse
}

// Extract `--filter` and `--sort:` tokens from a raw query. Each is one
// contiguous, whitespace-delimited run beginning with `--`. Everything else is
// returned as `remaining` (feeds the normal text/quoted pipeline). Unrecognized
// `--tokens` are dropped from the text and recorded in `invalid` (so a typo
// neither filters nor pollutes the search).
func extractFilters(_ query: String) -> ParsedFilters {
    guard query.contains("--") else { return ParsedFilters(remaining: query, filters: [], sort: [], invalid: []) }
    var filters: [Filter] = []
    var sort: [SortKey] = []
    var invalid: [String] = []
    var kept: [String] = []
    for token in query.split(whereSeparator: { $0 == " " || $0 == "\t" }) {
        let t = String(token)
        guard t.hasPrefix("--"), t.count > 2 else { kept.append(t); continue }
        let body = String(t.dropFirst(2))
        // Sort tokens reorder rather than narrow — handled before the filters.
        if body.lowercased().hasPrefix("sort:") {
            if let key = parseSortValue(String(body.dropFirst(5))) {
                sort.append(key)
            } else {
                invalid.append(t)
            }
            continue
        }
        if let f = parseFilterToken(body) {
            filters.append(contentsOf: f)
        } else {
            invalid.append(t)
        }
    }
    return ParsedFilters(remaining: kept.joined(separator: " "), filters: filters, sort: sort, invalid: invalid)
}

// MARK: - Token parsing

// Parse one filter body (the text after `--`). Returns the filter(s) it yields,
// or nil if it isn't a recognized filter. Most tokens yield one filter; none
// currently yield more than one, but the array keeps room for future sugar.
private func parseFilterToken(_ body: String) -> [Filter]? {
    let lower = body.lowercased()

    // Bare categorical / boolean keywords.
    switch lower {
    case "songs", "song": return [.entity(.song)]
    case "albums", "album": return [.entity(.album)]
    case "playlists", "playlist": return [.entity(.playlist)]
    case "artists", "artist": return [.entity(.artist)]
    case "fav", "favorite", "favorites", "loved": return [.loved(true)]
    case "unfav", "unloved": return [.loved(false)]
    case "smart": return [.playlistKind(smart: true)]
    case "manual", "regular": return [.playlistKind(smart: false)]
    // "Extended" (Marvis's term): playlist-member tracks never added to the
    // library — searchable songs with inLibrary = 0.
    case "library", "lib": return [.library(true)]
    case "extended", "ext": return [.library(false)]
    case "new": return [.dateAdded(.through(.relative(amount: 30, unit: "d")))]  // sugar: added in the last 30 days
    default: break
    }

    // Keyed value filters: key:value
    if let colon = lower.firstIndex(of: ":") {
        let key = String(lower[lower.startIndex..<colon])
        let value = String(lower[lower.index(after: colon)...])
        if value.isEmpty { return nil }
        switch key {
        case "plays":
            return parseNumBound(value).map { [.plays($0)] }
        case "len", "length":
            return parseLenBound(value).map { [.length($0)] }
        case "added":
            return parseDateBound(value).map { [.dateAdded($0)] }
        case "played", "lastplayed":
            return parseDateBound(value).map { [.lastPlayed($0)] }
        case "released", "release", "year":
            return parseDateBound(value).map { [.released($0)] }
        default:
            return nil
        }
    }

    // Bare rating: --5 --4+ --4- --3-4 --0
    if let bound = parseNumBound(lower), isRatingRange(bound) {
        return [.rating(bound)]
    }
    return nil
}

// Ratings live in 0...5; reject numeric bounds outside that so `--2024` isn't
// mistaken for a rating (it just isn't a valid bare filter).
private func isRatingRange(_ b: NumBound) -> Bool {
    func ok(_ v: Double) -> Bool { v >= 0 && v <= 5 }
    switch b {
    case .exact(let v), .atLeast(let v), .atMost(let v): return ok(v)
    case .between(let lo, let hi): return ok(lo) && ok(hi)
    }
}

// MARK: - Numeric bounds  (N / N+ / N- / N-M)

private func parseNumBound(_ s: String) -> NumBound? {
    if s.hasSuffix("+") {
        return Double(s.dropLast()).map { .atLeast($0) }
    }
    if s.hasSuffix("-") {
        return Double(s.dropLast()).map { .atMost($0) }
    }
    // Range N-M (both integers). Split on the single interior hyphen.
    if let dash = s.firstIndex(of: "-") {
        let lo = String(s[s.startIndex..<dash])
        let hi = String(s[s.index(after: dash)...])
        guard let l = Double(lo), let h = Double(hi) else { return nil }
        return .between(min(l, h), max(l, h))
    }
    return Double(s).map { .exact($0) }
}

// MARK: - Length bounds  (values carry s/m units → seconds)

// A single length magnitude: "90s" → 90, "5m" → 300. Bare number → seconds.
private func parseLenValue(_ s: String) -> Double? {
    if s.hasSuffix("s") { return Double(s.dropLast()) }
    if s.hasSuffix("m") { return Double(s.dropLast()).map { $0 * 60 } }
    return Double(s)
}

private func parseLenBound(_ s: String) -> NumBound? {
    if s.hasSuffix("+") { return parseLenValue(String(s.dropLast())).map { .atLeast($0) } }
    // Trailing "-" (open-down) vs range "A-B": is there a value after a hyphen?
    // Length units end in a letter, so a magnitude never ends in "-"; a trailing
    // "-" is therefore always the open-down operator.
    if s.hasSuffix("-") { return parseLenValue(String(s.dropLast())).map { .atMost($0) } }
    if let dash = s.firstIndex(of: "-") {
        let lo = parseLenValue(String(s[s.startIndex..<dash]))
        let hi = parseLenValue(String(s[s.index(after: dash)...]))
        guard let l = lo, let h = hi else { return nil }
        return .between(Swift.min(l, h), Swift.max(l, h))
    }
    return parseLenValue(s).map { .exact($0) }
}

// MARK: - Date bounds  (partial-ISO spans OR relative durations)

private let relativeUnits: Set<Character> = ["d", "m", "y"]

// A single relative magnitude: "30d" → (30, d). nil if not relative-shaped.
private func parseRelativeValue(_ s: String) -> DateValue? {
    guard let last = s.last, relativeUnits.contains(last) else { return nil }
    guard let n = Int(s.dropLast()), n >= 0 else { return nil }
    return .relative(amount: n, unit: last)
}

// A partial-ISO date from hyphen-split components: ["2019"] / ["2019","06"] /
// ["2019","06","15"]. First must be a 4-digit year; month/day are 1–2 digits.
private func isoFromComponents(_ parts: [String]) -> ISODate? {
    guard (1...3).contains(parts.count) else { return nil }
    guard parts[0].count == 4, let y = Int(parts[0]) else { return nil }
    var month: Int? = nil
    var day: Int? = nil
    if parts.count >= 2 {
        guard parts[1].count <= 2, let m = Int(parts[1]), (1...12).contains(m) else { return nil }
        month = m
    }
    if parts.count == 3 {
        guard parts[2].count <= 2, let d = Int(parts[2]), (1...31).contains(d) else { return nil }
        day = d
    }
    return ISODate(year: y, month: month, day: day)
}

// Group hyphen-split pieces into 1 or 2 ISO dates using the "4-digit starts a
// new date, ≤2-digit attaches" rule. ["2019","2025"] → two dates (range);
// ["2019","06"] → one date (June 2019); ["2019","06","2025"] → two dates.
private func groupISODates(_ pieces: [String]) -> [ISODate]? {
    var groups: [[String]] = []
    for p in pieces {
        if p.count == 4 { groups.append([p]) }          // a year starts a new date
        else if !groups.isEmpty { groups[groups.count - 1].append(p) }
        else { return nil }                              // leading month/day with no year
    }
    guard (1...2).contains(groups.count) else { return nil }
    let dates = groups.compactMap(isoFromComponents)
    return dates.count == groups.count ? dates : nil   // nil if any group failed to parse
}

func parseDateBound(_ raw: String) -> DateBound? {
    let s = raw.lowercased()

    // Relative range: Nd-Md (both magnitudes carry a unit letter).
    if let dash = relativeRangeSplit(s) {
        guard let a = parseRelativeValue(String(s[s.startIndex..<dash])),
              let b = parseRelativeValue(String(s[s.index(after: dash)...])) else { return nil }
        return .range(a, b)
    }
    // Relative single: 30d+ (older) / 30d- (newer) / 30d (bare = within last N).
    if let last = s.last, relativeUnits.contains(last), let v = parseRelativeValue(s) {
        return .through(v)  // bare relative = "within the last N"
    }
    if s.hasSuffix("+") {
        let inner = String(s.dropLast())
        if let v = parseRelativeValue(inner) { return .from(v) }          // 30d+ → older
        if let d = groupISODates(inner.components(separatedBy: "-"))?.first { return .from(.iso(d)) }
        return nil
    }
    if s.hasSuffix("-") {
        let inner = String(s.dropLast())
        if let v = parseRelativeValue(inner) { return .through(v) }        // 30d- → newer
        if let d = groupISODates(inner.components(separatedBy: "-"))?.first { return .through(.iso(d)) }
        return nil
    }

    // Absolute: one date (exact span) or two (range).
    guard let dates = groupISODates(s.components(separatedBy: "-")) else { return nil }
    if dates.count == 1 { return .exact(.iso(dates[0])) }
    return .range(.iso(dates[0]), .iso(dates[1]))
}

// Find the hyphen separating two relative magnitudes in "Nd-Md"; nil if the
// string isn't a relative-relative range.
private func relativeRangeSplit(_ s: String) -> String.Index? {
    guard let dash = s.firstIndex(of: "-"), dash != s.startIndex, dash != s.index(before: s.endIndex) else { return nil }
    let left = s[s.startIndex..<dash]
    let right = s[s.index(after: dash)...]
    if let lc = left.last, relativeUnits.contains(lc), let rc = right.last, relativeUnits.contains(rc) {
        return dash
    }
    return nil
}

// MARK: - Filter compilation → SQL (Stage 2)
//
// Turns parsed `[Filter]` into per-lane SQL `WHERE` predicates plus the set of
// entity lanes that survive. A filter is only valid for lanes that HAVE its
// attribute (a rating lives on songs, `--smart` only on playlists), so applying
// one IMPLICITLY narrows the lanes — no explicit `--songs` needed. A lane that
// lacks a present filter's column drops out of the result set entirely.
//
// Dates are resolved here (not at parse time): relative durations anchor to the
// `now` passed in, and every bound compiles against the ISO8601 TEXT columns
// (dateAdded / lastPlayedDate / releaseDate) where lexical order == chronology.

// A UTC gregorian calendar + ISO8601 formatter matched to the sync's storage
// format (ISO8601DateFormatter default → "2024-06-15T12:00:00Z"), so compiled
// boundary strings compare correctly against stored values. File-scope and
// reused: compilation runs once on the main search flow, before any scoring
// parallelism, so the shared (non-reentrant) formatter is safe.
private let filterCalendar: Calendar = {
    var c = Calendar(identifier: .gregorian)
    c.timeZone = TimeZone(identifier: "UTC")!
    return c
}()
private let filterISOFormatter = ISO8601DateFormatter()

struct CompiledFilters: Equatable {
    // Entity lanes surviving every filter. A browse/search restricts its lanes
    // to this set; empty means the filter combination is unsatisfiable (e.g.
    // `--artists --fav` — artists have no loved attribute).
    let lanes: Set<EntityType>
    // Combined AND predicate per lane, or nil for a lane with no predicate
    // (e.g. a bare `--albums`, which browses the whole lane).
    private let predicates: [EntityType: [String]]

    init(lanes: Set<EntityType>, predicates: [EntityType: [String]]) {
        self.lanes = lanes
        self.predicates = predicates
    }

    func whereClause(for lane: EntityType) -> String? {
        guard let ps = predicates[lane], !ps.isEmpty else { return nil }
        return ps.joined(separator: " AND ")
    }
}

func compileFilters(_ filters: [Filter], now: Date) -> CompiledFilters {
    // Explicit `--entity` tokens pick the starting lane set; otherwise all four.
    let entityPicks: [EntityType] = filters.compactMap {
        if case .entity(let e) = $0 { return e } else { return nil }
    }
    var lanes: Set<EntityType> = entityPicks.isEmpty ? [.song, .album, .playlist, .artist] : Set(entityPicks)
    var predicates: [EntityType: [String]] = [:]

    // Narrow lanes to those that support this filter, and record its predicate
    // for each supported lane. A nil predicate (only from an impossible bound
    // the parser won't emit) narrows the lane without constraining it.
    func apply(_ applicable: Set<EntityType>, _ perLane: [EntityType: String?]) {
        lanes.formIntersection(applicable)
        for (lane, pred) in perLane {
            if let p = pred { predicates[lane, default: []].append(p) }
        }
    }

    for f in filters {
        switch f {
        case .entity:
            continue  // lane selection handled above
        case .loved(let want):
            let v = want ? 1 : 0
            apply([.song, .album], [.song: "s.isLoved = \(v)", .album: "a.isLoved = \(v)"])
        case .playlistKind(let smart):
            apply([.playlist], [.playlist: smart ? "p.kind = 'smart'" : "p.kind = 'regular'"])
        case .library(let want):
            if want {
                // --library: albums/playlists/artists are inherently library
                // entities (extended tracks never aggregate), so all lanes
                // survive — only the song lane needs the predicate. This is
                // also what the includeExtendedSongs=off preference injects
                // implicitly, so it MUST NOT narrow lanes.
                apply([.song, .album, .playlist, .artist], [.song: "s.inLibrary = 1"])
            } else {
                // --extended: only songs can be extended, so like --explicit
                // the other lanes drop out.
                apply([.song], [.song: "s.inLibrary = 0"])
            }
        case .rating(let b):
            // Parser bounds are 0–5 stars; the column stores 0–100 (20/star).
            apply([.song], [.song: numPredicate(b, column: "s.rating", scale: 20)])
        case .plays(let b):
            // Songs only: the album lane's totalPlayCount is a cross-track sum,
            // so `--plays:N` would mean something different there. Keep it coherent.
            apply([.song], [.song: numPredicate(b, column: "s.playCount")])
        case .length(let b):
            apply([.song], [.song: numPredicate(b, column: "s.duration")])
        case .dateAdded(let b):
            apply([.song, .album], [.song: datePredicate(b, column: "s.dateAdded", now: now),
                                    .album: datePredicate(b, column: "a.dateAdded", now: now)])
        case .lastPlayed(let b):
            apply([.song, .album], [.song: datePredicate(b, column: "s.lastPlayedDate", now: now),
                                    .album: datePredicate(b, column: "a.lastPlayedDate", now: now)])
        case .released(let b):
            apply([.song, .album], [.song: datePredicate(b, column: "s.releaseDate", now: now),
                                    .album: datePredicate(b, column: "a.releaseDate", now: now)])
        }
    }
    return CompiledFilters(lanes: lanes, predicates: predicates)
}

// MARK: - Predicate rendering

// Format a Double as an integer when it's integral (ratings, play counts, whole
// seconds), else with its natural decimal — keeps generated SQL tidy.
private func fmtNum(_ v: Double) -> String {
    v == v.rounded() ? String(Int(v)) : String(v)
}

private func numPredicate(_ b: NumBound, column c: String, scale: Double = 1) -> String {
    func n(_ v: Double) -> String { fmtNum(v * scale) }
    switch b {
    case .exact(let v):        return "\(c) = \(n(v))"
    case .atLeast(let v):      return "\(c) >= \(n(v))"
    case .atMost(let v):       return "\(c) <= \(n(v))"
    case .between(let lo, let hi): return "\(c) >= \(n(lo)) AND \(c) <= \(n(hi))"
    }
}

// The half-open ISO span [lower, upper) an ISODate denotes ("the whole
// <precision>"): a year → that calendar year, a month → that month, etc.
private func isoSpan(_ d: ISODate) -> (lower: String, upper: String) {
    var comps = DateComponents()
    comps.year = d.year
    comps.month = d.month ?? 1
    comps.day = d.day ?? 1
    let lower = filterCalendar.date(from: comps) ?? now0(d.year)
    let unit: Calendar.Component = d.day != nil ? .day : (d.month != nil ? .month : .year)
    let upper = filterCalendar.date(byAdding: unit, value: 1, to: lower) ?? lower
    return (filterISOFormatter.string(from: lower), filterISOFormatter.string(from: upper))
}

// Fallback anchor if DateComponents somehow fails to resolve (shouldn't for a
// validated ISODate): Jan 1 of the year in UTC.
private func now0(_ year: Int) -> Date {
    var c = DateComponents(); c.year = year; c.month = 1; c.day = 1
    return filterCalendar.date(from: c) ?? Date(timeIntervalSince1970: 0)
}

// Resolve a relative duration to its anchor instant (now shifted back).
private func anchorDate(_ amount: Int, _ unit: Character, _ now: Date) -> Date {
    let comp: Calendar.Component = unit == "d" ? .day : (unit == "m" ? .month : .year)
    return filterCalendar.date(byAdding: comp, value: -amount, to: now) ?? now
}

private func datePredicate(_ b: DateBound, column c: String, now: Date) -> String? {
    switch b {
    case .exact(let dv):
        // Absolute only (parser guarantees). The whole span of the point.
        guard case .iso(let d) = dv else { return nil }
        let s = isoSpan(d)
        return "\(c) >= '\(s.lower)' AND \(c) < '\(s.upper)'"

    case .from(let dv):  // typed "+"
        switch dv {
        case .iso(let d):
            // From this date onward (newer / on-or-after the span's start).
            return "\(c) >= '\(isoSpan(d).lower)'"
        case .relative(let amt, let u):
            // Older than N ago: on-or-before the anchor.
            return "\(c) <= '\(filterISOFormatter.string(from: anchorDate(amt, u, now)))'"
        }

    case .through(let dv):  // typed "−"
        switch dv {
        case .iso(let d):
            // Up to and including this date (older / before the span's end).
            return "\(c) < '\(isoSpan(d).upper)'"
        case .relative(let amt, let u):
            // Within the last N: on-or-after the anchor.
            return "\(c) >= '\(filterISOFormatter.string(from: anchorDate(amt, u, now)))'"
        }

    case .range(let a, let b):
        // Homogeneous per the parser: both absolute or both relative.
        if case .iso(let da) = a, case .iso(let db) = b {
            // Tolerate reversed input (2025-2019) by taking the outer bounds.
            let sa = isoSpan(da), sb = isoSpan(db)
            let lower = min(sa.lower, sb.lower)
            let upper = max(sa.upper, sb.upper)
            return "\(c) >= '\(lower)' AND \(c) < '\(upper)'"
        }
        if case .relative(let amtA, let uA) = a, case .relative(let amtB, let uB) = b {
            // e.g. 30d-60d → between 60 days ago and 30 days ago.
            let anA = anchorDate(amtA, uA, now)
            let anB = anchorDate(amtB, uB, now)
            let lower = filterISOFormatter.string(from: Swift.min(anA, anB))
            let upper = filterISOFormatter.string(from: Swift.max(anA, anB))
            return "\(c) >= '\(lower)' AND \(c) <= '\(upper)'"
        }
        return nil
    }
}

// MARK: - Invalid-token classification (search-bar syntax toast)
//
// Distinguishes a genuinely WRONG filter token from one that's merely INCOMPLETE
// (mid-typing). Incomplete tokens — still a prefix of some known filter — are
// never reported, so a live search bar doesn't nag on every keystroke. The TS
// caller adds one more exemption (the token currently being typed) before
// surfacing anything.

// Accepted bare keywords + keyed prefixes. MUST mirror parseFilterToken's switch.
private let knownBareKeywords: [String] = [
    "songs", "song", "albums", "album", "playlists", "playlist", "artists", "artist",
    "fav", "favorite", "favorites", "loved", "unfav", "unloved",
    "explicit", "clean", "smart", "manual", "regular", "new",
    "library", "lib", "extended", "ext",
]
private let knownFilterKeys: [String] = [
    "plays", "len", "length", "added", "played", "lastplayed", "released", "release", "year",
]

enum FilterIssueKind: String, Encodable {
    case unknown   // not a prefix of any filter — a wrong key
    case badValue  // valid key, malformed value (e.g. --plays:5x)
}

struct FilterIssue: Encodable, Equatable {
    let token: String  // offending token, with its "--" and original case
    let kind: FilterIssueKind
    let key: String?   // the (valid) key, for badValue — powers the message
}

// Classify every filter-shaped token in a query, returning only the ones that
// are definitively WRONG (unknown key or malformed value). Incomplete and valid
// tokens are omitted. Result order matches appearance.
func classifyFilterIssues(_ query: String) -> [FilterIssue] {
    guard query.contains("--") else { return [] }
    var issues: [FilterIssue] = []
    for token in query.split(whereSeparator: { $0 == " " || $0 == "\t" }) {
        let t = String(token)
        guard t.hasPrefix("--"), t.count > 2 else { continue }
        let body = String(t.dropFirst(2))
        if parseFilterToken(body) != nil { continue }  // already a valid filter
        let lower = body.lowercased()
        if let colon = lower.firstIndex(of: ":") {
            // Keyed filter (or sort): the key is committed once the colon is typed.
            let key = String(lower[lower.startIndex..<colon])
            let value = String(lower[lower.index(after: colon)...])
            if key == "sort" {
                if value.isEmpty { continue }  // typing the sort field → incomplete
                if parseSortValue(value) != nil { continue }  // valid sort
                issues.append(FilterIssue(token: t, kind: .badValue, key: "sort"))
            } else if knownFilterKeys.contains(key) {
                if value.isEmpty { continue }  // still typing the value → incomplete
                issues.append(FilterIssue(token: t, kind: .badValue, key: key))
            } else {
                issues.append(FilterIssue(token: t, kind: .unknown, key: nil))
            }
        } else {
            // Bare token: incomplete if it's a prefix of any keyword or key ("sort"
            // is a keyed prefix too, so `--sor` reads as mid-typing, not wrong).
            let isPrefix =
                knownBareKeywords.contains { $0.hasPrefix(lower) } || knownFilterKeys.contains { $0.hasPrefix(lower) }
                || "sort".hasPrefix(lower)
            if isPrefix { continue }
            issues.append(FilterIssue(token: t, kind: .unknown, key: nil))
        }
    }
    return issues
}