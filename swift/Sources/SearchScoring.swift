import Foundation

// MARK: - Constants (ported from RANKING.md)

let PLAY_BOOST: Double = 0.005
let RECENCY_BOOST: Double = 0.02
let RECENCY_HALF_LIFE_DAYS: Double = 30
let FAVORITE_BOOST: Double = 0.06
let RATING_BOOST: Double = 0.04
let DATE_ADDED_BOOST: Double = 0.04
let DATE_ADDED_HALF_LIFE_DAYS: Double = 14

let PLAYLIST_BOOST: Double = 0.04
let SINGLE_PENALTY: Double = -0.15

let QUERY_SELECTION_BOOST: Double = 0.35
let QS_HALF_LIFE_DAYS: Double = 90

// MARK: - Metadata Stripping

private let featuredArtistPattern = try! NSRegularExpression(
    pattern: #"\s*[(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^)\]]+[)\]]"#,
    options: .caseInsensitive
)
private let featuredArtistDashPattern = try! NSRegularExpression(
    pattern: #"\s*-\s*(?:feat\.?|ft\.?|featuring|w/)\s+.+$"#,
    options: .caseInsensitive
)
// Two more places a feat credit hides in real library metadata, both of which
// must score like the canonical "(feat. X)" form (credit placement is metadata
// inconsistency, not relevance):
//   - MID-BRACKET: "(Talib Kweli featuring Mos Def, Jay-Z & …)" — the bracket
//     starts with an artist name, so the leading-connector pattern misses it.
//   - BARE TRAILING: "Gettin Up (DJ Scratch Remix) feat. Q-Tip, Busta Rhymes…"
//     — no bracket, no dash, just appended to the title.
// The abbreviations require their dot here (feat./ft., or the full word
// "featuring") — a bare "ft" is a real word ("50 ft Queenie") and "with" is too
// common as literal title text outside the leading-bracket form.
//
// The single-letter "f." credit style ("99 Problems f. Jay-Z", the mixtape/
// remix-circuit format) is DELIBERATELY NOT recognized (evaluated + removed
// 2026-07-05): it's the exact shape of a middle initial — "John F. Kennedy" is
// a real spoken-word artist, "Samuel F. Scott & the B.O.P." a real band — and
// an underutilized format isn't worth that collision. The rows it would have
// helped trim are handled by the absent-word penalty instead (the missing
// collaborator gates them regardless of how the credit is written).
private let featuredArtistMidBracketPattern = try! NSRegularExpression(
    pattern: #"\s*[(\[][^)\]]*?\s(?:feat\.|ft\.|featuring|w/)\s+[^)\]]*[)\]]"#,
    options: .caseInsensitive
)
private let featuredArtistBarePattern = try! NSRegularExpression(
    pattern: #"\s+(?:feat\.|ft\.|featuring|w/)\s+.+$"#,
    options: .caseInsensitive
)
private let metadataPattern = try! NSRegularExpression(
    pattern: #"\s*[(\[][^)\]]*\b(?:Remastered|Remaster|Live|Deluxe|Bonus\s*Track|Radio\s*Edit|Expanded|Anniversary|Special\s*Edition|Single\s*Version|Acoustic|Demo|Remix|Extended|Original\s*Mix|Mono(?:\s*Mix|\s*Version)?|Stereo(?:\s*Mix|\s*Version)?|Explicit|Clean|Reissue|Original\s*Soundtrack|Album\s*Version|Studio\s*Version|prod|produced\s+by)\b[^)\]]*[)\]]"#,
    options: .caseInsensitive
)

func stripFeaturedArtists(_ text: String) -> String {
    // Bracketed forms first so the bare-trailing pattern only ever sees credits
    // that really are bare (it eats to end-of-string).
    var result = text
    for pattern in [featuredArtistPattern, featuredArtistMidBracketPattern,
                    featuredArtistDashPattern, featuredArtistBarePattern] {
        let range = NSRange(result.startIndex..., in: result)
        result = pattern.stringByReplacingMatches(in: result, range: range, withTemplate: "")
    }
    return result.trimmingCharacters(in: .whitespaces)
}

func stripMetadata(_ text: String) -> String {
    let range = NSRange(text.startIndex..., in: text)
    return metadataPattern.stringByReplacingMatches(in: text, range: range, withTemplate: "")
        .trimmingCharacters(in: .whitespaces)
}

