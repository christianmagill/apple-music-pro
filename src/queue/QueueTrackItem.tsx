import { Action, ActionPanel, Alert, Color, confirmAlert, Icon, List, showToast, Toast } from "@raycast/api";
import type { QueueState, QueueTrack } from "./dacp/types";
import { clearSection, removeTrack, type ClearableSection } from "./dacp/client";
import type { PlayMode } from "../lib/play-mode";
import type { MovableSection } from "./useQueueState";
import { formatDuration } from "../lib/format";
import { useTrackArtwork } from "./useTrackArtwork";
import { lookupPersistentId } from "../lib/db";
import { queueTrackLater, queueTrackNext } from "./operations";
import { useShortcutInstalled } from "./useShortcutInstalled";
import { useQueuedFlash } from "../hooks/useQueuedFlash";
import { showInstallAlert, showUpdateAlert } from "./play-next-later-state";
import { SavePlaylistAction } from "./CreateQueuePlaylistForm";
import { LibraryTrackActions } from "./LibraryTrackActions";
import { ShareActions } from "../lib/share";

export function QueueTrackItem({
  track,
  rowId,
  index,
  sectionSize,
  sectionPrefix,
  queue,
  playMode,
  onMoveUp,
  onMoveDown,
  onMoveToTop,
  onShufflePlayingNext,
  onShuffleContinuePlaying,
  onRefresh,
}: {
  track: QueueTrack;
  rowId: string;
  index: number;
  sectionSize: number;
  sectionPrefix: string;
  queue: QueueState | null;
  playMode: PlayMode;
  onMoveUp: (rowId: string, sectionPrefix: MovableSection) => void;
  onMoveDown: (rowId: string, sectionPrefix: MovableSection) => void;
  onMoveToTop: (rowId: string, sectionPrefix: MovableSection) => void;
  onShufflePlayingNext: () => Promise<void>;
  onShuffleContinuePlaying: () => Promise<void>;
  onRefresh: () => Promise<void>;
}) {
  const isHistory = sectionPrefix === "hist";
  const isAutoplay = sectionPrefix === "auto";
  const { artworkUrl, isCloud } = useTrackArtwork(track.title, track.artist, track.album, track.albumId);
  const shortcutInstalled = useShortcutInstalled();

  const { isQueued, flashQueued } = useQueuedFlash();

  // Clear one queue section (Playing Next / Continue Playing / History) behind
  // a confirm — destructive, and History is irreversible.
  const clearSectionWithConfirm = async (section: ClearableSection, label: string) => {
    const confirmed = await confirmAlert({
      title: `Clear ${label}?`,
      message:
        section === "hist"
          ? "This permanently clears your play history and can't be undone."
          : `This removes every track from ${label}.`,
      primaryAction: { title: `Clear ${label}`, style: Alert.ActionStyle.Destructive },
    });
    if (!confirmed) return;
    const ok = await clearSection(section);
    await showToast(
      ok
        ? { style: Toast.Style.Success, title: `Cleared ${label}` }
        : { style: Toast.Style.Failure, title: `Couldn't Clear ${label}` },
    );
    onRefresh();
  };

  const SECTION_LABELS: Record<string, string> = {
    pn: "Playing Next",
    cp: "Continue Playing",
    auto: "Autoplay",
    hist: "History",
  };
  const sectionLabel = SECTION_LABELS[sectionPrefix] ?? "Queue";

  // Each row offers only its own section's Clear action, so they can all
  // share one shortcut without conflict. (A row only exists when its section
  // is non-empty, so no extra emptiness check is needed.) Autoplay is absent:
  // DACP accepts a clear for it but silently ignores it, so offering the
  // action would just report a success that didn't happen. Removing its
  // tracks one at a time does work, so the Remove action stays.
  const clearTargets: Record<string, ClearableSection> = { pn: "manu", cp: "main", hist: "hist" };
  const clearTarget = clearTargets[sectionPrefix];

  const queueElsewhere = async (mode: "next" | "later") => {
    const persistentId = await lookupPersistentId(track.title, track.artist, track.album);
    if (!persistentId) {
      // Only true stream tracks miss now — library and extended tracks both
      // resolve (the drainer source-scopes extended ids itself).
      // User state, not an error: only stream-only tracks fail to resolve.
      await showToast({
        style: Toast.Style.Failure,
        title: "Can't Queue This Track",
        message: "It's a stream-only track that isn't in your library or playlists.",
      });
      return;
    }
    // Promoting out of Continue Playing means moving the track, so drop the
    // original. Autoplay rows are only suggestions — Music.app rebuilds that
    // list on its own, so leave it alone and just add to the real queue.
    if (sectionPrefix === "cp") {
      await removeTrack(track.ceQI);
      onRefresh();
    }
    // Optimistic: flash the "Queued" tag immediately to confirm the action was received.
    // If the underlying queue op fails, surface the error via a toast so the failure
    // isn't silent (the optimistic flash will still have shown briefly).
    const op = mode === "next" ? queueTrackNext(persistentId) : queueTrackLater(persistentId);
    flashQueued();
    op.catch(async (err) => {
      await showToast({
        style: Toast.Style.Failure,
        title: `Couldn't Queue "${track.title}"`,
        message: err instanceof Error ? err.message : String(err),
      });
    });
  };

  // Build the two queue-elsewhere actions once, then order them per playMode below.
  const playNextAction = (
    <Action
      key="play-next"
      title="Play Next"
      icon={Icon.ArrowRightCircle}
      shortcut={{ modifiers: ["cmd", "shift"], key: "n" }}
      onAction={() => queueElsewhere("next")}
    />
  );
  const playLaterAction = (
    <Action
      key="play-later"
      title="Play Later"
      icon={Icon.Clock}
      shortcut={{ modifiers: ["cmd", "shift"], key: "l" }}
      onAction={() => queueElsewhere("later")}
    />
  );
  const orderedQueueActions =
    playMode === "play-later" ? [playLaterAction, playNextAction] : [playNextAction, playLaterAction];

  return (
    <List.Item
      id={rowId}
      key={rowId}
      icon={artworkUrl ? { source: artworkUrl } : isCloud ? Icon.Cloud : Icon.Music}
      title={track.title}
      subtitle={track.artist}
      accessories={[
        { text: track.duration > 0 ? formatDuration(track.duration / 1000) : undefined },
        { text: track.album || undefined },
        ...(isQueued ? [{ tag: { value: "✓ Queued", color: Color.Green } }] : []),
      ]}
      actions={
        <ActionPanel>
          {!isHistory && index > 0 && (
            <Action
              title="Move up"
              icon={Icon.ArrowUp}
              shortcut={{ modifiers: ["cmd", "shift"], key: "arrowUp" }}
              onAction={() => onMoveUp(rowId, sectionPrefix as MovableSection)}
            />
          )}
          {!isHistory && index < sectionSize - 1 && (
            <Action
              title="Move Down"
              icon={Icon.ArrowDown}
              shortcut={{ modifiers: ["cmd", "shift"], key: "arrowDown" }}
              onAction={() => onMoveDown(rowId, sectionPrefix as MovableSection)}
            />
          )}
          {!isHistory && index > 0 && (
            <Action
              title="Move to Top"
              icon={Icon.ArrowUpCircle}
              shortcut={{ modifiers: ["cmd", "shift"], key: "t" }}
              onAction={() => onMoveToTop(rowId, sectionPrefix as MovableSection)}
            />
          )}
          {sectionPrefix === "pn" && sectionSize >= 2 && (
            <Action
              title="Shuffle Playing Next"
              icon={Icon.Shuffle}
              shortcut={{ modifiers: ["cmd", "shift"], key: "m" }}
              onAction={() => onShufflePlayingNext()}
            />
          )}
          {sectionPrefix === "cp" && sectionSize >= 2 && (
            <Action
              title="Shuffle Continue Playing"
              icon={Icon.Shuffle}
              shortcut={{ modifiers: ["cmd", "shift"], key: "m" }}
              onAction={() => onShuffleContinuePlaying()}
            />
          )}
          {(sectionPrefix === "cp" || isHistory || isAutoplay) &&
            (shortcutInstalled === "not-installed" ? (
              <Action
                key="enable-queue-shortcut"
                title="Enable Play Next & Play Later"
                icon={Icon.PlusCircle}
                onAction={() => showInstallAlert()}
              />
            ) : shortcutInstalled === "outdated" ? (
              // "outdated" hides Play Next/Later — versioned names mean the
              // older copy in Shortcuts.app doesn't match UNIFIED_SHORTCUT,
              // so a queue invocation would fail. Surface only the Update
              // action; user must update before queueing again.
              <Action
                key="update-queue-shortcut"
                title="Update Play Next & Play Later Shortcut"
                icon={Icon.Download}
                onAction={() => showUpdateAlert()}
              />
            ) : (
              orderedQueueActions
            ))}
          <LibraryTrackActions title={track.title} artist={track.artist} album={track.album} />
          <ShareActions title={track.title} artist={track.artist} type="song" albumTitle={track.album} />
          <Action
            title={`Remove from ${sectionLabel}`}
            icon={Icon.Trash}
            style={Action.Style.Destructive}
            shortcut={{ modifiers: ["cmd"], key: "backspace" }}
            onAction={async () => {
              const success = await removeTrack(track.ceQI);
              if (success) {
                await showToast({ style: Toast.Style.Success, title: `Removed: ${track.title}` });
              }
              onRefresh();
            }}
          />
          {clearTarget && (
            <Action
              title={`Clear ${sectionLabel}`}
              icon={Icon.XMarkCircle}
              style={Action.Style.Destructive}
              shortcut={{ modifiers: ["cmd", "shift"], key: "backspace" }}
              onAction={() => clearSectionWithConfirm(clearTarget, sectionLabel)}
            />
          )}
          <SavePlaylistAction queue={queue} />
          <Action
            title="Refresh Queue"
            icon={Icon.ArrowClockwise}
            shortcut={{ modifiers: ["cmd"], key: "r" }}
            onAction={onRefresh}
          />
        </ActionPanel>
      }
    />
  );
}
