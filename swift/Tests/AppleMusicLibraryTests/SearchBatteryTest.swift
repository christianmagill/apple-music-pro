import XCTest
import Foundation
import SQLite3
@testable import AppleMusicLibrary

/// Exploratory search-quality harness. Not a pass/fail test — runs a
/// battery of user intents against a real library.db and prints the
/// top results plus boost breakdowns so we can see *how* search is
/// ranking things, not just whether it's broken.
///
/// Usage:
///   cd swift && swift test --filter SearchBatteryTest
///   LIBRARY_DB=/path/to/library.db swift test --filter SearchBatteryTest
///
/// Default library: the dev (`com.raycast-x`) library.db. Override via
/// LIBRARY_DB env var. Skipped silently when the file isn't present.
///
/// Intents are defined as a Swift literal array below. The companion
/// document `docs/SEARCH-TEST-BATTERY.md` describes the strategy and
/// tiers but isn't parsed — keep both in sync manually.
final class SearchBatteryTest: XCTestCase {

    // MARK: - Intent definition

    enum ExpectedType: String {
        case song, album, playlist, artist, any
    }

    struct Intent {
        let id: String
        let tier: String
        let query: String
        let expectTitleContains: String
        let expectType: ExpectedType
        let expectTopN: Int
        let purpose: String
        let synthetic: Bool  // true = needs synthetic fixture, skip against real library
        // Substrings that must NOT appear (title or artist) anywhere in the
        // returned results. Captures precision fixes — a query where the
        // positive result was always fine but junk used to leak in (e.g.
        // "liquid swords" must not surface "Worlds Collide"). A reject hit
        // fails the intent.
        let reject: [String]

        init(
            _ id: String, _ tier: String, _ query: String,
            expect: String, type: ExpectedType, topN: Int,
            _ purpose: String, synthetic: Bool = false, reject: [String] = []
        ) {
            self.id = id; self.tier = tier; self.query = query
            self.expectTitleContains = expect; self.expectType = type
            self.expectTopN = topN; self.purpose = purpose
            self.synthetic = synthetic
            self.reject = reject
        }
    }

    // MARK: - Intent battery (mirrors docs/SEARCH-TEST-BATTERY.md)

