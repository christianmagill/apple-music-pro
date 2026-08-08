// Centralizes the per-rebuild summary so the Rebuild Music Cache toast and
// the Background Library Sync debug log share one shape:
//
// - Toast title: total time + the four headline counts (songs, albums,
//   playlists, artworks), in priority order with K-formatting on counts > 999.
//   No phase breakdown, no diagnostic-only fields (loved counts, trackCount
//   mismatches, smart-playlist debug line) — users only care about how long
//   it took and what got cached.
// - Debug log: full Swift result + fetchLibrary timing for diagnostics.

export interface RebuildStatsInput {
  swiftResult: string;
  fetchLibraryMs: number;
}

export interface RebuildStats {
  /** Toast title: action verb + total time. */
  toastTitle: string;
  /** Toast message: songs · albums · playlists · artworks (K-formatted). */
  toastMessage: string;
  /** Combined title + message — used for the toast's Copy Stats action. */
  toastClipboard: string;
  /** One-line full debug log (no perf delta — caller appends that). */
  debugLine: string;
}

function fmtTime(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

// 999 → "999"; 1000 → "1.0K"; 35736 → "35.8K". Keeps small counts (e.g. 247
// playlists) intact, collapses large counts to a single decimal in thousands.
function fmtCount(n: number): string {
  return n < 1000 ? String(n) : `${(n / 1000).toFixed(1)}K`;
}

function extractCount(s: string, label: string): number {
  const m = s.match(new RegExp(`(\\d+)\\s+${label}`));
  return m ? parseInt(m[1], 10) : 0;
}

export function formatRebuildStats(input: RebuildStatsInput): RebuildStats {
  const { swiftResult, fetchLibraryMs } = input;

  const songs = extractCount(swiftResult, "songs");
  const albums = extractCount(swiftResult, "albums");
  const playlists = extractCount(swiftResult, "playlists");
  const artworks = extractCount(swiftResult, "artworks");

  const toastTitle = `Cache rebuilt in ${fmtTime(fetchLibraryMs)}`;
  const toastMessage =
    `${fmtCount(songs)} songs, ${fmtCount(albums)} albums` +
    `, ${fmtCount(playlists)} playlists, ${fmtCount(artworks)} artworks`;
  const toastClipboard = `${toastTitle} — ${toastMessage}`;

  const debugLine = `fetchLibrary ${fetchLibraryMs}ms — ${swiftResult}`;

  return { toastTitle, toastMessage, toastClipboard, debugLine };
}