// MARK: - Provenance Scoring
//
// Scores each candidate by a precision-favored F-measure of two
// complementary signals (see SEARCH design notes):
//
//   precision = of the SEARCH UNITS you typed, how many did this record explain
//               (any field, incl. context like a song's album) — "no spare query
//               words". Tokens landing on the same name in a credit list
//               collapse into one unit ("busta rhymes" names ONE entity).
//   recall    = of the record's OWN identity, how much did the query cover
//               (title/artist for songs+albums, name+aliases for artists) —
//               "is this record actually the thing, or did the query brush it"
//
//   score = 1.25·P·R / (0.25·P + R)  (F0.5: precision weighted over recall)
//   score = 0 when R = 0             (identity untouched → gated; this is what
//                                     kills album-inheritance & references)
//
// Identity is per RETURNED type, so the same query word is identity for an album
// row but mere context (precision-only) for a song's album field. Title coverage
// is position-weighted (titles are phrases); artist/alias coverage is uniform
// (collaborators are a set — "busta eminem" ≡ "eminem busta").

private let provStopWords: Set<String> = [
    "the", "a", "an", "of", "in", "on", "at", "is", "it", "to",
    "for", "and", "or", "i", "my", "me", "you", "your",
]

// How much a SECONDARY identity field (the artist, for a song or album) counts
// toward recall, vs. the primary field (the title). Not a thumb on the scale —
// a statement about what the type's identity actually IS: a song is its title
// (artist is context, so a song matching ONLY via its artist is weak catalog
// noise), while an album is legitimately identified by its artist ("put on some
// Black Star"). The ordering song < album is the principle; the values are
// confirmed on the battery. Primary fields always count at 1.0.
let PROV_SECONDARY_WEIGHT_SONG: Double = 0.55
// Album artist is ALSO second-class — an album is identified by its title, not
// its artist (same as a song). Near-first-class (was 0.9) flooded artist-name
// queries with the whole catalog and gave one-track "Singles" album-class
// scoring. Equal to the song weight on purpose: artist-only matches are weak
// for either type, and the artist row itself is the answer for an artist query.
let PROV_SECONDARY_WEIGHT_ALBUM: Double = 0.55

// How much a query token counts toward PRECISION when it's consumed only by a
// CONTEXT field (a song's album) rather than the record's own identity. < 1 so
// that words combined on the identity ("black star" in an artist name) outweigh
// words scattered onto a context field ("star" in the title + "black" in some
// unrelated album). A scattered cross-field match isn't worth a combined phrase.
let PROV_CONTEXT_PRECISION_WEIGHT: Double = 0.5

// A contiguous PHRASE match (≥2 query tokens matching consecutive field tokens,
// in order) guarantees at least this fraction of recall, scaled by how much of
// the query the phrase covers — so "black star" buried in a long album title
// isn't ranked below a record that only matches "star". Field coverage still
// wins when higher (an exact short title beats a buried phrase), so this only
// LIFTS buried phrases; it never lowers a strong coverage.
let PROV_PHRASE_WEIGHT: Double = 0.7

// How much an ABSENT query word (≥3 chars, no match in ANY field, even partial)
// counts AGAINST precision, scaled by query length: dropping 1 word of 2 is
// unacceptable (penalty 1.0 → precision 0 → row gated), dropping 1 of 6-7 is
// probably misremembering (≈0.3 → row sinks but survives when nothing better
// exists). perAbsent = min(1, SCALE / contentTokenCount).
let PROV_ABSENT_SCALE: Double = 2.0

// TYPE QUALIFIERS are exempt from the absent penalty: in "renegade song" the
// word "song" describes what KIND of thing the user wants, not its content —
// penalizing its absence gated the exact row being described (a fatal 1-of-2
// on every 2-word "name + type" query). Absent qualifiers still dilute
// (contribute 0); present ones still match normally ("the silver album").
private let provTypeQualifiers: Set<String> = [
    "song", "songs", "track", "tracks", "album", "albums",
    "playlist", "playlists", "artist", "artists",
]

// Capture (not just strip) the featured-artist names from a title, so they can
// join the SECONDARY identity bucket: "Codes and Cab Fare (feat. Black Thought)"
// → "Black Thought". Mirrors the strip patterns' bracket and dash forms.
private let provFeatCapturePattern = try! NSRegularExpression(
    pattern: #"[(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^)\]]+)[)\]]"#,
    options: .caseInsensitive
)
private let provFeatDashCapturePattern = try! NSRegularExpression(
    pattern: #"-\s*(?:feat\.?|ft\.?|featuring|w/)\s+(.+)$"#,
    options: .caseInsensitive
)
// Mid-bracket credit ("(Talib Kweli featuring Mos Def, Jay-Z & …)"): capture the
// WHOLE bracket content — everyone in it is a credited person, including the
// name before the connector. provSplitNames splits it (it knows the connectors).
private let provFeatMidBracketCapturePattern = try! NSRegularExpression(
    pattern: #"[(\[]([^)\]]*?\s(?:feat\.|ft\.|featuring|w/)\s+[^)\]]*)[)\]]"#,
    options: .caseInsensitive
)
// Bare trailing credit ("… feat. Q-Tip, Busta Rhymes & Spliff Star").
private let provFeatBareCapturePattern = try! NSRegularExpression(
    pattern: #"\s+(?:feat\.|ft\.|featuring|w/)\s+(.+)$"#,
    options: .caseInsensitive
)

