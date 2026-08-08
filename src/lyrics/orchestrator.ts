import { Cache, getPreferenceValues, LocalStorage } from "@raycast/api";
import { CACHE_TTL_HIT_MS, CACHE_TTL_MISS_MS, isMiss } from "./cache";
import { type LyricsCandidate, type LyricsResult, type LyricsSource } from "./provider";
import { getProvider, PROVIDERS } from "./providers";
import type { Preferences } from "../lib/types";

// Re-export the core lyrics types so existing importers keep working.
export type { SyncedLine, LyricsResult, LyricsSource, LyricsCandidate } from "./provider";

// Per-(source, track) cache. Sits in front of every provider so the "Switch Source" flow is instant
// on a track we've already queried — no repeated network round-trips when the user jumps between
// providers to compare what each one has. Sync API + persistent across process restarts, so it
// survives Raycast's per-tick / per-launch lifecycle and the dev-mode hot-reload that wipes
// module-level Maps.
const lyricsCache = new Cache({ namespace: "lyrics" });

// Versioned key prefix — bump to invalidate every cached entry when a source's
// response shape or post-processing changes.
const LYRICS_CACHE_VERSION = "v3";

interface LyricsCacheEntry {
  result: LyricsResult | null; // null = "we asked, this provider has nothing"
  ts: number;
}

function lyricsCacheKey(source: LyricsSource, title: string, artist: string, album: string): string {
  return `${LYRICS_CACHE_VERSION}:${source}:${title.toLowerCase()}:${artist.toLowerCase()}:${album.toLowerCase()}`;
}

function readLyricsCacheEntry(
  source: LyricsSource,
  title: string,
  artist: string,
  album: string,
): LyricsResult | null | undefined {
  const raw = lyricsCache.get(lyricsCacheKey(source, title, artist, album));
  if (!raw) return undefined;
  try {
    const entry = JSON.parse(raw) as LyricsCacheEntry;
    const age = Date.now() - entry.ts;
    const ttl = entry.result && !isMiss(entry.result) ? CACHE_TTL_HIT_MS : CACHE_TTL_MISS_MS;
    if (age >= ttl) return undefined;
    return entry.result;
  } catch {
    return undefined;
  }
}

function writeLyricsCacheEntry(
  source: LyricsSource,
  title: string,
  artist: string,
  album: string,
  result: LyricsResult | null,
): void {
  const entry: LyricsCacheEntry = { result, ts: Date.now() };
  lyricsCache.set(lyricsCacheKey(source, title, artist, album), JSON.stringify(entry));
}

function clearLyricsCacheEntry(source: LyricsSource, title: string, artist: string, album: string): void {
  lyricsCache.remove(lyricsCacheKey(source, title, artist, album));
}

const debug = () => getPreferenceValues<Preferences>().debugMode;

// Title/album metadata that doesn't change a track's underlying lyrics. We strip these before
// querying providers so a track cataloged as "Breath of a Salesman (feat. Songodsuns (aka 2MEX))"
// still finds lyrics under "Breath of a Salesman".
//
// Conservative on purpose: anything that suggests a different recording (Remix, Live, Acoustic, Demo,
// Karaoke, Edit, Reprise) is left intact — those tracks frequently have genuinely different lyrics,
// and we'd rather miss than serve the wrong words.
const SAFE_PAREN_PATTERNS: RegExp[] = [
  /^\s*(feat\.?|featuring|ft\.?|with|w\/)\s+/i, // (feat. X) / (with Y)
  /^\s*(prod\.?|produced by)\s+/i, // (prod. X)
  /\bdeluxe\b/i, // (Deluxe Version) / (Deluxe Edition)
  /\bspecial\s+(edition|version)\b/i,
  /\bbonus\s+(tracks?|disc|edition)\b/i,
  /\b(album|original|studio)\s+version\b/i,
  /\boriginal\s+mix\b/i,
  /\boriginal\s+soundtrack\b/i,
  /\bremaster(ed)?\b/i, // (Remastered) / (Remastered 2015)
  /^\s*(explicit|clean)\s*$/i,
  /\banniversary\b/i, // (10th Anniversary Edition)
  /\bexpanded\b/i,
  /\breissue\b/i,
  /^\s*\d{4}\s*(remaster(ed)?)?\s*$/i, // (1999) / (2007 remaster)
];

