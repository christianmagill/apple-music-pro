import XCTest
@testable import AppleMusicLibrary

/// Tests for the inline `--filter` feature: the Stage 1 parser
/// (`extractFilters` / the bound parsers) and the Stage 2 SQL compiler
/// (`compileFilters` → per-lane WHERE predicates + surviving lanes).
final class SearchFiltersTests: XCTestCase {

    // A fixed "now" so relative-date compilation is deterministic: 2026-07-08
    // 00:00 UTC. Built with the same UTC gregorian calendar the compiler uses.
    private static let utc: Calendar = {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = TimeZone(identifier: "UTC")!
        return c
    }()
    private static let now: Date = {
        var comps = DateComponents()
        comps.year = 2026; comps.month = 7; comps.day = 8
        return utc.date(from: comps)!
    }()
    private static let iso = ISO8601DateFormatter()

    private func compile(_ query: String) -> CompiledFilters {
        compileFilters(extractFilters(query).filters, now: Self.now)
    }

    // MARK: - Parser: extraction & remaining text

    func testNoFilterTokensPassThrough() {
        let p = extractFilters("kanye west")
        XCTAssertEqual(p.remaining, "kanye west")
        XCTAssertTrue(p.filters.isEmpty)
        XCTAssertTrue(p.invalid.isEmpty)
    }

    func testFilterStrippedFromRemaining() {
        let p = extractFilters("kanye --albums")
        XCTAssertEqual(p.remaining, "kanye")
        XCTAssertEqual(p.filters, [.entity(.album)])
    }

    func testTypoNeitherFiltersNorPollutes() {
        // An unrecognized `--token` is dropped from the text AND recorded as
        // invalid — it must not leak into `remaining` as search text.
        let p = extractFilters("song --albmus")
        XCTAssertEqual(p.remaining, "song")
        XCTAssertTrue(p.filters.isEmpty)
        XCTAssertEqual(p.invalid, ["--albmus"])
    }

    // MARK: - Parser: categorical / boolean keywords

    func testEntitySingularAndPlural() {
        XCTAssertEqual(extractFilters("--album").filters, [.entity(.album)])
        XCTAssertEqual(extractFilters("--albums").filters, [.entity(.album)])
        XCTAssertEqual(extractFilters("--song").filters, [.entity(.song)])
        XCTAssertEqual(extractFilters("--artists").filters, [.entity(.artist)])
        XCTAssertEqual(extractFilters("--playlists").filters, [.entity(.playlist)])
    }

    func testLovedSmartKeywords() {
        XCTAssertEqual(extractFilters("--fav").filters, [.loved(true)])
        XCTAssertEqual(extractFilters("--unfav").filters, [.loved(false)])
        // --explicit / --clean were dropped with the explicitness removal in
        // schema v21; the Filter case no longer exists.
        XCTAssertEqual(extractFilters("--smart").filters, [.playlistKind(smart: true)])
        XCTAssertEqual(extractFilters("--manual").filters, [.playlistKind(smart: false)])
    }

    func testNewIsSugarForLast30Days() {
        XCTAssertEqual(extractFilters("--new").filters, [.dateAdded(.through(.relative(amount: 30, unit: "d")))])
    }

    // MARK: - Parser: bare rating

    func testBareRatingBounds() {
        XCTAssertEqual(extractFilters("--5").filters, [.rating(.exact(5))])
        XCTAssertEqual(extractFilters("--4+").filters, [.rating(.atLeast(4))])
        XCTAssertEqual(extractFilters("--4-").filters, [.rating(.atMost(4))])
        XCTAssertEqual(extractFilters("--3-4").filters, [.rating(.between(3, 4))])
        XCTAssertEqual(extractFilters("--0").filters, [.rating(.exact(0))])
    }

    func testNumberOutOfRatingRangeIsNotAFilter() {
        // `--2024` must NOT be read as a rating (>5); it's simply not a filter.
        let p = extractFilters("--2024")
        XCTAssertTrue(p.filters.isEmpty)
        XCTAssertEqual(p.invalid, ["--2024"])
    }

    // MARK: - Parser: keyed numeric / length filters

    func testPlaysBound() {
        XCTAssertEqual(extractFilters("--plays:25+").filters, [.plays(.atLeast(25))])
        XCTAssertEqual(extractFilters("--plays:5-20").filters, [.plays(.between(5, 20))])
    }

