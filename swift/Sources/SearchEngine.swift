import Foundation
import RaycastSwiftMacros
import SQLite3

// MARK: - Result Types

struct SearchResultItem: Encodable {
    let type: String // "song", "album", "playlist", "artist"
    let id: String
    let title: String
    let artist: String
    let album: String?
    // Songs: the song's album. Playlists: the FIRST track's album — the
    // representative id row artwork resolves against (playlist rows no longer
    // carry the trackIds blob).
    let albumId: String?
    let trackNumber: Int?
    let duration: Double?
    let isLoved: Bool
    let rating: Int  // 0-100, only meaningful for songs (0 for other types)
    let trackCount: Int?
    let artistId: String?
    let albumCount: Int?
    let kind: String?
    // score/boosts are mutated in place by the second-pass rescore, so the
    // scored array IS the response array — no rebuild/copy pass needed.
    var score: Double
    var boosts: BoostBreakdown
    // Artist-only alias fields. nil for non-artist rows and for unaliased
    // artists. aliasNames excludes the display name — used by the UI to
    // render the "Also known as: X, Y" subtitle.
    let aliasGroupId: String?
    let aliasNames: [String]?
    // Artist-only: true for a bare (un-aliased, music-less) phantom row. False
    // for real artists AND for phantom-DISPLAY alias groups (which have music
    // via their members). Lets Browse Artists gate phantom-only affordances
    // without a separate SQL lookup. Always false for non-artist rows.
    let isPhantom: Bool
    // Artist-only relationship counts, populated ONLY by the browse-all listing
    // (listAllArtists) — they drive Manage Relationships' Member Rosters /
    // Group Affiliations sections. 0 on scored search results and non-artist
    // rows (no consumer reads them there).
    let memberCount: Int
    let affiliationCount: Int
    // Song-only: false for extended tracks (playlist members not in the
    // library, songs.inLibrary = 0). The UI badges those rows and swaps their
    // Library-scoped actions for source-playlist-scoped ones. Always true for
    // non-song rows.
    let inLibrary: Bool

    // Required fields first; everything else defaults to the "absent" value so
    // each entity's build site only spells out the fields meaningful to it.
    init(type: String, id: String, title: String, artist: String, score: Double, boosts: BoostBreakdown,
         album: String? = nil, albumId: String? = nil, trackNumber: Int? = nil, duration: Double? = nil,
         isLoved: Bool = false, rating: Int = 0, trackCount: Int? = nil, artistId: String? = nil,
         albumCount: Int? = nil, kind: String? = nil,
         aliasGroupId: String? = nil, aliasNames: [String]? = nil, isPhantom: Bool = false,
         memberCount: Int = 0, affiliationCount: Int = 0, inLibrary: Bool = true) {
        self.type = type
        self.id = id
        self.title = title
        self.artist = artist
        self.album = album
        self.albumId = albumId
        self.trackNumber = trackNumber
        self.duration = duration
        self.isLoved = isLoved
        self.rating = rating
        self.trackCount = trackCount
        self.artistId = artistId
        self.albumCount = albumCount
        self.kind = kind
        self.score = score
        self.boosts = boosts
        self.aliasGroupId = aliasGroupId
        self.aliasNames = aliasNames
        self.isPhantom = isPhantom
        self.memberCount = memberCount
        self.affiliationCount = affiliationCount
        self.inLibrary = inLibrary
    }
}

struct BoostBreakdown: Encodable {
    var matchScore: Double = 0       // Base provenance match score (F0.5)
    var playBoost: Double = 0        // log(1 + playCount) * weight
    var recencyBoost: Double = 0     // Recent play bonus
    var favoriteBoost: Double = 0    // isLoved bonus
    var ratingBoost: Double = 0      // Star rating bonus
    var dateAddedBoost: Double = 0   // New track bonus
    var playlistBoost: Double = 0    // Playlist type bonus
    var singlePenalty: Double = 0    // 1-track album penalty
    var querySelection: Double = 0   // Selection history bonus
}

// Per-phase timing for searchLibrary, in microseconds (phases are routinely
// sub-millisecond, so integer ms would round most of them to 0). Surfaced in
// the response JSON and logged TS-side only when debugMode is on; computing it
// is a handful of DispatchTime reads, so it's always-on at negligible cost.
struct SearchPhases: Encodable {
    let fetchUs: Int       // 4 SQL/FTS candidate fetches (songs/albums/playlists/artists)
    let selectionsUs: Int  // query-selection boost lookup
    let nlpUs: Int         // provContentTokens
    let scoringUs: Int     // per-candidate provenanceScore + rescore pass
    let finalizeUs: Int    // sort + paginate + build result items
    let candidates: Int    // total rows scored across all entity types
}

struct SearchResponse: Encodable {
    let results: [SearchResultItem]
    let totalCount: Int
    let queryTimeMs: Int
    // Whether rows exist beyond this window (offset + results.count). Drives the
    // TS layer's paginated fetch: it requests one PAGE_SIZE window per page and
    // keeps paging while this is true, instead of pulling the whole result set at
    // once. Both the scored path (page into the ranked set) and the browse path
    // (windowed WHERE scan) set it.
    var hasMore: Bool = false
    var phases: SearchPhases? = nil
}

// MARK: - Internal Row Types

private struct SongCandidate {
    let id: String
    let title: String
    let artist: String
    let album: String
    let albumId: String
    let trackNumber: Int
    let duration: Double
    let isLoved: Bool
    let rating: Int
    let playCount: Int
    let lastPlayedDate: String?
    let dateAdded: String?
    let releaseDate: String?
    let inLibrary: Bool
    let rowid: Int // for the seeded-shuffle sort key
    // U+001F-joined alias names materialized from the credit string (schema
    // v20, CreditNames.swift); "" when resolution added nothing.
    let creditNames: String
}

private struct AlbumCandidate {
    let id: String
    let title: String
    let artist: String
    let artistId: String
    let trackCount: Int
    let isLoved: Bool
    let totalPlayCount: Int
    let lastPlayedDate: String?
    let dateAdded: String?
    let releaseDate: String?
    let rowid: Int
    // U+001F-joined alias names (schema v20) — see SongCandidate.creditNames.
    let memberNames: String
}

private struct PlaylistCandidate {
    let id: String
    let title: String
    // Derived in SQL from the trackIds blob (json_array_length / first element →
    // songs.albumId) so the blob itself never leaves the database.
    let trackCount: Int
    let artworkAlbumId: String?
    let kind: String
    let rowid: Int
}

private struct ArtistCandidate {
    // Canonical (display) id when aliased; raw artistId when standalone.
    let artistId: String
    // Display name (canonical when aliased).
    let artist: String
    // Whole-group aggregates when aliased (sum across all members);
    // single-row aggregates when standalone.
    let albumCount: Int
    let totalPlayCount: Int
    // Set when this candidate is an alias group; nil for standalone artists.
    let aliasGroupId: String?
    // All member names (incl. display). Used by the artist scoring loop to
    // compute max-over-aliases match scores. For standalone artists this is a
    // single entry (their own name).
    let aliasNames: [String]
    // True only for a bare (un-aliased) phantom candidate. Canonical/aliased
    // rows leave it false. Surfaced onto the result row for Browse Artists.
    var isPhantom: Bool = false
}

private struct QuerySelection {
    let itemId: String
    let count: Int
    let lastSelected: String?
}

// MARK: - Parallel scoring

/// Score candidates concurrently across GCD worker threads. The scoring path
/// (provenanceScore → scoreTokenMatch → damerauLevenshteinDistance, and
/// applyBoosts → parseDate) is pure with no shared mutable state — the only
/// shared things read are immutable (query tokens and the configured-once date
/// formatters) — so candidates score independently.
/// Input order is preserved (each result is written to its own index); a nil
/// transform result means "below threshold" and is dropped. Falls back to a
/// serial pass below a small count where thread-dispatch overhead isn't worth
/// it (e.g. the album/playlist/artist pools, or narrow queries).
private func parallelScore<T>(_ items: [T], _ transform: (T) -> SearchResultItem?) -> [SearchResultItem] {
    let n = items.count
    if n < 96 { return items.compactMap(transform) }
    var out = [SearchResultItem?](repeating: nil, count: n)
    out.withUnsafeMutableBufferPointer { buf in
        DispatchQueue.concurrentPerform(iterations: n) { i in
            buf[i] = transform(items[i])
        }
    }
    return out.compactMap { $0 }
}

// MARK: - Search Generation (for cancellation)

private var currentSearchGeneration: Int = 0
private let staleResponse = "{\"results\":[],\"totalCount\":0,\"queryTimeMs\":0}"

// Relative cutoff for the provenance "loose tail": once a strong match exists,
// drop rows whose FIT falls below this fraction of the top fit. Keyed on fit
// (matchScore), not the metadata-inclusive score, so a favorite can't rescue a
// weak match. 0.7 is fit to real maintainer-labelled cutoff points: across
// labelled queries the floor-noise tail (fuzzy/partial matches that dropped a
// query token) sits at 0.60–0.62 × top while the last genuinely-good row never
// fell below 0.82 × top — a clean empty band. 0.7 cuts the tail without trimming
// good rows. Near-miss noise that scores 0.79–0.83 × top (fuzzy over-reach like
// "fast"→"vast", or a real track that dropped one token) OVERLAPS the good band
// and is deliberately left for the precision/fuzzy levers, not the cutoff.
var PROV_REL_CUTOFF: Double = 0.7

// Type priority for breaking provenance fit-ties: a named entity beats its own
// tracks when the query matches both equally well (e.g. "the roots" → artist
// over a song titled "Roots"). Only consulted on an exact fit tie.
private func provTypeRank(_ type: String) -> Int {
    switch type {
    case "artist": return 0
    case "album": return 1
    case "playlist": return 2
    default: return 3 // song
    }
}

// MARK: - Main Search Entry Points

enum EntityType {
    case song, album, playlist, artist
}

// Full library search across songs, albums, playlists, and artists.
// `includeExtended` mirrors the includeExtendedSongs preference: false gates
// the song lane to inLibrary = 1 unless the query itself says otherwise via
// --library/--extended (an explicit flag always wins over the preference).
@raycast func searchLibrary(dbPath: String, query: String, limit: Int, offset: Int, useSelectionBoost: Bool, seed: Int, includeExtended: Bool) -> String {
    return runSearch(dbPath: dbPath, query: query, limit: limit, offset: offset,
                     useSelectionBoost: useSelectionBoost, seed: seed, includeExtended: includeExtended,
                     types: [.song, .album, .playlist, .artist])
}

