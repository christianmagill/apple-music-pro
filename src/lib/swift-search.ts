import { getPreferenceValues } from "@raycast/api";
import { searchLibrary, searchLibraryArtistsOnly, browseSongIds } from "swift:../../swift";
import { getLibraryDbPath } from "./db";
import type {
  SongRow,
  AlbumRow,
  PlaylistRow,
  ArtistRow,
  ScoredUnifiedItem,
  BoostBreakdown,
  Preferences,
} from "./types";

const dbPath = getLibraryDbPath();

interface SwiftSearchResult {
  type: string;
  id: string;
  title: string;
  artist: string;
  album: string | null;
  albumId: string | null;
  trackNumber: number | null;
  duration: number | null;
  isLoved: boolean;
  rating: number;
  trackCount: number | null;
  artistId: string | null;
  albumCount: number | null;
  kind: string | null;
  // Artist-only alias fields. Null for non-artist results and for
  // unaliased artists. aliasNames excludes the display name.
  aliasGroupId: string | null;
  aliasNames: string[] | null;
  // Artist-only. isPhantom: bare (music-less) phantom row. memberCount /
  // affiliationCount: relationship counts, populated only by the browse-all
  // listing (0 on scored search results).
  isPhantom: boolean;
  memberCount: number;
  affiliationCount: number;
  // Song-only: false for extended tracks (playlist members not in the
  // library). True for library songs and all non-song rows.
  inLibrary: boolean;
  score: number;
  boosts: {
    matchScore: number;
    playBoost: number;
    recencyBoost: number;
    favoriteBoost: number;
    ratingBoost: number;
    dateAddedBoost: number;
    playlistBoost: number;
    singlePenalty: number;
    querySelection: number;
  };
}

interface SwiftSearchPhases {
  fetchUs: number; // 4 SQL/FTS candidate fetches
  selectionsUs: number; // query-selection boost lookup
  nlpUs: number; // provContentTokens
  scoringUs: number; // per-candidate scoring + rescore
  finalizeUs: number; // sort + paginate + build items
  candidates: number; // rows scored
}

interface SwiftSearchResponse {
  results: SwiftSearchResult[];
  totalCount: number;
  queryTimeMs: number;
  // Whether rows exist beyond this window. Drives paginated fetching in the
  // search view (request one page at a time, keep going while true).
  hasMore: boolean;
  phases?: SwiftSearchPhases;
  error?: string;
}

function mapToUnifiedItem(r: SwiftSearchResult): ScoredUnifiedItem | null {
  const score = r.score;
  const boosts: BoostBreakdown = {
    matchScore: r.boosts.matchScore,
    playBoost: r.boosts.playBoost || undefined,
    recencyBoost: r.boosts.recencyBoost || undefined,
    favoriteBoost: r.boosts.favoriteBoost || undefined,
    ratingBoost: r.boosts.ratingBoost || undefined,
    dateAddedBoost: r.boosts.dateAddedBoost || undefined,
    playlistBoost: r.boosts.playlistBoost || undefined,
    singlePenalty: r.boosts.singlePenalty || undefined,
    querySelection: r.boosts.querySelection || undefined,
  };

  switch (r.type) {
    case "song": {
      const data: SongRow = {
        id: r.id,
        title: r.title,
        artist: r.artist,
        album: r.album ?? "",
        albumId: r.albumId ?? "",
        trackNumber: r.trackNumber,
        discNumber: null,
        duration: r.duration,
        rating: r.rating,
        isLoved: r.isLoved ? 1 : 0,
        playCount: 0,
        lastPlayedDate: null,
        dateAdded: null,
        inLibrary: r.inLibrary === false ? 0 : 1,
      };
      return { type: "song", data, score, boosts };
    }
    case "album": {
      const data: AlbumRow = {
        id: r.id,
        title: r.title,
        artist: r.artist,
        artistId: r.artistId ?? "",
        trackCount: r.trackCount ?? 0,
        reportedTrackCount: 0,
        isLoved: r.isLoved ? 1 : 0,
        totalPlayCount: 0,
        lastPlayedDate: null,
        dateAdded: null,
      };
      return { type: "album", data, score, boosts };
    }
    case "playlist": {
      const data: PlaylistRow = {
        id: r.id,
        title: r.title,
        trackCount: r.trackCount ?? 0,
        // For playlists Swift repurposes albumId as the first track's album
        // (representative artwork id).
        artworkAlbumId: r.albumId,
        parentId: null,
        kind: r.kind ?? "regular",
      };
      return { type: "playlist", data, score, boosts };
    }
    case "artist": {
      const data: ArtistRow = {
        artistId: r.artistId ?? r.id,
        artist: r.artist,
        albumCount: r.albumCount ?? 0,
        totalPlayCount: 0,
        aliasGroupId: r.aliasGroupId ?? undefined,
        aliasNames: r.aliasNames ?? undefined,
      };
      return { type: "artist", data, score, boosts };
    }
    default:
      return null;
  }
}

