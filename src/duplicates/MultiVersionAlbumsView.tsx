import {
  Action,
  ActionPanel,
  Alert,
  Color,
  confirmAlert,
  getPreferenceValues,
  Icon,
  List,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { useEffect, useRef, useState } from "react";
import {
  loadAlbumSongs,
  matchAlbumTracks,
  removeAlbumFromManualLinkGroupInDb,
  updateAlbumFavoritedInDb,
  updateSongFavoritedInDb,
  updateSongRatingInDb,
  type AlbumMatchResult,
  type MultiVersionAlbumGroup,
} from "../lib/db";
import { revealAlbumInMusic, setAlbumFavorited, setRatingById, setSongFavorited } from "../lib/applescript";
import type { AlbumRow, Preferences } from "../lib/types";
import { formatDateAdded, ratingAccessory } from "../lib/format";
import { getAlbumArtworkUrl } from "../lib/artwork";
import { CompareTracksDebugActions, CompareTracksSnapshotForm } from "./compare-tracks-debug-log";
import { getUniqueVersions, markAsUnique, restoreToDetection } from "./unique-versions";
import { computeMetadataChanges, shouldTransferAlbumFavorite, type Change } from "./consolidation";
import { loadFilteredPlaylistIndex } from "./playlist-index";
import { replaceInPlaylistsAction } from "./ReplaceInPlaylistsFlow";
import { dispatchJob } from "../lib/worker/spawn";

function describeAlbumVariant(
  album: AlbumRow,
  isKeeper: boolean,
): { subtitle: string; accessories: List.Item.Accessory[] } {
  const subtitle = album.artist;
  const accessories: List.Item.Accessory[] = [];
  if (isKeeper) {
    accessories.push({ tag: { value: "Keeper", color: Color.Green } });
  }
  if (album.isLoved) accessories.push({ icon: { source: Icon.Heart, tintColor: Color.Red } });
  // "X/Y tracks" when metadata reports a total. Color the tag orange when
  // we have fewer than reported (incomplete copy) so partial variants pop
  // visually and the user can prefer the complete one as keeper.
  if (album.reportedTrackCount > 0 && album.reportedTrackCount !== album.trackCount) {
    accessories.push({
      tag: {
        value: `${album.trackCount}/${album.reportedTrackCount} tracks`,
        color: album.trackCount < album.reportedTrackCount ? Color.Orange : Color.Blue,
      },
      tooltip:
        album.trackCount < album.reportedTrackCount
          ? `Incomplete — missing ${album.reportedTrackCount - album.trackCount} track(s)`
          : `${album.trackCount - album.reportedTrackCount} more than reported`,
    });
  } else {
    accessories.push({ text: `${album.trackCount} tracks` });
  }
  accessories.push({ text: `${album.totalPlayCount}×`, tooltip: "Total plays across album" });
  accessories.push({ text: formatDateAdded(album.dateAdded), tooltip: "Date added" });
  return { subtitle, accessories };
}

/** Side-by-side comparison of one source-album-vs-keeper match. Renders the
 * matched pairs, keeper-only orphans, and source-only orphans (instrumental,
 * remix, acoustic, demo etc. variants the conservative matcher intentionally
 * doesn't touch).
 *
 * Read-only — the actual consolidation actions live on the parent
 * `MultiVersionAlbumsView`. */
function CompareTracksView({
  keeperAlbum,
  sourceAlbum,
  match,
}: {
  keeperAlbum: AlbumRow;
  sourceAlbum: AlbumRow;
  match: AlbumMatchResult;
}) {
  const { debugMode } = getPreferenceValues<Preferences>();
  const { push } = useNavigation();

  // Debug-mode action panel applied to every list item so the user can fire
  // the snapshot from any row in the compare view. Mirrors the
  // UnifiedSearchView pattern (lib/debug-log.tsx). When the matcher pairs
  // tracks that obviously shouldn't pair (or fails to pair ones that
  // should), a snapshot captures the keeper / source / match-result triple
  // so the matching logic can be tuned later.
  const debugActions = debugMode ? (
    <ActionPanel>
      <CompareTracksDebugActions
        onSnapshot={() =>
          push(<CompareTracksSnapshotForm keeperAlbum={keeperAlbum} sourceAlbum={sourceAlbum} match={match} />)
        }
      />
    </ActionPanel>
  ) : undefined;

  return (
    <List navigationTitle={`${sourceAlbum.title} → ${keeperAlbum.title}`}>
      {match.matches.length > 0 && (
        <List.Section title={`Matched (${match.matches.length})`} subtitle="Will consolidate">
          {match.matches.map(({ keeper, source }) => {
            const accessories: List.Item.Accessory[] = [];
            const ratingDiff = Math.max(keeper.rating, source.rating);
            const lovedDiff = !!keeper.isLoved || !!source.isLoved;
            if (ratingDiff > 0) accessories.push({ text: ratingAccessory(ratingDiff) });
            if (lovedDiff) accessories.push({ icon: { source: Icon.Heart, tintColor: Color.Red } });
            accessories.push({
              text: `${keeper.playCount}+${source.playCount} Track Plays`,
              tooltip: "Keeper plays + duplicate plays (would be summed if consolidated)",
            });
            return (
              <List.Item
                key={`m-${source.id}`}
                title={source.title}
                subtitle={`→ ${keeper.title}`}
                icon={Icon.ArrowRight}
                accessories={accessories}
                actions={debugActions}
              />
            );
          })}
        </List.Section>
      )}
      {match.sourceOnly.length > 0 && (
        <List.Section
          title={`Duplicate-only (${match.sourceOnly.length})`}
          subtitle="Tracks only in the duplicate — won't be touched (instrumental, remix, etc.)"
        >
          {match.sourceOnly.map((s) => (
            <List.Item
              key={`so-${s.id}`}
              title={s.title}
              icon={Icon.MinusCircle}
              accessories={[
                ...(s.rating > 0 ? [{ text: ratingAccessory(s.rating) }] : []),
                ...(s.isLoved ? [{ icon: { source: Icon.Heart, tintColor: Color.Red } }] : []),
                { text: `${s.playCount} Track Plays`, tooltip: "Play count" },
              ]}
              actions={debugActions}
            />
          ))}
        </List.Section>
      )}
      {match.keeperOnly.length > 0 && (
        <List.Section title={`Keeper-only (${match.keeperOnly.length})`} subtitle="Already only in the keeper album">
          {match.keeperOnly.map((k) => (
            <List.Item
              key={`ko-${k.id}`}
              title={k.title}
              icon={Icon.PlusCircle}
              accessories={[]}
              actions={debugActions}
            />
          ))}
        </List.Section>
      )}
    </List>
  );
}

/** Walk matched (keeper, source) pairs and copy any rating / isLoved
 * advantage from source onto keeper. Conservative folds live in
 * consolidation.ts (see computeMetadataChanges / shouldTransferAlbumFavorite).
 *
 * Crucially, this only touches keeper tracks that have a matched source —
 * unmatched source tracks (instrumental, remix, acoustic, demo, etc.) are
 * left alone, so a 5★ rating on the standard cut never propagates to a
 * fundamentally different version.
 *
 * Updates Music.app (so the change persists across library syncs) and the
 * local DB cache (so search ranking reflects it immediately). */
async function transferMetadataAction(keeperAlbum: AlbumRow, sourceAlbum: AlbumRow): Promise<void> {
  await showToast({ style: Toast.Style.Animated, title: "Comparing albums…" });

  const [keeperSongs, sourceSongs] = await Promise.all([
    loadAlbumSongs(keeperAlbum.id),
    loadAlbumSongs(sourceAlbum.id),
  ]);
  const match = matchAlbumTracks(keeperSongs, sourceSongs);

  const albumFavoritedNeedsTransfer = shouldTransferAlbumFavorite(keeperAlbum, sourceAlbum);

  if (match.matches.length === 0 && !albumFavoritedNeedsTransfer) {
    await showToast({
      style: Toast.Style.Failure,
      title: "No matched tracks",
      message: "All source tracks are unique versions (instrumental, remix, etc.)",
    });
    return;
  }

  const changes: Change[] = computeMetadataChanges(match.matches);

  if (changes.length === 0 && !albumFavoritedNeedsTransfer) {
    await showToast({
      style: Toast.Style.Success,
      title: "Nothing to transfer",
      message: `Keeper already has the highest rating / love across ${match.matches.length} matched tracks.`,
    });
    return;
  }

  const ratingChanges = changes.filter((c) => c.newRating !== c.keeper.rating).length;
  const lovedChanges = changes.filter((c) => c.newLoved !== !!c.keeper.isLoved).length;
  const totalUpdates = changes.length + (albumFavoritedNeedsTransfer ? 1 : 0);
  const trackLine =
    changes.length > 0
      ? `${changes.length} keeper track${changes.length === 1 ? "" : "s"} will be updated:\n\n` +
        (ratingChanges > 0 ? `• ${ratingChanges} rating change${ratingChanges === 1 ? "" : "s"}\n` : "") +
        (lovedChanges > 0 ? `• ${lovedChanges} favorited change${lovedChanges === 1 ? "" : "s"}\n` : "")
      : "";
  const albumLine = albumFavoritedNeedsTransfer ? `• Album favorited will be transferred to keeper\n` : "";
  const tail =
    match.matches.length > 0
      ? `\nUnmatched source tracks (${match.sourceOnly.length}) won't be touched — different versions like ` +
        `instrumental, remix, acoustic, etc. are intentionally preserved.`
      : "";
  const summary = `${trackLine}${albumLine}${tail}`;

  const confirmed = await confirmAlert({
    icon: Icon.ArrowUp,
    title: "Transfer Metadata to Keeper",
    message: summary,
    primaryAction: { title: `Apply (${totalUpdates})`, style: Alert.ActionStyle.Default },
    dismissAction: { title: "Cancel" },
  });
  if (!confirmed) return;

  await showToast({ style: Toast.Style.Animated, title: "Applying…", message: `0 / ${totalUpdates}` });
  let succeeded = 0;
  let failed = 0;
  for (const c of changes) {
    try {
      if (c.newRating !== c.keeper.rating) {
        await setRatingById(c.keeper.id, c.newRating);
        await updateSongRatingInDb(c.keeper.id, c.newRating);
      }
      if (c.newLoved !== !!c.keeper.isLoved) {
        await setSongFavorited(c.keeper.id, c.newLoved);
        await updateSongFavoritedInDb(c.keeper.id, c.newLoved);
      }
      succeeded++;
    } catch (err) {
      failed++;
      console.error(`[Consolidate] Failed to update ${c.keeper.id}:`, err);
    }
  }

  if (albumFavoritedNeedsTransfer) {
    try {
      await setAlbumFavorited(
        keeperSongs.map((s) => s.id),
        true,
      );
      await updateAlbumFavoritedInDb(keeperAlbum.id, true);
      succeeded++;
    } catch (err) {
      failed++;
      console.error(`[Consolidate] Failed to set album favorited on ${keeperAlbum.id}:`, err);
    }
  }

  await showToast({
    style: failed === 0 ? Toast.Style.Success : Toast.Style.Failure,
    title: failed === 0 ? "Metadata transferred" : "Partial transfer",
    message: `${succeeded} updated${failed > 0 ? `, ${failed} failed` : ""}`,
  });
}

/**
 * Permanently remove every track of `sourceAlbum` from the user's library
 * (Music.app moves the underlying audio files to Trash per the user's
 * "When deleting tracks" setting).
 *
 * If any source tracks are referenced by regular (non-smart) playlists,
 * the confirmation dialog surfaces that count and reminds the user about
 * the Replace in Playlists action — so they can keep playlist references
 * intact by running that action first instead of accepting broken refs.
 *
 * Unmatched / sourceOnly tracks (remix, instrumental, etc.) are deleted
 * along with the matched ones — this is a "delete entire album" action,
 * not the conservative "delete only matched" variant.
 */
async function removeDuplicateAlbumAction(sourceAlbum: AlbumRow): Promise<boolean> {
  await showToast({ style: Toast.Style.Animated, title: "Counting tracks…" });

  const sourceSongs = await loadAlbumSongs(sourceAlbum.id);
  if (sourceSongs.length === 0) {
    await showToast({
      style: Toast.Style.Failure,
      title: "No tracks found",
      message: `${sourceAlbum.title} has no tracks in the local DB cache.`,
    });
    return false;
  }

  const sourceIds = new Set(sourceSongs.map((s) => s.id));
  const playlistIndex = await loadFilteredPlaylistIndex(sourceIds);
  const tracksWithRefs = sourceSongs.filter((s) => (playlistIndex.get(s.id)?.length ?? 0) > 0).length;
  const playlistsAffected = new Set<string>();
  for (const s of sourceSongs) for (const p of playlistIndex.get(s.id) ?? []) playlistsAffected.add(p.id);

  const trackCount = sourceSongs.length;
  const description =
    `${trackCount} ${trackCount === 1 ? "track" : "tracks"} will be removed from your library. ` +
    `(Any local audio files will be handled based on your Music app settings).`;

  let warning: string;
  if (tracksWithRefs > 0) {
    const playlistsCount = playlistsAffected.size;
    const playlistsWord = playlistsCount === 1 ? "playlist" : "playlists";
    const subjectClause =
      trackCount === 1
        ? `This track is in ${playlistsCount} ${playlistsWord}`
        : `${tracksWithRefs} of these tracks ${tracksWithRefs === 1 ? "is" : "are"} in ${playlistsCount} ${playlistsWord}`;
    const them = tracksWithRefs === 1 ? "it" : "them";
    const entryClause = playlistsCount === 1 ? "that playlist entry" : "those playlist entries";
    warning =
      `\n\n⚠️ Warning: ${subjectClause}. Removing ${them} will break ${entryClause}. ` +
      `Run "Replace in Playlists" first to safely swap ${them} with your Keeper version.`;
  } else {
    warning = `\n\nThis action cannot be undone.`;
  }

  const confirmed = await confirmAlert({
    icon: Icon.Trash,
    title: `Remove "${sourceAlbum.title}"?`,
    message: description + warning,
    primaryAction: {
      title: `Remove ${trackCount} ${trackCount === 1 ? "Track" : "Tracks"}`,
      style: Alert.ActionStyle.Destructive,
    },
    dismissAction: { title: "Cancel" },
  });
  if (!confirmed) return false;

  // Hand the (destructive) removal to the detached worker so a large delete
  // survives a pop-to-root reap. We optimistically hide the album now — the
  // delete is idempotent and near-certain to succeed; a rare failure surfaces
  // via the job-notice system and the album reappears on the next Find
  // Duplicates pass (it was never actually removed).
  dispatchJob({
    type: "delete",
    title: `Removing "${sourceAlbum.title}"`,
    params: { songIds: sourceSongs.map((s) => s.id) },
    maxRuntimeMs: Math.max(5 * 60 * 1000, trackCount * 1000),
  });
  await showToast({
    style: Toast.Style.Success,
    title: "Removing…",
    message: `${trackCount} track${trackCount === 1 ? "" : "s"} — moving to Trash in the background`,
  });
  return true;
}

/** Top-level drill-in for a multi-version album group. Lists each variant;
 * once one is marked as keeper, exposes consolidation actions on the
 * non-keeper variants. Variants the user has marked as "Unique Version"
 * appear in a separate section at the bottom — they're excluded from
 * consolidation but kept visible so the user can restore them without
 * leaving the page. */
export function MultiVersionAlbumsView({ group, onMutated }: { group: MultiVersionAlbumGroup; onMutated: () => void }) {
  const sample = group.albums[0];
  const { push } = useNavigation();

  // Set whenever the user triggers an action that may have changed DB-backed
  // state the parent's usePromise query reflects (delete, replace, transfer,
  // mark-unique, restore). On unmount we call onMutated() — typically the
  // parent's `revalidate` — so popping back doesn't show stale group rows
  // that the DB / exclusion list no longer agrees with.
  const mutatedRef = useRef(false);
  useEffect(() => {
    return () => {
      if (mutatedRef.current) onMutated();
    };
    // onMutated is stable for the parent's lifetime (usePromise's revalidate
    // doesn't change identity); intentionally excluding it from deps so the
    // cleanup fires only on real unmount.
  }, []);

  // Live exclusion set, refreshed after each mark/restore. Initial state is
  // empty so the UI renders without delay; the real set arrives via the
  // useEffect below and triggers a re-render.
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const refreshExclusions = async () => setExcluded(await getUniqueVersions());
  useEffect(() => {
    refreshExclusions();
  }, []);

  // Albums the user has just deleted via Remove Duplicate Album. Music.app
  // moves the tracks immediately, but the local DB cache that fed `group`
  // won't reflect that until the next library sync — so we filter the
  // deleted IDs out of the rendered rows in the meantime.
  const [removedIds, setRemovedIds] = useState<Set<string>>(new Set());
  const remainingAlbums = group.albums.filter((a) => !removedIds.has(a.id));

  // Active = albums the user still wants treated as duplicates.
  // Marked = albums the user has flagged as a unique version.
  const activeAlbums = remainingAlbums.filter((a) => !excluded.has(a.id));
  const markedAlbums = remainingAlbums.filter((a) => excluded.has(a.id));

  // Default keeper: the variant with the most tracks (deluxe / expanded
  // editions typically include everything the standard edition has plus
  // bonus content), with the newest dateAdded as tiebreaker. Picks from
  // *active* variants only — marking the keeper as Unique would be
  // contradictory, so the action is hidden on the keeper row anyway.
  const keeperPool = activeAlbums.length > 0 ? activeAlbums : group.albums;
  const defaultKeeperId = [...keeperPool].sort((a, b) => {
    if (b.trackCount !== a.trackCount) return b.trackCount - a.trackCount;
    const aDate = a.dateAdded ?? "";
    const bDate = b.dateAdded ?? "";
    return bDate.localeCompare(aDate);
  })[0].id;
  const [keeperId, setKeeperId] = useState<string>(defaultKeeperId);

  const keeperAlbum = group.albums.find((a) => a.id === keeperId) ?? sample;

  function renderActiveItem(album: AlbumRow) {
    const isKeeper = album.id === keeperId;
    const { subtitle, accessories } = describeAlbumVariant(album, isKeeper);
    const artworkUrl = getAlbumArtworkUrl(album.id);
    // Action ordering: Compare first (default — most common entry point;
    // the auto-picked keeper is usually correct, so the user can dive
    // straight in). Mark as Keeper second for the override case. Then
    // Replace in Playlists, Transfer Metadata, Mark as Unique. Remove
    // Duplicate Album lives at the bottom — destructive, irreversible,
    // and rarely the right first move (consolidation usually goes
    // through Replace in Playlists + Transfer Metadata first).
    const actions = (
      <ActionPanel>
        {!isKeeper && (
          <Action
            title="View Comparison with Keeper"
            icon={Icon.MagnifyingGlass}
            shortcut={{ modifiers: ["cmd", "shift"], key: "a" }}
            onAction={async () => {
              const [keeperSongs, sourceSongs] = await Promise.all([
                loadAlbumSongs(keeperAlbum.id),
                loadAlbumSongs(album.id),
              ]);
              const match = matchAlbumTracks(keeperSongs, sourceSongs);
              push(<CompareTracksView keeperAlbum={keeperAlbum} sourceAlbum={album} match={match} />);
            }}
          />
        )}
        {!isKeeper && <Action title="Mark as Keeper" icon={Icon.Star} onAction={() => setKeeperId(album.id)} />}
        {/* Unconditional so the keeper (which has no other actions) gets it as
            the default; for non-keepers it sits below Mark as Keeper. */}
        <Action
          title="Open in Music"
          icon={Icon.Music}
          shortcut={{ modifiers: ["cmd", "shift"], key: "o" }}
          onAction={() => revealAlbumInMusic(album.title, album.artist)}
        />
        {!isKeeper && (
          <Action
            title="Replace in Playlists"
            icon={Icon.Switch}
            shortcut={{ modifiers: ["cmd", "shift"], key: "r" }}
            onAction={async () => {
              await replaceInPlaylistsAction(keeperAlbum, album);
              mutatedRef.current = true;
            }}
          />
        )}
        {!isKeeper && (
          <Action
            title="Transfer Metadata to Keeper"
            icon={Icon.ArrowUp}
            shortcut={{ modifiers: ["cmd", "shift"], key: "t" }}
            onAction={async () => {
              await transferMetadataAction(keeperAlbum, album);
              mutatedRef.current = true;
            }}
          />
        )}
        {!isKeeper && (
          <Action
            title="Mark as Unique Version"
            icon={Icon.EyeDisabled}
            shortcut={{ modifiers: ["cmd", "shift"], key: "u" }}
            onAction={async () => {
              await markAsUnique(album.id);
              await refreshExclusions();
              mutatedRef.current = true;
              await showToast({
                style: Toast.Style.Success,
                title: "Marked as Unique Version",
                message: album.title,
              });
            }}
          />
        )}
        {!isKeeper && (
          <Action
            title="Remove Duplicate Album"
            icon={Icon.Trash}
            style={Action.Style.Destructive}
            shortcut={{ modifiers: ["cmd"], key: "backspace" }}
            onAction={async () => {
              const removed = await removeDuplicateAlbumAction(album);
              if (removed) {
                mutatedRef.current = true;
                setRemovedIds((prev) => new Set(prev).add(album.id));
              }
            }}
          />
        )}
        {group.isManual && (
          <Action
            title="Remove Album from Set"
            icon={Icon.MinusCircle}
            shortcut={{ modifiers: ["cmd", "shift"], key: "x" }}
            onAction={async () => {
              try {
                await removeAlbumFromManualLinkGroupInDb(album.id);
                mutatedRef.current = true;
                onMutated();
                await showToast({
                  style: Toast.Style.Success,
                  title: "Removed from Set",
                  message: album.title,
                });
              } catch (e) {
                await showToast({ style: Toast.Style.Failure, title: "Couldn't Remove from Set", message: String(e) });
              }
            }}
          />
        )}
      </ActionPanel>
    );
    return (
      <List.Item
        key={album.id}
        title={album.title}
        subtitle={subtitle}
        icon={artworkUrl ? { source: artworkUrl } : Icon.Cd}
        accessories={accessories}
        actions={actions}
      />
    );
  }

  function renderMarkedItem(album: AlbumRow) {
    // Pass `isKeeper=false` so the "Keeper" tag isn't shown — these are
    // explicitly excluded from the keeper/duplicate dichotomy.
    const { subtitle, accessories } = describeAlbumVariant(album, false);
    const artworkUrl = getAlbumArtworkUrl(album.id);
    return (
      <List.Item
        key={`marked-${album.id}`}
        title={album.title}
        subtitle={subtitle}
        icon={artworkUrl ? { source: artworkUrl } : Icon.Cd}
        accessories={[{ tag: { value: "Unique Version", color: Color.Purple } }, ...accessories]}
        actions={
          <ActionPanel>
            <Action
              title="Restore to Duplicate Detection"
              icon={Icon.ArrowCounterClockwise}
              onAction={async () => {
                await restoreToDetection(album.id);
                await refreshExclusions();
                mutatedRef.current = true;
                await showToast({
                  style: Toast.Style.Success,
                  title: "Restored to Duplicate Detection",
                  message: album.title,
                });
              }}
            />
            <Action
              title="Open in Music"
              icon={Icon.Music}
              shortcut={{ modifiers: ["cmd", "shift"], key: "o" }}
              onAction={() => revealAlbumInMusic(album.title, album.artist)}
            />
          </ActionPanel>
        }
      />
    );
  }

  const activeCount = activeAlbums.length;
  const markedCount = markedAlbums.length;

  return (
    <List navigationTitle={`${sample.title} — ${group.albums.length} variants`}>
      {activeCount > 0 && (
        <List.Section
          title={activeCount === 1 ? "1 Active Variant" : `${activeCount} Active Variants`}
          subtitle="Treated as duplicates"
        >
          {activeAlbums.map(renderActiveItem)}
        </List.Section>
      )}
      {markedCount > 0 && (
        <List.Section
          title={markedCount === 1 ? "1 Marked as Unique" : `${markedCount} Marked as Unique`}
          subtitle="Won't be consolidated"
        >
          {markedAlbums.map(renderMarkedItem)}
        </List.Section>
      )}
    </List>
  );
}