// Artists-only entry point. Used by relationship-management pickers and the
// Browse Artists search box (Manage Member Roster, Manage Group Affiliations,
// Manage Aliases). Restricts the unified search to artist candidates so
// phantom-artist matches with lower base scores can't get pushed past the
// result limit by an avalanche of song matches; selection-boost is disabled by
// the caller so a picker isn't biased by Search Music click history. Ranking is
// otherwise IDENTICAL to searchLibrary — same scoring, floor, and rescore pass.
@raycast func searchLibraryArtistsOnly(dbPath: String, query: String, limit: Int, useSelectionBoost: Bool) -> String {
    // includeExtended is moot here: the gate is a song-lane predicate and this
    // entry only searches artists (which extended tracks never create).
    return runSearch(dbPath: dbPath, query: query, limit: limit, offset: 0,
                     useSelectionBoost: useSelectionBoost, seed: 1, includeExtended: true, types: [.artist])
}

// Classify filter-shaped tokens in a query for the search-bar syntax toast.
// Returns JSON [{ token, kind: "unknown"|"badValue", key? }] — only the tokens
// that are definitively wrong; incomplete/valid ones are omitted. The TS caller
// adds the "currently being typed" exemption before surfacing anything. Cheap
// (pure string parsing, no DB), so it's fine to call per debounced keystroke.
@raycast func checkFilterSyntax(query: String) -> String {
    guard let data = try? JSONEncoder().encode(classifyFilterIssues(query)),
          let json = String(data: data, encoding: .utf8)
    else { return "[]" }
    return json
}

// Full ordered list of song persistent IDs for a filters-only browse, UNBOUNDED
// — the "Export Song Results to Playlist" action needs every matching song, not
// the display window. Songs only (the export target is a track playlist); returns
// [] when the filters exclude the song lane or there are no filters (nothing to
// browse). Same filter compile + sort + seed as the browse display, so the
// exported order matches what's on screen (shuffle included). Text queries never
// reach here — a scored search fits one chunk, so its caller exports the rows it
// already holds instead of re-fetching.
@raycast func browseSongIds(dbPath: String, query: String, seed: Int, includeExtended: Bool) -> String {
    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }
        let parsed = extractFilters(query)
        guard !parsed.filters.isEmpty else { return "[]" }
        // Same implicit extended-gate as runSearch, so the exported id list
        // matches what the browse displayed.
        let compiled = compileFilters(applyExtendedGate(parsed.filters, includeExtended: includeExtended), now: Date())
        guard compiled.lanes.contains(.song) else { return "[]" }
        let whereClause = compiled.whereClause(for: .song).map { "WHERE \($0) " } ?? ""
        let sql = "SELECT s.id FROM songs s \(whereClause)ORDER BY \(sortOrderBy(parsed.sort, lane: .song, seed: seed))"
        let ids = queryRows(db: db, sql: sql) { col($0, 0) }
        guard let data = try? JSONEncoder().encode(ids), let json = String(data: data, encoding: .utf8) else { return "[]" }
        return json
    } catch {
        return "[]"
    }
}

// Append the implicit `.library(true)` gate when the includeExtendedSongs
// preference is off and the query didn't take a position itself — an explicit
// --library/--extended always wins. `.library(true)` compiles to a song-lane
// predicate WITHOUT narrowing lanes, so injecting it never changes which
// entity lanes participate (and control flow stays keyed on the USER's
// filters — an empty query with the pref off is still a search, not a browse).
private func applyExtendedGate(_ filters: [Filter], includeExtended: Bool) -> [Filter] {
    guard !includeExtended else { return filters }
    let hasExplicit = filters.contains { if case .library = $0 { return true } else { return false } }
    return hasExplicit ? filters : filters + [.library(true)]
}