function isSafeParenContent(inner: string): boolean {
  return SAFE_PAREN_PATTERNS.some((p) => p.test(inner));
}

// Walk `s` and remove bracketed groups whose inner content matches the safe allowlist. Covers both
// "(…)" and "[…]" — Apple Music metadata uses both (e.g. "[Explicit]", "[Bonus Track]"). Handles
// nesting correctly so "(feat. X (aka Y))" strips cleanly rather than leaving "(feat. X )".
function stripBracketedSafe(s: string, open: string, close: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === open) {
      let depth = 1;
      let j = i + 1;
      while (j < s.length && depth > 0) {
        if (s[j] === open) depth++;
        else if (s[j] === close) depth--;
        if (depth > 0) j++;
      }
      if (depth === 0 && isSafeParenContent(s.substring(i + 1, j))) {
        i = j + 1;
        continue;
      }
    }
    out += s[i];
    i++;
  }
  return out;
}

function stripSafeParentheticals(s: string): string {
  const out = stripBracketedSafe(stripBracketedSafe(s, "(", ")"), "[", "]");
  return out.replace(/\s+/g, " ").trim();
}

export function getSourceInfo(source: LyricsSource): { displayName: string; country: string } {
  if (source === "none") return { displayName: "—", country: "" };
  const p = getProvider(source);
  return p ? { displayName: p.displayName, country: p.country } : { displayName: source, country: "" };
}

/** Per-source resolver. Returns `null` on miss; the chain in `fetchLyricsEntries`
 * drives fallback. The "Switch Source" action calls this directly with a
 * specific source so the user can compare what each provider serves. */
async function fetchFromSource(
  source: LyricsSource,
  title: string,
  artist: string,
  album: string,
  durationSec?: number,
): Promise<LyricsResult | null> {
  if (source === "none") return null;

  // Per-(source, track) cache check. A previously-queried result — including
  // a cached miss — returns instantly without re-querying the provider.
  const cached = readLyricsCacheEntry(source, title, artist, album);
  if (cached !== undefined) {
    if (debug()) console.log(`[Lyrics] ${source} → ${cached === null ? "cached miss" : "cache hit"}`);
    return cached;
  }

  const provider = getProvider(source);
  if (!provider) return null;

  const result = await provider.fetch(title, artist, album, durationSec);

  // Cache hits and misses both. A miss is valuable: it keeps the user from
  // hammering a provider that doesn't have a track every time they switch
  // sources. TTLs (90 days hit / 7 days miss, validated on read) handle
  // long-tail invalidation when providers add coverage.
  writeLyricsCacheEntry(source, title, artist, album, result);
  return result;
}

/** The ordered list of providers to try, highest `priority` first, dropping any
 * whose `isEnabled()` returns false (e.g. a missing API token). The top source
 * is the default pick; the rest are the auto-fallback and the "Switch Source"
 * listing. Order is driven by each provider's own score, not its position in
 * the registry array. */
export function getChainOrder(): LyricsSource[] {
  return PROVIDERS.filter((p) => !p.isEnabled || p.isEnabled())
    .slice()
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    .map((p) => p.id);
}

/** Drop cached lyrics for a track across every provider — the per-source cache
 * layer here plus each provider's own cache. Used by "Refresh Song Lyrics". */
export async function clearLyricsCacheForTrack(title: string, artist: string, album: string): Promise<void> {
  // Caches are keyed on the cleaned form, so invalidate under the same form.
  const cleanTitle = stripSafeParentheticals(title);
  const cleanAlbum = stripSafeParentheticals(album);
  await Promise.all(
    PROVIDERS.map(async (p) => {
      clearLyricsCacheEntry(p.id, cleanTitle, artist, cleanAlbum);
      await p.clearCache?.(cleanTitle, artist, cleanAlbum);
    }),
  );
  // Reset the remembered entry too, so Refresh returns to the fresh auto-pick.
  await clearEntryPin(title, artist, album);
}

/** All registered provider ids, in registry order. The view's "Switch Source"
 * submenu reads this to list the sources a user can force a one-off lookup on. */
export const CHAIN_ORDER: LyricsSource[] = PROVIDERS.map((p) => p.id);