    func testLengthUnits() {
        XCTAssertEqual(extractFilters("--len:90s").filters, [.length(.exact(90))])
        XCTAssertEqual(extractFilters("--len:5m+").filters, [.length(.atLeast(300))])
        XCTAssertEqual(extractFilters("--len:3m-5m").filters, [.length(.between(180, 300))])
    }

    func testBadKeyedValueIsInvalid() {
        let p = extractFilters("--plays:5x")
        XCTAssertTrue(p.filters.isEmpty)
        XCTAssertEqual(p.invalid, ["--plays:5x"])
    }

    // MARK: - Parser: dates (direction, ranges, units)

    func testAbsoluteExactAndRange() {
        XCTAssertEqual(extractFilters("--added:2020").filters,
                       [.dateAdded(.exact(.iso(ISODate(year: 2020, month: nil, day: nil))))])
        XCTAssertEqual(extractFilters("--released:2019-2025").filters,
                       [.released(.range(.iso(ISODate(year: 2019, month: nil, day: nil)),
                                         .iso(ISODate(year: 2025, month: nil, day: nil))))])
    }

    func testAbsoluteDirection() {
        // `+` = from this date onward; `−` = up to this date.
        XCTAssertEqual(extractFilters("--added:2024-06+").filters,
                       [.dateAdded(.from(.iso(ISODate(year: 2024, month: 6, day: nil))))])
        XCTAssertEqual(extractFilters("--played:2023-").filters,
                       [.lastPlayed(.through(.iso(ISODate(year: 2023, month: nil, day: nil))))])
    }

    func testRelativeDirection() {
        // Bare relative = "within the last N" (.through); `+` = older (.from).
        XCTAssertEqual(extractFilters("--added:30d").filters,
                       [.dateAdded(.through(.relative(amount: 30, unit: "d")))])
        XCTAssertEqual(extractFilters("--added:30d+").filters,
                       [.dateAdded(.from(.relative(amount: 30, unit: "d")))])
        XCTAssertEqual(extractFilters("--added:6m-").filters,
                       [.dateAdded(.through(.relative(amount: 6, unit: "m")))])
    }

    func testRelativeRange() {
        XCTAssertEqual(extractFilters("--added:30d-60d").filters,
                       [.dateAdded(.range(.relative(amount: 30, unit: "d"),
                                          .relative(amount: 60, unit: "d")))])
    }

    // MARK: - Compiler: surviving lanes

    func testNoFiltersKeepsAllLanes() {
        XCTAssertEqual(compile("").lanes, [.song, .album, .playlist, .artist])
    }

    func testEntityFilterPicksLane() {
        XCTAssertEqual(compile("--albums").lanes, [.album])
    }

    func testAttributeFilterImplicitlyRestrictsLanes() {
        XCTAssertEqual(compile("--fav").lanes, [.song, .album])   // loved: songs + albums
        XCTAssertEqual(compile("--plays:5+").lanes, [.song])       // plays: songs only
        XCTAssertEqual(compile("--smart").lanes, [.playlist])      // kind: playlists only
    }

    func testUnsatisfiableCombinationYieldsNoLanes() {
        // Artists have no loved attribute → the artist lane drops out, leaving none.
        XCTAssertTrue(compile("--artists --fav").lanes.isEmpty)
    }

    // MARK: - Compiler: predicate rendering

    func testRatingScaledToHundredScale() {
        XCTAssertEqual(compile("--4+").whereClause(for: .song), "s.rating >= 80")
        XCTAssertEqual(compile("--3-4").whereClause(for: .song), "s.rating >= 60 AND s.rating <= 80")
    }

    func testNumericAndLengthPredicates() {
        XCTAssertEqual(compile("--plays:10+").whereClause(for: .song), "s.playCount >= 10")
        XCTAssertEqual(compile("--len:5m+").whereClause(for: .song), "s.duration >= 300")
    }

    func testBooleanPredicatesPerLane() {
        XCTAssertEqual(compile("--fav").whereClause(for: .song), "s.isLoved = 1")
        XCTAssertEqual(compile("--fav").whereClause(for: .album), "a.isLoved = 1")
        XCTAssertEqual(compile("--smart").whereClause(for: .playlist), "p.kind = 'smart'")
        XCTAssertEqual(compile("--manual").whereClause(for: .playlist), "p.kind = 'regular'")
    }

