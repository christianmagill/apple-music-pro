import Foundation

// MARK: - Token Match Score (3-step waterfall)

/// Score how well a search token matches a database token.
/// Returns 1.0 for perfect match, 0.0 for no match.
func scoreTokenMatch(_ searchToken: String, _ databaseToken: String, tightenDist2: Bool = false) -> Double {
    let search = searchToken.lowercased()
    let db = databaseToken.lowercased()

    // 1. EXACT MATCH
    if search == db { return 1.0 }

    // 2. PREFIX MATCH
    if db.hasPrefix(search) {
        return 0.8 + (Double(search.count) / Double(db.count) * 0.19)
    }
    // Reverse direction: candidate token is a prefix of the user's query
    // (user typed LONGER than the candidate). Require db.count >= 3 to
    // avoid false positives where short field tokens catch arbitrary 6+
    // char queries — e.g. a 2-char field token like "be" would otherwise
    // match query "beetlz" at 0.763 and surface every song with that word
    // in the title. The common "user typed a short prefix" direction
    // (e.g. "rad" → "Radiohead") is handled by FTS5 prefix matching at
    // candidate-fetch time plus the db.hasPrefix branch above; this
    // branch only rescues the rarer typed-longer case.
    //
    // Cap the extra suffix at 4 chars. Otherwise a compound query matches any
    // short real-word prefix of itself — "shadowboxing" hits artists "Sha",
    // "Shad", "Shadow" at 0.7+, flooding results. A ≤4-char tail is the
    // inflection/typo range ("running" → "run", "radioheads" → "radiohead");
    // a longer tail ("shadowboxing" − "shadow" = "boxing") means the user typed
    // a distinct extra word and wants the whole compound, caught by the
    // compound path (provCompound in SearchScoring.swift) instead.
    if search.hasPrefix(db) && db.count >= 3 && search.count - db.count <= 4 {
        return 0.7 + (Double(db.count) / Double(search.count) * 0.19)
    }

    // 3. CONSTRAINED DAMERAU-LEVENSHTEIN — only if similar length and ≥3 chars.
    // Damerau-Levenshtein (OSA) counts adjacent transposition as 1 edit; with
    // classic Levenshtein, a 5-char transposition typo ("blakc"↔"black")
    // produced similarity 0.6 — just under the 0.65 threshold, invisibly
    // killing typo tolerance for that whole class of typos.
    let lengthDiff = abs(search.count - db.count)
    if lengthDiff <= 2 && search.count >= 3 {
        let distance = damerauLevenshteinDistance(search, db)
        let maxLen = Double(max(search.count, db.count))
        let similarity = 1.0 - (Double(distance) / maxLen)
        // Absolute edit cap on top of the ratio. The 0.65 ratio alone lets
        // *more* absolute edits through as words get longer — 1 edit in a
        // 4-char word (0.75) but also 2 edits in a 6-char word (0.667). Two
        // edits in a short word is rarely a typo; it's a different word
        // ("crowns"→"brown", "swords"→"word"). Cap at 1 edit for ≤6-char
        // words, allowing 2 only for ≥7-char words where genuine typos in
        // long names ("radiohead") need the slack. The transposition typos
        // the OSA distance exists for ("blakc"→"black", "mso"→"mos") are all
        // distance 1, so they're unaffected by the cap.
        let maxEdits = max(search.count, db.count) >= 7 ? 2 : 1
        // First-character penalty (provenance path). Charge a differing first
        // character an extra edit against the budget: front divergence skews
        // toward "different word" far more than a mid/tail typo, so a short-word
        // first-char substitution ("gang"↔"bang", "dre"↔"pre") shouldn't ride the
        // same 1-edit budget a real tail typo does — one edit earlier than the
        // suffix gate, same "keep the stem" intuition. Transposition typos keep
        // the first char, so they're untouched ("mso"→"mos", "blakc"→"black").
        let firstCharPenalty = (tightenDist2 && search.first != db.first) ? 1 : 0
        if distance + firstCharPenalty <= maxEdits && similarity > 0.65 {
            // Suffix-variant gate (provenance path only, via `tightenDist2`).
            //
            // A 2-edit allowance is needed for long words, but at distance 2 the
            // matcher can't tell an INTENDED variant from a COINCIDENTAL one:
            // "pimpers"→"pimpa's" (want) and "lyrical"→"logical" (don't) are
            // identical on edit distance (both 2), so distance alone can't tell
            // them apart. They differ on another axis: WHERE the edits fall.
            //
            // Intended variants overwhelmingly change the SUFFIX and keep the
            // stem — slang ("streets"→"streetz", "-er"→"-a" as in "gangsta"/
            // "killa"/"mutha", "-ing"→"-in'"), possessive/casual drops
            // ("pimpa's"), trailing-letter typos. Coincidental different-words
            // diverge EARLY ("lyrical"/"logical" share only "l"; "bananas"/
            // "bangas" diverge at char 3). So: when we spend the 2nd edit,
            // require it to land in the tail — the shared prefix must reach
            // within ~3 chars of the end. This keeps "pimpers"→"pimpa's"
            // (prefix "pimp", 4 of 7) while rejecting "lyrical"→"logical"
            // (prefix 1) and "bananas"→"bangas" (prefix 3). Distance-1 matches
            // (incl. front/transposition typos like "blakc"→"black") are
            // untouched — only the riskier 2-edit case is constrained.
            if tightenDist2 && distance == 2 {
                let prefix = sharedPrefixLength(search, db)
                if prefix < Int(maxLen) - 3 { return 0.0 }
            }
            return similarity
        }
    }

    return 0.0
}

