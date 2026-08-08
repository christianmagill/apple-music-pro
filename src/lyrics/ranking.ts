import type { LyricsCandidate } from "./provider";

// Candidate selection for lyrics providers that return many entries for one track. LRCLIB (and
// others) are crowd-sourced, so a popular song has ~20 uploads with wildly inconsistent metadata:
// "feat." credits land in the title on one upload and the artist on the next, albums are often junk
// ("Mix", "Unknown", or plain wrong), and multi-artist order is scrambled ("Black Thought & Danger
// Mouse" vs "Danger Mouse & Black Thought" vs a slash list).
//
// So we never match on exact strings — that would miss songs that are actually present. We grab a
// loose candidate set and rank it, in layers:
//
//   Layer 0  identity gate — is this even the right song? (title + artist-set overlap)
//   Layer 1  showable gate  — has lyrics, and the duration / sync envelope fits
//   Layer 2  duration sort   — closest to the playing track wins (the absolute primary key)
//   Layer 3  tiebreak        — synced > plain, album match, artist depth, vocal-not-instrumental
//                              (only re-orders within a duration bucket; never overrides it)
//
// The layering matters: album and artist-order are unreliable as filters (the entry whose album
// matches is often a wrong-length fragment), but safe as tiebreakers once duration has already thrown
// the junk out.

export interface WantTrack {
  title: string;
  artist: string;
  album: string;
  durationSec: number; // 0 = unknown
}

// --- tunables (seconds) --------------------------------------------------
// A candidate SHORTER than the playing track by more than this is missing
// content (a fragment or edit) — its later lines won't cover the song. Strict.
const DUR_SHORT_CUT = 5;
// A candidate LONGER by more than this is usually a different arrangement...
const DUR_LONG_CUT = 15;
// ...UNLESS its synced lyrics still END within the playing track — i.e. the
// extra length is a trailing outro / silence, so every timestamp still lines
// up. This is the "off by 15s is fine if it's added to the end" case.
const SYNC_END_MARGIN = 3;

// --- normalization -------------------------------------------------------
// Credit separators, order-independent: "&", "/", ",", ";", "+", and the
// feat./with/x connectors. Splitting on these turns a credit string into a bag
// of names we can compare as a set.
const CREDIT_SPLIT = /\s*(?:&|\/|,|;|\+|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bwith\b|\bx\b)\s*/gi;

function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFC")
    .replace(/[‘’'`]/g, "") // drop apostrophes so "p's" == "ps"
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Split a credit string into a set of normalized artist-name tokens — order-
 * and separator-independent. "Danger Mouse & Black Thought" and "Black Thought
 * / Danger Mouse / M. Kiwanuka" both yield sets sharing {danger mouse, black
 * thought}, so they match regardless of how the uploader wrote the credit. */
export function artistTokenSet(credit: string): Set<string> {
  const out = new Set<string>();
  for (const part of credit.split(CREDIT_SPLIT)) {
    const n = norm(part);
    if (n) out.add(n);
  }
  return out;
}

function artistOverlap(want: Set<string>, credit: string): number {
  const cand = artistTokenSet(credit);
  let n = 0;
  for (const t of want) if (cand.has(t)) n++;
  return n;
}

/** Drop a trailing "(feat. …)" / "[feat. …]" so "Aquamarine (feat. X)" reads as
 * "Aquamarine" for title comparison. */
function stripFeatTail(s: string): string {
  return s.replace(/[([]\s*(?:feat|ft|featuring|with)\.?\b[^)\]]*[)\]]/gi, " ");
}

/** Loose title equality — after stripping a feat. tail and punctuation, one
 * side contains the other. Guards against a *different* song that merely shares
 * a title word, without demanding byte-exact titles. */
function titleMatches(want: string, cand: string): boolean {
  const w = norm(stripFeatTail(want));
  const c = norm(stripFeatTail(cand));
  if (!w || !c) return false;
  return c === w || c.includes(w) || w.includes(c);
}

function hasLyrics(c: LyricsCandidate): boolean {
  return !!c.plain || (!!c.synced && c.synced.length > 0);
}

function isSynced(c: LyricsCandidate): boolean {
  return !!c.synced && c.synced.length > 0;
}

