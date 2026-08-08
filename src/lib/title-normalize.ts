// Strip parenthetical variant suffixes from track / album titles, so
// "Dark Side of the Moon (2011 Remaster)" and "Dark Side of the Moon"
// can be grouped as the same logical work for duplicate / multi-version
// detection.
//
// The regex is a TypeScript port of the Swift `metadataPattern` in
// swift/Sources/SearchScoring.swift. Kept in sync so duplicate detection
// uses the same notion of "same album" as the search engine's relevance
// scoring — otherwise users would see different sets of duplicates here vs.
// what the search engine considers near-matches.
const VARIANT_SUFFIX = new RegExp(
  String.raw`\s*[(\[][^)\]]*\b(?:Remastered|Remaster|Live|Deluxe|Bonus\s*Track|Radio\s*Edit|Expanded|Anniversary|Special\s*Edition|Single\s*Version|Acoustic|Demo|Remix|Extended|Original\s*Mix|Mono(?:\s*Mix|\s*Version)?|Stereo(?:\s*Mix|\s*Version)?|Explicit|Clean|Reissue|Original\s*Soundtrack|Album\s*Version|Studio\s*Version|prod|produced\s+by)\b[^)\]]*[)\]]`,
  "gi",
);

export function stripVariantSuffix(title: string): string {
  return title.replace(VARIANT_SUFFIX, "").trim();
}

// Tighter normalization for *track-level* matching during consolidation.
// Only strips suffixes that mean "same recording, different release" —
// remasters / mono / stereo / anniversary editions / bonus-track flags /
// deluxe markers / "original mix" labels (electronic music) / Explicit /
// Clean (content-rating flags don't change the recording).
//
// Preserves "different recording" markers — Live, Acoustic, Demo, Remix,
// Extended, Instrumental, Karaoke, Cover, Radio Edit, Single Version,
// generic Edit. Those describe a different performance or mix and
// shouldn't be conflated with the original — the user explicitly does
// NOT want a 5★ rating on "Track" propagating to "Track (Instrumental)"
// or "Track (Remix)".
//
// Used by the Multi-Version Album consolidation flow, which matches
// tracks across album variants. Album-level grouping still uses the
// broader `stripVariantSuffix` above.
const MASTERING_SUFFIX = new RegExp(
  String.raw`\s*[(\[][^)\]]*\b(?:Remastered|Remaster(?:ed)?|Anniversary|Special\s*Edition|Bonus\s*Track|Deluxe(?:\s*Edition)?|Expanded|Original\s*Mix|Mono(?:\s*Mix|\s*Version)?|Stereo(?:\s*Mix|\s*Version)?|Explicit|Clean|Reissue|Album\s*Version|Studio\s*Version|prod|produced\s+by)\b[^)\]]*[)\]]`,
  "gi",
);

export function stripMasteringSuffix(title: string): string {
  return title.replace(MASTERING_SUFFIX, "").trim();
}

// Featured-artist credits — TS port of Swift's `featuredArtistPattern`
// (swift/Sources/SearchScoring.swift). Used by duplicate detection so
// "Track" and "Track (feat. X)" with the same album group together.
//
// Conservative on purpose: only the parenthetical/bracketed form. The
// post-hyphen form ("Title - feat. Artist") is risky for grouping
// because it's harder to anchor — leaving that to search-side scoring
// where false positives are cheap.
const FEATURED_ARTIST = new RegExp(String.raw`\s*[(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^)\]]+[)\]]`, "gi");

export function stripFeaturedArtists(title: string): string {
  return title.replace(FEATURED_ARTIST, "").trim();
}

// Normalize punctuation for duplicate-detection bucketing. Apple Music
// metadata frequently disagrees with itself across imports — e.g.
// "Kanye West Presents: Good Music - Cruel Summer" vs
// "Kanye West Presents Good Music Cruel Summer" are the same album,
// with the second copy having lost the colon + spaced-hyphen.
//
// Strategy: delete apostrophes (so "Don't" / "Dont" match), replace
// every other non-alphanumeric with a space, collapse whitespace.
// Unicode-fold first so curly quotes / em-dashes / en-dashes normalize
// to their ASCII equivalents and get caught by the same pass.
//
// Only used for KEY computation (duplicate / multi-version-album
// grouping). The display title is untouched.
const PUNCT_TO_DELETE = /['’]/g;
const PUNCT_TO_SPACE = /[^a-z0-9\s]/gi;
const WHITESPACE_RUN = /\s+/g;

export function normalizeForKey(s: string): string {
  return foldUnicode(s).replace(PUNCT_TO_DELETE, "").replace(PUNCT_TO_SPACE, " ").replace(WHITESPACE_RUN, " ").trim();
}

// Unicode-fold characters that vary between data sources but are semantically
// equivalent. Used when cross-matching titles/artists between external sources
// (Genius, iTunes Search API, Apple Music catalog) and the local library DB —
// e.g. Genius returns "What's" with a curly apostrophe (U+2019) while iTunes-
// Library exports use a straight one (U+0027), so an `=` comparison misses
// what's clearly the same track. NFC normalization also folds combining-mark
// vs precomposed forms ("é" as one code point vs e + ´).
//
// Library-internal searches don't need this — Swift's fuzzy matcher tolerates
// these differences inherently. It only matters across sources.
export function foldUnicode(s: string): string {
  return s
    .normalize("NFC")
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[–—―]/g, "-")
    .replace(/…/g, "...");
}
