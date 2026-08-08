// Apple Music shuffle setting (used in Preferences and queue/playback APIs)
export type ShuffleMode = "on" | "off" | "current";

// SQL row types (matching SQLite column types)

export interface SongRow {
  id: string;
  title: string;
  artist: string;
  album: string;
  albumId: string;
  trackNumber: number | null;
  discNumber: number | null;
  duration: number | null;
  rating: number;
  isLoved: number; // 0 or 1
  playCount: number;
  lastPlayedDate: string | null;
  dateAdded: string | null;
  // 0 for extended songs (playlist tracks never added to the library); 1 for
  // library songs. Optional: not every SongRow producer selects it (schema v19+).
  inLibrary?: number;
}

export interface AlbumRow {
  id: string;
  title: string;
  artist: string;
  artistId: string;
  trackCount: number;
  // Metadata-reported track total (ITLibAlbum.trackCount). 0 when missing.
  // When trackCount < reportedTrackCount the user has a partial copy.
  reportedTrackCount: number;
  isLoved: number; // 0 or 1
  totalPlayCount: number;
  lastPlayedDate: string | null;
  dateAdded: string | null;
}

export interface PlaylistRow {
  id: string;
  title: string;
  // Derived from the trackIds blob at query time (json_array_length) — rows
  // never carry the id list itself; queue/tracklist actions resolve it
  // by reference (playlistId) when they actually need it.
  trackCount: number;
  // First track's albumId — the representative id row artwork resolves
  // against. Null when the playlist is empty or the first track isn't in the
  // songs table (e.g. a cloud-only playlist item).
  artworkAlbumId: string | null;
  parentId: string | null;
  kind: string;
}

export interface ArtistRow {
  // Canonical/display id when aliased; raw artistId otherwise. Aggregations
  // (albumCount, totalPlayCount) span the whole alias group when aliased.
  artistId: string;
  artist: string;
  albumCount: number;
  totalPlayCount: number;
  aliasGroupId?: string;
  // OTHER member names (excludes the display name), for "Also known as"
  // rendering. Undefined when this row is not aliased.
  aliasNames?: string[];
  // Memberships additions:
  // true when this row originates from phantom_artists (user-created
  // artist with no direct music attribution).
  isPhantom?: boolean;
  // Count of artists where THIS row is the group_id (its members).
  memberCount?: number;
  // Count of groups THIS row is a member of.
  affiliationCount?: number;
}

// Play mode

export { type PlayMode } from "./play-mode";

// Search types

export type UnifiedItem =
  | { type: "song"; data: SongRow }
  | { type: "album"; data: AlbumRow }
  | { type: "playlist"; data: PlaylistRow }
  | { type: "artist"; data: ArtistRow };

export interface BoostBreakdown {
  matchScore: number;
  playBoost?: number;
  recencyBoost?: number;
  favoriteBoost?: number;
  ratingBoost?: number;
  dateAddedBoost?: number;
  playlistBoost?: number;
  singlePenalty?: number;
  querySelection?: number;
}

export type ScoredUnifiedItem = UnifiedItem & { score: number; boosts: BoostBreakdown };

export interface Preferences {
  displayAlbumArtwork: boolean;
  discogsToken?: string;
  geniusToken?: string;
  playAlbumsInOrder: boolean;
  autoShufflePlaylists: boolean;
  useSearchHistory: boolean;
  // Show extended songs (playlist tracks never added to the library,
  // songs.inLibrary = 0) in search results + Recently Added. Off by default;
  // --library/--extended search filters override it per query.
  includeExtendedSongs: boolean;
  debugMode: boolean;
  protectQueue: boolean;
}