    static let intents: [Intent] = [
        // Tier 1 — Baseline correctness
        Intent("1.1", "T1 Baseline", "the roots",
               expect: "The Roots", type: .artist, topN: 1,
               "Exact artist match wins"),
        Intent("1.2", "T1 Baseline", "9th vs. thought",
               expect: "9th vs. Thought", type: .song, topN: 1,
               "Exact song title match"),
        Intent("1.3", "T1 Baseline", "black thought",
               expect: "Black Thought", type: .artist, topN: 1,
               "Exact artist beats songs containing it"),
        Intent("1.4", "T1 Baseline", "mos def",
               expect: "Yasiin Bey", type: .artist, topN: 1,
               "Aliased artist: query a member name, get canonical display (phantom Yasiin Bey)"),
        Intent("1.5", "T1 Baseline", "el michels affair",
               expect: "El Michels Affair", type: .artist, topN: 1,
               "Multi-word exact artist"),

        // Tier 2 — Typo tolerance
        Intent("2.1", "T2 Typo", "roats",
               expect: "Roots", type: .artist, topN: 3,
               "Vowel substitution + dropped article"),
        Intent("2.2", "T2 Typo", "mso def",
               expect: "Yasiin Bey", type: .artist, topN: 3,
               "Adjacent-letter swap on aliased member; canonical display surfaces"),
        Intent("2.3", "T2 Typo", "blakc thought",
               expect: "Black Thought", type: .artist, topN: 3,
               "Adjacent-letter swap in first word"),
        Intent("2.4", "T2 Typo", "talb kweli",
               expect: "Talib Kweli", type: .artist, topN: 3,
               "Single dropped letter"),
        Intent("2.5", "T2 Typo", "el michals affair",
               expect: "El Michels Affair", type: .artist, topN: 3,
               "Vowel substitution mid-name"),
        Intent("2.6", "T2 Typo", "fabulous",
               expect: "Fabolous", type: .artist, topN: 3,
               "Realistic misspelling recovered by the bigram tier + edit distance (dist 1)"),

        // Tier 3 — Cross-field and partial intent
        Intent("3.1", "T3 Cross-field", "russ momentum",
               expect: "Momentum", type: .song, topN: 3,
               "Artist + title fragment"),
        Intent("3.2", "T3 Cross-field", "aquamarine kiwanuka",
               expect: "Aquamarine", type: .song, topN: 3,
               "Title + featured-artist (stripFeaturedArtists path)"),
        Intent("3.3", "T3 Cross-field", "belize doom",
               expect: "Belize", type: .song, topN: 3,
               "Title + featured-artist partial"),
        Intent("3.4", "T3 Cross-field", "crowns kings benny",
               expect: "Crowns for Kings", type: .song, topN: 3,
               "Title fragment + artist"),
        Intent("3.5", "T3 Cross-field", "rage is back",
               expect: "Rage Is Back", type: .song, topN: 3,
               "Long title prefix"),
        Intent("3.6", "T3 Cross-field", "black star",
               expect: "Mos Def & Talib Kweli Are Black Star", type: .album, topN: 3,
               "Phrase floor: 'Black Star' is a contiguous phrase IN the album's title, so it ranks near top (behind the artist) even though album-artist is now second-class. The artist-only catalog (No Fear of Time etc.) and a scattered partial ('Starlight' = star+black-in-an-unrelated-album) stay below it."),
        Intent("3.7", "T3 Cross-field", "busta eminem",
               expect: "I'll Hurt You", type: .song, topN: 5,
               "Two-artist collab query: the top results should be busta+eminem collabs (above the eminem-solo / busta-solo material). 'I'll Hurt You' sits in that top cluster; its exact rank among equivalent feat-Eminem songs isn't meaningful (where 'feat. Eminem' lives — title vs artist string — shifts it a slot or two). The solo material sits below the relative cutoff and is trimmed — only the collab cluster returns."),
        Intent("3.8", "T3 Cross-field", "shadowboxing",
               expect: "Shadow Boxing", type: .song, topN: 5,
               "Compound bridge: the one-word query must retrieve the TWO-word title 'Shadow Boxing' (El Michels Affair). Per-token matching gates it (the reverse-prefix tail cap kills 'shadowboxing'→'shadow'); only the fused compound match recovers it."),
        Intent("3.9", "T3 Cross-field", "shadow boxing",
               expect: "Shadowboxin'", type: .song, topN: 5,
               "Compound bridge, other direction: the two-word query must retrieve the ONE-word title \"Shadowboxin'\" (GZA). Per-token, 'boxing' can't match inside the fused 'shadowboxin', starving precision below the cutoff; the fused-query compound match recovers it."),
        Intent("3.10", "T3 Cross-field", "the mountain black thought",
               expect: "The Sad God", type: .song, topN: 4,
               "Featured de-dilution: a song ON album 'The Mountain' FEATURING Black Thought (among other co-features: Gorillaz' 'The Sad God') must beat the generic Black-Thought catalog that matches only the artist and nothing of 'mountain'. Finding 'black thought' in a long feat credit shouldn't be diluted by the co-features."),
        Intent("3.11", "T3 Cross-field", "the mountain black thought",
               expect: "The Moon Cave", type: .song, topN: 5,
               "Per-name coverage: 'The Moon Cave (feat. Asha Puthli, Bobby Womack, David Jolicoeur, Jalen Ngonda & Black Thought)' has Black Thought LAST in a 10-name credit. Position-weighting buried it (fit 0.57, below the cutoff); evaluating each name in the credit list independently lets it score like the front-listed Sad God (0.75)."),

        // Tier 4 — Variations users actually type
        Intent("4.1", "T4 Variations", "roots",
               expect: "The Roots", type: .artist, topN: 1,
               "Article dropped (NLTagger handles 'the')"),
        Intent("4.2", "T4 Variations", "j cole",
               expect: "J. Cole", type: .artist, topN: 1,
               "Period punctuation in artist name"),
        Intent("4.3", "T4 Variations", "johnny ps caddy",
               expect: "Johnny P's Caddy", type: .song, topN: 3,
               "Possessive variant; P's → ps"),
        Intent("4.4", "T4 Variations", "el michels",
               expect: "El Michels Affair", type: .artist, topN: 1,
               "Artist prefix"),
        Intent("4.5", "T4 Variations", "j.period",
               expect: "J.PERIOD", type: .artist, topN: 1,
               "Period in artist name, dot-style"),
        Intent("4.6", "T4 Variations", "notorious",
               expect: "Notorious B.I.G.", type: .artist, topN: 5,
               "Article asymmetry: query without 'The' should still find 'The Notorious B.I.G.' on the front page (top 5 — exact-title song matches legitimately compete)"),

        // Tier 5 — Internationalization (SYNTHETIC — skipped against real lib)
        Intent("5.1", "T5 i18n", "bjork",
               expect: "Björk", type: .artist, topN: 1,
               "Western Euro diacritic (mode 1 baseline)", synthetic: true),
        Intent("5.2", "T5 i18n", "rosalia",
               expect: "ROSALÍA", type: .artist, topN: 1,
               "Western Euro diacritic (mode 1 baseline)", synthetic: true),
        Intent("5.3", "T5 i18n", "ngu",
               expect: "Ngử", type: .any, topN: 3,
               "Vietnamese stacked tonal mark (needs mode 2 / A1)", synthetic: true),
        Intent("5.4", "T5 i18n", "lodz",
               expect: "Łódź", type: .any, topN: 3,
               "Polish ł (needs app-layer transliteration / A2)", synthetic: true),
        Intent("5.5", "T5 i18n", "bjornson",
               expect: "Bjørnson", type: .any, topN: 3,
               "Norwegian ø (needs A2)", synthetic: true),
        Intent("5.6", "T5 i18n", "laesehest",
               expect: "Læsehest", type: .any, topN: 3,
               "Danish æ → 'ae' (needs A2, multi-char)", synthetic: true),
        Intent("5.7", "T5 i18n", "strasse",
               expect: "Straße", type: .any, topN: 3,
               "German ß → 'ss' (needs A2, multi-char)", synthetic: true),

        // Tier 6 — Result-type intent (entity primacy)
        Intent("6.1", "T6 Type intent", "the roots",
               expect: "The Roots", type: .artist, topN: 1,
               "Artist primacy boost: artist row wins over its songs"),
        Intent("6.2", "T6 Type intent", "intro",
               expect: "Intro", type: .song, topN: 3,
               "189 same-title songs — does highest-played win disambiguation?"),
        Intent("6.3", "T6 Type intent", "outro",
               expect: "Outro", type: .song, topN: 3,
               "64 same-title songs — disambiguation"),
        Intent("6.4", "T6 Type intent", "get down",
               expect: "Get Down", type: .song, topN: 3,
               "12 same-title songs — disambiguation"),
        Intent("6.5", "T6 Type intent", "j.period",
               expect: "J.PERIOD", type: .artist, topN: 1,
               "Punctuation doesn't break artist-primacy"),
        Intent("6.6", "T6 Type intent", "kuruption",
               expect: "Kuruption", type: .song, topN: 1,
               "Song title that literally matches the query should beat the prefix-matching artist (Kurupt) — artist-primacy shouldn't dominate when a song's textual match is clearly stronger"),
        Intent("6.7", "T6 Type intent", "black thought",
               expect: "Black Thought", type: .playlist, topN: 3,
               "A playlist NAMED the query must beat the artist's whole catalog (albums/songs merely BY them) — own-name recall outranks by-artist matches on a fit tie"),

        // Tier 7 — Edge cases
        Intent("7.1", "T7 Edge", "2007",
               expect: "2007", type: .song, topN: 3,
               "Numeric title exact"),
        Intent("7.2", "T7 Edge", "1999",
               expect: "1999", type: .song, topN: 3,
               "Numeric title — common year"),
        Intent("7.3", "T7 Edge", "3030",
               expect: "3030", type: .song, topN: 3,
               "Numeric title — Deltron 3030"),
        Intent("7.4", "T7 Edge", "time for change",
               expect: "Time For Change", type: .song, topN: 3,
               "Multi-word common title with featuring"),
        Intent("7.5", "T7 Edge", "  the roots  ",
               expect: "The Roots", type: .artist, topN: 1,
               "Leading/trailing whitespace (sanitization)"),

        // Tier 8 — User-curated relationships
        // Yasiin Bey is the (phantom) display name for alias group containing
        // real Mos Def. Searching either should surface ONE row labeled
        // "Yasiin Bey" with Mos Def's 6 albums aggregated.
        Intent("8.1", "T8 Relationships", "yasiin",
               expect: "Yasiin Bey", type: .artist, topN: 1,
               "Phantom-display alias group: search phantom name (substring)"),
        Intent("8.2", "T8 Relationships", "yasiin bey",
               expect: "Yasiin Bey", type: .artist, topN: 1,
               "Phantom-display alias group: search full phantom name"),
        Intent("8.3", "T8 Relationships", "mos def",
               expect: "Yasiin Bey", type: .artist, topN: 1,
               "Phantom-display alias group: search aliased member's credit"),
        Intent("8.4", "T8 Relationships", "black star",
               expect: "Black Star", type: .artist, topN: 1,
               "Alias group with non-phantom display"),
        Intent("8.5", "T8 Relationships", "rakaa",
               expect: "Rakaa", type: .artist, topN: 1,
               "Single-member alias edge case"),
        Intent("8.6", "T8 Relationships", "malik b",
               expect: "Malik B", type: .artist, topN: 3,
               "Period-variant alias (Malik B vs Malik B.)"),

        // Tier 9 — Precision (junk that used to leak in must stay out).
        // Each pairs a positive expectation (the row the user wants) with a
        // reject list (rows that used to surface and shouldn't). Drawn from
        // the search-tightening session; see docs/SEARCH-TEST-BATTERY.md.
        Intent("9.1", "T9 Precision", "crowns for kings",
               expect: "Crowns for Kings", type: .song, topN: 2,
               "Fuzzy edit cap: 'crowns' must not fuzzy-match 'Brown' (2 edits in a 6-char word)",
               reject: ["Looking For Clues"]),
        Intent("9.2", "T9 Precision", "liquid swords",
               expect: "Liquid Swords", type: .any, topN: 1,
               "Fuzzy edit cap: 'swords' must not match 'Worlds'/'Word' (distance-2 on ≤6-char word). "
               + "Album or song named 'Liquid Swords' at #1 is fine (the album is acceptable, the song sits right behind it).",
               reject: ["Worlds Collide", "Tha Last Word"]),
        Intent("9.3", "T9 Precision", "151 rum",
               expect: "151 Rum", type: .song, topN: 1,
               "Short-word collision guard: 'rum' lookalikes (room/rome/rhyme) must not outrank the literal 'rum' hit",
               reject: ["Afrikan Children", "R.E.C. Room"]),
        Intent("9.4", "T9 Precision", "score",
               expect: "The Score", type: .any, topN: 3,
               "Precision on well-spelled queries: exact FTS hit 'score' must not admit loose fuzzy lookalikes (Square/Sugar)",
               reject: ["Square One", "Blood Sugar Sex Magik", "Brown Sugar"]),
        Intent("9.5", "T9 Precision", "shadow boxing",
               expect: "Shadow Boxing", type: .song, topN: 1,
               "Coverage penalty: 1-of-2 artist-only matches (DJ Shadow / Shad) must drop below the floor",
               reject: ["Building Steam", "Slingblade", "Brother (Watching)"]),
        Intent("9.6", "T9 Precision", "shadowboxing",
               expect: "Shadowboxin", type: .song, topN: 5,
               "Reverse-prefix gate + bidirectional compound: fused query finds 'Shadowboxin''/'Shadow Boxing', not Sha/Shad prefixes",
               reject: ["Shadow of a Doubt", "Sha Born", "Ooh Sha Sha", "Battle of the Shadow"]),
        Intent("9.7", "T9 Precision", "johnny p caddy",
               expect: "Johnny P's Caddy", type: .song, topN: 1,
               "Short-name compound bridge: a 1-word match on 'Johnny O.' (fused 'johnnyo' ≈ query 'johnny') must not inflate above the near-exact multi-word song title"),
        Intent("9.8", "T9 Precision", "hope cole",
               expect: "j-hope & J. Cole", type: .artist, topN: 1,
               "Boundary sub-token + name-list: 'hope'→j-hope and 'cole'→J. Cole across one credit surfaces the collaboration"),
        Intent("9.8b", "T9 Precision", "hope cole",
               expect: "on the street", type: .song, topN: 5,
               "The collab's song rises out of the cutoff tail (was rank ~35, scraping the relative-cutoff floor)"),
        Intent("9.9", "T9 Precision", "hope",
               expect: "Hope", type: .song, topN: 1,
               "Partial-vs-total: a name that IS 'Hope' outranks one that merely contains it — 'j-hope' scores only the fraction it covers (4/6)"),
        Intent("9.10", "T9 Precision", "jay-z eminem",
               expect: "Renegade", type: .song, topN: 3,
               "Hyphen in QUERY: a hyphenated name must survive sanitize as a phrase ('jay-z'* → [jay z]) so FTS finds 'JAŸ-Z'; old strip fused it to 'jayz' and matched nothing. "
               + "Rejects pin the noise the absent-word penalty gates ('eminem' matches nothing on those rows): the 'f. Jay-Z' credit-style tracks (the f. connector itself is deliberately NOT recognized — middle-initial collision) and the title-prose mentions ('Nas vs. Jay-Z').",
               reject: ["Murder In The First", "99 Problems", "Shiny Suit Theory", "Empire State",
                        "Nas vs", "Silver Album", "Girls Girls Girls"]),
        Intent("9.10b", "T9 Precision", "jay-z",
               expect: "JAŸ-Z", type: .artist, topN: 1,
               "Hyphenated artist query surfaces the artist itself — the fused 'jayz' matched neither FTS nor the scorer"),
        Intent("9.10c", "T9 Precision", "jay z eminem",
               expect: "Renegade", type: .song, topN: 3,
               "Separator equivalence: the SPACED spelling must rank the collab like the hyphenated one — provSplit treats '-' as a separator so 'jay z' and 'jay-z' converge to the same [jay, z] token set"),
        Intent("9.10d", "T9 Precision", "jay z",
               expect: "JAŸ-Z", type: .artist, topN: 1,
               "Spaced artist query surfaces the artist — no lone-'z' whisper dragging it down the list (was rank ~19)"),

        Intent("9.11", "T9 Precision", "jay z eminem",
               expect: "Renegade", type: .song, topN: 3,
               "Entity-unit precision: a multi-word artist name is ONE search unit, so Jay-Z-only songs (no Eminem) explain 1 of 2 units (trimmed), not 2 of 3 tokens (surviving) — the tail must hold only real collabs",
               reject: ["Brooklyn's Finest", "One Minute Man"]),
        Intent("9.12", "T9 Precision", "busta rhymes eminem",
               expect: "I'll Hurt You", type: .song, topN: 5,
               "Entity-unit precision, all-full-word variant: 'busta'+'rhymes' donate two tokens for one entity; Busta-only rows (artist rows, credit-only songs) must not fill the tail. "
               + "The title-PROSE mention ('Behind the Scenes: Busta Rhymes / Scenario') is gated by the absent-word penalty ('eminem' matches nothing there).",
               reject: ["J Dilla", "Snoop Dogg", "Styles P", "Behind the Scenes"]),

        Intent("9.13", "T9 Precision", "renegade song",
               expect: "Renegade", type: .song, topN: 1,
               "Type-qualifier exemption from the absent-word penalty: 'song' describes the KIND of thing, not content — it must not gate the exact row being described (a 2-word query's absent penalty is otherwise fatal)"),
        Intent("9.14", "T9 Precision", "renegade eminem jay",
               expect: "Renegade", type: .song, topN: 1,
               "Absent-word penalty leaves fully-explained queries untouched — the exact collab is the lone perfect hit"),

        // Tier 10 — Loose tail (drawn from the maintainer's debug-log session,
        // 2026-06-29). Each pairs the intended target with the specific noise
        // the maintainer flagged as "looser than it should be." These are the
        // cases the provenance-scoring experiment is meant to clean up: the
        // target is almost always already rank 1, so most of these PASS on the
        // positive expectation today — the value is the `reject` lists, which
        // capture the junk that currently leaks into the tail.
        Intent("10.1", "T10 Loose tail", "talib get by",
               expect: "Get By", type: .song, topN: 1,
               "'Get By' (query==title) must beat a 12-word title that merely contains get/by/talib"),
        Intent("10.1b", "T10 Loose tail", "talib get by",
               expect: "Get By (Remix)", type: .song, topN: 5,
               "Tokenizer trim: 'Talib' inside a '(Talib Kweli featuring …)' credit must match 'talib' exactly (not via a bracket-eating fuzzy edit), so the remix stays retrievable"),
        Intent("10.2", "T10 Loose tail", "super lyrical",
               expect: "Super Lyrical", type: .song, topN: 1,
               "Fuzzy over-reach: 'lyrical'→'Logical', 'super'→'Supertramp' must not surface",
               reject: ["Logical Song", "Supertramp"]),
        Intent("10.3", "T10 Loose tail", "fast life",
               expect: "Fast Life", type: .song, topN: 1,
               "Single-token 'life' partials + 'fast'→'vast' fuzzy flood the tail",
               reject: ["Lifelines", "Street Life", "One Life"]),
        Intent("10.4", "T10 Loose tail", "twice in a lifetime",
               expect: "Twice Inna Lifetime", type: .song, topN: 1,
               "Only 'life'/'lifetime' matching should not qualify a result",
               reject: ["Life and Opinions", "We Started This"]),
        Intent("10.5", "T10 Loose tail", "ahead of the game",
               expect: "Ahead of the Game", type: .song, topN: 1,
               "Single-token 'game' partials are noise",
               reject: ["The Game of Life", "The Game Is a Battlefield", "Heavy In the Game"]),
        Intent("10.6", "T10 Loose tail", "dont rush me",
               expect: "Don't Rush Me", type: .song, topN: 2,
               "Only 'Don't Rush Me' is relevant; 'rush'→'Push' is a first-char collision (a different song), not a typo",
               reject: ["Don't Push Me", "Dont Wanna C Me Rich", "Don't You Trust Me"]),
        Intent("10.7", "T10 Loose tail", "through the wire",
               expect: "Through The Wire", type: .song, topN: 1,
               "'through'-only partials leak below the real Kanye track",
               reject: ["Living Through a Screen", "God Lives Through"]),
        Intent("10.8", "T10 Loose tail", "pimpers para",
               expect: "Pimpa's Paradise", type: .song, topN: 1,
               "'para'→'Papers' fuzzy pulls in the Torture Papers cluster",
               reject: ["Torture Papers"]),
        Intent("10.9", "T10 Loose tail", "adrenialine",
               expect: "Adrenaline", type: .song, topN: 3,
               "Typo target found; the 'Eternal' album-track lookalike flood must stay out",
               reject: ["Eternal"]),
        Intent("10.10", "T10 Loose tail", "bananas",
               expect: "Bananas", type: .song, topN: 1,
               "'bananas'→'Bangas' fuzzy surfaces the Stu Bangas catalog too readily",
               reject: ["Stu Bangas"]),
        Intent("10.11", "T10 Loose tail", "illadelph episodes",
               expect: "Episodes", type: .song, topN: 3,
               "Album token ('illadelph') should COMPLETE a title hit ('episodes') — the song must surface"),
        Intent("10.12", "T10 Loose tail", "illadelph",
               expect: "Illadelph Halflife", type: .album, topN: 3,
               "Album-only match should surface the ALBUM, not its tracks (e.g. 'Episodes')",
               reject: ["Episodes"]),
        Intent("10.13", "T10 Loose tail", "the streetz iz a mutha",
               expect: "Tha Streetz Iz a Mutha", type: .album, topN: 3,
               "Stylised article ('the'≠'tha' kills AND-prefix FTS): the bigram density tier must fetch the album row anyway"),

        // T11 — Quoted terms: a double-quoted fragment opts out of fuzz (whole-word,
        // literal separators, accents folded). See docs/QUOTED-TERMS.md.
        Intent("11.1", "T11 Quoted", "\"blu\"",
               expect: "Blu", type: .artist, topN: 5,
               "Quoted whole-word gate: exact 'Blu' surfaces; prefix/fuzzy neighbours must NOT leak",
               reject: ["BluntOne", "Blue Sky Black Death"]),
        Intent("11.2", "T11 Quoted", "\"jay-z\"",
               expect: "JAŸ-Z", type: .artist, topN: 5,
               "Quoted accent+literal-hyphen: folds Ÿ→y and keeps the '-' literal, matching stored 'JAŸ-Z'; "
               + "a hyphenated-but-different name must not pass",
               reject: ["Jay-Ef"]),
    ]