private func extractFeaturedArtists(_ text: String) -> String {
    var names: [String] = []
    let range = NSRange(text.startIndex..., in: text)
    for pattern in [provFeatCapturePattern, provFeatDashCapturePattern,
                    provFeatMidBracketCapturePattern, provFeatBareCapturePattern] {
        pattern.enumerateMatches(in: text, range: range) { match, _, _ in
            guard let m = match, m.numberOfRanges > 1, let r = Range(m.range(at: 1), in: text) else { return }
            names.append(String(text[r]))
        }
    }
    // "&" so multiple captures stay separate names in the name-list split (a
    // plain space would fuse "Eminem" + "Royce" into one pseudo-name).
    return names.joined(separator: " & ")
}

/// Split a query into content tokens (lowercase, & → space, whitespace split,
/// stop words dropped). Falls back to all tokens when the query is only stop
/// words. Computed once per search and reused for every candidate.
func provContentTokens(_ query: String) -> [String] {
    let toks = provSplit(query)
    let content = toks.filter { !provStopWords.contains($0) }
    return content.isEmpty ? toks : content
}

private func provSplit(_ s: String) -> [String] {
    s.lowercased()
        // Fold diacritics so accented names score as EXACT, not near-misses:
        // "rosalía" → "rosalia", "beyoncé" → "beyonce". FTS's unicode61 already
        // strips them at candidate-gen (remove_diacritics=1 default), so without
        // this the row is found but the scorer sees "rosalia" vs "rosalía" as a
        // 1-edit fuzzy (~0.86); folding both sides here makes them agree.
        .folding(options: .diacriticInsensitive, locale: nil)
        .replacingOccurrences(of: "&", with: " ")
        // Treat "-" and "/" as separators (like FTS's unicode61 does at
        // candidate-gen), so a hyphenated/slashed name tokenizes into its parts:
        // "jay-z" → [jay, z], "ac/dc" → [ac, dc]. This makes "jay z", "jay-z", and
        // a field stored either way converge to the SAME token set — no guessing
        // which separator the library used. A query fragment sitting behind the
        // boundary ("hope" in "j-hope") still scores only PARTIAL, now because the
        // unmatched leading part ("j") pulls position-weighted coverage down,
        // rather than via the old fractional-component penalty in provMatchTok.
        .replacingOccurrences(of: "-", with: " ")
        .replacingOccurrences(of: "/", with: " ")
        .components(separatedBy: .whitespaces)
        // Trim edge punctuation so a token touching a bracket/paren matches its
        // clean form: "(talib" → "talib", "def)" → "def", "shadowboxin'" →
        // "shadowboxin". Aligns scoring tokenization with FTS's unicode61 (which
        // already splits on non-alphanumerics) — without it a parenthesized credit
        // or subtitle only matched via a fuzzy edit that ate the bracket. Edges
        // only, so internal punctuation is kept ("don't", "hip-hop", "24/7").
        .map { $0.trimmingCharacters(in: CharacterSet.alphanumerics.inverted) }
        .filter { !$0.isEmpty }
}

// Provenance's token matcher — the shared waterfall plus the suffix-variant gate
// (`tightenDist2`). Edit distance alone can't separate "pimpers"→"pimpa's" (keep)
// from "lyrical"→"logical" (drop) — both distance 2 — but WHERE the edits fall
// does separate them (see scoreTokenMatch). The remaining over-reach the matcher
// still can't catch (prefix matches like "life"→"lifelines", distance-1
// different-words like "fast"→"vast") is left to the relative cutoff.
func provScoreTokenMatch(_ search: String, _ db: String) -> Double {
    scoreTokenMatch(search, db, tightenDist2: true)
}

