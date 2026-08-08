import XCTest
@testable import AppleMusicLibrary

/// Tests for `meaningfullyDifferentAliases` — the filter that drops
/// formatting-only alias variations ("Malik B."/"Malik B") and
/// credit-string permutations ("Blu & Exile"/"Blu, Exile, Blu & Exile")
/// from the artist row's "Also known as" list, keeping only real stage-
/// name variants worth surfacing in the UI.
final class AliasFilteringTests: XCTestCase {
    private func filter(display: String, aliases: [String]) -> [String] {
        return meaningfullyDifferentAliases(displayName: display, aliasNames: aliases)
    }

    // MARK: - Equal-sets cases (should hide)

    func testIdenticalNamesHidden() {
        XCTAssertEqual(filter(display: "Mos Def", aliases: ["Mos Def"]), [])
    }

    func testPeriodVariantHidden() {
        XCTAssertEqual(filter(display: "Malik B.", aliases: ["Malik B"]), [])
    }

    func testCaseDifferenceHidden() {
        XCTAssertEqual(filter(display: "Mos Def", aliases: ["MOS DEF"]), [])
    }

    func testPunctuationPermutationHidden() {
        // Same words, just shuffled with extra commas / ampersands.
        XCTAssertEqual(
            filter(
                display: "Blu & Exile",
                aliases: ["Blu, Exile, Blu & Exile", "Blu, Exile & Blu & Exile"]
            ),
            []
        )
    }

    // MARK: - Subset cases (should hide)

    func testAliasSubsetOfDisplayHidden() {
        XCTAssertEqual(
            filter(display: "Diverse, Mos Def & Prefuse 73", aliases: ["Mos Def"]),
            []
        )
    }

    func testDisplaySubsetOfAliasHidden() {
        // Display is a strict subset of the alias.
        XCTAssertEqual(
            filter(display: "Blu & Exile", aliases: ["Blu, Exile, & Blu, Exile, Blu"]),
            []
        )
    }

    // MARK: - Disjoint / meaningful cases (should keep)

    func testDisjointAliasKept() {
        XCTAssertEqual(filter(display: "Yasiin Bey", aliases: ["Mos Def"]), ["Mos Def"])
    }

    func testCollabCreditAliasKept() {
        XCTAssertEqual(
            filter(display: "Black Star", aliases: ["Talib Kweli & Mos Def"]),
            ["Talib Kweli & Mos Def"]
        )
    }

    func testPartialOverlapKept() {
        // Token sets share some elements but neither subsumes the other —
        // this is treated as a real difference, not formatting noise.
        // Synthetic case (would be unusual in real artist data; included
        // to pin the "neither subset" branch of the algorithm).
        XCTAssertEqual(
            filter(display: "Foo Bar", aliases: ["Foo Baz"]),
            ["Foo Baz"]
        )
    }

    // MARK: - Diacritics

    func testDiacriticsTreatedAsEqual() {
        XCTAssertEqual(filter(display: "Beyoncé", aliases: ["Beyonce"]), [])
    }

    // MARK: - Dedup among aliases

    func testDuplicateMeaningfulAliasesDedupedToFirst() {
        // Two aliases normalize to the same token set; only the first survives.
        XCTAssertEqual(
            filter(display: "Yasiin Bey", aliases: ["Mos Def", "MOS DEF", "Mos Def."]),
            ["Mos Def"]
        )
    }

    func testMultipleMeaningfulAliasesAllKept() {
        XCTAssertEqual(
            filter(display: "Some Group", aliases: ["Member One", "Member Two", "Member Three"]),
            ["Member One", "Member Two", "Member Three"]
        )
    }

    // MARK: - Empty / edge cases

    func testEmptyAliasesProducesEmpty() {
        XCTAssertEqual(filter(display: "Mos Def", aliases: []), [])
    }

    func testAliasMatchingDisplayHidden() {
        XCTAssertEqual(filter(display: "Mos Def", aliases: ["Mos Def"]), [])
    }

    func testEmptyAliasStringSkipped() {
        XCTAssertEqual(filter(display: "Mos Def", aliases: ["", "   "]), [])
    }
}