export function isSourceEnabled(source: LyricsSource): boolean {
  if (source === "none") return false;
  const p = getProvider(source);
  if (!p) return false;
  return p.isEnabled ? p.isEnabled() : true;
}

export interface LyricsEntries {
  source: LyricsSource;
  entries: LyricsCandidate[];
}

/** Candidate entries from a single source. A source that implements
 * fetchCandidates (LRCLIB) returns its ranked list directly; a single-result
 * source is wrapped as a one-entry list via its cached fetch(). This is what
 * keeps entry-cycling optional per provider — sources that only ever have one
 * result simply yield a list of length 1, and the UI won't offer "Next Entry". */
async function entriesFromSource(
  source: LyricsSource,
  title: string,
  artist: string,
  album: string,
  durationSec?: number,
): Promise<LyricsCandidate[]> {
  if (source === "none") return [];
  const provider = getProvider(source);
  if (!provider) return [];
  if (provider.fetchCandidates) {
    return provider.fetchCandidates(title, artist, album, durationSec);
  }
  const result = await fetchFromSource(source, title, artist, album, durationSec);
  if (!result || isMiss(result)) return [];
  return [
    {
      id: source, // only one entry — the source id is a stable enough key
      trackName: title,
      artistName: artist,
      albumName: album,
      durationSec: durationSec ?? null,
      plain: result.plain,
      synced: result.synced,
      instrumental: result.instrumental,
    },
  ];
}

/** Resolve the candidate entries for a track: the winning source plus its
 * ordered list (best first). Mirrors the chain rule — stop at the first source
 * with synced lyrics; otherwise keep the first source that had plain, so the
 * "prioritize timestamped" behavior holds across sources. */
export async function fetchLyricsEntries(
  title: string,
  artist: string,
  album: string,
  durationSec?: number,
  forceSource?: LyricsSource,
): Promise<LyricsEntries> {
  // Strip safe parentheticals (feat./Deluxe/Remastered/etc.) up-front so
  // providers see a clean query. Recording-variant tags (Remix/Live/Acoustic)
  // are intentionally preserved — see SAFE_PAREN_PATTERNS.
  const cleanTitle = stripSafeParentheticals(title);
  const cleanAlbum = stripSafeParentheticals(album);

  if (forceSource && forceSource !== "none") {
    const entries = await entriesFromSource(forceSource, cleanTitle, artist, cleanAlbum, durationSec);
    return { source: entries.length ? forceSource : "none", entries };
  }

  // Prefer synced across sources: take the first (highest-priority) source with
  // timed lyrics; otherwise fall back to the first source that had plain text.
  const order = getChainOrder();
  let bestPlain: LyricsEntries | null = null;
  for (const source of order) {
    const entries = await entriesFromSource(source, cleanTitle, artist, cleanAlbum, durationSec);
    if (!entries.length) continue;
    const hasSynced = entries.some((e) => e.synced && e.synced.length > 0);
    if (hasSynced) return { source, entries };
    if (!bestPlain) bestPlain = { source, entries };
  }
  return bestPlain ?? { source: "none", entries: [] };
}

// --- Per-track "remember my entry" pin -----------------------------------
// Durable (no TTL) — an explicit user choice shouldn't expire like a cache.
// Stores the chosen entry's stable id; applied only when that id still exists
// in the freshly-ranked list, so it survives re-ranking and new uploads.
const PIN_PREFIX = "lyrics-entry-pin-v1";

function pinKey(title: string, artist: string, album: string): string {
  const parts = [stripSafeParentheticals(title), artist, stripSafeParentheticals(album)];
  return `${PIN_PREFIX}:${parts.map((p) => p.toLowerCase().trim()).join(":")}`;
}

export async function getEntryPin(title: string, artist: string, album: string): Promise<string | undefined> {
  return LocalStorage.getItem<string>(pinKey(title, artist, album));
}

export async function setEntryPin(title: string, artist: string, album: string, entryId: string): Promise<void> {
  await LocalStorage.setItem(pinKey(title, artist, album), entryId);
}

export async function clearEntryPin(title: string, artist: string, album: string): Promise<void> {
  await LocalStorage.removeItem(pinKey(title, artist, album));
}
