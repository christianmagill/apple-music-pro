// The shape every lyrics provider conforms to, plus the core lyrics types.
//
// Providers are pluggable: each lives in its own file, exports a LyricsProvider object, and is listed
// in providers.ts. The orchestrator never names a provider directly — it loops over the registry — so
// adding or removing a source is just adding/removing its file + its registry entry. That's what
// keeps the orchestrator identical across branches (the public build simply ships fewer provider
// files).

export interface SyncedLine {
  ts: number; // seconds from track start
  text: string;
}

/** A provider id (e.g. "lrclib"), or "none" for a miss / empty result. */
export type LyricsSource = string;

export interface LyricsResult {
  plain: string | null;
  synced: SyncedLine[] | null;
  instrumental: boolean;
  source: LyricsSource;
}

/** One candidate entry from a source that has several for the same track (a
 * crowd DB like LRCLIB has ~20 uploads of a popular song). Carries the lyrics
 * plus the metadata the ranker/UI need. Single-result sources never produce
 * these directly — the orchestrator wraps their one result as a lone entry. */
export interface LyricsCandidate {
  id: string; // stable per-source record id — what the "remember my entry" pin stores
  trackName: string;
  artistName: string;
  albumName: string;
  durationSec: number | null;
  plain: string | null;
  synced: SyncedLine[] | null;
  instrumental: boolean;
}

export function candidateToResult(c: LyricsCandidate, source: LyricsSource): LyricsResult {
  return { plain: c.plain, synced: c.synced, instrumental: c.instrumental, source };
}

export interface LyricsProvider {
  /** Stable id — used in cache keys and source labels. */
  id: string;
  displayName: string;
  country: string;
  /** Quality/preference score 0–100, higher = tried first. Drives the chain
   * order (see getChainOrder) and is the natural tiebreak for a future
   * cross-source ranking (a higher-scored source wins between equally-good
   * entries). Defaults to 0 when omitted. */
  priority?: number;
  /** Fetch lyrics for an already-cleaned track. Return `null` on a miss. */
  fetch(title: string, artist: string, album: string, durationSec?: number): Promise<LyricsResult | null>;
  /** Optional richer fetch: an ordered list of candidate entries (best first)
   * for an already-cleaned track. Sources with many entries per track (LRCLIB)
   * implement this to power entry-cycling; single-result sources omit it and
   * the orchestrator wraps their fetch() as a one-entry list. */
  fetchCandidates?(title: string, artist: string, album: string, durationSec?: number): Promise<LyricsCandidate[]>;
  /** Optional gate — return false to skip the provider (e.g. a missing API token). */
  isEnabled?(): boolean;
  /** Optional — drop any provider-owned cache entry for an already-cleaned track. */
  clearCache?(title: string, artist: string, album: string): Promise<void> | void;
}

export function emptyResult(): LyricsResult {
  return { plain: null, synced: null, instrumental: false, source: "none" };
}
