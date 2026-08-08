import { buildPlaylistMembershipIndex } from "../lib/db";
import { classifyPlaylistsByPid, isModifiableUserPlaylist } from "../lib/applescript";
import type { PlaylistRow } from "../lib/types";

/** Wrap `buildPlaylistMembershipIndex` with a runtime AppleScript classification
 * that drops subscription playlists (and any smart playlist that slipped
 * through the cache's `kind='regular'` filter). iTunesLibrary doesn't
 * distinguish subscription playlists from regular ones, so they enter the
 * cache as `kind='regular'`; without this filter they'd appear in playlist-
 * reference counts and trip the Replace in Playlists flow mid-swap.
 *
 * Matches the user-visible behavior of smart playlists (which the cache
 * filters via SQL): non-modifiable playlists are invisible to every consumer
 * of the membership index — counted nowhere, acted on nowhere.
 *
 * Defensive: if Music.app isn't running or the classification call errors,
 * falls back to the unfiltered index. Worst case the user sees their old
 * pre-fix behavior; better than the Find Duplicates UI breaking entirely. */
export async function loadFilteredPlaylistIndex(targetIds: Set<string>): Promise<Map<string, PlaylistRow[]>> {
  const idx = await buildPlaylistMembershipIndex(targetIds);
  const distinctPlaylistIds = new Set<string>();
  for (const arr of idx.values()) for (const p of arr) distinctPlaylistIds.add(p.id);
  if (distinctPlaylistIds.size === 0) return idx;
  let classifications: Map<string, { className: string; isSmart: boolean }>;
  try {
    classifications = await classifyPlaylistsByPid(Array.from(distinctPlaylistIds));
  } catch (err) {
    console.warn("[FindDuplicates] playlist classification failed; using unfiltered index:", err);
    return idx;
  }
  for (const [trackId, arr] of idx) {
    idx.set(
      trackId,
      arr.filter((p) => {
        const c = classifications.get(p.id);
        // Keep when we have no classification (e.g. playlist was deleted in
        // Music.app between cache sync and this call) — the caller's normal
        // missing-playlist handling will deal with it cleanly.
        return !c || isModifiableUserPlaylist(c);
      }),
    );
  }
  return idx;
}