private func runSearch(dbPath: String, query: String, limit: Int, offset: Int, useSelectionBoost: Bool,
                       seed: Int, includeExtended: Bool, types: Set<EntityType>) -> String {
    currentSearchGeneration += 1
    let myGeneration = currentSearchGeneration
    let start = DispatchTime.now()

    do {
        let db = try openDatabase(dbPath)
        defer { sqlite3_close(db) }

        // Pull typed `--filter` tokens out of the raw query BEFORE anything else,
        // so the filter syntax never reaches the quoted-fragment / fuzzy pipeline.
        // Filters compile to per-lane SQL WHERE predicates (narrowing, never
        // scored) and restrict which entity lanes participate; `remaining` is the
        // search text with the filter tokens stripped. When there are no filters
        // this is a no-op: effectiveTypes == types and every predicate is nil, so
        // the scored path below is byte-identical to its pre-filter behavior.
        let parsed = extractFilters(query)
        let compiled = compileFilters(applyExtendedGate(parsed.filters, includeExtended: includeExtended), now: Date())
        let effectiveTypes = parsed.filters.isEmpty ? types : types.intersection(compiled.lanes)
        let searchText = parsed.remaining

        // Pull double-quoted fragments out of the (filter-stripped) query FIRST
        // (before sanitizeQuery strips the quote chars). Quoted words become an
        // exact gate on the candidate set; the plain words flow into scoring
        // unchanged. See docs/QUOTED-TERMS.md.
        let (fuzzyText, fragments) = extractQuotedFragments(searchText)
        // Scoring + selection-boost see the whole query with quotes UNWRAPPED
        // (quote chars removed, words kept in place) — the scorer never sees a
        // quote. Fuzzy retrieval tokens see only the UNQUOTED words; quoted words
        // drive the exact gate instead, so they don't spend the candidate budget
        // on fuzzy near-misses the gate would discard.
        let sanitized = sanitizeQuery(String(searchText.filter { !gateQuoteChars.contains($0) }))
        let fuzzySanitized = fragments.isEmpty ? sanitized : sanitizeQuery(fuzzyText)
        // Drop empty and all-punctuation tokens: sanitizeQuery now preserves the
        // word-internal "-", so a stray standalone "-" (e.g. "jay - z") would
        // otherwise become a `"-"*` term that zeroes the AND. Requiring an
        // alphanumeric keeps "jay-z" while discarding a lone separator.
        let tokens = fuzzySanitized.lowercased().components(separatedBy: .whitespaces)
            .filter { !$0.isEmpty && $0.contains(where: { $0.isLetter || $0.isNumber }) }
        // Coarse funnel terms (exact FTS phrases) and the folded fragments for
        // the Swift fine gate. Both empty when the query has no quotes.
        let gates = fragments.compactMap(gatePhrase)
        let foldedFragments = fragments.map(foldForGate)
        if tokens.isEmpty && gates.isEmpty {
            if parsed.filters.isEmpty {
                // No searchable query. Artist-only callers (Browse Artists' default
                // listing) use the empty query as a "list everything alphabetically"
                // signal so the browse list and a typed search share one source and
                // one alias collapse; every other caller gets an empty result.
                // limit/offset don't apply — Browse loads the full list and
                // paginates client-side.
                guard types == [.artist] else {
                    return encodeResponse(SearchResponse(results: [], totalCount: 0, queryTimeMs: 0))
                }
                let items = listAllArtists(db)
                if myGeneration != currentSearchGeneration { return staleResponse }
                let ms = Int((DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000)
                return encodeResponse(SearchResponse(results: items, totalCount: items.count, queryTimeMs: ms))
            }
            // Filters-only query → BROWSE: run the compiled predicates with no
            // scoring, newest-added first, returning just the [offset, offset+limit)
            // window the caller will display (it pages as the user scrolls, so the
            // whole-library `--songs` case never materializes at once). effectiveTypes
            // is already narrowed to the lanes the filters apply to.
            let browse = browseWithFilters(db: db, lanes: effectiveTypes, compiled: compiled, sort: parsed.sort, seed: seed, limit: limit, offset: offset)
            if myGeneration != currentSearchGeneration { return staleResponse }
            let ms = Int((DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000)
            return encodeResponse(SearchResponse(results: browse.items, totalCount: browse.totalCount, queryTimeMs: ms, hasMore: browse.hasMore))
        }

        // 1. Fetch candidates from SQL (2-tier: FTS-prefix + bigram-density).
        //    Quoted gates are AND-ed into each FTS MATCH (coarse funnel); a
        //    compiled filter predicate (nil when there are no filters) is a
        //    further AND gate, and effectiveTypes drops lanes the filters exclude.
        //    Artists carry no filterable attributes, so their lane only survives
        //    when the filters don't constrain it — no predicate is passed.
        var songs = effectiveTypes.contains(.song) ? fetchSongCandidates(db: db, tokens: tokens, gates: gates, query: sanitized, filter: compiled.whereClause(for: .song)) : []
        var albums = effectiveTypes.contains(.album) ? fetchAlbumCandidates(db: db, tokens: tokens, gates: gates, query: sanitized, filter: compiled.whereClause(for: .album)) : []
        var playlists = effectiveTypes.contains(.playlist) ? fetchPlaylistCandidates(db: db, tokens: tokens, gates: gates, query: sanitized, filter: compiled.whereClause(for: .playlist)) : []
        var artists = effectiveTypes.contains(.artist) ? fetchArtistCandidates(db: db, tokens: tokens, gates: gates, query: sanitized) : []
        // Fine gate: drop any candidate that doesn't contain EVERY quoted fragment
        // as a word-boundary-anchored literal (§4). Runs on the merged candidate
        // set, so it covers both the FTS and bigram tiers. No-op when unquoted.
        if !foldedFragments.isEmpty {
            songs = songs.filter { passesGate([$0.title, $0.artist, $0.album], foldedFragments: foldedFragments) }
            albums = albums.filter { passesGate([$0.title, $0.artist], foldedFragments: foldedFragments) }
            playlists = playlists.filter { passesGate([$0.title], foldedFragments: foldedFragments) }
            artists = artists.filter { passesGate($0.aliasNames, foldedFragments: foldedFragments) }
        }
        let tFetch = DispatchTime.now()

        // Check if superseded by newer search
        if myGeneration != currentSearchGeneration { return staleResponse }

        // 2. Fetch query selections for boost (only if enabled)
        let querySelections = useSelectionBoost ? fetchQuerySelections(db: db, query: sanitized) : [:]
        let tSelections = DispatchTime.now()

        // 3. Pre-compute provenance content tokens ONCE — reused across all
        // candidates (the scorer judges results by which field the query hit).
        let provToks = provContentTokens(sanitized)
        let tNlp = DispatchTime.now()

        // 4. Score and merge all candidates
        var allScored: [SearchResultItem] = []

        // Minimum match score to include (higher = better match, 0.3 = reasonable threshold)
        let minScore = 0.3
        // Relax threshold for very short queries (≤4 chars). Artists get a
        // slightly looser floor still (their candidate pool is small and a
        // short artist query is almost always navigational).
        let effectiveMin = sanitized.count <= 4 ? 0.15 : minScore
        let artistEffectiveMin = sanitized.count <= 4 ? 0.1 : effectiveMin

        // Score songs (parallel — the song candidate pool is the largest and
        // dominates scoring cost; see parallelScore for thread-safety rationale).
        allScored += parallelScore(songs) { song -> SearchResultItem? in
            let raw = provenanceScore(type: "song", title: song.title, artist: song.artist,
                                      album: song.album, aliases: storedCreditNames(song.creditNames),
                                      tokens: provToks)
            guard let matchScore = aboveMin(raw, minScore: effectiveMin) else { return nil }

            let b = applyBoosts(
                matchScore: matchScore,
                playCount: song.playCount, lastPlayedDate: song.lastPlayedDate,
                isLoved: song.isLoved, rating: song.rating, dateAdded: song.dateAdded
            )
            let boosts = BoostBreakdown(matchScore: matchScore, playBoost: b.play, recencyBoost: b.recency,
                                        favoriteBoost: b.favorite, ratingBoost: b.rating, dateAddedBoost: b.dateAdded)
            return SearchResultItem(
                type: "song", id: song.id, title: song.title, artist: song.artist, score: b.score, boosts: boosts,
                album: song.album, albumId: song.albumId, trackNumber: song.trackNumber,
                duration: song.duration, isLoved: song.isLoved, rating: song.rating, inLibrary: song.inLibrary
            )
        }

        // Score albums
        for album in albums {
            let raw = provenanceScore(type: "album", title: album.title, artist: album.artist,
                                      album: nil, aliases: storedCreditNames(album.memberNames),
                                      tokens: provToks)
            guard let matchScore = aboveMin(raw, minScore: effectiveMin) else { continue }

            let avgPlayCount = album.trackCount > 0 ? album.totalPlayCount / album.trackCount : 0
            let b = applyBoosts(
                matchScore: matchScore,
                playCount: avgPlayCount, lastPlayedDate: album.lastPlayedDate,
                isLoved: album.isLoved, rating: 0, dateAdded: album.dateAdded
            )
            var boosts = BoostBreakdown(matchScore: matchScore, playBoost: b.play, recencyBoost: b.recency,
                                        favoriteBoost: b.favorite, dateAddedBoost: b.dateAdded)
            var score = b.score
            if album.trackCount <= 1 {
                boosts.singlePenalty = SINGLE_PENALTY
                score += SINGLE_PENALTY
            }
            allScored.append(SearchResultItem(
                type: "album", id: album.id, title: album.title, artist: album.artist, score: score, boosts: boosts,
                isLoved: album.isLoved, trackCount: album.trackCount, artistId: album.artistId
            ))
        }

        // Score playlists
        for playlist in playlists {
            let raw = provenanceScore(type: "playlist", title: playlist.title, artist: "",
                                      album: nil, tokens: provToks)
            guard let matchScore = aboveMin(raw, minScore: effectiveMin) else { continue }

            let boosts = BoostBreakdown(matchScore: matchScore, playlistBoost: PLAYLIST_BOOST)
            allScored.append(SearchResultItem(
                type: "playlist", id: playlist.id, title: playlist.title, artist: "",
                score: matchScore + PLAYLIST_BOOST, boosts: boosts,
                albumId: playlist.artworkAlbumId, trackCount: playlist.trackCount, kind: playlist.kind
            ))
        }

        // Score artists (shared with the artists-only entry point so Browse
        // Artists and the relationship pickers rank identically to Search Music).
        allScored += scoreArtists(artists, minScore: artistEffectiveMin, provTokens: provToks)

        // Check if superseded before second pass
        if myGeneration != currentSearchGeneration { return staleResponse }

        // Rescore pass — applies the independent signals the provenance scorer
        // doesn't model: the query-selection boost learned from the user's past
        // picks. Each result is independent so it parallelizes; applied serially
        // for small N or via concurrentPerform over the buffer.
        let rescore: (inout SearchResultItem) -> Void = { result in

            // Query selection boost
            let itemId = result.id
            if let qs = querySelections[itemId], qs.count > 0 {
                let multiplier: Double = sanitized.count <= 2 ? 3.0 : 1.0
                let qsBoost = log(1.0 + Double(qs.count)) * QUERY_SELECTION_BOOST * multiplier * querySelectionDecay(lastSelected: qs.lastSelected)
                result.boosts.querySelection = qsBoost
                result.score += qsBoost
            }
        }
        if allScored.count < 96 {
            for i in 0..<allScored.count { rescore(&allScored[i]) }
        } else {
            allScored.withUnsafeMutableBufferPointer { buf in
                DispatchQueue.concurrentPerform(iterations: buf.count) { i in
                    rescore(&buf[i])
                }
            }
        }
        let tScoring = DispatchTime.now()

        // 5. Sort by score (higher = better) and paginate. rescore mutated
        // score/boosts in place, so the scored array IS the response — no rebuild.
        // Lexicographic: (1) fit, the pure F0.5 matchScore; (2) own-name recall so
        // a named entity wins a fit tie over its own tracks; (3) type priority;
        // (4) full score (metadata + selection) as the within-tie tiebreak — never
        // able to cross a fit boundary. This is the "metadata can't swamp fit" rule.
        // Precompute the own-name-recall tiebreak ONCE per item, then sort on
        // the cached value (decorate-sort-undecorate). It used to be recomputed
        // inside the comparator, which is catastrophic for tie-heavy queries: a
        // prolific artist yields hundreds of items sharing the top fit score, so
        // the comparator fell through to provOwnNameRecall on nearly every one of
        // its O(n log n) comparisons — a tokenize-and-recall pass run thousands of
        // times, dominating the whole search (~1s). This makes it n passes with
        // identical ordering.
        let ranked = allScored.map { item -> (item: SearchResultItem, ownName: Double) in
            (item, provOwnNameRecall(type: item.type, title: item.title, artist: item.artist,
                                     aliases: item.aliasNames, tokens: provToks))
        }.sorted { a, b in
            if abs(a.item.boosts.matchScore - b.item.boosts.matchScore) > 1e-6 {
                return a.item.boosts.matchScore > b.item.boosts.matchScore
            }
            // On a fit tie: the thing the query NAMES beats things merely BY it
            // (a "Black Thought" playlist over albums by Black Thought).
            if abs(a.ownName - b.ownName) > 1e-6 { return a.ownName > b.ownName }
            let ta = provTypeRank(a.item.type), tb = provTypeRank(b.item.type)
            if ta != tb { return ta < tb }
            return a.item.score > b.item.score
        }
        allScored = ranked.map { $0.item }
        // Relative cutoff: trim the loose tail once a strong match exists.
        if let topFit = allScored.first?.boosts.matchScore, topFit > 0 {
            allScored = allScored.filter { $0.boosts.matchScore >= PROV_REL_CUTOFF * topFit }
        }

        // A --sort: on a text query reorders the RELEVANT set (post-cutoff), not the
        // whole library: candidates are found and ranked by relevance first, then the
        // survivors are sorted by the user's keys — with the relevance order kept as
        // the tie-break (two rows equal under the sort keys stay in "best match
        // first" order). This is why sorting runs here and not in SQL: on a query the
        // candidate set is scored in memory, so there's no ORDER BY to piggyback on
        // (the filters-only browse path DOES sort in SQL — sortOrderBy). Same keys,
        // same comparator (sortLess), same seed as browse, so the two agree. The
        // sort-value lookup reuses the candidate rows still in scope (they carry
        // rowid + the date/play/rating columns the response items don't).
        if !parsed.sort.isEmpty {
            var sortVals: [String: RowSortValues] = [:]
            sortVals.reserveCapacity(songs.count + albums.count + playlists.count + artists.count)
            for c in songs { sortVals["song\u{1}\(c.id)"] = sortValues(c) }
            for c in albums { sortVals["album\u{1}\(c.id)"] = sortValues(c) }
            for c in playlists { sortVals["playlist\u{1}\(c.id)"] = sortValuesNameOnly(title: c.title, rowid: c.rowid) }
            for c in artists { sortVals["artist\u{1}\(c.artistId)"] = sortValuesNameOnly(title: c.artist, artist: c.artist) }
            let zero = sortValuesNameOnly(title: "")
            allScored = allScored.enumerated().map { (idx, item) in
                (item, sortVals["\(item.type)\u{1}\(item.id)"] ?? zero, idx)
            }.sorted { a, b in
                // sortLess is a strict "is-before"; call it both ways so a true tie
                // (neither before the other) falls through to the relevance index.
                if sortLess(a.1, b.1, by: parsed.sort, seed: seed) { return true }
                if sortLess(b.1, a.1, by: parsed.sort, seed: seed) { return false }
                return a.2 < b.2
            }.map { $0.0 }
        }

        let totalCount = allScored.count
        let results = Array(allScored.dropFirst(offset).prefix(limit))
        let hasMore = offset + results.count < totalCount

        let end = DispatchTime.now()
        let ms = Int((end.uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000)

        let us = { (a: DispatchTime, b: DispatchTime) in Int((b.uptimeNanoseconds - a.uptimeNanoseconds) / 1_000) }
        let phases = SearchPhases(
            fetchUs: us(start, tFetch),
            selectionsUs: us(tFetch, tSelections),
            nlpUs: us(tSelections, tNlp),
            scoringUs: us(tNlp, tScoring),
            finalizeUs: us(tScoring, end),
            candidates: songs.count + albums.count + playlists.count + artists.count
        )
        return encodeResponse(SearchResponse(results: results, totalCount: totalCount, queryTimeMs: ms, hasMore: hasMore, phases: phases))
    } catch {
        return "{\"error\": \"\(error)\"}"
    }
}

// MARK: - Per-candidate scoring helpers

// Drop a raw text score below the per-type minimum; otherwise pass it through.
private func aboveMin(_ raw: Double, minScore: Double) -> Double? {
    return raw < minScore ? nil : raw
}

// Score artist candidates into result items: max-over-aliases text score (so a
// query for an alias variant hits the unified identity), play-count-only boost
// scaled by relevance, and the "Also known as" subtitle (formatting drift
// filtered via meaningfullyDifferentAliases). Shared by the full and
// artists-only search paths so every artist surface ranks identically.
private func scoreArtists(_ artists: [ArtistCandidate], minScore: Double, provTokens: [String]) -> [SearchResultItem] {
    var out: [SearchResultItem] = []
    for artist in artists {
        // Identity = the artist's display name plus every alias member name, so a
        // query for any alias variant hits the unified identity.
        let raw = provenanceScore(type: "artist", title: artist.artist, artist: artist.artist,
                                  album: nil, aliases: artist.aliasNames, tokens: provTokens)
        guard let matchScore = aboveMin(raw, minScore: minScore) else { continue }

        var boosts = BoostBreakdown(matchScore: matchScore)
        var score = matchScore
        if artist.totalPlayCount > 0 {
            let relevance = Swift.min(matchScore, 1.0)
            boosts.playBoost = log(1.0 + Double(artist.totalPlayCount)) * PLAY_BOOST * relevance
            score += boosts.playBoost
        }

        // "Also known as" list — only aliases *meaningfully* different from the
        // display name (drops formatting drift like "Malik B." vs "Malik B" and
        // credit-string permutations). nil when standalone or none remain.
        let nonDisplayAliases: [String]? = {
            guard artist.aliasGroupId != nil else { return nil }
            let meaningful = meaningfullyDifferentAliases(displayName: artist.artist, aliasNames: artist.aliasNames)
            return meaningful.isEmpty ? nil : meaningful
        }()

        out.append(SearchResultItem(
            type: "artist", id: artist.artistId, title: artist.artist, artist: artist.artist,
            score: score, boosts: boosts, artistId: artist.artistId, albumCount: artist.albumCount,
            aliasGroupId: artist.aliasGroupId, aliasNames: nonDisplayAliases, isPhantom: artist.isPhantom
        ))
    }
    return out
}

// Browse-all artist listing: every canonical identity plus bare (un-aliased)
// phantoms, alphabetical, unscored. Produces the SAME collapsed "Also known as"
// list as a typed search (via meaningfullyDifferentAliases) so Browse Artists'
// default view and its search box agree by construction — Browse is discovery,
// not ranking, so there's no score to compute. Reads the materialized
// canonical_artists read-model (lazy-built if absent, same as the search path).
private func listAllArtists(_ db: OpaquePointer) -> [SearchResultItem] {
    ensureCanonicalArtists(db)
    // canonical_artists holds one row per identity (aliased members already
    // folded into their group). Bare phantoms have no canonical_artists row and
    // no albums, so UNION them in by name — mirrors buildArtistListQuery's
    // combined CTE, minus the now-unneeded alias subquery.
    // is_phantom: bare phantoms (UNION arm) are music-less; canonical_artists
    // rows are not (even phantom-display groups have music via their members).
    // member_count / affiliation_count mirror buildArtistListQuery's correlated
    // subqueries (artist_memberships, expanded across the alias group) — they
    // drive Manage Relationships' two sections.
    let sql = """
        SELECT base.group_key, base.display_name, base.album_count, base.alias_group_id,
               base.member_names, base.is_phantom,
               (SELECT COUNT(*) FROM artist_memberships
                 WHERE group_id = base.group_key
                    OR group_id IN (SELECT artist_id FROM artist_links WHERE canonical_id = base.group_key)) AS member_count,
               (SELECT COUNT(*) FROM artist_memberships
                 WHERE member_id = base.group_key
                    OR member_id IN (SELECT artist_id FROM artist_links WHERE canonical_id = base.group_key)) AS affiliation_count
        FROM (
            SELECT ca.group_key AS group_key, ca.display_name AS display_name,
                   ca.album_count AS album_count, ca.alias_group_id AS alias_group_id,
                   ca.member_names AS member_names, 0 AS is_phantom
            FROM canonical_artists ca
            UNION ALL
            SELECT pa.id, pa.name, 0, NULL, '', 1
            FROM phantom_artists pa
            WHERE pa.name != ''
              AND NOT EXISTS (SELECT 1 FROM artist_links WHERE artist_id = pa.id)
        ) base
        ORDER BY base.display_name COLLATE NOCASE
    """
    let mapper: (OpaquePointer) -> SearchResultItem = { stmt in
        let groupKey = col(stmt, 0)
        let displayName = col(stmt, 1)
        let albumCount = intCol(stmt, 2)
        let aliasGroupId = optCol(stmt, 3)
        let memberNamesCsv = col(stmt, 4)
        let isPhantom = intCol(stmt, 5) == 1
        let memberCount = intCol(stmt, 6)
        let affiliationCount = intCol(stmt, 7)
        let members = memberNamesCsv.isEmpty ? [] : memberNamesCsv.components(separatedBy: "\u{1F}")
        let nonDisplayAliases: [String]? = {
            guard aliasGroupId != nil else { return nil }
            let meaningful = meaningfullyDifferentAliases(displayName: displayName, aliasNames: members)
            return meaningful.isEmpty ? nil : meaningful
        }()
        return SearchResultItem(
            type: "artist", id: groupKey, title: displayName, artist: displayName,
            score: 0, boosts: BoostBreakdown(), artistId: groupKey, albumCount: albumCount,
            aliasGroupId: aliasGroupId, aliasNames: nonDisplayAliases, isPhantom: isPhantom,
            memberCount: memberCount, affiliationCount: affiliationCount
        )
    }
    return queryRows(db: db, sql: sql, mapper: mapper)
}

// MARK: - Query Sanitization

private func sanitizeQuery(_ input: String) -> String {
    // Strip FTS5 special syntax, but KEEP "-" (and "/", never in this class) as a
    // word-INTERNAL connector. A hyphenated name is stored tokenized on the
    // boundary ("JAŸ-Z" → tokens jay,z), so a query token quoted in the MATCH
    // expression as "jay-z"* becomes a phrase [jay z]* that finds it — whereas
    // the old strip fused it to "jayz", which matched nothing (FTS or scorer).
    // The scorer keeps "jay-z" as one token too, so it matches the field EXACTLY
    // rather than via a lossy edit. A token that's ONLY punctuation is dropped by
    // the caller's tokenizer, so a bare "-" can't poison the AND.
    //
    // Returns a plain VALUE, not SQL-ready text. It used to double the
    // apostrophe here for inline interpolation, which quietly corrupted every
    // non-SQL consumer: the scorer compared "don''t" against a field yielding
    // "don't" and scored an exact match as a fuzzy near-miss, and the bigram
    // tier escaped a second time into "''''". Escaping now happens where the
    // value actually meets SQL — see sqlLiteral.
    return input.replacingOccurrences(of: "[*\"():^{}+~|.,]", with: "", options: .regularExpression)
        .trimmingCharacters(in: .whitespaces)
}

/// Wrap a value as a single-quoted SQL literal, escaping embedded apostrophes.
/// Used for the FTS MATCH expressions, which can't be bound as a parameter the
/// way an ordinary value can because the expression is assembled from tokens.
private func sqlLiteral(_ value: String) -> String {
    "'" + value.replacingOccurrences(of: "'", with: "''") + "'"
}

// MARK: - Quoted-Fragment Gate
//
// A double-quoted fragment is a per-fragment opt-out of fuzzy matching: it must
// appear EXACTLY (casing and accents aside) in the result, on a word boundary,
// with internal separators literal — `"blu"` finds "Blu" not "Blue", `"jay-z"`
// finds "Jay-Z" not "Jay Z". See docs/QUOTED-TERMS.md. The extraction runs
// BEFORE sanitizeQuery strips the quote chars; the plain words then flow into
// the normal scoring stream unchanged (the scorer never sees a quote), while a
// two-stage gate (exact FTS phrase in the MATCH funnel + the Swift anchored-
// literal pass below) enforces the constraint on the candidate set only.

private let gateQuoteChars: Set<Character> = ["\"", "\u{201C}", "\u{201D}"]

// Split a raw query into its unquoted (fuzzy) text and the literal fragments
// that were inside double quotes. Straight and curly quotes both delimit; an
// unterminated quote runs to end-of-string; empty/whitespace fragments drop.
private func extractQuotedFragments(_ raw: String) -> (fuzzy: String, fragments: [String]) {
    guard raw.contains(where: { gateQuoteChars.contains($0) }) else { return (raw, []) }
    var fuzzy = ""
    var fragments: [String] = []
    var current = ""
    var inQuote = false
    for ch in raw {
        if gateQuoteChars.contains(ch) {
            if inQuote {
                let trimmed = current.trimmingCharacters(in: .whitespaces)
                if !trimmed.isEmpty { fragments.append(trimmed) }
                current = ""
            }
            inQuote.toggle()
        } else if inQuote {
            current.append(ch)
        } else {
            fuzzy.append(ch)
        }
    }
    if inQuote {
        let trimmed = current.trimmingCharacters(in: .whitespaces)
        if !trimmed.isEmpty { fragments.append(trimmed) }
    }
    return (fuzzy, fragments)
}

// Fold a string for gate comparison: diacritics + case, nothing else (internal
// punctuation like the "-" in "jay-z" is preserved as a literal char). Matches
// the fold used by normalizeNameTokens / provSplit so the gate and the scorer
// agree on accents.
private func foldForGate(_ s: String) -> String {
    s.folding(options: .diacriticInsensitive, locale: nil).lowercased()
}

// Ordered alphanumeric tokens of a fragment, for building the coarse FTS phrase.
// "jay-z" → [jay, z], "kanye west" → [kanye, west]. Empty for a fragment with no
// alphanumerics ("!!!") — such a fragment can't be FTS-funneled (see §8).
private func gateTokens(_ fragment: String) -> [String] {
    let folded = foldForGate(fragment)
    var stripped = ""
    for ch in folded { stripped.append(ch.isLetter || ch.isNumber ? ch : " ") }
    return stripped.split(separator: " ").map(String.init)
}

// The exact FTS phrase for a fragment: its tokens joined, NO trailing "*" (exact,
// not prefix) so the coarse funnel spends the candidate budget on rows that can
// pass the gate. Returns nil when the fragment has no FTS tokens.
private func gatePhrase(_ fragment: String) -> String? {
    let toks = gateTokens(fragment)
    return toks.isEmpty ? nil : toks.joined(separator: " ")
}

// True if `needle` (already folded) occurs in `hay` (already folded) as a
// word-boundary-anchored literal substring: flanked by a non-alphanumeric char
// or a string edge. Internal chars of `needle` (a "-") must match literally.
private func anchoredLiteralContains(_ hay: String, _ needle: String) -> Bool {
    if needle.isEmpty { return false }
    func isAlnum(_ c: Character) -> Bool { c.isLetter || c.isNumber }
    var from = hay.startIndex
    while let r = hay.range(of: needle, range: from..<hay.endIndex) {
        let beforeOK = r.lowerBound == hay.startIndex || !isAlnum(hay[hay.index(before: r.lowerBound)])
        let afterOK = r.upperBound == hay.endIndex || !isAlnum(hay[r.upperBound])
        if beforeOK && afterOK { return true }
        from = hay.index(after: r.lowerBound)
    }
    return false
}

// A candidate passes the fine gate iff EVERY folded fragment appears (anchored-
// literal) in AT LEAST ONE of its fields. Fields are folded once and checked
// per-field (never concatenated, which would let a fragment span a field edge).
private func passesGate(_ fields: [String], foldedFragments: [String]) -> Bool {
    if foldedFragments.isEmpty { return true }
    let foldedFields = fields.map(foldForGate)
    return foldedFragments.allSatisfy { frag in
        foldedFields.contains { anchoredLiteralContains($0, frag) }
    }
}

// MARK: - SQL Candidate Fetchers (FTS-prefix + bigram-density)
//
// Each fetcher builds its tier SQL strings and hands them off to
// runTieredFetch, which queries each tier in order and deduplicates rows
// by `seenKey`. nil tier entries (no bigrams for a <2-char query, etc.) are
// skipped — keeping the result-set order identical to a hand-rolled per-tier
// loop.
//
// bm25 weights on the FTS tiers are inverse: lower = more important. For
// songs we weight title (10.0) > artist (5.0) > album (2.5) so a query
// that hits the title ranks above one that only hits the album it
// appeared on. The bigram tier is the last-resort fallback for typos that
// survive both prefix and fuzzy matching.

// Runs each tier's SQL in order and deduplicates rows by `seenKey`, so an
// earlier (higher-precision) tier wins when the same row matches multiple ways.
// nil tiers (e.g. no bigrams for a <2-char query) are skipped.
private func runTieredFetch<T>(
    db: OpaquePointer,
    seenKey: (T) -> String,
    mapper: @escaping (OpaquePointer) -> T,
    tiers: [String?]
) -> [T] {
    var seen = Set<String>()
    var results: [T] = []
    for case let sql? in tiers {
        for row in queryRows(db: db, sql: sql, mapper: mapper) {
            if seen.insert(seenKey(row)).inserted {
                results.append(row)
            }
        }
    }
    return results
}

// Build the AND-combined FTS MATCH expression: fuzzy tokens as prefix phrases
// ("tok"*) plus quoted gate phrases as EXACT phrases ("phrase", no star). An
// optional colPrefix ("{title}: " / "{artist}: ") column-qualifies every term.
// With no gates this is byte-identical to the old `tokens.map { "\"\($0)\"*" }`.
private func ftsMatchExpr(_ tokens: [String], gates: [String] = [], colPrefix: String = "") -> String {
    let fuzzy = tokens.map { "\(colPrefix)\"\($0)\"*" }
    let exact = gates.map { "\(colPrefix)\"\($0)\"" }
    return (fuzzy + exact).joined(separator: " AND ")
}

// Column lists + row mappers shared between the scored fetchers (below) and the
// filter browse fetchers (fetchXBrowse) — both read identical projections in the
// identical column order, so hoisting them keeps the two paths in lockstep.
private let songCandidateCols = "s.id, s.title, s.artist, s.album, s.albumId, s.trackNumber, s.duration, s.isLoved, s.rating, s.playCount, s.lastPlayedDate, s.dateAdded, s.releaseDate, s.inLibrary, s.rowid, s.creditNames"
private let songCandidateMapper: (OpaquePointer) -> SongCandidate = { stmt in
    SongCandidate(
        id: col(stmt, 0), title: col(stmt, 1), artist: col(stmt, 2),
        album: col(stmt, 3), albumId: col(stmt, 4), trackNumber: intCol(stmt, 5),
        duration: doubleCol(stmt, 6),
        isLoved: intCol(stmt, 7) == 1, rating: intCol(stmt, 8),
        playCount: intCol(stmt, 9), lastPlayedDate: optCol(stmt, 10),
        dateAdded: optCol(stmt, 11), releaseDate: optCol(stmt, 12),
        inLibrary: intCol(stmt, 13) == 1, rowid: intCol(stmt, 14),
        creditNames: col(stmt, 15)
    )
}
private let albumCandidateCols = "a.id, a.title, a.artist, a.artistId, a.trackCount, a.isLoved, a.totalPlayCount, a.lastPlayedDate, a.dateAdded, a.releaseDate, a.rowid, a.memberNames"
private let albumCandidateMapper: (OpaquePointer) -> AlbumCandidate = { stmt in
    AlbumCandidate(
        id: col(stmt, 0), title: col(stmt, 1), artist: col(stmt, 2),
        artistId: col(stmt, 3), trackCount: intCol(stmt, 4),
        isLoved: intCol(stmt, 5) == 1, totalPlayCount: intCol(stmt, 6),
        lastPlayedDate: optCol(stmt, 7), dateAdded: optCol(stmt, 8), releaseDate: optCol(stmt, 9), rowid: intCol(stmt, 10),
        memberNames: col(stmt, 11)
    )
}
// trackCount / artworkAlbumId are SQL-derived from the trackIds blob — the blob
// is large for big smart playlists and no consumer needs it row-side anymore
// (queueing is by-reference via the drainer).
//
// artworkAlbumId walks the track list for the first track that resolves to a
// real ALBUM ROW, rather than taking track 1's albumId blindly. Track 1 is a
// lottery: a playlist that opens with extended/cloud tracks has an albumId in
// `songs` but no matching `albums` row, so no artwork was ever extracted and
// the row fell back to a generic icon. Requiring the album row is a proxy for
// "a thumbnail exists" — SQL can't stat files, and the TS side does that check
// — but a good one at 3,304 artwork files for 3,321 albums. Measured on the
// real cache: 61 of 100 non-empty playlists got an icon before, 90 after.
//
// Capped at 200 because the scan is per-keystroke. `LIMIT 1` means the common
// case stops on the first track; only all-cloud playlists walk deep. Cost of
// the cap, measured over the full table: +3.9ms vs the old single lookup, and
// the depth buys real coverage — 20 would reach only 82.
private let playlistCandidateCols =
    "p.id, p.title, json_array_length(p.trackIds), " +
    "(SELECT s.albumId FROM json_each(p.trackIds) je JOIN songs s ON s.id = je.value " +
    "JOIN albums a ON a.id = s.albumId WHERE je.key < 200 LIMIT 1), p.kind, p.rowid"
private let playlistCandidateMapper: (OpaquePointer) -> PlaylistCandidate = { stmt in
    PlaylistCandidate(id: col(stmt, 0), title: col(stmt, 1), trackCount: intCol(stmt, 2),
                      artworkAlbumId: optCol(stmt, 3), kind: col(stmt, 4), rowid: intCol(stmt, 5))
}

// Render a compiled filter predicate as an AND-tail for a WHERE that already has
// a leading condition (the FTS MATCH or the bigram condition). Empty when there
// is no filter, so the generated SQL is byte-identical to the pre-filter form.
private func andFilter(_ filter: String?) -> String {
    filter.map { " AND (\($0))" } ?? ""
}

private func fetchSongCandidates(db: OpaquePointer, tokens: [String], gates: [String], query: String, filter: String?) -> [SongCandidate] {
    let cols = songCandidateCols
    let f = andFilter(filter)
    // creditNames carries the artist column's bm25 weight — an alias name IS
    // the artist name, just spelled differently (the aliasing invariant).
    let ftsSql: String? = "SELECT \(cols) FROM songs s JOIN songs_fts ON songs_fts.rowid = s.rowid WHERE songs_fts MATCH \(sqlLiteral(ftsMatchExpr(tokens, gates: gates)))\(f) ORDER BY bm25(songs_fts, 10.0, 5.0, 2.5, 5.0) LIMIT 200"

    // The haystack is hoisted into a MATERIALIZED CTE so LOWER(concat) runs
    // ONCE per row. Inline, the field expression is textually embedded in
    // every bigram's CASE (twice — WHERE sum + ORDER BY sum), so a K-bigram
    // query re-evaluated it up to 2K times per row; hoisting benched 188→128ms
    // on a 16-bigram query over 45K songs. (MATERIALIZED needs SQLite ≥3.35 —
    // fine, the system SQLite on any supported macOS is far newer.)
    let bigramSql: String? = buildBigramCondition(tokens: tokens, field: "h.hay").map {
        "WITH h AS MATERIALIZED (SELECT rowid AS rid, LOWER(s.title || ' ' || s.artist || ' ' || s.creditNames) AS hay FROM songs s) "
            + "SELECT \(cols) FROM songs s JOIN h ON h.rid = s.rowid WHERE \($0.condition)\(f) ORDER BY (\($0.ordering)) DESC LIMIT 100"
    }

    return runTieredFetch(db: db, seenKey: { $0.id }, mapper: songCandidateMapper, tiers: [ftsSql, bigramSql])
}

private func fetchAlbumCandidates(db: OpaquePointer, tokens: [String], gates: [String], query: String, filter: String?) -> [AlbumCandidate] {
    let cols = albumCandidateCols
    let f = andFilter(filter)
    // memberNames carries the artist column's bm25 weight (see songs above).
    let ftsSql: String? = "SELECT \(cols) FROM albums a JOIN albums_fts ON albums_fts.rowid = a.rowid WHERE albums_fts MATCH \(sqlLiteral(ftsMatchExpr(tokens, gates: gates)))\(f) ORDER BY bm25(albums_fts, 10.0, 3.0, 3.0) LIMIT 200"

    // Haystack hoisted into a MATERIALIZED CTE — see fetchSongCandidates.
    let bigramSql: String? = buildBigramCondition(tokens: tokens, field: "h.hay").map {
        "WITH h AS MATERIALIZED (SELECT rowid AS rid, LOWER(a.title || ' ' || a.artist || ' ' || a.memberNames) AS hay FROM albums a) "
            + "SELECT \(cols) FROM albums a JOIN h ON h.rid = a.rowid WHERE \($0.condition)\(f) ORDER BY (\($0.ordering)) DESC LIMIT 75"
    }

    return runTieredFetch(db: db, seenKey: { $0.id }, mapper: albumCandidateMapper, tiers: [ftsSql, bigramSql])
}

/// Folders are rows in `playlists` because Browse Playlists renders its tree
/// from that table, but they are deliberately NOT search results. A folder
/// carries no track list of its own — our `trackIds` is empty — so it surfaces
/// as a "0 tracks" row whose queue actions all bail on the empty guard, while
/// Play alone happens to work because it goes to Music by name. Music would
/// answer with the union of the folder's children (one folder here reports
/// 4,223 tracks), but honouring that means special-casing the guard, icon, tag
/// and count so a search result can queue a multi-thousand-track blob. Cheaper
/// to cut the expectation: folders stay findable in Browse Playlists, where
/// they mean something. `IS NOT` rather than `!=` so a NULL kind still matches.
private let excludeFolders = "p.kind IS NOT 'folder'"

private func fetchPlaylistCandidates(db: OpaquePointer, tokens: [String], gates: [String], query: String, filter: String?) -> [PlaylistCandidate] {
    let f = andFilter(filter)
    // Column-qualified MATCH — playlists FTS includes the title only, but
    // the `{title}:` predicate keeps the expression syntactically aligned
    // with the artist case below for the few maintainers reading both.
    let ftsMatch = ftsMatchExpr(tokens, gates: gates, colPrefix: "{title}: ")
    let ftsSql: String? = "SELECT \(playlistCandidateCols) FROM playlists p JOIN playlists_fts ON playlists_fts.rowid = p.rowid WHERE playlists_fts MATCH \(sqlLiteral(ftsMatch)) AND \(excludeFolders)\(f) LIMIT 50"

    let bigramSql: String? = buildBigramCondition(tokens: tokens, field: "LOWER(p.title)").map {
        "SELECT \(playlistCandidateCols) FROM playlists p WHERE \($0.condition) AND \(excludeFolders)\(f) ORDER BY (\($0.ordering)) DESC LIMIT 50"
    }

    return runTieredFetch(db: db, seenKey: { $0.id }, mapper: playlistCandidateMapper, tiers: [ftsSql, bigramSql])
}

// MARK: - Filter browse fetchers (WHERE-only, no funnel, windowed)
//
// The filters-only path (typed `--flags` with no search text). Each returns the
// newest `limit` rows matching the compiled predicate — no FTS/bigram funnel.
// `filter` is nil for a bare entity browse (`--albums`), listing the whole lane.
//
// Windowing matters: the songs lane alone can be tens of thousands of rows, and
// the TS layer holds the whole response in memory. So browse is paginated — the
// caller requests just the window it will display (offset..offset+limit) and
// pages as the user scrolls (see browseWithFilters + UnifiedSearchView). The
// `limit` here is the fetch bound the window slice is taken from.

private func fetchSongsBrowse(db: OpaquePointer, filter: String?, orderBy: String, limit: Int) -> [SongCandidate] {
    let whereClause = filter.map { "WHERE \($0) " } ?? ""
    let sql = "SELECT \(songCandidateCols) FROM songs s \(whereClause)ORDER BY \(orderBy) LIMIT \(limit)"
    return queryRows(db: db, sql: sql, mapper: songCandidateMapper)
}

private func fetchAlbumsBrowse(db: OpaquePointer, filter: String?, orderBy: String, limit: Int) -> [AlbumCandidate] {
    let whereClause = filter.map { "WHERE \($0) " } ?? ""
    let sql = "SELECT \(albumCandidateCols) FROM albums a \(whereClause)ORDER BY \(orderBy) LIMIT \(limit)"
    return queryRows(db: db, sql: sql, mapper: albumCandidateMapper)
}

private func fetchPlaylistsBrowse(db: OpaquePointer, filter: String?, orderBy: String, limit: Int) -> [PlaylistCandidate] {
    // Folders are excluded here too, so `--playlists` agrees with the scored
    // path rather than listing rows the search lane hides.
    let whereClause = filter.map { "WHERE \($0) AND \(excludeFolders) " } ?? "WHERE \(excludeFolders) "
    let sql = "SELECT \(playlistCandidateCols) FROM playlists p \(whereClause)ORDER BY \(orderBy) LIMIT \(limit)"
    return queryRows(db: db, sql: sql, mapper: playlistCandidateMapper)
}

// SearchResultItem builders for the browse path (score 0, no boosts) — mirror
// the per-entity field projections the scored path fills in.
private func browseItem(_ s: SongCandidate) -> SearchResultItem {
    SearchResultItem(type: "song", id: s.id, title: s.title, artist: s.artist, score: 0, boosts: BoostBreakdown(),
                     album: s.album, albumId: s.albumId, trackNumber: s.trackNumber, duration: s.duration,
                     isLoved: s.isLoved, rating: s.rating, inLibrary: s.inLibrary)
}
private func browseItem(_ a: AlbumCandidate) -> SearchResultItem {
    SearchResultItem(type: "album", id: a.id, title: a.title, artist: a.artist, score: 0, boosts: BoostBreakdown(),
                     isLoved: a.isLoved, trackCount: a.trackCount, artistId: a.artistId)
}
private func browseItem(_ p: PlaylistCandidate) -> SearchResultItem {
    SearchResultItem(type: "playlist", id: p.id, title: p.title, artist: "", score: 0, boosts: BoostBreakdown(),
                     albumId: p.artworkAlbumId, trackCount: p.trackCount, kind: p.kind)
}

// Count the rows a browse predicate matches on one lane — a `SELECT COUNT(*)`,
// cheap even over the whole songs table, and cheaper than the ORDER BY the window
// fetch already does. Powers the total shown in the "Results X–Y of N" chunk rows
// and the exact hasMore.
private func countBrowse(db: OpaquePointer, from: String, filter: String?) -> Int {
    let whereClause = filter.map { " WHERE \($0)" } ?? ""
    let sql = "SELECT COUNT(*) FROM \(from)\(whereClause)"
    return queryRows(db: db, sql: sql, mapper: { intCol($0, 0) }).first ?? 0
}

// MARK: - Browse sort compilation
//
// A `--sort:` spec is encoded for ordering TWICE, and the two encodings MUST
// agree — otherwise the same query orders differently depending on which path
// runs:
//   (a) SQL ORDER BY — sortColumn + isTextSortField, assembled by sortOrderBy.
//       Drives the per-lane window fetches (browseWithFilters) and the export
//       (browseSongIds), which order in SQLite.
//   (b) Swift comparator — sortLess, reading RowSortValues (filled by the
//       sortValues / sortValuesNameOnly overloads). Orders rows already IN
//       MEMORY, where there's no ORDER BY to hook: BOTH the multi-lane browse
//       merge AND the scored re-sort on the text-query path.
// They agree because numeric and ISO-date-TEXT fields compare identically on
// both sides, and title/artist/album use case-insensitive compare on both
// (COLLATE NOCASE <-> isTextSortField). A field a lane lacks (e.g. rating on
// albums) is constant there, so the SQL term is dropped and the comparator uses
// its zero value — consistent either way. `random` is seed-based, handled
// separately.
//
// KEEP IN SYNC when adding or changing a field — touch ALL of: sortColumn,
// isTextSortField, RowSortValues + the sortValues* overloads, and sortLess. The
// SearchFilters battery is the backstop that flags a half-applied change.

private func sortColumn(_ field: SortField, lane: EntityType) -> String? {
    switch (field, lane) {
    case (.added, .song): return "s.dateAdded"
    case (.added, .album): return "a.dateAdded"
    case (.released, .song): return "s.releaseDate"
    case (.released, .album): return "a.releaseDate"
    case (.plays, .song): return "s.playCount"
    case (.plays, .album): return "a.totalPlayCount"
    case (.played, .song): return "s.lastPlayedDate"
    case (.played, .album): return "a.lastPlayedDate"
    case (.rating, .song): return "s.rating"
    case (.title, .song): return "s.title"
    case (.title, .album): return "a.title"
    case (.title, .playlist): return "p.title"
    case (.artist, .song): return "s.artist"
    case (.artist, .album): return "a.artist"
    case (.album, .song): return "s.album"
    case (.album, .album): return "a.title" // an album's "album" is its own name
    case (.track, .song): return "s.trackNumber"
    default: return nil
    }
}

// String fields that need case-insensitive collation to match the comparator.
// One of the sort-field encoding sites — see the KEEP IN SYNC note above.
private func isTextSortField(_ field: SortField) -> Bool {
    switch field {
    case .title, .artist, .album: return true
    default: return false
    }
}

// Trailing default tiebreak per lane (the original browse order).
private func defaultBrowseOrder(_ lane: EntityType) -> String {
    switch lane {
    case .playlist: return "p.title COLLATE NOCASE"
    case .album: return "a.dateAdded DESC"
    default: return "s.dateAdded DESC"
    }
}

// Seeded-shuffle key. Multiplying a row's rowid by a per-session odd-ish seed mod
// a large prime is a bijection over the rowids → a distinct key per row → a true
// permutation (no dupes/gaps), stable for a seed, and a total order (so any sort
// key after it is a no-op, which is the "shuffle within the groups above it"
// semantics). Both SQL and the merge comparator compute it identically.
private let shufflePrime = 2_147_483_647 // 2^31 − 1

private func rowidAlias(_ lane: EntityType) -> String {
    switch lane {
    case .album: return "a"
    case .playlist: return "p"
    default: return "s"
    }
}

private func sortOrderBy(_ keys: [SortKey], lane: EntityType, seed: Int) -> String {
    var terms: [String] = []
    for key in keys {
        if key.field == .random {
            terms.append("(\(rowidAlias(lane)).rowid * \(seed)) % \(shufflePrime)")
            continue
        }
        guard let colm = sortColumn(key.field, lane: lane) else { continue }
        let dir = key.direction == .asc ? "ASC" : "DESC"
        // COLLATE must precede ASC/DESC in SQLite.
        let collate = isTextSortField(key.field) ? " COLLATE NOCASE" : ""
        terms.append("\(colm)\(collate) \(dir)")
    }
    terms.append(defaultBrowseOrder(lane))
    return terms.joined(separator: ", ")
}

// Sortable field values for one row, read by the sortLess comparator (the
// multi-lane browse merge AND the scored re-sort). Absent values take their zero
// (nil date → "", absent int → 0) — matching SQL's constant. One of the
// sort-field encoding sites — see the KEEP IN SYNC note above.
private struct RowSortValues {
    let dateAdded: String
    let releaseDate: String
    let playCount: Int
    let lastPlayed: String
    let rating: Int
    let title: String
    let artist: String
    let album: String
    let track: Int
    let rowid: Int
}

private func sortValues(_ s: SongCandidate) -> RowSortValues {
    RowSortValues(dateAdded: s.dateAdded ?? "", releaseDate: s.releaseDate ?? "", playCount: s.playCount,
                  lastPlayed: s.lastPlayedDate ?? "", rating: s.rating, title: s.title,
                  artist: s.artist, album: s.album, track: s.trackNumber, rowid: s.rowid)
}
private func sortValues(_ a: AlbumCandidate) -> RowSortValues {
    RowSortValues(dateAdded: a.dateAdded ?? "", releaseDate: a.releaseDate ?? "", playCount: a.totalPlayCount,
                  lastPlayed: a.lastPlayedDate ?? "", rating: 0, title: a.title,
                  artist: a.artist, album: a.title, track: 0, rowid: a.rowid)
}
// Name-only rows (playlists, artists) — `title` seeds the name (and, for artists,
// their own artist name); the rest take their zero. `rowid` is 0 for artists
// (listAllArtists has none), so an artist-containing shuffle just falls to title.
private func sortValuesNameOnly(title: String, artist: String = "", rowid: Int = 0) -> RowSortValues {
    RowSortValues(dateAdded: "", releaseDate: "", playCount: 0, lastPlayed: "", rating: 0, title: title,
                  artist: artist, album: "", track: 0, rowid: rowid)
}

// Is `a` before `b` under the sort keys? The in-memory half of the sort encoding
// — mirrors sortOrderBy (see the KEEP IN SYNC note above); a full tie keeps input
// order (used with a stable-enough merge over already-ordered lanes).
private func sortLess(_ a: RowSortValues, _ b: RowSortValues, by keys: [SortKey], seed: Int) -> Bool {
    func ci(_ x: String, _ y: String) -> Int {
        let r = x.compare(y, options: .caseInsensitive)
        return r == .orderedAscending ? -1 : (r == .orderedDescending ? 1 : 0)
    }
    func cs(_ x: String, _ y: String) -> Int { x < y ? -1 : (x > y ? 1 : 0) }
    func cn(_ x: Int, _ y: Int) -> Int { x < y ? -1 : (x > y ? 1 : 0) }
    for key in keys {
        let c: Int
        switch key.field {
        case .added: c = cs(a.dateAdded, b.dateAdded)
        case .released: c = cs(a.releaseDate, b.releaseDate)
        case .plays: c = cn(a.playCount, b.playCount)
        case .played: c = cs(a.lastPlayed, b.lastPlayed)
        case .rating: c = cn(a.rating, b.rating)
        case .title: c = ci(a.title, b.title)
        case .artist: c = ci(a.artist, b.artist)
        case .album: c = ci(a.album, b.album)
        case .track: c = cn(a.track, b.track)
        case .random: c = cn((a.rowid * seed) % shufflePrime, (b.rowid * seed) % shufflePrime)
        }
        if c != 0 {
            // random is always ascending (matches the SQL term's default direction).
            let asc = key.field == .random || key.direction == .asc
            return asc ? c < 0 : c > 0
        }
    }
    let d = cs(a.dateAdded, b.dateAdded)
    if d != 0 { return d > 0 } // newest added
    return ci(a.title, b.title) < 0
}

// Filters-only browse, paginated: fetch each surviving lane WHERE-only, merge,
// order newest-added first (dateless lanes — playlists, artists — sort last, then
// by title for a determinate order), and return the [offset, offset+limit) window
// plus the total match count and whether more rows exist beyond the window. Each
// lane is fetched to `offset+limit` rows: the global top-K by date is always
// contained in the per-lane top-K unions, so slicing the merged set yields the
// true window. An artist-only browse defers to listAllArtists (bounded by the
// library's artist count, which Browse Artists already loads whole — no
// pagination needed there).
private func browseWithFilters(db: OpaquePointer, lanes: Set<EntityType>, compiled: CompiledFilters, sort: [SortKey], seed: Int, limit: Int, offset: Int) -> (items: [SearchResultItem], hasMore: Bool, totalCount: Int) {
    if lanes == [.artist] {
        let all = listAllArtists(db)
        return (Array(all.dropFirst(offset).prefix(limit)), offset + limit < all.count, all.count)
    }
    let bound = offset + limit
    var rows: [(item: SearchResultItem, sort: RowSortValues)] = []
    var total = 0
    var contributingLanes = 0
    if lanes.contains(.song) {
        let f = compiled.whereClause(for: .song)
        total += countBrowse(db: db, from: "songs s", filter: f)
        for c in fetchSongsBrowse(db: db, filter: f, orderBy: sortOrderBy(sort, lane: .song, seed: seed), limit: bound) {
            rows.append((browseItem(c), sortValues(c)))
        }
        contributingLanes += 1
    }
    if lanes.contains(.album) {
        let f = compiled.whereClause(for: .album)
        total += countBrowse(db: db, from: "albums a", filter: f)
        for c in fetchAlbumsBrowse(db: db, filter: f, orderBy: sortOrderBy(sort, lane: .album, seed: seed), limit: bound) {
            rows.append((browseItem(c), sortValues(c)))
        }
        contributingLanes += 1
    }
    if lanes.contains(.playlist) {
        let f = compiled.whereClause(for: .playlist)
        total += countBrowse(db: db, from: "playlists p", filter: f)
        for c in fetchPlaylistsBrowse(db: db, filter: f, orderBy: sortOrderBy(sort, lane: .playlist, seed: seed), limit: bound) {
            rows.append((browseItem(c), sortValuesNameOnly(title: c.title, rowid: c.rowid)))
        }
        contributingLanes += 1
    }
    if lanes.contains(.artist) {
        let artists = listAllArtists(db)
        total += artists.count
        for item in artists { rows.append((item, sortValuesNameOnly(title: item.title, artist: item.title))) }
        contributingLanes += 1
    }
    // Each lane is already SQL-ordered by the same keys. For a single lane that's
    // the final order (skip the re-sort — SQL is authoritative, incl. collation).
    // Multiple lanes need merging into one order via the matching comparator.
    if contributingLanes > 1 {
        rows.sort { sortLess($0.sort, $1.sort, by: sort, seed: seed) }
    }
    let window = Array(rows.dropFirst(offset).prefix(limit).map { $0.item })
    return (window, offset + limit < total, total)
}

/// Normalize an artist name to a comparable token set for alias-noise
/// filtering. Lowercase, strip diacritics, treat every non-alphanumeric
/// character as a separator, return the resulting tokens as a set.
///
///   "Malik B."      → {malik, b}
///   "Malik B"       → {malik, b}            (equal)
///   "Blu & Exile"   → {blu, exile}
///   "Blu, Exile & Blu & Exile" → {blu, exile} (equal — punctuation collapsed)
///   "Mos Def"       → {mos, def}
///   "Yasiin Bey"    → {yasiin, bey}         (disjoint)
// Internal (not private) so the test target can reach via @testable import.
func normalizeNameTokens(_ name: String) -> Set<String> {
    let folded = name.folding(options: .diacriticInsensitive, locale: .current).lowercased()
    var stripped = ""
    for ch in folded {
        stripped.append(ch.isLetter || ch.isNumber ? ch : " ")
    }
    return Set(stripped.split(separator: " ").map { String($0) })
}

/// Filter an alias list to only the names that are *meaningfully* different
/// from the display. Two names are "trivially related" if, after
/// punctuation + case + diacritic normalization, their token sets are
/// equal OR one is a subset of the other. The point of "Also known as"
/// is to surface real stage-name variants ("Yasiin Bey" → "Mos Def"),
/// not formatting noise ("Malik B." → "Malik B") or credit-string
/// permutations ("Blu & Exile" → "Blu, Exile, Blu & Exile").
///
/// Also dedupes among the kept aliases — two aliases that normalize
/// to the same token set return only the first.
func meaningfullyDifferentAliases(displayName: String, aliasNames: [String]) -> [String] {
    let displayTokens = normalizeNameTokens(displayName)
    var seen: Set<Set<String>> = [displayTokens]
    var result: [String] = []
    for alias in aliasNames {
        if alias == displayName { continue }
        let aliasTokens = normalizeNameTokens(alias)
        if aliasTokens.isEmpty { continue }
        // Skip trivially-related cases:
        //   - equal sets (Malik B / Malik B.)
        //   - alias ⊂ display (alias is a substring of the display)
        //   - display ⊂ alias (display is a substring of the alias —
        //     e.g. "Blu & Exile" display ⊂ "Blu, Exile, Blu & Exile" alias)
        if aliasTokens == displayTokens { continue }
        if aliasTokens.isSubset(of: displayTokens) { continue }
        if displayTokens.isSubset(of: aliasTokens) { continue }
        if seen.contains(aliasTokens) { continue }
        seen.insert(aliasTokens)
        result.append(alias)
    }
    return result
}

// Lazy build-if-absent for the canonical_artists read-model. Search runs as a
// per-call subprocess that may open a library.db built before this table existed
// (or the battery test, which opens an existing dev DB and never runs
// migrations). openDatabase is read-write, so we build it on first use. Only
// fires when the table is ABSENT — a present-but-stale table is the invalidation
// contract's job (see DatabaseOperations.swift). `try?` so a build failure (e.g.
// a read-only DB) degrades to "no artist rows this call" and self-corrects next
// call, rather than crashing search.
private func ensureCanonicalArtists(_ db: OpaquePointer) {
    if !tableExists(db, name: "canonical_artists") {
        try? rebuildCanonicalArtists(db)
    }
}

private func fetchArtistCandidates(db: OpaquePointer, tokens: [String], gates: [String], query: String) -> [ArtistCandidate] {
    ensureCanonicalArtists(db)
    // Mapper unpacks the alias-aware projection. memberNames is delimited by
    // U+001F (char(31), unit separator), which doesn't appear in real artist
    // tags. For standalone artists the SQL emits the row's own name directly
    // with no delimiter.
    let mapper: (OpaquePointer) -> ArtistCandidate = { stmt in
        let canonId = col(stmt, 1)
        let displayName = col(stmt, 2)
        let albumCount = intCol(stmt, 3)
        let totalPlayCount = intCol(stmt, 4)
        let aliasGroupId = optCol(stmt, 5)
        let memberNamesCsv = col(stmt, 6)
        let aliasNames = memberNamesCsv.isEmpty
            ? [displayName]
            : memberNamesCsv.components(separatedBy: "\u{1F}")
        return ArtistCandidate(
            artistId: canonId, artist: displayName,
            albumCount: albumCount, totalPlayCount: totalPlayCount,
            aliasGroupId: aliasGroupId,
            aliasNames: aliasNames
        )
    }
    // Artist candidates read from the materialized canonical_artists read-model
    // (built/refreshed by rebuildCanonicalArtists — see DatabaseOperations.swift),
    // instead of re-folding albums + the three curated identity tables on every
    // query. Each tier MATCHes its index to find candidate member rows, maps
    // each to its canonical group_key, then JOINs canonical_artists for the
    // pre-computed columns. The whole-group aggregates (album count, play
    // totals, member name lists) are baked into the row, so a match on any
    // member surfaces the entire group's identity — this is what powers
    // max-over-aliases scoring downstream and the play-boost off the right
    // baseline. (The Rakim shared-id full-catalog invariant is preserved because
    // the read-model row already reflects the whole discography.)
    //
    // caCols selects the canonical_artists columns in the EXACT order the mapper
    // above reads (col0 group_key, col1 canon_id … col6 member_names). caTail
    // collapses multiple matched members of one group to a single row and
    // applies the same ORDER/LIMIT the old aggSelect did.
    let caCols = """
        SELECT ca.group_key, ca.canon_id, ca.display_name, ca.album_count,
               ca.total_play_count, ca.alias_group_id, ca.member_names
        FROM canonical_artists ca
        """
    let caTail = "GROUP BY ca.group_key ORDER BY ca.total_play_count DESC LIMIT 50"
    // group_key for a matched albums row is COALESCE(link.canonical_id, a.artistId),
    // via the same link join the read-model was built with. Each album-driven
    // tier varies only in the FROM/WHERE that produces this set of group_keys.
    let aliasJoin = "LEFT JOIN artist_links link ON link.artist_id = a.artistId"

    let ftsMatch = ftsMatchExpr(tokens, gates: gates, colPrefix: "{artist}: ")
    let ftsSql: String? = "\(caCols) WHERE ca.group_key IN ("
        + "SELECT COALESCE(link.canonical_id, a.artistId) FROM albums a "
        + "JOIN albums_fts ON albums_fts.rowid = a.rowid \(aliasJoin) "
        + "WHERE albums_fts MATCH \(sqlLiteral(ftsMatch))) \(caTail)"

    let bigramSql: String? = buildBigramCondition(tokens: tokens, field: "LOWER(a.artist)").map {
        "\(caCols) WHERE ca.group_key IN ("
            + "SELECT COALESCE(link.canonical_id, a.artistId) FROM albums a \(aliasJoin) "
            + "WHERE \($0.condition)) \(caTail)"
    }

    // Phantom-name tier: surfaces alias groups whose phantom MEMBERS match
    // the query. Needed because phantom names aren't indexed in FTS5 — phantoms
    // have no albums, so the FTS / bigram tiers above only see
    // their non-phantom siblings. When the user creates a phantom-display alias
    // group (e.g. phantom "Yasiin Bey" as the display name for real "Mos Def"),
    // querying the phantom's name never finds the group via the album-driven
    // tiers. This tier closes that gap. For an aliased identity the alias_group_id
    // IS the canonical_id, so we map matching phantom members to their
    // canonical_id via artist_links and filter canonical_artists.alias_group_id
    // against it. Same bigram-condition shape as the artist bigram fallback
    // above, just on phantom_artists.name.
    let phantomNameSql: String? = buildBigramCondition(tokens: tokens, field: "LOWER(pa.name)").map { tri in
        "\(caCols) WHERE ca.alias_group_id IN ("
            + "SELECT l.canonical_id FROM artist_links l "
            + "JOIN phantom_artists pa ON pa.id = l.artist_id "
            + "WHERE \(tri.condition)) \(caTail)"
    }

    // Seen-set is keyed on the canonical identity (artistId field on the
    // mapped row, which is canonId from SQL) so that two members of the
    // same alias group surfacing via different tiers don't produce a
    // duplicate row.
    // Phantom-name path is last so a matching non-phantom credit string (FTS or
    // bigram) dedups first — the seen-set keeps the earlier hit.
    let tieredRows = runTieredFetch(db: db, seenKey: { $0.artistId }, mapper: mapper, tiers: [
        ftsSql, bigramSql, phantomNameSql,
    ])

    // Append non-aliased phantom candidates (matched on name substring).
    // Aliased phantoms are already surfaced via the phantom-name tier above
    // (mapped to their alias group's canonical row with proper aggregations),
    // and dedup via existingIds drops them here so we don't emit a bare
    // phantom row in addition.
    let phantoms = fetchPhantomArtistCandidates(db: db, tokens: tokens)
    let existingIds = Set(tieredRows.map { $0.artistId })
    let dedupedPhantoms = phantoms.filter { !existingIds.contains($0.artistId) }
    return tieredRows + dedupedPhantoms
}

private func fetchPhantomArtistCandidates(db: OpaquePointer, tokens: [String]) -> [ArtistCandidate] {
    guard let tri = buildBigramCondition(tokens: tokens, field: "LOWER(name)") else { return [] }
    // Exclude aliased phantoms — the phantom-name tier in
    // fetchArtistCandidates already surfaces them as proper alias-group
    // rows (with the group's canonId, display name, and member info).
    // Without this NOT EXISTS guard, an aliased phantom that's NOT the
    // display (e.g. "Rakaa Iriscience" alias-member of display "Rakaa")
    // gets emitted as a duplicate bare-phantom row alongside the alias
    // group's row — the existingIds dedup at the caller doesn't catch it
    // because it keys on canonId (the group's display_artist_id) which
    // differs from the phantom's own UUID.
    let sql = """
        SELECT id, name FROM phantom_artists
        WHERE \(tri.condition)
          AND NOT EXISTS (SELECT 1 FROM artist_links WHERE artist_id = phantom_artists.id)
        LIMIT 25
    """
    let mapper: (OpaquePointer) -> ArtistCandidate = { stmt in
        let id = col(stmt, 0)
        let name = col(stmt, 1)
        return ArtistCandidate(
            artistId: id,
            artist: name,
            albumCount: 0,
            totalPlayCount: 0,
            aliasGroupId: nil,
            aliasNames: [name],
            isPhantom: true
        )
    }
    return queryRows(db: db, sql: sql, mapper: mapper)
}


// MARK: - Bigram Fuzzy Fallback

private func generateBigrams(_ token: String) -> [String] {
    let t = token.lowercased()
    guard t.count >= 2 else { return [] }
    let chars = Array(t)
    var grams: [String] = []
    for i in 0...(chars.count - 2) {
        if grams.count >= 6 { break }
        grams.append(String(chars[i..<(i + 2)]))
    }
    return grams
}

// A row qualifies for the bigram fallback when it shares at least this fraction
// of the query's bigrams. Bigrams, not trigrams: a single middle-of-word change
// in a short word breaks EVERY trigram but only some bigrams ("roats"/"roots"
// share 0 trigrams yet 2 of 4 bigrams), so bigrams recover the vowel-sub /
// transposition typos the deleted phonetic tier used to backstop. 0.5 is loose
// on purpose — it keeps suffix-divergent slang ("pimpers"→"Pimpa's") retrievable
// for the scorer's suffix-variant gate to judge; retrieval broadens, the scorer
// decides.
private let BIGRAM_DENSITY_THRESHOLD = 0.5

private func buildBigramCondition(tokens: [String], field: String) -> (condition: String, ordering: String)? {
    // Unique bigrams across all query tokens (tokens < 2 chars yield none).
    var seen = Set<String>()
    var grams: [String] = []
    for tok in tokens {
        for g in generateBigrams(tok) where !seen.contains(g) {
            seen.insert(g)
            grams.append(g)
        }
    }
    guard !grams.isEmpty else { return nil }

    // Overlap DENSITY, not token-group coverage: a row sharing ≥ the threshold
    // fraction of the query's bigrams qualifies regardless of one mismatched
    // word. Each bigram is a substring LIKE against the field; the per-bigram hit
    // sum doubles as the ORDER BY proxy (rows sharing more bigrams sort first,
    // surviving the per-tier LIMIT instead of arbitrary rowid order).
    let hits = grams.map { g -> String in
        let escaped = g.replacingOccurrences(of: "'", with: "''")
        return "(CASE WHEN \(field) LIKE '%\(escaped)%' THEN 1 ELSE 0 END)"
    }
    let sum = hits.joined(separator: " + ")
    let threshold = max(1, Int(ceil(Double(grams.count) * BIGRAM_DENSITY_THRESHOLD)))
    return (condition: "(\(sum)) >= \(threshold)", ordering: sum)
}

private func fetchQuerySelections(db: OpaquePointer, query: String) -> [String: QuerySelection] {
    let normalized = query.lowercased().trimmingCharacters(in: .whitespaces)
    guard normalized.count >= 2 else { return [:] }

    // Bound, not interpolated: `normalized` is the user's raw search text. An
    // apostrophe ("don't") would close the string literal early and the whole
    // prepare would fail, silently costing those queries their selection boost;
    // the write side (recordSelection) already binds, so binding here is also
    // what keeps read and write comparing byte-identical values. Note this must
    // pass the text through untouched — double quotes are meaningful search
    // syntax (exact-phrase terms), and a bind never rewrites them.
    let sql = "SELECT item_id, count, last_selected FROM query_selections WHERE normalized_query = ?"
    let rows: [QuerySelection] = queryRows(
        db: db,
        sql: sql,
        bind: { bindText($0, 1, normalized) }
    ) { stmt in
        QuerySelection(
            itemId: col(stmt, 0), count: intCol(stmt, 1), lastSelected: optCol(stmt, 2)
        )
    }
    var dict: [String: QuerySelection] = [:]
    for qs in rows { dict[qs.itemId] = qs }
    return dict
}

// MARK: - SQL Helpers

/// `bind` runs against the prepared statement before stepping, for callers whose
/// SQL carries `?` placeholders. Callers with no placeholders omit it.
private func queryRows<T>(
    db: OpaquePointer,
    sql: String,
    bind: ((OpaquePointer) -> Void)? = nil,
    mapper: (OpaquePointer) -> T
) -> [T] {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let s = stmt else {
        return []
    }
    defer { sqlite3_finalize(s) }
    bind?(s)

    var results: [T] = []
    while sqlite3_step(s) == SQLITE_ROW {
        results.append(mapper(s))
    }
    return results
}

// MARK: - JSON Encoding

private func encodeResponse(_ response: SearchResponse) -> String {
    let encoder = JSONEncoder()
    guard let data = try? encoder.encode(response) else { return "{\"error\": \"encoding failed\"}" }
    return String(data: data, encoding: .utf8) ?? "{\"error\": \"encoding failed\"}"
}
