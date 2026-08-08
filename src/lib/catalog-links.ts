// Resolves a (title, artist[, album]) tuple to a canonical Apple Music URL +
// Spotify URL pair. Two-step lookup:
//
// 1. iTunes Search API (free, no auth) gives us a real Apple Music catalog
//    URL — `trackViewUrl` for songs, `collectionViewUrl` for albums.
// 2. Odesli / song.link (free, no auth) takes that AM URL and gives back
//    the matching Spotify URL (and a universal song.link wrapper).
//
// No caching — fresh links on every lookup. Caching previously lived here
// (memory + LocalStorage with TTL) but stale misses lingering when Odesli's
// index was patchy proved more annoying than the network cost of refetching.
//
// Callers invoke `resolveLinks` lazily — typically inside an `onAction`
// handler — so we only do the network round-trip when the user actually
// invokes a share-related action. Eager-on-focus would refetch every time
// the user arrow-keys over a list item.
//
// Both lookups validate that returned URLs *look* like catalog URLs (path
// contains /album/, /song/, or /track/). If a step returns a search-shape
// fallback, we treat it as a miss.

export interface CatalogLinks {
  appleMusicUrl: string;
  spotifyUrl: string;
}

export function isCatalogUrl(url: string): boolean {
  return /\/(album|song|track)\//.test(url);
}

interface ITunesSearchResult {
  trackName?: string;
  collectionName?: string;
  trackViewUrl?: string;
  collectionViewUrl?: string;
}

interface ITunesSearchResponse {
  results: ITunesSearchResult[];
}

// Parenthetical containing a "different recording" marker — penalize
// candidates whose title carries one of these when the query doesn't, since
// they almost always represent a non-canonical version (DJ mix slice,
// remix, live cut, etc.) that's also unlikely to round-trip through Odesli
// to Spotify. The list mirrors title-normalize.ts's variant suffixes plus
// "mixed" and "dj mix" which Apple/iTunes specifically use for compilation
// slices.
const VARIANT_TITLE_RE =
  /[[(][^)\]]*\b(?:mixed|live|remix|acoustic|demo|edit|version|remaster(?:ed)?|deluxe|bonus|explicit|clean|karaoke|instrumental|extended|radio|original\s*mix|dj\s*mix|alternate|reissue)\b[^)\]]*[\])]/i;

// Album-name patterns that signal a DJ-curated compilation, where the track
// is a slice of a continuous mix rather than a canonical release. These
// almost never have Spotify equivalents (the slicing is Apple-specific).
const COMPILATION_ALBUM_RE = /\b(?:dj\s*mix|compilation|throwback|various\s*artists)\b/i;

// Score iTunes Search candidates against the user's query so we don't pick
// a `[Mixed]` DJ-compilation slice over the canonical album track. Higher
// score = better. Used to pick the best of `limit=10` results.
function scoreITunesCandidate(
  candidate: ITunesSearchResult,
  queryTitle: string,
  queryArtist: string,
  type: "song" | "album",
): number {
  const candTitleRaw = (type === "song" ? candidate.trackName : candidate.collectionName) ?? "";
  const candTitle = candTitleRaw.toLowerCase();
  const query = queryTitle.toLowerCase();
  const albumName = candidate.collectionName ?? "";

  let score = 0;

  // Exact title match is the strongest signal.
  if (candTitle === query) score += 100;
  else if (candTitle.includes(query)) score += 50;

  // Length closeness — a longer candidate title usually has variant decoration
  // the user didn't ask for (e.g. "Track Name [Mixed]" vs "Track Name").
  // 0.5 weight is gentle enough to not dominate the suffix penalty.
  score -= Math.abs(candTitle.length - query.length) * 0.5;

  // Strong penalty when the candidate title carries a variant marker.
  if (VARIANT_TITLE_RE.test(candTitleRaw)) score -= 25;

  // Stronger penalty when the album itself is a DJ-mix compilation — these
  // are the entries Odesli can't bridge to Spotify (Apple-only slicing).
  if (COMPILATION_ALBUM_RE.test(albumName)) score -= 30;

  // Tiny bonus when artist name appears in collection name (lead-artist
  // album rather than a guest spot or compilation).
  if (queryArtist && albumName.toLowerCase().includes(queryArtist.toLowerCase())) score += 5;

  return score;
}