    // MARK: - Result types (Decodable mirrors of Swift's SearchResponse)

    struct BoostBreakdownDTO: Decodable {
        var matchScore: Double = 0
        var playBoost: Double = 0
        var recencyBoost: Double = 0
        var favoriteBoost: Double = 0
        var ratingBoost: Double = 0
        var dateAddedBoost: Double = 0
        var playlistBoost: Double = 0
        var singlePenalty: Double = 0
        var querySelection: Double = 0
    }

    struct Result: Decodable {
        let type: String
        let title: String
        let artist: String
        let album: String?
        let score: Double
        let boosts: BoostBreakdownDTO
        let aliasNames: [String]?
    }

    struct Response: Decodable {
        let results: [Result]
        let totalCount: Int
        let queryTimeMs: Int
    }

    // MARK: - The harness

    // XCTest's stdout capture under heavy print() volume seems to trigger
    // a SIGSEGV in the test runner — we lose the run partway through with
    // no consistent breakpoint. Workaround: write all output to a file
    // using a managed FileHandle. View with `cat /tmp/search-battery.txt`
    // after the run completes.
    static let outputPath = "/tmp/search-battery.txt"

    private var outputHandle: FileHandle?

    private func openOutput() {
        try? FileManager.default.removeItem(atPath: Self.outputPath)
        FileManager.default.createFile(atPath: Self.outputPath, contents: nil)
        outputHandle = FileHandle(forWritingAtPath: Self.outputPath)
    }

