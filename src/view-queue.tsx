import { Action, ActionPanel, Icon, List, open } from "@raycast/api";
import { useJobNotices } from "./hooks/useJobNotices";
import { isDacpAvailable } from "./queue/dacp/client";
import type { NowPlaying, QueueTrack } from "./queue/dacp/types";
import { usePlayMode } from "./lib/play-mode";
import { useQueueState } from "./queue/useQueueState";
import { useTrackArtwork } from "./queue/useTrackArtwork";
import { QueueTrackItem } from "./queue/QueueTrackItem";
import { SavePlaylistAction } from "./queue/CreateQueuePlaylistForm";
import { ShortcutUpdateGate } from "./components/ShortcutUpdateGate";
import { LibraryTrackActions } from "./queue/LibraryTrackActions";
import { ShareActions } from "./lib/share";

function NowPlayingSection({
  np,
  queue,
  onRefresh,
}: {
  np: NowPlaying;
  queue: ReturnType<typeof useQueueState>["queue"];
  onRefresh: () => Promise<void>;
}) {
  // Shared with QueueTrackItem: local album artwork when in the library, else
  // the iTunes cloud lookup for catalog tracks (which have no albumId).
  const { artworkUrl } = useTrackArtwork(np.title, np.artist, np.album, np.albumId);
  return (
    <List.Section title="Now Playing">
      <List.Item
        id="now-playing"
        icon={artworkUrl ? { source: artworkUrl } : Icon.Play}
        title={np.title}
        subtitle={np.artist}
        accessories={[{ text: np.album || undefined }]}
        actions={
          <ActionPanel>
            <LibraryTrackActions title={np.title} artist={np.artist} album={np.album} isNowPlaying />
            <ShareActions title={np.title} artist={np.artist} type="song" albumTitle={np.album} />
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
    </List.Section>
  );
}

function QueueListView() {
  // Uncontrolled selection — we don't pass selectedItemId to <List>. Raycast
  // owns cursor position naturally. We do pass onSelectionChange to record
  // cursor moves for diagnostics and to reset the idle timeout. The stable
  // row-id reconciler (queue/row-ids.ts) keeps the same id attached to the
  // same logical track across DACP refreshes, so Raycast's id-matching keeps
  // the cursor on the right row through track-end shifts and shuffle
  // permutations even without explicit selection control. handleMoveToTop
  // intentionally pins the cursor visually by NOT moving its rowId with the
  // track (see the helper inside the hook).
  const [playMode] = usePlayMode();
  const {
    queue,
    rowIds,
    isLoading,
    onSelectionChange,
    handleMoveUp,
    handleMoveDown,
    handleMoveToTop,
    handleShufflePlayingNext,
    handleShuffleContinuePlaying,
    handleRefresh,
  } = useQueueState();

  if (!queue && !isLoading) {
    return (
      <List>
        <List.EmptyView
          title="Cannot Connect to Music App"
          description="Make sure the Apple Music app is currently open and running. If it's already open, try restarting it to refresh the connection."
        />
      </List>
    );
  }

  const np = queue?.nowPlaying ?? null;
  const pn: QueueTrack[] = queue?.playingNext ?? [];
  const cp: QueueTrack[] = queue?.continuePlaying ?? [];
  // Music.app's Autoplay lookahead — what it'll keep playing once the queue
  // runs out. Sits below the real queue and above History because that's its
  // place in playback order: after everything queued, before anything played.
  const auto: QueueTrack[] = queue?.autoplay ?? [];
  const hist: QueueTrack[] = queue?.history ?? [];

  return (
    <List isLoading={isLoading} searchBarPlaceholder="Filter queue..." onSelectionChange={onSelectionChange}>
      {np && <NowPlayingSection np={np} queue={queue} onRefresh={handleRefresh} />}
      {pn.length > 0 && (
        <List.Section title="Playing Next" subtitle={`${pn.length} tracks`}>
          {pn.map((track, i) => {
            // Fallback id covers the brief window during a state transition
            // where rowIds.pn could be shorter than pn (defensive; the
            // useQueueState commit paths keep them aligned).
            const rowId = rowIds.pn[i] ?? `pn-fallback-${i}`;
            return (
              <QueueTrackItem
                key={rowId}
                rowId={rowId}
                track={track}
                index={i}
                sectionSize={pn.length}
                sectionPrefix="pn"
                queue={queue}
                playMode={playMode}
                onMoveUp={handleMoveUp}
                onMoveDown={handleMoveDown}
                onMoveToTop={handleMoveToTop}
                onShufflePlayingNext={handleShufflePlayingNext}
                onShuffleContinuePlaying={handleShuffleContinuePlaying}
                onRefresh={handleRefresh}
              />
            );
          })}
        </List.Section>
      )}
      {cp.length > 0 && (
        <List.Section title="Continue Playing" subtitle={`${cp.length} tracks`}>
          {cp.map((track, i) => {
            const rowId = rowIds.cp[i] ?? `cp-fallback-${i}`;
            return (
              <QueueTrackItem
                key={rowId}
                rowId={rowId}
                track={track}
                index={i}
                sectionSize={cp.length}
                sectionPrefix="cp"
                queue={queue}
                playMode={playMode}
                onMoveUp={handleMoveUp}
                onMoveDown={handleMoveDown}
                onMoveToTop={handleMoveToTop}
                onShufflePlayingNext={handleShufflePlayingNext}
                onShuffleContinuePlaying={handleShuffleContinuePlaying}
                onRefresh={handleRefresh}
              />
            );
          })}
        </List.Section>
      )}
      {auto.length > 0 && (
        <List.Section title="Autoplay" subtitle={`${auto.length} tracks`}>
          {auto.map((track, i) => {
            const rowId = rowIds.auto[i] ?? `auto-fallback-${i}`;
            return (
              <QueueTrackItem
                key={rowId}
                rowId={rowId}
                track={track}
                index={i}
                sectionSize={auto.length}
                sectionPrefix="auto"
                queue={queue}
                playMode={playMode}
                onMoveUp={handleMoveUp}
                onMoveDown={handleMoveDown}
                onMoveToTop={handleMoveToTop}
                onShufflePlayingNext={handleShufflePlayingNext}
                onShuffleContinuePlaying={handleShuffleContinuePlaying}
                onRefresh={handleRefresh}
              />
            );
          })}
        </List.Section>
      )}
      {hist.length > 0 && (
        <List.Section title="History" subtitle={`${hist.length} tracks`}>
          {hist.map((track, i) => {
            const rowId = rowIds.hist[i] ?? `hist-fallback-${i}`;
            return (
              <QueueTrackItem
                key={rowId}
                rowId={rowId}
                track={track}
                index={i}
                sectionSize={hist.length}
                sectionPrefix="hist"
                queue={queue}
                playMode={playMode}
                onMoveUp={handleMoveUp}
                onMoveDown={handleMoveDown}
                onMoveToTop={handleMoveToTop}
                onShufflePlayingNext={handleShufflePlayingNext}
                onShuffleContinuePlaying={handleShuffleContinuePlaying}
                onRefresh={handleRefresh}
              />
            );
          })}
        </List.Section>
      )}
      {!np && pn.length === 0 && cp.length === 0 && auto.length === 0 && hist.length === 0 && !isLoading && (
        <List.EmptyView title="Queue is empty" description="Play some music and add tracks to your queue." />
      )}
    </List>
  );
}

export default function ViewQueue() {
  useJobNotices();

  if (!isDacpAvailable()) {
    return (
      <List>
        <List.EmptyView
          title="Home Sharing Required"
          description={
            'To manage your queue, enable Home Sharing. Go to System Settings > General > Sharing, turn on "Media Sharing", click the (ⓘ) icon, and enter your Apple ID.'
          }
          actions={
            <ActionPanel>
              <Action
                title="Open Sharing Settings"
                icon={Icon.Gear}
                onAction={() => open("x-apple.systempreferences:com.apple.Sharing-Settings.extension")}
              />
            </ActionPanel>
          }
        />
      </List>
    );
  }

  return (
    <ShortcutUpdateGate>
      <QueueListView />
    </ShortcutUpdateGate>
  );
}