function lastSyncedTs(c: LyricsCandidate): number {
  let max = 0;
  if (c.synced) for (const l of c.synced) if (l.ts > max) max = l.ts;
  return max;
}

function titleSaysInstrumental(c: LyricsCandidate): boolean {
  return /\binstrumental\b/i.test(c.trackName);
}

/** Duration envelope. Shorter-than-playing is treated strictly (missing
 * content); longer is allowed only when the synced lyrics still fit inside the
 * playing track (trailing padding). A synced entry whose words run past the end
 * of the song is misaligned and rejected. */
function passesDurationGate(c: LyricsCandidate, wantDur: number): boolean {
  if (wantDur <= 0) return true; // unknown playing duration — don't gate here
  if (c.durationSec == null) return true;
  const delta = c.durationSec - wantDur;
  if (delta < -DUR_SHORT_CUT) return false; // too short → fragment / missing verses
  if (delta > DUR_LONG_CUT) {
    // Longer than the track: only OK if the timed lyrics still land inside it.
    return isSynced(c) && lastSyncedTs(c) <= wantDur + SYNC_END_MARGIN;
  }
  // Within the window: a synced entry whose last line is past the song's end is
  // timed to a longer recording → drop.
  if (isSynced(c) && lastSyncedTs(c) > wantDur + SYNC_END_MARGIN) return false;
  return true;
}

/** Modal candidate duration (rounded to the second) — used to sort when the
 * playing track's own duration is unknown. The real recording is usually the
 * most common length; fragments and extended cuts stand alone as outliers. */
function modalDuration(cands: LyricsCandidate[]): number {
  const counts = new Map<number, number>();
  for (const c of cands) {
    if (c.durationSec == null) continue;
    const k = Math.round(c.durationSec);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let best = 0;
  let bestN = 0;
  for (const [k, n] of counts) {
    if (n > bestN) {
      best = k;
      bestN = n;
    }
  }
  return best;
}

/** Rank a raw candidate set best→worst for a given track. Returns only the
 * survivors (same song, showable, plausible duration); an empty array is an
 * honest "no good match" rather than serving junk. */
export function rankCandidates(cands: LyricsCandidate[], want: WantTrack): LyricsCandidate[] {
  const wantArtist = artistTokenSet(want.artist);

  // Layers 0 + 1 — gate to same-song, showable, sane-duration candidates.
  const kept = cands.filter((c) => {
    if (!hasLyrics(c)) return false; // gate on lyrics presence, never on the "instrumental" label
    if (!titleMatches(want.title, c.trackName)) return false;
    if (wantArtist.size > 0 && artistOverlap(wantArtist, c.artistName) < 1) return false;
    return passesDurationGate(c, want.durationSec);
  });

  const target = want.durationSec > 0 ? want.durationSec : modalDuration(kept);
  const wantAlbum = norm(want.album);

  // Layers 2 + 3 — duration bucket is the absolute primary key; the tiebreak
  // score only settles ties WITHIN a bucket, so a boost can never float a
  // wrong-duration entry above a right-duration one.
  return kept
    .map((c) => {
      const delta = c.durationSec == null ? 9999 : Math.abs(c.durationSec - target);
      const bucket = Math.round(delta); // 1s buckets → near-equal durations tie
      let tb = 0;
      if (isSynced(c)) tb += 1000; // prefer timed lyrics
      if (wantAlbum && norm(c.albumName).includes(wantAlbum)) tb += 100; // album match (order-safe, post-duration)
      // Coverage — prefer an entry whose timed lyrics reach closest to the end
      // of the track, so the last verse still highlights instead of the LRC
      // "running out" early. Within-bucket only, so it never beats duration.
      if (isSynced(c) && target > 0) tb += Math.min(lastSyncedTs(c) / target, 1) * 60;
      tb += artistOverlap(wantArtist, c.artistName) * 10; // deeper credit overlap = truer match
      if (!titleSaysInstrumental(c) && !c.instrumental) tb += 1; // nudge toward the vocal recording
      return { c, bucket, tb };
    })
    .sort((a, b) => (a.bucket !== b.bucket ? a.bucket - b.bucket : b.tb - a.tb))
    .map((x) => x.c);
}