// Match a query word against a field token, also trying the field token's
// components across a name-internal boundary ("-" or "/"): "hope" finds the
// "hope" in "j-hope", "40" the "40" in "e-40".
//
// A component match is inherently PARTIAL — it covers only part of the name — so
// it's scaled by the fraction of the whole token the component represents.
// "hope" is 4/6 of "j-hope" (0.67), so it ranks below a name that IS "Hope"
// (1.0); a lone "z" is 1/5 of "jay-z" (0.2), a whisper. The component is still
// CONSUMED, so "Jay-Z"/"Jay-R" stay distinguishable on precision — it just can't
// dominate on its own. The whole token is tried first, so exact matches and
// prefixes are unchanged.
func provMatchTok(_ q: String, _ ft: String) -> Double {
    var best = provScoreTokenMatch(q, ft)
    if best >= 1.0 || !(ft.contains("-") || ft.contains("/")) { return best }
    for c in ft.split(whereSeparator: { $0 == "-" || $0 == "/" }) {
        let comp = String(c)
        guard comp.count < ft.count else { continue }
        let factor = Double(comp.count) / Double(ft.count) // fraction of the name covered
        best = max(best, provScoreTokenMatch(q, comp) * factor)
        if best >= 1.0 { break }
    }
    return best
}

/// Best match strength of one query token against one field (max over the
/// field's tokens), using the provenance matcher.
// A featured-artist connector INSIDE an artist string ("Busta Rhymes feat.
// Eminem") is a name delimiter exactly like "&" and "," — the same credit can
// live in the title ("Calm Down (feat. Eminem)") or the artist string, and the
// two must score identically. Without this, "feat" and the trailing name dilute
// the single fused name ("Busta Rhymes feat. Eminem" scored 0.71 where the
// title-credit sibling scored 0.86). Same connector set as the title strip/
// capture patterns minus "with" (too common as a literal word in band names).
private let provNameConnectorPattern = try! NSRegularExpression(
    pattern: #"\s+(?:feat\.?|ft\.?|featuring|w/)\s+"#,
    options: .caseInsensitive
)

/// Split a credit-list field into its individual names: on "&" and ",", and on
/// featured-artist connectors ("feat." / "ft." / "featuring").
func provSplitNames(_ field: String) -> [String] {
    let range = NSRange(field.startIndex..., in: field)
    let delimited = provNameConnectorPattern.stringByReplacingMatches(in: field, range: range, withTemplate: " & ")
    return delimited.split(whereSeparator: { $0 == "&" || $0 == "," })
        .map { $0.trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty }
}

private func provHit(_ token: String, _ field: String) -> Double {
    var best = 0.0
    for ft in provSplit(field) {
        best = max(best, provMatchTok(token, ft))
        if best >= 1.0 { break }
    }
    return best
}

/// Coverage of one field by the query: position-weighted fraction of the field's
/// CONTENT tokens matched (by strength). Front tokens count more — the proxy for
/// "in order" on titles, and "front of the name matters" on artists. Stop words
/// stripped from the field first ("The Roots" → "Roots"), mirroring the
/// query tokenizer's stop-word stripping.
private func provFieldCoverage(field: String, queryTokens: [String], isNameList: Bool = false) -> Double {
    // A NAME-LIST field (artist / featured credit) is a SET of people: finding
    // the searched name anywhere in it counts fully, regardless of position or
    // how many co-credits surround it ("Black Thought" last in a 10-name feat
    // list is still finding Black Thought). Split on the real delimiters (& ,
    // and feat-connectors) and take the best single name. A single name has no
    // delimiter, so it stays whole — "star" still scores partial against
    // "Black Star", preserving NAMES-vs-CONTAINS. Keeps the full string;
    // nothing is stripped.
    if isNameList {
        let names = provSplitNames(field)
        if names.count > 1 {
            return names.map { provFieldCoverage(field: $0, queryTokens: queryTokens) }.max() ?? 0
        }
    }

    let fieldToks = provSplit(field).filter { !provStopWords.contains($0) }
    guard !fieldToks.isEmpty else { return 0 }
    // Fused-query form for the PER-TOKEN compound bridge: "fan-tas-tic" /
    // "shadow boxing" fuse to one word that may BE a single field token
    // ("Fantastic", "Shadowboxin'"). Credited inside the loop — to the one
    // token it matches — so the field's OTHER tokens still take their normal
    // unmatched haircut. (Field-level credit here let "Freak Fantastic" score
    // full coverage on "fan-tas-tic" while the album actually NAMED
    // "Fan-Tas-Tic, Vol. 2" paid for its unmatched "Vol. 2" — loose
    // containment outranked the exact name.) Same near-length guard as
    // provCompound: a genuine compound is the same word re-tokenized, not a
    // short fragment prefix-matching a long word.
    let qConcat = queryTokens.count >= 2 ? queryTokens.joined() : ""
    var num = 0.0
    var den = 0.0
    for (i, ft) in fieldToks.enumerated() {
        let w = 1.0 / (1.0 + Double(i))
        den += w
        var s = 0.0
        for q in queryTokens {
            s = max(s, provMatchTok(q, ft))
            if s >= 1.0 { break }
        }
        if s < 1.0 && !qConcat.isEmpty && abs(ft.count - qConcat.count) <= 2 {
            s = max(s, provScoreTokenMatch(qConcat, ft))
        }
        num += w * s
    }
    var result = den > 0 ? num / den : 0

    // Phrase floor: reward the query appearing as a contiguous phrase, even when
    // buried in a long field. A run of ≥2 query tokens matching consecutive field
    // tokens guarantees PROV_PHRASE_WEIGHT × (run / query length). Coverage still
    // wins when higher, so a record NAMED the query beats one that buries it.
    if queryTokens.count >= 2 {
        let seg = provLongestSegment(queryTokens, fieldToks)
        if seg >= 2 {
            result = max(result, PROV_PHRASE_WEIGHT * Double(seg) / Double(queryTokens.count))
        }
    }
    // Compound bridge, whole-field directions only: a single query token
    // standing in for the fully-fused field ("shadowboxing" ↔ "Shadow Boxing")
    // legitimately covers the WHOLE field. The fused-query-vs-one-token
    // direction was handled per-token in the loop above.
    return max(result, provCompound(queryTokens, fieldToks, includeFusedQueryVsToken: false))
}