async function fetchITunesUrl(
  title: string,
  artist: string,
  type: "song" | "album",
  albumTitle: string | undefined,
): Promise<string> {
  // Including the album title in the search disambiguates same-song-on-many-
  // albums cases (e.g. standard + deluxe + remaster). Albums look themselves
  // up by their own title.
  const term = albumTitle && type === "song" ? `${artist} ${title} ${albumTitle}` : `${artist} ${title}`;
  const entity = type === "song" ? "song" : "album";
  try {
    const res = await fetch(
      // limit=10 then score client-side. iTunes's default order frequently
      // surfaces compilation/DJ-mix slices ahead of the canonical track,
      // and those don't round-trip through Odesli to Spotify.
      `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=${entity}&limit=10&country=us`,
    );
    if (!res.ok) return "";
    const data = (await res.json()) as ITunesSearchResponse;
    if (!data.results.length) return "";

    const ranked = [...data.results].sort(
      (a, b) => scoreITunesCandidate(b, title, artist, type) - scoreITunesCandidate(a, title, artist, type),
    );
    for (const r of ranked) {
      const url = type === "song" ? (r.trackViewUrl ?? "") : (r.collectionViewUrl ?? "");
      if (isCatalogUrl(url)) return url;
    }
    return "";
  } catch {
    return "";
  }
}

interface OdesliResponse {
  linksByPlatform?: {
    appleMusic?: { url: string };
    spotify?: { url: string };
  };
}

async function fetchOdesliLinks(seedUrl: string): Promise<CatalogLinks> {
  try {
    const res = await fetch(`https://api.song.link/v1-alpha.1/links?url=${encodeURIComponent(seedUrl)}`);
    if (!res.ok) return { appleMusicUrl: "", spotifyUrl: "" };
    const data = (await res.json()) as OdesliResponse;
    const am = data.linksByPlatform?.appleMusic?.url ?? "";
    const sp = data.linksByPlatform?.spotify?.url ?? "";
    return {
      appleMusicUrl: isCatalogUrl(am) ? am : "",
      spotifyUrl: isCatalogUrl(sp) ? sp : "",
    };
  } catch {
    return { appleMusicUrl: "", spotifyUrl: "" };
  }
}

/** Resolve a (title, artist, type[, album]) tuple to canonical Apple Music
 * + Spotify URLs via iTunes Search → Odesli. Returns empty strings for
 * either URL when resolution misses; callers should fall back to search-
 * shape URLs in that case.
 *
 * Pass `callerAppleMusicUrl` to skip the iTunes Search step when the caller
 * already has a canonical AM URL in hand (e.g. catalog hits from
 * search-apple-music). Odesli still runs to fetch the Spotify URL. */
export async function resolveLinks(
  title: string,
  artist: string,
  type: "song" | "album",
  albumTitle: string | undefined,
  callerAppleMusicUrl?: string,
): Promise<CatalogLinks> {
  const seedUrl =
    callerAppleMusicUrl && isCatalogUrl(callerAppleMusicUrl)
      ? callerAppleMusicUrl
      : await fetchITunesUrl(title, artist, type, albumTitle);
  if (!seedUrl) return { appleMusicUrl: "", spotifyUrl: "" };
  const odesli = await fetchOdesliLinks(seedUrl);
  return {
    // Odesli's response sometimes regionalizes the AM URL ("/us/" → "/gb/"
    // etc.); when it returns a real catalog URL, prefer it. Otherwise fall
    // back to the iTunes seed (already validated as catalog-shaped).
    appleMusicUrl: odesli.appleMusicUrl || seedUrl,
    spotifyUrl: odesli.spotifyUrl,
  };
}
