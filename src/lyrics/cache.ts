// Shared lyrics-cache helpers. The cache key carries a CACHE_KEY_VERSION so a
// parser bump can invalidate stale entries without touching unrelated caches.

// A synced hit is stable — a track's timed lyrics don't change — so it can live a long time. A miss
// (or a plain-only result still hoping for a synced upload) is the volatile case: LRCLIB grows daily
// and a re-fetch is a single cheap call, so we re-check often rather than assume "no lyrics" for a
// week.
export const CACHE_TTL_HIT_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
export const CACHE_TTL_MISS_MS = 24 * 60 * 60 * 1000; // 1 day

/** Build a versioned, namespaced cache key. Pass per-provider `prefix` and
 * `version` so old entries are orphaned (never read, no migration needed)
 * when a provider's parser changes in a way that would produce different
 * output from the same upstream response. Parts are lowercased and trimmed
 * before joining — case differences in title/artist shouldn't split the
 * cache. */
export function cacheKey(prefix: string, version: number, parts: string[]): string {
  return `${prefix}-v${version}:${parts.map((p) => p.toLowerCase().trim()).join(":")}`;
}

interface MissCheckable {
  plain?: string | null;
  synced?: { length: number } | null;
  instrumental?: boolean;
}

/** A result is a miss if it has no plain text, no synced lines (or empty
 * array), and isn't flagged as instrumental. Only LRCLIB sets `instrumental`
 * from upstream; other providers leave it undefined, which the `!` check
 * treats as falsy. */
export function isMiss(r: MissCheckable): boolean {
  return !r.plain && (!r.synced || r.synced.length === 0) && !r.instrumental;
}

export function normalizeArtist(s: string): string {
  return s.toLowerCase().trim();
}

/** True when the requested artist appears in (or contains) the credited
 * artist. Substring-tolerant in both directions so a solo-artist query
 * matches a collab credit ("Brother Ali" ↔ "Brother Ali, Sa-Roc") and vice
 * versa. Without this check a provider will happily return the wrong artist
 * when titles collide (e.g. "Forest Whitaker" by Brother Ali vs. by Bad
 * Books — both are real tracks). */
export function artistMatches(credited: string | undefined, wanted: string): boolean {
  const c = normalizeArtist(credited ?? "");
  const w = normalizeArtist(wanted);
  if (!c || !w) return false;
  return c === w || c.includes(w) || w.includes(c);
}

/** Multi-credit variant — true when any of the song's credited artists
 * matches the wanted artist under the same substring-tolerant rules. */
export function anyArtistMatches(credits: Array<{ name?: string }>, wanted: string): boolean {
  const w = normalizeArtist(wanted);
  if (!w) return false;
  for (const a of credits) {
    if (artistMatches(a.name, wanted)) return true;
  }
  return false;
}