    private func closeOutput() {
        try? outputHandle?.close()
        outputHandle = nil
    }

    private func out(_ line: String = "") {
        guard let h = outputHandle, let data = (line + "\n").data(using: .utf8) else { return }
        h.write(data)
    }

    func testRunBattery() throws {
        try runBattery(intents: Self.intents)
    }

    // Candidate-gen probe: compare the CURRENT trigram gate (token-group AND,
    // ceil(0.75×groups) threshold) against an OVERLAP-DENSITY gate (fraction of
    // the query's trigrams present in the field) — does the target album come
    // through, and how much noise does each density threshold drag in?
    //   swift test --filter testTrigramDensityProbe
    func testTrigramDensityProbe() throws {
        let defaultPath = "\(NSHomeDirectory())/Library/Application Support/com.raycast-x.macos/extensions/apple-music-pro/library.db"
        let libraryPath = ProcessInfo.processInfo.environment["LIBRARY_DB"] ?? defaultPath
        guard FileManager.default.fileExists(atPath: libraryPath) else {
            throw XCTSkip("Library DB not found at \(libraryPath).")
        }
        var db: OpaquePointer?
        guard sqlite3_open_v2(libraryPath, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let db else {
            throw XCTSkip("Could not open DB.")
        }
        defer { sqlite3_close(db) }

        struct Alb { let title: String; let artist: String }
        var albums: [Alb] = []
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, "SELECT title, artist FROM albums", -1, &stmt, nil) == SQLITE_OK {
            while sqlite3_step(stmt) == SQLITE_ROW {
                let title = sqlite3_column_text(stmt, 0).map { String(cString: $0) } ?? ""
                let artist = sqlite3_column_text(stmt, 1).map { String(cString: $0) } ?? ""
                albums.append(Alb(title: title, artist: artist))
            }
        }
        sqlite3_finalize(stmt)

        func trigrams(_ s: String) -> Set<String> {
            let chars = Array(s.lowercased())
            guard chars.count >= 3 else { return [] }
            var out = Set<String>()
            for i in 0...(chars.count - 3) { out.insert(String(chars[i..<(i + 3)])) }
            return out
        }
        func queryTrigrams(_ q: String) -> Set<String> {
            var out = Set<String>()
            for tok in q.lowercased().split(separator: " ") where tok.count >= 3 {
                out.formUnion(trigrams(String(tok)))
            }
            return out
        }

        let queries = ["the streetz iz a mutha", "the streetz iz", "twice in a lifetime", "midnight marauders"]
        let path = "/tmp/trigram-density-probe.txt"
        try? FileManager.default.removeItem(atPath: path)
        FileManager.default.createFile(atPath: path, contents: nil)
        guard let h = FileHandle(forWritingAtPath: path) else { return }
        defer { try? h.close() }
        func w(_ s: String = "") { h.write((s + "\n").data(using: .utf8)!) }

        w("\(albums.count) albums in library\n")
        for q in queries {
            let qtris = queryTrigrams(q)
            var scored: [(Alb, Double)] = albums.map { alb in
                let field = (alb.title + " " + alb.artist).lowercased()
                let present = qtris.filter { field.contains($0) }.count
                return (alb, qtris.isEmpty ? 0 : Double(present) / Double(qtris.count))
            }
            scored.sort { $0.1 > $1.1 }
            w("QUERY: \"\(q)\"   (\(qtris.count) query trigrams)")
            w("  top by overlap density:")
            for (alb, d) in scored.prefix(10) {
                w(String(format: "    %.2f  %@ — %@", d, truncate(alb.title, 38), truncate(alb.artist, 22)))
            }
            for th in [0.5, 0.6, 0.7, 0.8] {
                w(String(format: "  density ≥ %.1f → %d albums pass", th, scored.filter { $0.1 >= th }.count))
            }
            w()
        }
        print("Trigram density probe → \(path)")
    }