/// Compound-word bridge: the query and field may be the same word(s) tokenized
/// differently. Fuse each side and match across the split — "shadow boxing" →
/// "Shadowboxin'" (fused query vs one field token) and "shadowboxing" → "Shadow
/// Boxing" (one query token vs fused field). The ≥-length guards stop a short
/// fragment ("shad") from matching the long fusion and resurrecting junk. This
/// is the compound path that complements the per-token matcher (which
/// caps the reverse-prefix tail at 4 chars, so "shadowboxing"→"shadow"
/// scores 0 there — only the fusion recovers it).
// `includeFusedQueryVsToken`: the fused-QUERY-vs-single-field-token branch is a
// WHOLE-FIELD credit here, which is only correct for precision (the query
// really is fully consumed by that one word). The recall path
// (provFieldCoverage) handles that branch per-token instead — one matched
// token, normal coverage math for the rest — and passes false.
private func provCompound(_ qToks: [String], _ fToks: [String], includeFusedQueryVsToken: Bool = true) -> Double {
    guard qToks.count >= 2 || fToks.count >= 2 else { return 0 }
    let qConcat = qToks.joined()
    let fConcat = fToks.joined()
    // The two fused forms must be NEARLY THE SAME LENGTH — a genuine compound is
    // the same word split/joined ("shadow boxing"=12 ↔ "shadowboxin"=11), not the
    // query being a short prefix of a long fusion ("blackstar"=9 vs the fused
    // "Black Star & Aretha Franklin…"=22, which prefix-matched and leaked).
    func near(_ a: Int, _ b: Int) -> Bool { abs(a - b) <= 2 }
    // The near-tolerance is for INTRA-WORD drift ("shadowboxin'" ↔
    // "shadowboxing"), not for a whole extra word riding inside the slack:
    // "fan-tas-tic" vs "Fantastic 4" fuses to "fantastic" vs "fantastic4",
    // and that 1-char surplus IS the unmatched token "4" — a separate word
    // glued on, which must take the normal coverage haircut instead of a
    // whole-field bridge credit. Reject when the fused-field surplus could be
    // one of the field's own complete tokens.
    func surplusIsDrift(_ qLen: Int) -> Bool {
        let surplus = fConcat.count - qLen
        if surplus <= 0 { return true }
        return !fToks.contains { $0.count <= surplus }
    }
    var best = 0.0
    if includeFusedQueryVsToken && qToks.count >= 2 {
        for ft in fToks where near(ft.count, qConcat.count) {
            best = max(best, provScoreTokenMatch(qConcat, ft))
        }
    }
    // A single query token may stand in for a fused multi-token field only when
    // the query IS that one token ("shadowboxing" ↔ "Shadow Boxing"). With a
    // multi-token query, letting ONE token prefix-match the whole fused name
    // over-credits a short name whose fusion happens to sit near that token's
    // length — "johnny" ≈ "johnnyo" for "Johnny O." on a "johnny caddy" query —
    // inflating both precision and recall while the other query word goes
    // unexplained. Gate on single-token queries.
    if fToks.count >= 2 && qToks.count == 1 {
        for qt in qToks where near(qt.count, fConcat.count) && surplusIsDrift(qt.count) {
            best = max(best, provScoreTokenMatch(qt, fConcat))
        }
    }
    if near(fConcat.count, qConcat.count) && surplusIsDrift(qConcat.count) {
        best = max(best, provScoreTokenMatch(qConcat, fConcat))
    }
    return best
}

