import { LocalStorage } from "@raycast/api";
import { CACHE_TTL_HIT_MS, CACHE_TTL_MISS_MS, cacheKey } from "./cache";
import { candidateToResult, type LyricsCandidate, type LyricsProvider, type SyncedLine } from "./provider";
import { rankCandidates, type WantTrack } from "./ranking";

// LRCLIB.net — free, open, no auth; synced (LRC) + plain coverage. The only lyrics provider bundled
// on the public build.
//
// LRCLIB is crowd-sourced: a popular song has ~20 uploads with inconsistent metadata — "feat."
// credits, junk album names, scrambled multi-artist order — so an exact title/artist/album/duration
// match misses songs that are actually there. We query the loose /api/search endpoint, which returns
// every candidate with its lyrics inline, and rank them to pick the best by duration (see ranking.ts
// for the full model).

const ID = "lrclib";

interface LrclibSearchRecord {
  id?: number;
  trackName?: string;
  artistName?: string;
  albumName?: string;
  duration?: number | null;
  instrumental?: boolean;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
}

interface CacheEntry {
  candidates: LyricsCandidate[]; // ranked survivors, lyrics inline — powers both the pick and entry-cycling
  ts: number;
}

// Cache-key version. Bump when the parser or the ranked-list output changes, so
// stale entries orphan (under a new key) instead of being read back wrong.
const LRCLIB_CACHE_KEY_VERSION = 5;
const lrclibCacheKey = (title: string, artist: string, album: string) =>
  cacheKey("lyrics", LRCLIB_CACHE_KEY_VERSION, [title, artist, album]);

const memCache = new Map<string, LyricsCandidate[]>();
const inFlight = new Map<string, Promise<LyricsCandidate[]>>();

// LRC format: "[mm:ss.xx] text" or "[mm:ss] text". Metadata lines like
// "[ar: Artist]" / "[ti: Track]" have no numeric timestamp and are filtered out.
const LRC_LINE = /^\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]\s*(.*)$/;

// Community LRC files sometimes prepend a credit line at t=0 like
// "[00:00.00] -- Synced by username --". Not lyrics — filtered out.
const CREDIT_LINE = /\b(synced|transcribed|translated|lyrics)\s+(by|from)\b/i;

function parseSynced(syncedLyrics: string): SyncedLine[] {
  const lines: SyncedLine[] = [];
  for (const raw of syncedLyrics.split(/\r?\n/)) {
    const m = raw.match(LRC_LINE);
    if (!m) continue;
    const text = m[4];
    if (CREDIT_LINE.test(text)) continue;
    const minutes = parseInt(m[1], 10);
    const seconds = parseInt(m[2], 10);
    // LRC sub-seconds are typically 2-digit centiseconds, sometimes 3-digit
    // milliseconds. Normalize to ms by right-padding then truncating.
    const subStr = m[3] ?? "";
    const ms = subStr ? parseInt(subStr.padEnd(3, "0").slice(0, 3), 10) : 0;
    const ts = minutes * 60 + seconds + ms / 1000;
    lines.push({ ts, text });
  }
  return lines;
}

/** Build the loose full-text query. Credit separators are flattened to spaces
 * so we match entries however they scramble the artist ("A & B" / "B / A" /
 * "A feat. B"); ranking.ts sorts out which candidate actually fits. */
// "Various Artists" is Apple's compilation placeholder, not a real performer, so we key the search on
// the album instead (see below) and skip the artist when ranking.
function isVariousArtists(artist: string): boolean {
  return /^\s*various(\s+artists?)?\s*$/i.test(artist);
}

/** Ranked LRCLIB candidates for a track (best first), cached. In-memory +
 * LocalStorage; a single request's inline lyrics serve the pick and every
 * entry the user can cycle to. */
async function fetchLrclibCandidates(
  title: string,
  artist: string,
  album: string,
  durationSec?: number,
): Promise<LyricsCandidate[]> {
  const key = lrclibCacheKey(title, artist, album);

  const memHit = memCache.get(key);
  if (memHit) return memHit;

  const existing = inFlight.get(key);
  if (existing) return existing;

  const promise = (async () => {
    const raw = await LocalStorage.getItem<string>(key);
    if (raw) {
      try {
        const entry = JSON.parse(raw) as CacheEntry;
        // A synced hit can live long; a plain-only or empty result gets the
        // short TTL so we keep re-checking for a synced upload to appear.
        const hasSynced = entry.candidates.some((c) => c.synced && c.synced.length > 0);
        const ttl = hasSynced ? CACHE_TTL_HIT_MS : CACHE_TTL_MISS_MS;
        if (Date.now() - entry.ts < ttl) {
          memCache.set(key, entry.candidates);
          return entry.candidates;
        }
      } catch {
        // fall through and re-fetch
      }
    }

    let ranked: LyricsCandidate[] = [];
    try {
      // Structured search — precise, unlike free-text q= which floods on common words (a query for
      // "the points" matches "points" in every album title). Key on the artist normally; on a
      // "Various Artists" compilation the artist is a placeholder, so key on the album to pin the
      // right recording.
      const va = isVariousArtists(artist);
      const params = new URLSearchParams({ track_name: title });
      if (va) {
        if (album) params.set("album_name", album);
      } else if (artist) {
        params.set("artist_name", artist);
      }
      const res = await fetch(`https://lrclib.net/api/search?${params.toString()}`);
      if (res.ok) {
        const records = (await res.json()) as LrclibSearchRecord[];
        const candidates: LyricsCandidate[] = (Array.isArray(records) ? records : []).map((r) => ({
          id: String(r.id ?? ""),
          trackName: r.trackName ?? "",
          artistName: r.artistName ?? "",
          albumName: r.albumName ?? "",
          durationSec: typeof r.duration === "number" ? r.duration : null,
          plain: r.plainLyrics ?? null,
          synced: r.syncedLyrics ? parseSynced(r.syncedLyrics) : null,
          instrumental: !!r.instrumental,
        }));
        const want: WantTrack = {
          title,
          artist: va ? "" : artist,
          album,
          durationSec: durationSec && Number.isFinite(durationSec) ? durationSec : 0,
        };
        ranked = rankCandidates(candidates, want);
      }
      // 404 / 4xx / network failure → empty (a miss), cached on the short TTL.
    } catch {
      // network failure — also a miss
    }

    memCache.set(key, ranked);
    const entry: CacheEntry = { candidates: ranked, ts: Date.now() };
    await LocalStorage.setItem(key, JSON.stringify(entry));
    return ranked;
  })();

  inFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    inFlight.delete(key);
  }
}

export const lrclibProvider: LyricsProvider = {
  id: ID,
  displayName: "LRCLIB",
  country: "Global",
  priority: 90, // clean, broad, synced — the default source

  async fetch(title, artist, album, durationSec) {
    const ranked = await fetchLrclibCandidates(title, artist, album, durationSec);
    return ranked.length ? candidateToResult(ranked[0], ID) : null;
  },
  async fetchCandidates(title, artist, album, durationSec) {
    return fetchLrclibCandidates(title, artist, album, durationSec);
  },
  async clearCache(title, artist, album) {
    const key = lrclibCacheKey(title, artist, album);
    memCache.delete(key);
    await LocalStorage.removeItem(key);
  },
};