/// Number of leading characters two strings share. Used by the suffix-variant
/// gate above to tell "edits at the end" (intended slang/typo variant) from
/// "edits at the front" (coincidental different word).
private func sharedPrefixLength(_ a: String, _ b: String) -> Int {
    let ac = Array(a), bc = Array(b)
    var n = 0
    while n < ac.count && n < bc.count && ac[n] == bc[n] { n += 1 }
    return n
}

// MARK: - Damerau-Levenshtein Distance (OSA variant)

/// Damerau-Levenshtein edit distance, Optimal String Alignment variant.
/// Same O(mn) cost as classic Levenshtein but counts adjacent-character
/// transposition ("blakc" ↔ "black") as 1 edit instead of 2.
///
/// Transposition is one of the four most common typo classes (alongside
/// insert / delete / substitute) and probably the most common for the
/// touch-typing user. Under classic Levenshtein, a transposition typo in
/// a 5-character word produces similarity = 1 - 2/5 = 0.6 — *just* under
/// the 0.65 threshold in `scoreTokenMatch`, silently killing typo-
/// tolerance for queries like "blakc thought" / "mso def" / "talb kweli".
/// With OSA, the same transposition produces similarity = 1 - 1/5 = 0.8,
/// clearing the threshold easily.
///
/// "OSA" rather than "true Damerau-Levenshtein": OSA disallows further
/// editing of an already-transposed substring. The distinction matters
/// only for adversarial inputs with overlapping transpositions; for typo
/// tolerance the result is identical and OSA is the variant used by every
/// mainstream spell-checker. OSA needs only the standard three row
/// buffers (two for the main DP, one extra for the transposition lookup
/// two rows back) — no quadratic-memory alphabet table required.
func damerauLevenshteinDistance(_ a: String, _ b: String) -> Int {
    let aChars = Array(a)
    let bChars = Array(b)
    let m = aChars.count
    let n = bChars.count
    if m == 0 { return n }
    if n == 0 { return m }

    // Three row buffers — transposition needs dp[i-2][j-2], two rows back.
    // Rotate them at the end of each row so the oldest gets recycled as
    // the next iteration's write buffer (always fully overwritten in the
    // inner loop, so no stale-value risk).
    var prevPrev = Array(repeating: 0, count: n + 1)
    var prev = Array(0...n)
    var curr = Array(repeating: 0, count: n + 1)

    for i in 1...m {
        curr[0] = i
        for j in 1...n {
            let cost = aChars[i - 1] == bChars[j - 1] ? 0 : 1
            var d = min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
            // Adjacent-character transposition: a[i-2..i-1] swapped with
            // b[j-2..j-1]. Requires at least 2 characters processed on
            // each side, hence the i>=2 / j>=2 guard.
            if i >= 2 && j >= 2
                && aChars[i - 1] == bChars[j - 2]
                && aChars[i - 2] == bChars[j - 1] {
                d = min(d, prevPrev[j - 2] + 1)
            }
            curr[j] = d
        }
        let tmp = prevPrev
        prevPrev = prev
        prev = curr
        curr = tmp
    }

    return prev[n]
}
