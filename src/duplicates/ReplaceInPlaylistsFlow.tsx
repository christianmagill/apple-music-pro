import { Alert, confirmAlert, Icon, showToast, Toast } from "@raycast/api";
import { loadAlbumSongs, matchAlbumTracks } from "../lib/db";
import type { AlbumRow } from "../lib/types";
import { dispatchJob } from "../lib/worker/spawn";
import { loadFilteredPlaylistIndex } from "./playlist-index";

/**
 * Replace each matched source-album track with its keeper-album equivalent
 * inside every regular playlist that contains the source. Position is
 * preserved within each playlist (rebuild-with-substitution).
 *
 * Only matched (keeper, source) pairs from `matchAlbumTracks` are eligible —
 * sourceOnly tracks (instrumental / remix / acoustic / demo) have no
 * keeper equivalent and are intentionally left in place.
 *
 * Planning (match + group + confirm) runs here in the view; the per-playlist
 * shadow-swap execution is handed to the detached worker so it survives a
 * pop-to-root reap. Per-playlist failures (with their preserved recovery
 * shadows) surface through the job-notice system — this is what fixes the old
 * "recovery alert never fires when the view is reaped" gap (WORKER-PLAN-v2 §7).
 */
export async function replaceInPlaylistsAction(keeperAlbum: AlbumRow, sourceAlbum: AlbumRow): Promise<void> {
  await showToast({ style: Toast.Style.Animated, title: "Computing replacements…" });

  const [keeperSongs, sourceSongs] = await Promise.all([
    loadAlbumSongs(keeperAlbum.id),
    loadAlbumSongs(sourceAlbum.id),
  ]);
  const match = matchAlbumTracks(keeperSongs, sourceSongs);

  if (match.matches.length === 0) {
    await showToast({
      style: Toast.Style.Failure,
      title: "No matched tracks",
      message: "All source tracks are unique versions (instrumental, remix, etc.)",
    });
    return;
  }

  const sourceIds = new Set(match.matches.map((m) => m.source.id));
  const playlistIndex = await loadFilteredPlaylistIndex(sourceIds);

  // Group affected source tracks by playlist so we can do one AppleScript
  // call per playlist (each call substitutes all matched IDs in that
  // playlist in a single pass).
  const perPlaylist = new Map<string, { name: string; subs: Map<string, string> }>();
  for (const { keeper, source } of match.matches) {
    const playlists = playlistIndex.get(source.id);
    if (!playlists) continue;
    for (const pl of playlists) {
      const entry = perPlaylist.get(pl.id) ?? { name: pl.title, subs: new Map<string, string>() };
      entry.subs.set(source.id, keeper.id);
      perPlaylist.set(pl.id, entry);
    }
  }

  if (perPlaylist.size === 0) {
    await showToast({
      style: Toast.Style.Success,
      title: "No playlist replacements needed",
      message: `None of the ${match.matches.length} matched source tracks appear in regular playlists.`,
    });
    return;
  }

  const totalRefs = Array.from(perPlaylist.values()).reduce((sum, p) => sum + p.subs.size, 0);
  const playlistWord = perPlaylist.size === 1 ? "Playlist" : "Playlists";
  const trackWord = totalRefs === 1 ? "track" : "tracks";
  const versionWord = totalRefs === 1 ? "version" : "versions";
  const summary =
    `Replace ${totalRefs} duplicate ${trackWord} with your selected 'Keeper' ${versionWord}. ` +
    `Playlist positions are perfectly preserved. Smart Playlists are not affected.`;

  const confirmed = await confirmAlert({
    icon: Icon.Switch,
    title: `Replace in ${perPlaylist.size} ${playlistWord}?`,
    message: summary,
    primaryAction: {
      title: `Replace ${totalRefs} ${totalRefs === 1 ? "Track" : "Tracks"}`,
      style: Alert.ActionStyle.Default,
    },
    dismissAction: { title: "Cancel" },
  });
  if (!confirmed) return;

  // Serialize the plan (Maps → arrays) and hand it to the detached worker. It
  // loops the playlists off-view (per-playlist idempotent shadow-swap), and a
  // completion / partial-failure notice — including one-click recovery for any
  // preserved shadow — surfaces via the job-notice system wherever the user is.
  const playlists = Array.from(perPlaylist.entries()).map(([playlistId, { name, subs }]) => ({
    playlistId,
    name,
    subs: Array.from(subs.entries()),
  }));
  dispatchJob({
    type: "replace",
    title: `Replacing in ${perPlaylist.size} ${playlistWord.toLowerCase()}`,
    params: { playlists },
    // Backstop only — each playlist's own osascript caps at 5 min; give the
    // whole batch generous headroom so a legitimately slow run isn't killed.
    maxRuntimeMs: Math.max(30 * 60 * 1000, perPlaylist.size * 60 * 1000),
  });
  await showToast({
    style: Toast.Style.Success,
    title: "Replacing…",
    message: `${perPlaylist.size} ${playlistWord.toLowerCase()} — running in the background`,
  });
}
