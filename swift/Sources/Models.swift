import Foundation

struct SongData: Encodable {
    let id: String
    let title: String
    let artist: String
    let album: String
    // `var`: assigned a placeholder (the ITLibrary album pid) during the
    // walk loop and remapped to the synthesized album id (v21 identity:
    // normalized title + resolved artist) in the post-loop pass.
    var albumId: String
    let trackNumber: Int?
    let discNumber: Int?
    let duration: Double?
    let rating: Int
    let isLoved: Bool
    let playCount: Int
    let lastPlayedDate: String?
    let dateAdded: String?
    // ITLibMediaItem.modifiedDate — the timestamp iTunes/Music last touched
    // this media item. For extended tracks it also serves as the dateAdded
    // source (see SongData.inLibrary below); for library tracks it's cached
    // per-row but not consumed by any rebuild path. (Phase 2A/2B used this as
    // an incremental rebuild fingerprint but was reverted.)
    let modifiedDate: String?
    // ITLibMediaItem.releaseDate as ISO8601, or a Jan-1 synthesis from .year
    // when releaseDate is absent (year-only granularity). nil when neither is
    // known. Backs the search `--released:` / `--year:` filter.
    let releaseDate: String?
    // False for "extended" tracks: playlist members never added to the library
    // (ITLibMediaItem.addedDate == nil — NOT isCloud, which just means streamed
    // vs. downloaded). Extended rows are searchable/playable songs but are
    // excluded from album/artist aggregation and take modifiedDate as their
    // dateAdded (it empirically records when the track first entered the
    // user's cloud library via a playlist add).
    let inLibrary: Bool
}

struct AlbumData: Encodable {
    let id: String
    let title: String
    let artist: String
    let artistId: String
    // Tracks we actually have for this album (count of media items aggregated
    // during sync). Not the metadata-reported total — see reportedTrackCount.
    let trackCount: Int
    // Album-level metadata: how many tracks this album is supposed to have
    // per ITLibAlbum.trackCount. 0 when missing (typically user-imported MP3s
    // without ID3 trkn frames). When this exceeds trackCount, the user has
    // a partial / incomplete copy of the album.
    let reportedTrackCount: Int
    let isLoved: Bool
    let totalPlayCount: Int
    let lastPlayedDate: String?
    let dateAdded: String?
    // Earliest track releaseDate seen for the album (ISO8601 TEXT), or nil when
    // no track carried one. Backs `--released:` on the album lane.
    let releaseDate: String?
}

struct PlaylistData: Encodable {
    let id: String
    let title: String
    let trackIds: [String]
    let parentId: String?
    let kind: String
}

// Intermediate aggregation shape used during readLibrary() to roll up
// per-item playcount/dates into per-album totals. Not Encodable — gets
// projected into AlbumData once the walk finishes.
struct AlbumAggregateData {
    var title: String
    // `artist` and `artistId` are placeholders during the song loop and get
    // resolved in a post-loop pass — they depend on the full set of tracks
    // seen for the album (explicit albumArtist tag vs. all-same-track-artist
    // vs. mixed → Various Artists), which isn't known until the loop ends.
    var artist: String
    var artistId: String
    var totalCount: Int
    // ITLibAlbum.trackCount is the per-disc track count (i.e. the "Track X of Y"
    // tag's Y, which is per-disc for multi-disc albums). Track the max
    // trackCount seen per discNumber so the final reportedTrackCount sums
    // across discs and reflects the album total, not just disc 1's count.
    var reportedTrackCountByDisc: [Int: Int]
    var isLoved: Bool
    var totalPlayCount: Int
    var lastPlayedDate: Date?
    var dateAdded: Date?
    // Earliest track releaseDate seen for the album, kept as an ISO8601 string
    // (lexical order == chronological order for ISO8601, and a year-only
    // fallback is synthesized as a string, so there's no Date to round-trip).
    // Projected into AlbumData.releaseDate once the walk finishes.
    var releaseDate: String?
    // Inputs to the post-loop album-artist resolution. `explicitAlbumArtist`
    // is the first non-empty ITLibAlbum.albumArtist seen for this album.
    // `trackArtistsStripped` maps stripped-lowercased per-track artist name
    // → its stripped original-casing form (first-seen wins); used to detect
    // "all tracks by one artist" after collapsing feat. credits.
    var explicitAlbumArtist: String?
    var trackArtistsStripped: [String: String]
}