export async function swiftSearch(
  query: string,
  limit: number,
  offset: number,
  seed = 1,
): Promise<{ items: ScoredUnifiedItem[]; totalCount: number; queryTimeMs: number; hasMore: boolean }> {
  const { useSearchHistory, includeExtendedSongs, debugMode } = getPreferenceValues<Preferences>();
  // `seed` only matters for `--sort:random`/`shuffle`, where the browse ORDER BY
  // scrambles rows by (rowid * seed) % prime. It must be a LARGE integer or the
  // products never wrap the modulus and the "shuffle" collapses to rowid order —
  // UnifiedSearchView generates one near 2^31 at mount. Default 1 = identity (no
  // shuffle requested), which is fine since non-shuffle sorts ignore it entirely.
  const json = await searchLibrary(dbPath, query, limit, offset, useSearchHistory, seed, includeExtendedSongs);
  const response: SwiftSearchResponse = JSON.parse(json);

  if (response.error) {
    throw new Error(response.error);
  }

  // Per-phase search timing. Gated behind debugMode so production pays nothing
  // (Swift always computes it — a few timestamp reads — but we only log here).
  if (debugMode && response.phases) {
    const p = response.phases;
    const us = (n: number) => `${(n / 1000).toFixed(2)}ms`;
    console.log(
      `[Search] "${query}" total=${response.queryTimeMs}ms cands=${p.candidates} — ` +
        `fetch=${us(p.fetchUs)} selections=${us(p.selectionsUs)} nlp=${us(p.nlpUs)} ` +
        `scoring=${us(p.scoringUs)} finalize=${us(p.finalizeUs)}`,
    );
  }

  const items = response.results.map(mapToUnifiedItem).filter((x): x is ScoredUnifiedItem => x !== null);

  return {
    items,
    totalCount: response.totalCount,
    queryTimeMs: response.queryTimeMs,
    hasMore: response.hasMore,
  };
}

/** Every matching song's persistent ID for a filters-only browse, in the same
 * order the browse displays them (filters + sort + shuffle seed), UNBOUNDED —
 * for "Export Song Results to Playlist" when the result set is larger than the
 * loaded window. A text search fits one chunk, so its caller exports the rows it
 * already holds and never calls this. Returns [] for a song-less browse. */
export async function fetchBrowseSongIds(query: string, seed: number): Promise<string[]> {
  try {
    // Same extended-gate input as swiftSearch, so the exported ids match the
    // rows the browse displayed.
    const { includeExtendedSongs } = getPreferenceValues<Preferences>();
    return JSON.parse(await browseSongIds(dbPath, query, seed, includeExtendedSongs)) as string[];
  } catch {
    return [];
  }
}

function mapArtistResult(r: SwiftSearchResult): ArtistRow {
  return {
    artistId: r.artistId ?? r.id,
    artist: r.artist,
    albumCount: r.albumCount ?? 0,
    totalPlayCount: 0,
    aliasGroupId: r.aliasGroupId ?? undefined,
    aliasNames: r.aliasNames ?? undefined,
    isPhantom: r.isPhantom,
    memberCount: r.memberCount,
    affiliationCount: r.affiliationCount,
  };
}

// Artist-only variant for relationship-management pickers and the Browse
// Artists / Manage Relationships search boxes. Calls a dedicated Swift bridge
// that scores only artist candidates (skipping the song/album/playlist passes)
// so phantom-artist matches with lower base scores can't get pushed past the
// result limit by an avalanche of song matches. Selection-boost disabled — a
// roster picker shouldn't be biased by Search Music click history.
export async function swiftSearchArtists(query: string, limit: number): Promise<ArtistRow[]> {
  if (!query.trim()) return [];
  const json = await searchLibraryArtistsOnly(dbPath, query, limit, false);
  const response: SwiftSearchResponse = JSON.parse(json);
  if (response.error) throw new Error(response.error);
  return response.results.filter((r) => r.type === "artist").map(mapArtistResult);
}

// Full artist listing, alphabetical, from the SAME Swift path as search so the
// browse list and the search box share one alias collapse (formatting drift
// like "Malik B." / "Malik B" is dropped identically). An empty query is the
// "list everything" signal (see runSearch in SearchEngine.swift); limit is
// ignored for the listing — callers load the full set and paginate client-side.
export async function swiftListArtists(): Promise<ArtistRow[]> {
  const json = await searchLibraryArtistsOnly(dbPath, "", 0, false);
  const response: SwiftSearchResponse = JSON.parse(json);
  if (response.error) throw new Error(response.error);
  return response.results.filter((r) => r.type === "artist").map(mapArtistResult);
}