    // Compound-word recall probe: does the one-word spelling retrieve the
    // two-word title (and vice versa)? Cutoff OFF, so we see whether the target
    // is FETCHED + SCORED at all (candidate-gen) vs trimmed by the cutoff.
    //   swift test --filter testCompoundProbe
    func testCompoundProbe() throws {
        let defaultPath = "\(NSHomeDirectory())/Library/Application Support/com.raycast-x.macos/extensions/apple-music-pro/library.db"
        let libraryPath = ProcessInfo.processInfo.environment["LIBRARY_DB"] ?? defaultPath
        guard FileManager.default.fileExists(atPath: libraryPath) else {
            throw XCTSkip("Library DB not found at \(libraryPath).")
        }
        let savedCutoff = PROV_REL_CUTOFF
        PROV_REL_CUTOFF = 0.0
        defer { PROV_REL_CUTOFF = savedCutoff }

        let probes: [(query: String, needle: String)] = [
            ("shadowboxing", "shadow boxing"),   // one-word query → find two-word "Shadow Boxing" (El Michels)
            ("shadow boxing", "shadowboxin"),    // two-word query → find one-word "Shadowboxin'" (GZA)
        ]
        for (query, needle) in probes {
            let json = searchLibrary(dbPath: libraryPath, query: query, limit: 60, offset: 0,
                                     useSelectionBoost: false, seed: 1, includeExtended: false)
            guard let resp = try? JSONDecoder().decode(Response.self, from: Data(json.utf8)) else { continue }
            print("\nQUERY \"\(query)\"  → \(resp.results.count) results; looking for a title containing \"\(needle)\"")
            var found = false
            for (i, r) in resp.results.enumerated() {
                let hit = r.title.lowercased().contains(needle)
                if hit || i < 4 {
                    print(String(format: "   %2d  fit=%.3f  %@ — %@%@",
                                 i + 1, r.boosts.matchScore, r.title, r.artist, hit ? "   <<< TARGET" : ""))
                    if hit { found = true }
                }
            }
            if !found { print("   ✗ target NOT in results at all → candidate-gen (never fetched)") }
        }
    }