/// Longest run of query tokens that match consecutive field tokens, in order —
/// the longest contiguous phrase the query forms in the field.
private func provLongestSegment(_ q: [String], _ f: [String]) -> Int {
    var best = 0
    for fi in f.indices {
        for qi in q.indices {
            var len = 0
            while fi + len < f.count && qi + len < q.count
                && provScoreTokenMatch(q[qi + len], f[fi + len]) > 0 { len += 1 }
            best = max(best, len)
        }
    }
    return best
}

/// Provenance match score for one candidate. 0 = gated out (the query never
/// touched this row's own identity). Precision-favored F0.5 of precision and recall.
func provenanceScore(
    type: String, title: String, artist: String, album: String?,
    aliases: [String]? = nil, tokens contentToks: [String]
) -> Double {
    guard !contentToks.isEmpty else { return 0 }

    // Identity fields earn recall, each weighted by how much it IS the entity's
    // identity. A title decomposes: the NAME is primary (1.0); FEATURED artists
    // are secondary (a credit, like the artist field); FORMAT tags (deluxe /
    // remaster) are dropped — not identity at all. The artist field is secondary
    // for songs/albums. Position-weighted coverage (front tokens count more).
    //
    // allFields feeds PRECISION off the RAW title — so a query word in a feat
    // credit or a format tag is still "consumed" (searching a song's featured
    // artist, or "… deluxe", works), it just doesn't count as the song's identity.
    // nameList = the field is a credit list of people (artist / featured), where
    // trailing co-names the query didn't ask for must NOT dilute the match (see
    // provFieldCoverage). A title is prose (nameList: false) so NAMES-vs-CONTAINS
    // still holds there.
    let identity: [(value: String, weight: Double, nameList: Bool)]
    switch type {
    case "artist":
        identity = ([artist] + (aliases ?? [])).map { ($0, 1.0, true) }
    case "album":
        // aliases = materialized credit names (albums.memberNames): alternate
        // spellings of the artist credit, same weight as the artist field.
        // Recall is max() over identity fields, so an alias can only ever
        // substitute for the artist match, never stack on it — the aliasing
        // invariant (transparent rename, not a boost).
        let name = stripMetadata(stripFeaturedArtists(title))
        identity = [(name, 1.0, false),
                    (artist, PROV_SECONDARY_WEIGHT_ALBUM, true),
                    (extractFeaturedArtists(title), PROV_SECONDARY_WEIGHT_ALBUM, true)]
            + (aliases ?? []).map { ($0, PROV_SECONDARY_WEIGHT_ALBUM, true) }
    case "playlist":
        identity = [(stripMetadata(title), 1.0, false)]
    default: // song
        // aliases = materialized credit names (songs.creditNames) — see album.
        let name = stripMetadata(stripFeaturedArtists(title))
        identity = [(name, 1.0, false),
                    (artist, PROV_SECONDARY_WEIGHT_SONG, true),
                    (extractFeaturedArtists(title), PROV_SECONDARY_WEIGHT_SONG, true)]
            + (aliases ?? []).map { ($0, PROV_SECONDARY_WEIGHT_SONG, true) }
    }

    // Recall: best weighted coverage over the item's OWN identity fields. A song
    // matching only via its artist (weight 0.55) can't reach the recall of a song
    // matching its title — so the artist's catalog stops flooding a name query.
    var recall = 0.0
    for (value, weight, nameList) in identity where !value.isEmpty {
        recall = max(recall, weight * provFieldCoverage(field: value, queryTokens: contentToks, isNameList: nameList))
    }
    if recall == 0 { return 0 } // identity untouched → gated (kills inheritance/references)

    // Precision: how much of the query the record consumes — measured in SEARCH
    // UNITS, not raw tokens. Query tokens whose winning hit lands on the SAME
    // name inside a name-list field (artist string / feat credit / alias)
    // collapse into ONE unit: "busta"+"rhymes" are two words naming one entity,
    // so a Busta-only song on "busta rhymes eminem" explains 1 of 2 units (0.5,
    // trimmed) instead of 2 of 3 tokens (0.667, surviving) — a multi-word artist
    // name can no longer donate its word count to the artist's whole catalog
    // while the collaborator the user asked for is absent. Title hits stay one
    // unit per token (prose — same-title songs are plausible results; a catalog
    // flood is not), so queries whose every token is explained are unchanged
    // (all-matched units and tokens both yield precision 1.0).
    //
    // A token consumed only by a CONTEXT field (a song's album) still counts
    // less than identity (PROV_CONTEXT_PRECISION_WEIGHT) — words combined on
    // the identity beat words scattered onto a context field.
    let nameListPFields: [String]
    let prosePFields: [String]
    let contextPFields: [String]
    switch type {
    case "song":
        // Credit-name aliases join the precision name pool: a query token
        // matching an alias is CONSUMED (not left dangling as an absent word),
        // and the same-name unit collapse treats "yasiin"+"bey" as one unit,
        // exactly like "mos"+"def" against the raw credit.
        nameListPFields = [artist, extractFeaturedArtists(title)] + (aliases ?? [])
        prosePFields = [title]
        contextPFields = [album ?? ""]
    case "album":
        nameListPFields = [artist, extractFeaturedArtists(title)] + (aliases ?? [])
        prosePFields = [title]
        contextPFields = []
    case "artist":
        nameListPFields = [artist] + (aliases ?? [])
        prosePFields = []
        contextPFields = []
    default: // playlist
        nameListPFields = []
        prosePFields = [title]
        contextPFields = []
    }
    // Each individual name from a name-list source is one potential unit.
    let unitNames: [String] = nameListPFields.flatMap { $0.isEmpty ? [] : provSplitNames($0) }

    // Pass 1 — per token: strength against every name (keeping the full set of
    // names tied at its max), best prose hit, then context. Attribution prefers
    // a name over prose on a tie — the raw title contains the same feat-credit
    // characters, so equal strength means the same words, and grouping is the
    // point.
    struct TokenHit {
        var candNames: [Int] = []   // names tied at the token's best name strength
        var nameStr = 0.0
        var strength = 0.0          // final per-token strength (id or discounted ctx)
        var toName = false          // whether the winning hit is a name-list hit
    }
    var hits = [TokenHit](repeating: TokenHit(), count: contentToks.count)
    var nameSupport = [Int](repeating: 0, count: unitNames.count)
    for (t, q) in contentToks.enumerated() {
        var h = TokenHit()
        for (i, name) in unitNames.enumerated() {
            let s = provHit(q, name)
            if s > h.nameStr { h.nameStr = s; h.candNames = [i] }
            else if s > 0 && s == h.nameStr { h.candNames.append(i) }
        }
        var proseStr = 0.0
        if h.nameStr < 1.0 {
            for f in prosePFields where !f.isEmpty {
                proseStr = max(proseStr, provHit(q, f))
                if proseStr >= 1.0 { break }
            }
        }
        let idStr = max(h.nameStr, proseStr)
        var ctxStr = 0.0
        if idStr < 1.0 {
            for f in contextPFields where !f.isEmpty {
                ctxStr = max(ctxStr, provHit(q, f))
            }
        }
        h.strength = max(idStr, ctxStr * PROV_CONTEXT_PRECISION_WEIGHT)
        h.toName = h.nameStr > 0 && h.nameStr >= proseStr
            && h.nameStr >= ctxStr * PROV_CONTEXT_PRECISION_WEIGHT
        if h.toName { for i in h.candNames { nameSupport[i] += 1 } }
        hits[t] = h
    }

    // Pass 2 — resolve ties toward the name OTHER tokens also hit, so a pair
    // like "jay z" groups on "Jay-Z" even when "jay" alone also matches a
    // different credit ("Jay Electronica"): picking per-token first-best would
    // split the pair across two names and nothing would collapse.
    var unitStrengths: [Int: (total: Double, count: Int)] = [:]
    var consumed = 0.0
    var slots = 0
    for (t, h) in hits.enumerated() {
        if h.toName {
            var best = h.candNames[0]
            for i in h.candNames.dropFirst() where nameSupport[i] > nameSupport[best] { best = i }
            let e = unitStrengths[best] ?? (0, 0)
            unitStrengths[best] = (e.total + h.strength, e.count + 1)
        } else {
            // ABSENT token: a real word (≥3 chars — shorter fragments are
            // often still being typed) that matched NOTHING in any field, even
            // partially, counts AGAINST the row, not just zero. Combined with
            // the relative cutoff this acts as a conditional gate: when some
            // row explains the whole query, absent-word rows drop out entirely;
            // when nothing does, all rows sink together and the best guesses
            // still show.
            if h.strength == 0 && contentToks[t].count >= 3
                && !provTypeQualifiers.contains(contentToks[t]) {
                consumed -= min(1.0, PROV_ABSENT_SCALE / Double(contentToks.count))
            } else {
                consumed += h.strength
            }
            slots += 1
        }
    }
    // A unit consumes one slot at the mean strength of its member tokens.
    for e in unitStrengths.values {
        consumed += e.total / Double(e.count)
        slots += 1
    }
    var precision = max(0, consumed) / Double(slots)
    // Compound bridge: a query token that matched nothing per-token may be part
    // of a compound the field carries fused ("boxing" inside "Shadowboxin'"). If
    // the fused query matches an identity field, the query IS consumed — just
    // tokenized differently. Mirrors the recall-side bridge in provFieldCoverage.
    if precision < 1.0 {
        for f in nameListPFields + prosePFields where !f.isEmpty {
            precision = max(precision, provCompound(contentToks, provSplit(f).filter { !provStopWords.contains($0) }))
            if precision >= 1.0 { break }
        }
    }
    if precision == 0 { return 0 }

    // Precision-favored F-measure (F0.5). Ignoring a word the user TYPED is a
    // stronger negative than failing to fill out a field — so a partial query
    // that merely saturates a short field can't outrank a full-query match.
    // Recall still breaks ties when precision is equal (the "black thought"
    // artist beats feat-credit songs that also explain the whole query).
    return 1.25 * precision * recall / (0.25 * precision + recall)
}