    func testMultipleFiltersAndedOnALane() {
        // `--4+ --fav` both apply to songs → AND-combined.
        let w = compile("--4+ --fav").whereClause(for: .song)
        XCTAssertEqual(w, "s.rating >= 80 AND s.isLoved = 1")
    }

    func testLaneWithoutPredicateHasNilClause() {
        // A bare `--albums` browses the whole lane — no predicate.
        XCTAssertNil(compile("--albums").whereClause(for: .album))
    }

    // MARK: - Compiler: absolute date spans

    func testAbsoluteYearCompilesToHalfOpenSpan() {
        XCTAssertEqual(compile("--added:2020").whereClause(for: .song),
                       "s.dateAdded >= '2020-01-01T00:00:00Z' AND s.dateAdded < '2021-01-01T00:00:00Z'")
    }

    func testAbsoluteRangeSpansBothYears() {
        XCTAssertEqual(compile("--released:2019-2025").whereClause(for: .song),
                       "s.releaseDate >= '2019-01-01T00:00:00Z' AND s.releaseDate < '2026-01-01T00:00:00Z'")
    }

    func testAbsoluteFromAndThroughDirection() {
        XCTAssertEqual(compile("--released:2019+").whereClause(for: .song),
                       "s.releaseDate >= '2019-01-01T00:00:00Z'")
        XCTAssertEqual(compile("--released:2019-").whereClause(for: .song),
                       "s.releaseDate < '2020-01-01T00:00:00Z'")
    }

    // MARK: - Compiler: relative date resolution against a fixed now

    func testRelativeWithinLastNResolvesAnchor() {
        // --added:30d = added on or after (now − 30 days).
        let anchor = Self.iso.string(from: Self.utc.date(byAdding: .day, value: -30, to: Self.now)!)
        XCTAssertEqual(compile("--added:30d").whereClause(for: .song), "s.dateAdded >= '\(anchor)'")
    }

    func testRelativeOlderThanResolvesAnchor() {
        // --added:30d+ = older than 30 days = on or before (now − 30 days).
        let anchor = Self.iso.string(from: Self.utc.date(byAdding: .day, value: -30, to: Self.now)!)
        XCTAssertEqual(compile("--added:30d+").whereClause(for: .song), "s.dateAdded <= '\(anchor)'")
    }

    func testRelativeRangeBetweenTwoAnchors() {
        // --added:30d-60d = between 60 days ago and 30 days ago.
        let a30 = Self.utc.date(byAdding: .day, value: -30, to: Self.now)!
        let a60 = Self.utc.date(byAdding: .day, value: -60, to: Self.now)!
        let lo = Self.iso.string(from: a60)
        let hi = Self.iso.string(from: a30)
        XCTAssertEqual(compile("--added:30d-60d").whereClause(for: .song),
                       "s.dateAdded >= '\(lo)' AND s.dateAdded <= '\(hi)'")
    }

    // MARK: - Invalid-token classification (syntax toast)

    private func issues(_ q: String) -> [FilterIssue] { classifyFilterIssues(q) }

    func testValidAndPlainTextProduceNoIssues() {
        XCTAssertTrue(issues("radiohead").isEmpty)
        XCTAssertTrue(issues("--albums --4+ --plays:5+ --fav").isEmpty)
    }

    func testIncompletePrefixesAreQuiet() {
        // Mid-typing a real filter — never flagged.
        XCTAssertTrue(issues("--albu").isEmpty) // → --albums
        XCTAssertTrue(issues("--pla").isEmpty) // → --plays
        XCTAssertTrue(issues("--f").isEmpty) // → --fav
        XCTAssertTrue(issues("--plays:").isEmpty) // valid key, value being typed
    }

    func testUnknownKeywordFlagged() {
        XCTAssertEqual(issues("--albmus"), [FilterIssue(token: "--albmus", kind: .unknown, key: nil)])
        XCTAssertEqual(issues("--xyz"), [FilterIssue(token: "--xyz", kind: .unknown, key: nil)])
    }

    func testBadValueFlaggedWithKey() {
        XCTAssertEqual(issues("--plays:5x"), [FilterIssue(token: "--plays:5x", kind: .badValue, key: "plays")])
        XCTAssertEqual(issues("--len:abc"), [FilterIssue(token: "--len:abc", kind: .badValue, key: "len")])
    }