    // Compare token-based recall (current) vs a segment measure (longest run of
    // query tokens matching consecutive title tokens, in order) on cases that
    // pull different directions.  swift test --filter testSegmentProbe
    func testSegmentProbe() throws {
        let stop: Set<String> = ["the", "a", "an", "of", "in", "on", "at", "is", "it",
                                 "to", "for", "and", "or", "i", "my", "me", "you", "your"]
        func toks(_ s: String) -> [String] {
            s.lowercased().replacingOccurrences(of: "&", with: " ")
                .split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
                .filter { !$0.isEmpty && !stop.contains($0) }
        }
        func tokenRecall(_ q: [String], _ f: [String]) -> Double {
            guard !f.isEmpty else { return 0 }
            var num = 0.0, den = 0.0
            for (i, ft) in f.enumerated() {
                let w = 1.0 / (1.0 + Double(i))
                den += w
                var s = 0.0
                for qt in q { s = Swift.max(s, scoreTokenMatch(qt, ft)) }
                num += w * s
            }
            return den > 0 ? num / den : 0
        }
        func longestSegment(_ q: [String], _ f: [String]) -> Int {
            var best = 0
            for fi in f.indices {
                for qi in q.indices {
                    var len = 0
                    while fi + len < f.count && qi + len < q.count
                        && scoreTokenMatch(q[qi + len], f[fi + len]) > 0 { len += 1 }
                    best = Swift.max(best, len)
                }
            }
            return best
        }
        let pairs: [(String, String)] = [
            ("black star", "Black Star"),                              // named, whole field
            ("black star", "Mos Def & Talib Kweli Are Black Star"),    // phrase buried in long title
            ("black star", "Starlight"),                               // partial, short title (the backwards case)
            ("black star", "Black Star Line"),                         // phrase + extra
            ("russ momentum", "Momentum"),                             // cross-field (only title token)
            ("illadelph episodes", "Episodes"),                        // cross-field (only title token)
            ("black thought", "Black Thought"),                        // named, whole field
            ("black thought", "Black Thought Part 3"),                 // named + extra (NAMES)
            ("black thought", "The Black Renaissance (feat. Black Thought)"), // contains via feat
            ("fast life", "Lifelines (feat. Vast Aire)"),              // prefix over-reach (life→lifelines)
        ]
        let path = "/tmp/segment-probe.txt"
        try? FileManager.default.removeItem(atPath: path)
        FileManager.default.createFile(atPath: path, contents: nil)
        guard let h = FileHandle(forWritingAtPath: path) else { return }
        defer { try? h.close() }
        func w(_ s: String = "") { h.write((s + "\n").data(using: .utf8)!) }

        for (query, title) in pairs {
            let q = provContentTokens(query)
            let name = stripMetadata(stripFeaturedArtists(title))
            let f = toks(name)
            let seg = longestSegment(q, f)
            w("\(query)  →  \(title)")
            w("   clean-name=\"\(name)\"  fieldToks=\(f)")
            w(String(format: "   tokenRecall=%.3f    segment=%d  (q=%.0f%%  field=%.0f%%)",
                     tokenRecall(q, f), seg,
                     Double(seg) / Double(Swift.max(1, q.count)) * 100,
                     Double(seg) / Double(Swift.max(1, f.count)) * 100))
            w()
        }
        print("Segment probe → \(path)")
    }

    // Probe scoreTokenMatch on the over-reach pairs (should NOT match / score low)
    // vs the real typos (must keep matching), to see if they separate on any
    // feature — which waterfall branch fires, edit distance, similarity, score.
    //   swift test --filter testFuzzyProbe   → /tmp/fuzzy-probe.txt
    func testFuzzyProbe() throws {
        func branch(_ s0: String, _ d0: String) -> String {
            let s = s0.lowercased(), d = d0.lowercased()
            if s == d { return "exact" }
            if d.hasPrefix(s) { return "prefix→" }
            if s.hasPrefix(d) && d.count >= 3 && s.count - d.count <= 4 { return "rev-prefix" }
            if abs(s.count - d.count) <= 2 && s.count >= 3 {
                let dist = damerauLevenshteinDistance(s, d)
                let maxEdits = Swift.max(s.count, d.count) >= 7 ? 2 : 1
                let sim = 1.0 - Double(dist) / Double(Swift.max(s.count, d.count))
                if dist <= maxEdits && sim > 0.65 { return "damerau" }
            }
            return "—(no match)"
        }
        let overreach: [(String, String)] = [
            ("lyrical", "logical"), ("super", "supertramp"), ("fast", "vast"),
            ("fast", "last"), ("bananas", "bangas"), ("life", "lifelines"),
            ("wire", "high"), ("game", "gates"),
        ]
        let typos: [(String, String)] = [
            ("blakc", "black"), ("talb", "talib"), ("mso", "mos"), ("roats", "roots"),
            ("michals", "michels"), ("adrenialine", "adrenaline"), ("kweli", "kwely"),
            ("beatles", "beetles"),
        ]
        // The dist-2 typos that plain maxEdits=1 broke — does the bigram tier rescue them?
        let dist2Typos: [(String, String)] = [
            ("pimpers", "pimpa's"), ("pimpers", "pimpas"), ("streetz", "streets"),
            ("kuruption", "corruption"), ("illadelph", "philadelphia"),
        ]
        let path = "/tmp/fuzzy-probe.txt"
        try? FileManager.default.removeItem(atPath: path)
        FileManager.default.createFile(atPath: path, contents: nil)
        guard let h = FileHandle(forWritingAtPath: path) else { return }
        defer { try? h.close() }
        func w(_ s: String = "") { h.write((s + "\n").data(using: .utf8)!) }

        func dump(_ title: String, _ pairs: [(String, String)]) {
            w(title)
            for (s, d) in pairs {
                let sl = Array(s.lowercased()), dl = Array(d.lowercased())
                let dist = damerauLevenshteinDistance(s.lowercased(), d.lowercased())
                // shared prefix length, and the fraction of the SHORTER word it covers
                var pre = 0
                while pre < sl.count && pre < dl.count && sl[pre] == dl[pre] { pre += 1 }
                let frac = Double(pre) / Double(Swift.min(sl.count, dl.count))
                let pair = "\(s) → \(d)".padding(toLength: 24, withPad: " ", startingAt: 0)
                let br = branch(s, d).padding(toLength: 12, withPad: " ", startingAt: 0)
                w("  \(pair) \(br) dist=\(dist) "
                  + String(format: "pre=%d(%.0f%%) ", pre, frac * 100)
                  + String(format: "score=%.3f", scoreTokenMatch(s, d)))
            }
            w()
        }
        dump("OVER-REACH (want these to score LOW / not match):", overreach)
        dump("REAL TYPOS (must keep matching):", typos)
        dump("DIST-2 TYPOS (maxEdits=1 broke these — does the bigram tier save them?):", dist2Typos)
        print("Fuzzy probe → \(path)")
    }

