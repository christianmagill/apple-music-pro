// Genius search client for the Find Song by Lyrics command — the ONLY
// consumer of the `geniusToken` preference. (Genius as a lyrics SOURCE
// was removed — fetching lyric content is against their ToS; lyrics come
// from LRCLIB. The /search?q= identification endpoint is normal API
// usage.) It searches across title, artist, AND indexed lyric content,
// with built-in typo tolerance (Genius's matcher reports `nb_typos` per
// hit); we only ever surface the song match, never lyric text.

const API_BASE = "https://api.genius.com";

export interface GeniusSearchHit {
  id: number;
  title: string;
  artist: string;
  fullTitle: string;
  url: string;
  artworkUrl: string;
  // Matcher metadata — useful for confidence sorting / display.
  // matchedWords = total tokens that matched (exact + typo-corrected)
  // exactWords   = literal token matches
  // typos        = number of tokens the matcher had to typo-correct
  matchedWords: number;
  exactWords: number;
  typos: number;
}

export class GeniusSearchError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = "GeniusSearchError";
  }
}

interface RawSearchResponse {
  meta?: { status?: number };
  response?: { hits?: RawHit[] };
}

interface RawHit {
  index?: string;
  type?: string;
  matched_words?: number;
  nb_exact_words?: number;
  nb_typos?: number;
  result?: {
    id?: number;
    title?: string;
    full_title?: string;
    primary_artist_names?: string;
    artist_names?: string;
    url?: string;
    song_art_image_thumbnail_url?: string;
    header_image_thumbnail_url?: string;
  };
}

export async function searchSongsByLyric(query: string, token: string): Promise<GeniusSearchHit[]> {
  const params = new URLSearchParams({ q: query });
  const response = await fetch(`${API_BASE}/search?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new GeniusSearchError(response.status, mapHttpStatus(response.status));
  }
  const data = (await response.json()) as RawSearchResponse;
  const status = data?.meta?.status;
  if (status !== 200) {
    throw new GeniusSearchError(status ?? 0, `Genius returned status ${status ?? "unknown"}.`);
  }
  const hits = data?.response?.hits ?? [];
  return hits
    .filter((h) => h.type === "song" && h.result)
    .map((h) => {
      const r = h.result!;
      return {
        id: r.id ?? 0,
        title: r.title ?? "",
        // Prefer primary_artist_names (just the lead artist) for cleaner
        // library cross-check. artist_names includes "(Ft. ...)" decorations
        // which would never match library rows.
        artist: r.primary_artist_names ?? r.artist_names ?? "",
        fullTitle: r.full_title ?? "",
        url: r.url ?? "",
        artworkUrl: r.song_art_image_thumbnail_url ?? r.header_image_thumbnail_url ?? "",
        matchedWords: h.matched_words ?? 0,
        exactWords: h.nb_exact_words ?? 0,
        typos: h.nb_typos ?? 0,
      };
    });
}

function mapHttpStatus(status: number): string {
  if (status === 401) return "Invalid Genius API token — check your extension preferences.";
  if (status === 403) return "Genius API access denied for this token.";
  if (status === 429) return "Genius rate limit exceeded — try again later.";
  return `Genius API HTTP ${status}.`;
}
