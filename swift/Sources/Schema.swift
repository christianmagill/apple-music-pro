import Foundation
import SQLite3

// Schema version written into the metadata table on every sync. Bump whenever
// `createSchema` (or anything the TS reader queries) changes shape — the TS
// side reads this back and forces a rebuild on mismatch. Must be kept in sync
// with EXPECTED_SCHEMA_VERSION in src/sync/check.ts.
//
// 13: added the derived canonical_artists read-model. The Swift search path
//     lazy-builds it, but the TS Browse Artists path (read-only executeSQL)
//     can't, so we bump to force a rebuild that populates it everywhere. The
//     bump triggers the normal migrate-forward chain, so curated relationships
//     are preserved.
// 14: collapsed artist_alias_groups + artist_aliases into the self-referential
//     artist_links table. The TS Browse path + the canonical_artists rebuild
//     now read artist_links, so the bump forces a rebuild that runs
//     migrateArtistLinks (translating old alias data into artist_links,
//     preserving curated aliases) and repopulates canonical_artists.
// 15: dropped the catalog `artists` table — it was write-only dead weight (no
//     query ever read it; artist identity is derived from albums + the curated
//     overlay). Bump forces a rebuild that produces a DB without it.
// 16: dropped the lemma columns (titleLemma/artistLemma/albumLemma) and the
//     NLTagger lemmatization subsystem that filled them. The provenance scorer
//     matches via prefix/fuzzy/phonetic, not lemmas, so they went read-only when
//     the old engine was deleted. Bump forces a rebuild that omits them (and
//     skips the per-track NLTagger pass at sync time).
// 17: dropped the phonetic subsystem — the titlePhonetic/artistPhonetic/
//     albumPhonetic columns, the 3 phonetic FTS5 tables, and the Double Metaphone
//     encoder. Fuzzy retrieval is now a single character-bigram-density tier,
//     which recovers the vowel-sub / transposition typos phonetic was backstopping
//     without the columns/tables/encoding. Bump forces a rebuild that omits them
//     (and skips the per-track Double Metaphone pass at sync time).
// 18: added releaseDate (ISO8601 TEXT) to songs + albums, backing the search
//     `--released:` / `--year:` filter. Sourced from ITLibMediaItem.releaseDate,
//     falling back to a Jan-1 synthesis from .year when releaseDate is absent
//     (year-granularity coverage). Albums take the earliest track releaseDate.
//     Bump forces a rebuild that populates the new column.
// 19: added inLibrary (INTEGER 0/1) to songs and started ingesting "extended"
//     tracks — playlist members never added to the library (addedDate == nil in
//     ITLibrary, previously dropped by the ghost filter). Extended rows carry
//     inLibrary = 0, take modifiedDate as their dateAdded (it empirically marks
//     when the track first entered the user's cloud library), and are excluded
//     from album/artist aggregation. Bump forces a rebuild that ingests them.
// 20: added creditNames (songs) + memberNames (albums) — U+001F-joined alias
//     names materialized from the credit string via canonical_artists (see
//     CreditNames.swift), indexed by FTS so alias-name queries fetch and score
//     albums/songs exactly like canonical-name queries. Additive: the raw
//     artist credit string is untouched. Bump forces a rebuild that populates
//     the columns.
let SCHEMA_VERSION = 21

// MARK: - Create Schema
//
// Creates the core tables every rebuild needs from scratch (songs / albums /
// playlists / metadata) plus the FTS5 virtual tables.
// Run against a freshly-opened (empty) database — bulkInsert populates the
// rows, then the FTS5 rebuild commands inside bulkInsert finalize the indexes.
//
// User-curated tables (artist_links, phantom_artists,
// artist_memberships, artist_merge_suppressions, manual_album_links,
// manual_album_attributions, selections, query_selections) are NOT created
// here. Each migration function (migrateArtistLinks, migrateMemberships, etc.
// in DatabaseOperations.swift) owns the DDL for its own tables and creates
// them on first use. Same pattern across all user-curated data — the single-
// owner rule prevents duplicate-creation errors on legacy DBs.

func createSchema(_ db: OpaquePointer) throws {
    // artworkUrl removed in v12 — the path is fully derivable from albumId
    // (`<artworkDir>/<albumId>.{jpg|png}`), so storing it was pure redundancy.
    // TS resolves artwork via getAlbumArtworkUrl(albumId) in src/lib/artwork.ts.
    try exec(db, """
        CREATE TABLE songs (
            id TEXT PRIMARY KEY, title TEXT, artist TEXT, album TEXT,
            albumId TEXT, trackNumber INTEGER, discNumber INTEGER,
            duration REAL, rating INTEGER DEFAULT 0,
            isLoved INTEGER DEFAULT 0,
            playCount INTEGER DEFAULT 0,
            lastPlayedDate TEXT, dateAdded TEXT, modifiedDate TEXT,
            releaseDate TEXT,
            inLibrary INTEGER DEFAULT 1,
            creditNames TEXT DEFAULT ''
        );
    """)
    try exec(db, """
        CREATE TABLE albums (
            id TEXT PRIMARY KEY, title TEXT, artist TEXT, artistId TEXT,
            trackCount INTEGER DEFAULT 0,
            reportedTrackCount INTEGER DEFAULT 0,
            isLoved INTEGER DEFAULT 0,
            totalPlayCount INTEGER DEFAULT 0, lastPlayedDate TEXT, dateAdded TEXT,
            releaseDate TEXT,
            memberNames TEXT DEFAULT ''
        );
    """)
    try exec(db, """
        CREATE TABLE playlists (
            id TEXT PRIMARY KEY, title TEXT, trackIds TEXT,
            parentId TEXT, kind TEXT DEFAULT 'regular'
        );
    """)
    try exec(db, """
        CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);
    """)

    // FTS5 tables
    try exec(db, """
        CREATE VIRTUAL TABLE songs_fts USING fts5(
            title, artist, album, creditNames, content='songs', content_rowid='rowid'
        );
    """)
    try exec(db, """
        CREATE VIRTUAL TABLE albums_fts USING fts5(
            title, artist, memberNames, content='albums', content_rowid='rowid'
        );
    """)
    try exec(db, """
        CREATE VIRTUAL TABLE playlists_fts USING fts5(
            title, content='playlists', content_rowid='rowid'
        );
    """)
}