    // Ground-truth labeling dump: full ranked provenance results (cutoff OFF) with
    // fit values, so the maintainer can mark where noise begins per query. Run:
    //   swift test --filter testLabelingDump   → /tmp/search-labeling.txt
    func testLabelingDump() throws {
        let defaultPath = "\(NSHomeDirectory())/Library/Application Support/com.raycast-x.macos/extensions/apple-music-pro/library.db"
        let libraryPath = ProcessInfo.processInfo.environment["LIBRARY_DB"] ?? defaultPath
        guard FileManager.default.fileExists(atPath: libraryPath) else {
            throw XCTSkip("Library DB not found at \(libraryPath).")
        }

        // Mix: loose-tail queries (noise to mark) + normal/big-catalog controls
        // (to catch a cutoff that would WRONGLY trim legit results).
        let queries = [
            "black star", "black thought", "talib get by", "super lyrical", "fast life",
            "dont rush me", "pimpers para", "adrenialine", "ahead of the game",
            "through the wire", "twice in a lifetime", "the roots", "kanye west",
        ]

        let path = "/tmp/search-labeling.txt"
        try? FileManager.default.removeItem(atPath: path)
        FileManager.default.createFile(atPath: path, contents: nil)
        guard let h = FileHandle(forWritingAtPath: path) else { return }
        defer { try? h.close() }
        func w(_ s: String = "") { h.write((s + "\n").data(using: .utf8)!) }

        let savedCutoff = PROV_REL_CUTOFF
        PROV_REL_CUTOFF = 0.0 // full tail
        defer { PROV_REL_CUTOFF = savedCutoff }

        for q in queries {
            let json = searchLibrary(dbPath: libraryPath, query: q, limit: 16, offset: 0,
                                     useSelectionBoost: false, seed: 1, includeExtended: false)
            guard let resp = try? JSONDecoder().decode(Response.self, from: Data(json.utf8)) else { continue }
            let qToks = provContentTokens(q)
            w()
            w("QUERY: \"\(q)\"   (tN = how many of \(qToks.count) query tokens land in the TITLE)")
            for (i, r) in resp.results.prefix(14).enumerated() {
                let titleToks = r.title.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
                let tHits = qToks.filter { qt in titleToks.contains { provScoreTokenMatch(qt, $0) > 0 } }.count
                let t = truncate(r.title, 40).padding(toLength: 40, withPad: " ", startingAt: 0)
                w(String(format: "  %2d  %.3f  t%d  ", i + 1, r.boosts.matchScore, tHits) + "\(t) \(typePad(r.type)) \(truncate(r.artist, 24))")
            }
        }
        print("Labeling dump → \(path)")
    }

    private func runBattery(intents: [Intent]) throws {
        let defaultPath = "\(NSHomeDirectory())/Library/Application Support/com.raycast-x.macos/extensions/apple-music-pro/library.db"
        let libraryPath = ProcessInfo.processInfo.environment["LIBRARY_DB"] ?? defaultPath

        guard FileManager.default.fileExists(atPath: libraryPath) else {
            throw XCTSkip("Library DB not found at \(libraryPath). Set LIBRARY_DB env var to point at one.")
        }

        openOutput()
        defer { closeOutput() }

        out("")
        out(repeating("=", 70))
        out("SEARCH BATTERY — \(intents.count) intents")
        out("Library: \(libraryPath)")
        out(repeating("=", 70))
        out("")

        var perTier: [String: (passed: Int, total: Int)] = [:]
        var totalPassed = 0
        var totalRun = 0
        var skipped = 0

        for intent in intents {
            if intent.synthetic {
                skipped += 1
                printSkipped(intent)
                continue
            }

            guard let response = runIntent(intent, libraryPath: libraryPath) else { continue }

            let expectedRank = findExpectedRank(in: response.results, intent: intent)
            let rejectHits = findRejectHits(in: response.results, intent: intent)
            let passed = (expectedRank.map { $0 <= intent.expectTopN } ?? false) && rejectHits.isEmpty

            printIntent(intent: intent, results: response.results, expectedRank: expectedRank,
                        rejectHits: rejectHits, passed: passed)

            totalRun += 1
            if passed { totalPassed += 1 }
            let entry = perTier[intent.tier] ?? (passed: 0, total: 0)
            perTier[intent.tier] = (passed: entry.passed + (passed ? 1 : 0), total: entry.total + 1)
        }

        printSummary(perTier: perTier, totalPassed: totalPassed, totalRun: totalRun, skipped: skipped)

        // Print pointer to the file as the test's stdout — so a normal
        // `swift test` invocation tells the user where to look.
        print("\nSearch battery output → \(Self.outputPath)")
    }

    // MARK: - Matching