    func testUnknownKeyWithColonIsUnknownNotBadValue() {
        XCTAssertEqual(issues("--foo:bar"), [FilterIssue(token: "--foo:bar", kind: .unknown, key: nil)])
    }

    func testMixedQueryReportsOnlyTheWrongOnes() {
        // valid --albums, incomplete --pla, unknown --nope, bad value --plays:9q
        XCTAssertEqual(
            issues("kanye --albums --pla --nope --plays:9q"),
            [
                FilterIssue(token: "--nope", kind: .unknown, key: nil),
                FilterIssue(token: "--plays:9q", kind: .badValue, key: "plays"),
            ])
    }

    func testOriginalCasePreservedInToken() {
        XCTAssertEqual(issues("--Albmus").first?.token, "--Albmus")
    }

    // MARK: - Sort parsing

    private func sort(_ q: String) -> [SortKey] { extractFilters(q).sort }

    func testSortNaturalDirectionPerField() {
        // Magnitude / date → descending; names + track order → ascending.
        XCTAssertEqual(sort("--sort:plays"), [SortKey(field: .plays, direction: .desc)])
        XCTAssertEqual(sort("--sort:added"), [SortKey(field: .added, direction: .desc)])
        XCTAssertEqual(sort("--sort:title"), [SortKey(field: .title, direction: .asc)])
        XCTAssertEqual(sort("--sort:artist"), [SortKey(field: .artist, direction: .asc)])
        XCTAssertEqual(sort("--sort:album"), [SortKey(field: .album, direction: .asc)])
        XCTAssertEqual(sort("--sort:track"), [SortKey(field: .track, direction: .asc)])
    }

    func testSortExplicitDirectionOverridesNatural() {
        XCTAssertEqual(sort("--sort:plays+"), [SortKey(field: .plays, direction: .asc)])
        XCTAssertEqual(sort("--sort:title-"), [SortKey(field: .title, direction: .desc)])
    }

    func testSortDirectionSuffix() {
        XCTAssertEqual(sort("--sort:plays+"), [SortKey(field: .plays, direction: .asc)])
        XCTAssertEqual(sort("--sort:rating-"), [SortKey(field: .rating, direction: .desc)])
        XCTAssertEqual(sort("--sort:title+"), [SortKey(field: .title, direction: .asc)])
    }

    func testSortAliases() {
        XCTAssertEqual(sort("--sort:shuffle"), [SortKey(field: .random, direction: .desc)])
        XCTAssertEqual(sort("--sort:random"), [SortKey(field: .random, direction: .desc)])
        XCTAssertEqual(sort("--sort:year"), [SortKey(field: .released, direction: .desc)])
        XCTAssertEqual(sort("--sort:lastplayed"), [SortKey(field: .played, direction: .desc)])
        XCTAssertEqual(sort("--sort:name"), [SortKey(field: .title, direction: .asc)])
    }

    func testMultipleSortsKeepPrecedenceOrder() {
        XCTAssertEqual(
            sort("--sort:rating --sort:plays+"),
            [SortKey(field: .rating, direction: .desc), SortKey(field: .plays, direction: .asc)])
    }

    func testSortComposesWithFiltersAndText() {
        let p = extractFilters("radiohead --fav --sort:plays")
        XCTAssertEqual(p.remaining, "radiohead")
        XCTAssertEqual(p.filters, [.loved(true)])
        XCTAssertEqual(p.sort, [SortKey(field: .plays, direction: .desc)])
    }

    func testUnknownSortFieldIsInvalidNotAFilter() {
        let p = extractFilters("--sort:bogus")
        XCTAssertTrue(p.sort.isEmpty)
        XCTAssertTrue(p.filters.isEmpty)
        XCTAssertEqual(p.invalid, ["--sort:bogus"])
    }

    func testSortClassification() {
        XCTAssertTrue(issues("--sort:plays").isEmpty) // valid
        XCTAssertTrue(issues("--sort:").isEmpty) // typing the field → incomplete
        XCTAssertTrue(issues("--sor").isEmpty) // prefix of "sort" → incomplete
        XCTAssertEqual(issues("--sort:bogus"), [FilterIssue(token: "--sort:bogus", kind: .badValue, key: "sort")])
    }
}