/// Coverage of the row's OWN NAME only — title for songs/albums/playlists, the
/// name (+ aliases) for artists. Excludes the artist field for songs/albums, so
/// it distinguishes "this is NAMED the query" (a playlist titled "Black Thought")
/// from "this is BY the query" (an album merely by Black Thought). Used as a
/// sort key BELOW fit but ABOVE type, so on a fit tie the thing the query names
/// outranks the catalog that merely shares an artist with it.
func provOwnNameRecall(type: String, title: String, artist: String, aliases: [String]?, tokens: [String]) -> Double {
    guard !tokens.isEmpty else { return 0 }
    if type == "artist" {
        return ([artist] + (aliases ?? []))
            .filter { !$0.isEmpty }
            .map { provFieldCoverage(field: $0, queryTokens: tokens) }
            .max() ?? 0
    }
    // Own NAME = the title with feat credits and format tags removed, so a song
    // that only FEATURES the query (in a feat credit) doesn't count as "named" it.
    return provFieldCoverage(field: stripMetadata(stripFeaturedArtists(title)), queryTokens: tokens)
}

// MARK: - Play/Recency/Favorite Boosts

/// Apply metadata-based boosts to a match score.
/// Returns (boosted score, individual boost values).
func applyBoosts(
    matchScore: Double,
    playCount: Int,
    lastPlayedDate: String?,
    isLoved: Bool,
    rating: Int,
    dateAdded: String?
) -> (score: Double, play: Double, recency: Double, favorite: Double, rating: Double, dateAdded: Double) {
    let relevance = min(matchScore, 1.0)
    var score = matchScore
    var playB = 0.0, recencyB = 0.0, favoriteB = 0.0, ratingB = 0.0, dateAddedB = 0.0

    if playCount > 0 {
        playB = log(1.0 + Double(playCount)) * PLAY_BOOST * relevance
        score += playB
    }

    if let lastPlayed = lastPlayedDate, let date = parseDate(lastPlayed) {
        let daysSince = max(0, Date().timeIntervalSince(date) / 86400)
        let recency = 1.0 / (1.0 + daysSince / RECENCY_HALF_LIFE_DAYS)
        recencyB = recency * RECENCY_BOOST * relevance
        score += recencyB
    }

    if isLoved {
        favoriteB = FAVORITE_BOOST * relevance
        score += favoriteB
    }

    if rating > 0 {
        ratingB = (Double(rating) / 100.0) * RATING_BOOST * relevance
        score += ratingB
    }

    if playCount <= 5, let added = dateAdded, let date = parseDate(added) {
        let daysSince = max(0, Date().timeIntervalSince(date) / 86400)
        let freshness = 1.0 / (1.0 + daysSince / DATE_ADDED_HALF_LIFE_DAYS)
        dateAddedB = freshness * DATE_ADDED_BOOST * relevance
        score += dateAddedB
    }

    return (score, playB, recencyB, favoriteB, ratingB, dateAddedB)
}

// MARK: - Query Selection Decay

func querySelectionDecay(lastSelected: String?) -> Double {
    guard let lastSelected = lastSelected, let date = parseDate(lastSelected) else { return 0.5 }
    let daysSince = Date().timeIntervalSince(date) / 86400
    if daysSince < 0 { return 1.0 }
    return 1.0 / (1.0 + daysSince / QS_HALF_LIFE_DAYS)
}

// MARK: - Date Parsing

private let dateFormatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
}()

private let dateFormatterNoFrac: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
}()

private let sqliteDateFormatter: DateFormatter = {
    let f = DateFormatter()
    f.dateFormat = "yyyy-MM-dd HH:mm:ss"
    f.timeZone = TimeZone(identifier: "UTC")
    return f
}()

func parseDate(_ str: String) -> Date? {
    return dateFormatter.date(from: str)
        ?? dateFormatterNoFrac.date(from: str)
        ?? sqliteDateFormatter.date(from: str)
}