    private func findExpectedRank(in results: [Result], intent: Intent) -> Int? {
        let needle = intent.expectTitleContains.lowercased()
        for (i, r) in results.enumerated() {
            // For artist intents the title equals the artist name (see
            // SearchEngine.swift artist scoring). Substring-match against
            // title; allow artist field as fallback for song/album rows.
            let titleHit = r.title.lowercased().contains(needle)
            let artistHit = r.artist.lowercased().contains(needle)
            let textHit = titleHit || (intent.expectType != .artist && artistHit)
            let typeHit = (intent.expectType == .any) || (r.type == intent.expectType.rawValue)
            if textHit && typeHit { return i + 1 }
        }
        return nil
    }

    /// Run one intent through the (now sole) live engine.
    private func runIntent(_ intent: Intent, libraryPath: String) -> Response? {
        let json = searchLibrary(dbPath: libraryPath, query: intent.query,
                                 limit: 20, offset: 0, useSelectionBoost: false, seed: 1, includeExtended: false)
        do {
            return try JSONDecoder().decode(Response.self, from: Data(json.utf8))
        } catch {
            out("INTENT #\(intent.id) — JSON decode failed: \(error)")
            return nil
        }
    }

    /// Reject substrings that appear (title or artist) anywhere in the results.
    /// A non-empty return means the intent fails its precision check.
    private func findRejectHits(in results: [Result], intent: Intent) -> [String] {
        return intent.reject.filter { needle in
            let n = needle.lowercased()
            return results.contains { $0.title.lowercased().contains(n) || $0.artist.lowercased().contains(n) }
        }
    }

    // MARK: - Output formatting

    private func printIntent(intent: Intent, results: [Result], expectedRank: Int?,
                             rejectHits: [String], passed: Bool) {
        let pass = passed ? "PASS" : "FAIL"
        let rankNote = expectedRank.map { "rank \($0)" } ?? "NOT IN TOP \(results.count)"
        out(repeating("-", 70))
        out("[\(pass)] #\(intent.id) [\(intent.tier)]   \(rankNote) (expected top \(intent.expectTopN))")
        out("        Query:    \"\(intent.query)\"")
        out("        Expect:   \(intent.expectTitleContains) [\(intent.expectType.rawValue)]")
        if !intent.reject.isEmpty {
            let status = rejectHits.isEmpty ? "none present ✓" : "LEAKED: \(rejectHits.joined(separator: ", "))"
            out("        Reject:   \(intent.reject.joined(separator: ", "))  →  \(status)")
        }
        out("        Purpose:  \(intent.purpose)")
        out("")
        if results.isEmpty {
            out("        (no results)")
            return
        }
        out("        Top \(min(10, results.count)):")
        for (i, r) in results.prefix(10).enumerated() {
            let mark = (expectedRank == i + 1) ? "★" : " "
            let title = truncate(r.title, 40)
            let artist = truncate(r.artist, 28)
            out("          \(mark) \(rankPad(i + 1)). \(title.padding(toLength: 40, withPad: " ", startingAt: 0)) " +
                "\(typePad(r.type)) \(artist.padding(toLength: 28, withPad: " ", startingAt: 0)) " +
                String(format: "score: %.3f", r.score))
        }
        // Boost breakdown for the expected row (or for top result if not found)
        if let er = expectedRank, er <= results.count {
            out("")
            out("        Why expected (rank \(er)):")
            printBoosts(results[er - 1].boosts, indent: "          ")
            if let aliases = results[er - 1].aliasNames, !aliases.isEmpty {
                out("        Aliases: \(aliases.joined(separator: ", "))")
            }
        } else if let top = results.first {
            out("")
            out("        Why top result (rank 1) won — expected was missing:")
            printBoosts(top.boosts, indent: "          ")
        }
        out("")
    }

    private func printBoosts(_ b: BoostBreakdownDTO, indent: String) {
        let lines: [(String, Double)] = [
            ("matchScore",     b.matchScore),
            ("playBoost",      b.playBoost),
            ("recencyBoost",   b.recencyBoost),
            ("favoriteBoost",  b.favoriteBoost),
            ("ratingBoost",    b.ratingBoost),
            ("dateAddedBoost", b.dateAddedBoost),
            ("playlistBoost",  b.playlistBoost),
            ("singlePenalty",  b.singlePenalty),
            ("querySelection", b.querySelection),
        ]
        let nonZero = lines.filter { abs($0.1) > 0.0001 }
        if nonZero.isEmpty {
            out("\(indent)(all zero)")
            return
        }
        for (name, val) in nonZero {
            out("\(indent)\(name.padding(toLength: 16, withPad: " ", startingAt: 0)) = \(String(format: "%+.4f", val))")
        }
    }

    private func printSkipped(_ intent: Intent) {
        out(repeating("-", 70))
        out("[SKIP] #\(intent.id) [\(intent.tier)]   synthetic — requires fixture library")
        out("        Query: \"\(intent.query)\"  Expect: \(intent.expectTitleContains)")
        out("")
    }

    private func printSummary(
        perTier: [String: (passed: Int, total: Int)],
        totalPassed: Int, totalRun: Int, skipped: Int
    ) {
        out(repeating("=", 70))
        out("SUMMARY")
        out(repeating("=", 70))
        for tier in perTier.keys.sorted() {
            let (p, t) = perTier[tier]!
            let pct = t > 0 ? Int(round(Double(p) / Double(t) * 100)) : 0
            let label = tier.padding(toLength: 25, withPad: " ", startingAt: 0)
            out("  \(label)  \(p) / \(t)  (\(pct)%)")
        }
        out(repeating("-", 70))
        let totalPct = totalRun > 0 ? Int(round(Double(totalPassed) / Double(totalRun) * 100)) : 0
        out("  TOTAL                      \(totalPassed) / \(totalRun)  (\(totalPct)%)   skipped: \(skipped)")
        out(repeating("=", 70))
        out("")
    }

    // MARK: - Small helpers

    private func truncate(_ s: String, _ n: Int) -> String {
        if s.count <= n { return s }
        return String(s.prefix(n - 1)) + "…"
    }

    private func typePad(_ s: String) -> String {
        return "[\(s)]".padding(toLength: 10, withPad: " ", startingAt: 0)
    }

    private func rankPad(_ n: Int) -> String {
        return n < 10 ? " \(n)" : "\(n)"
    }

    private func repeating(_ s: String, _ n: Int) -> String {
        return String(repeating: s, count: n)
    }
}
