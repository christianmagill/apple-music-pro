import { Action, ActionPanel, Detail, Icon, LocalStorage, showToast, Toast, useNavigation } from "@raycast/api";
import { useJobNotices } from "./hooks/useJobNotices";
import { executeSQL, usePromise } from "@raycast/utils";
import { useCallback, useEffect, useState } from "react";
import { ShortcutUpdateGate } from "./components/ShortcutUpdateGate";
import { PlaylistPicker } from "./components/PlaylistPicker";
import { FavoriteAction, RatingSubmenu } from "./components/RatingActions";
import { getCurrentTrack, playSongRow, revealExtendedTrackInMusic, revealTrackInMusic } from "./lib/applescript";
import { toggleAlbumFavorited } from "./lib/album-actions";
import { cacheExists, escapeSQL, getLibraryDbPath } from "./lib/db";
import { formatDuration, ratingAccessory } from "./lib/format";
import { ShareActions } from "./lib/share";
import { getAlbumTracks, TrackList } from "./lib/shared-components";
import type { SongRow } from "./lib/types";
import {
  CHAIN_ORDER,
  clearLyricsCacheForTrack,
  fetchLyricsEntries,
  getChainOrder,
  getEntryPin,
  getSourceInfo,
  isSourceEnabled,
  setEntryPin,
  type LyricsCandidate,
  type LyricsResult,
  type LyricsSource,
  type SyncedLine,
} from "./lyrics/orchestrator";
import { confirmPlayWillClearQueue } from "./queue/play-warning";
import { showInstallAlert, showUpdateAlert } from "./queue/play-next-later-state";
import { queueTrackLater, queueTrackNext, fireQueueDispatch } from "./queue/operations";
import { useShortcutInstalled } from "./queue/useShortcutInstalled";

const dbPath = getLibraryDbPath();
const POLL_INTERVAL_MS = 1000;
const SIDEBAR_VISIBLE_KEY = "view-current-song.sidebar-visible";

// ============================================================
// Lyrics rendering helpers
// ============================================================

function findCurrentLineIndex(lines: SyncedLine[], position: number): number {
  let idx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].ts <= position) idx = i;
    else break;
  }
  return idx;
}

function renderHeader(track: { name: string; artist: string; album: string }): string {
  return `# ${track.name}\n### ${track.artist} — ${track.album}\n\n`;
}

/** Highlight the active line via Markdown bold + italic (***text***).
 * Distinctive visual weight without pushing the line start, so it doesn't
 * force an extra word-wrap the way a leading `▶` prefix did. */
function highlightActiveLine(text: string): string {
  return `***${text}***`;
}

function renderSynced(lines: SyncedLine[], currentIdx: number, livePosition: boolean): string {
  return lines
    .map((line, i) => {
      const text = line.text.trim();
      if (!text) return "";
      return livePosition && i === currentIdx ? highlightActiveLine(text) : text;
    })
    .join("\n\n");
}

function renderPlain(plain: string): string {
  return plain
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join("\n\n");
}

function renderEmptyStateBody(chainOrder: LyricsSource[]): string {
  const sources = chainOrder.filter((s) => s !== "none" && isSourceEnabled(s));
  if (sources.length <= 1) {
    const name = sources[0] ? getSourceInfo(sources[0]).displayName : "the lyrics source";
    return `_No lyrics found for this track._\n\nChecked ${name}.`;
  }
  const list = sources.map((s) => {
    const info = getSourceInfo(s);
    return `- **${info.displayName}**${info.country ? ` (${info.country})` : ""}`;
  });
  return "_No lyrics found for this track._\n\nSources checked:\n\n" + list.join("\n");
}

function renderBody(
  lyrics: LyricsResult,
  position: number,
  livePosition: boolean,
  chainOrder: LyricsSource[],
): { body: string; isSynced: boolean } {
  if (lyrics.instrumental) {
    return { body: "_Instrumental_", isSynced: false };
  }
  if (lyrics.synced && lyrics.synced.length > 0) {
    const idx = findCurrentLineIndex(lyrics.synced, position);
    return { body: renderSynced(lyrics.synced, idx, livePosition), isSynced: livePosition };
  }
  if (lyrics.plain) {
    return { body: renderPlain(lyrics.plain), isSynced: false };
  }
  return { body: renderEmptyStateBody(chainOrder), isSynced: false };
}

function sourceLabel(source: LyricsSource, isSynced: boolean): string {
  if (source === "none") return "—";
  const info = getSourceInfo(source);
  const country = info.country === "Local" ? "local" : info.country;
  const synced = isSynced ? " (synced)" : "";
  return `${info.displayName}${synced} · ${country}`;
}

/** Sidebar line describing the current entry among the source's candidates, so
 * a user cycling entries can see why one might be off (wrong length/version). */
function entryContextLabel(c: LyricsCandidate, index: number, total: number): string {
  const dur = c.durationSec ? ` · ${formatDuration(c.durationSec)}` : "";
  const kind = c.synced && c.synced.length > 0 ? "synced" : "plain";
  const album = c.albumName ? ` · ${c.albumName}` : "";
  return `${index + 1} / ${total}${dur} · ${kind}${album}`;
}

// ============================================================
// Sidebar visibility (persisted via LocalStorage)
// ============================================================

function useSidebarVisible(): [boolean, () => void] {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    LocalStorage.getItem<string>(SIDEBAR_VISIBLE_KEY).then((v) => {
      if (v === "false") setVisible(false);
    });
  }, []);
  const toggle = useCallback(() => {
    setVisible((prev) => {
      const next = !prev;
      LocalStorage.setItem(SIDEBAR_VISIBLE_KEY, String(next));
      return next;
    });
  }, []);
  return [visible, toggle];
}

// ============================================================
// SongDetail — the merged details + lyrics view
// ============================================================

export function SongDetail({
  song,
  livePosition,
  initialPosition,
  onTrackChanged,
}: {
  song: SongRow;
  livePosition: boolean;
  initialPosition?: number;
  /** Called when the live-poll detects the currently-playing track has changed.
   * Parent is expected to re-resolve the SongRow and bump the `key` prop so
   * this component remounts cleanly with the new song. */
  onTrackChanged?: (next: { persistentId: string; position: number }) => void;
}) {
  const [sidebarVisible, toggleSidebar] = useSidebarVisible();
  // Rating / favorite live here rather than in LibraryActions so the metadata
  // sidebar and the action panel read the same optimistic value — otherwise a
  // rate/favorite updates Music.app but the sidebar keeps showing the stale
  // value it was mounted with. Seeded once: a different song always arrives as
  // a fresh mount (the current-song view keys on persistentId, every other
  // caller pushes a new instance), and re-seeding from a later prop update
  // would clobber a just-applied rating with the staler cached row.
  const [isLoved, setIsLoved] = useState(!!song.isLoved);
  const [rating, setRating] = useState(song.rating ?? 0);
  const [forcedSource, setForcedSource] = useState<LyricsSource | undefined>(undefined);
  const [entryIndex, setEntryIndex] = useState(0);
  const {
    isLoading: lyricsLoading,
    data,
    revalidate,
  } = usePromise(
    async (forced: LyricsSource | undefined) => {
      return fetchLyricsEntries(song.title, song.artist, song.album, song.duration ?? 0, forced);
    },
    [forcedSource],
  );
  const entries = data?.entries ?? [];
  const activeSource = data?.source ?? "none";

  // When the candidate list (re)loads for this track/source, jump to the
  // remembered entry if its id is still present, else the best auto-pick (0).
  // Keyed on `data`, so a user's manual cycling within the same list isn't
  // clobbered by a re-render.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const list = data?.entries ?? [];
      if (!list.length) {
        setEntryIndex(0);
        return;
      }
      const pinnedId = await getEntryPin(song.title, song.artist, song.album);
      if (cancelled) return;
      const idx = pinnedId ? list.findIndex((e) => e.id === pinnedId) : -1;
      setEntryIndex(idx >= 0 ? idx : 0);
    })();
    return () => {
      cancelled = true;
    };
  }, [data, song.title, song.artist, song.album]);

  // Polling does double duty when livePosition=true: (1) advance the position
  // counter for synced-line highlighting, (2) detect track changes so the
  // parent can remount us with the new song. getCurrentTrack covers both in
  // one AppleScript spawn. Errors are swallowed — when Music.app stops or
  // becomes unreachable, we keep showing the last known track rather than
  // tearing down the view.
  const [position, setPosition] = useState(initialPosition ?? 0);
  useEffect(() => {
    if (!livePosition) return;
    const interval = setInterval(async () => {
      try {
        const next = await getCurrentTrack();
        if (next.persistentId !== song.id) {
          onTrackChanged?.({ persistentId: next.persistentId, position: next.position });
          return;
        }
        setPosition(next.position);
      } catch {
        // Music.app stopped or unreachable — stay on the current track.
      }
    }, POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [livePosition, song.id, onTrackChanged]);

  const header = renderHeader({ name: song.title, artist: song.artist, album: song.album });

  const currentEntry = entries[entryIndex] ?? entries[0];
  const entryHasContent = !!(currentEntry?.synced?.length || currentEntry?.plain);
  const safeLyrics: LyricsResult = currentEntry
    ? {
        plain: currentEntry.plain,
        synced: currentEntry.synced,
        // Only surface the "instrumental" body when there's genuinely nothing
        // to show — a karaoke entry is flagged instrumental but has real words.
        instrumental: currentEntry.instrumental && !entryHasContent,
        source: activeSource,
      }
    : { plain: null, synced: null, instrumental: false, source: "none" };
  // While lyrics are still being fetched, render the header + a "looking up"
  // placeholder for the body but otherwise show the full Detail so the metadata
  // sidebar appears immediately. The provider waterfall can take several
  // seconds; making the user wait for the whole chain before seeing any of the
  // song info feels broken.
  const { body, isSynced } = lyricsLoading
    ? {
        body: forcedSource ? `_Looking up on ${getSourceInfo(forcedSource).displayName}…_` : "_Looking up lyrics…_",
        isSynced: false,
      }
    : renderBody(safeLyrics, position, livePosition, getChainOrder());

  const switchSourceItems = CHAIN_ORDER.filter((s) => isSourceEnabled(s) || s === forcedSource);
  const stars = Math.round((rating || 0) / 20);
  const hasLyricsText = !!(safeLyrics.synced || safeLyrics.plain);

  return (
    <Detail
      isLoading={lyricsLoading}
      navigationTitle={isSynced ? `${song.title} (synced)` : song.title}
      markdown={`${header}${body}`}
      metadata={
        sidebarVisible ? (
          <Detail.Metadata>
            <Detail.Metadata.Label title="Artist" text={song.artist} />
            <Detail.Metadata.Label title="Album" text={song.album} />
            {(song.duration ?? 0) > 0 && (
              <Detail.Metadata.Label title="Duration" text={formatDuration(song.duration ?? 0)} />
            )}
            {livePosition && <Detail.Metadata.Label title="Position" text={formatDuration(position)} />}
            <Detail.Metadata.Label title="Rating" text={stars > 0 ? ratingAccessory(stars * 20) : "Not rated"} />
            <Detail.Metadata.Label title="Favorited" text={isLoved ? "Yes" : "No"} />
            <Detail.Metadata.Separator />
            <Detail.Metadata.Label
              title="Lyrics Source"
              text={lyricsLoading ? "Looking up…" : sourceLabel(safeLyrics.source, isSynced)}
            />
            {forcedSource && !lyricsLoading && <Detail.Metadata.Label title="Mode" text="Forced (Switch Source)" />}
            {!lyricsLoading && !livePosition && safeLyrics.synced && (
              <Detail.Metadata.Label title="Mode" text="Static (track not playing)" />
            )}
            {!lyricsLoading && entries.length > 1 && currentEntry && (
              <Detail.Metadata.Label title="Entry" text={entryContextLabel(currentEntry, entryIndex, entries.length)} />
            )}
          </Detail.Metadata>
        ) : undefined
      }
      actions={
        <ActionPanel>
          <SidebarToggleAction visible={sidebarVisible} onToggle={toggleSidebar} />
          <ActionPanel.Section title="Library">
            <LibraryActions
              song={song}
              livePosition={livePosition}
              isLoved={isLoved}
              onLovedChanged={setIsLoved}
              rating={rating}
              onRated={setRating}
            />
          </ActionPanel.Section>
          <ActionPanel.Section title="Lyrics">
            {switchSourceItems.length > 1 && (
              <ActionPanel.Submenu
                title="Switch Lyrics Source"
                icon={Icon.RotateAntiClockwise}
                shortcut={{ modifiers: ["cmd", "shift"], key: "s" }}
              >
                {switchSourceItems.map((s) => {
                  const info = getSourceInfo(s);
                  const isCurrent = forcedSource === s || (forcedSource === undefined && safeLyrics.source === s);
                  return (
                    <Action
                      key={s}
                      title={`${info.displayName} (${info.country})${isCurrent ? " — current" : ""}`}
                      icon={isCurrent ? Icon.Check : Icon.Circle}
                      onAction={() => setForcedSource(s)}
                    />
                  );
                })}
                <Action
                  title="Auto (Best Available)"
                  icon={forcedSource === undefined ? Icon.Check : Icon.Stars}
                  onAction={() => setForcedSource(undefined)}
                />
              </ActionPanel.Submenu>
            )}
            {entries.length > 1 && (
              <Action
                title={`Next Lyrics Entry (${entryIndex + 1}/${entries.length})`}
                icon={Icon.Repeat}
                shortcut={{ modifiers: ["cmd", "shift"], key: "]" }}
                onAction={() => {
                  const next = (entryIndex + 1) % entries.length;
                  setEntryIndex(next);
                  // Remember wherever the user stops — pin the entry's stable id.
                  void setEntryPin(song.title, song.artist, song.album, entries[next].id);
                }}
              />
            )}
            {hasLyricsText && (
              <Action.CopyToClipboard
                title="Copy Lyrics"
                icon={Icon.Clipboard}
                shortcut={{ modifiers: ["cmd", "shift"], key: "c" }}
                content={
                  safeLyrics.synced && safeLyrics.synced.length > 0
                    ? safeLyrics.synced.map((l) => l.text).join("\n")
                    : (safeLyrics.plain ?? "")
                }
              />
            )}
            <Action
              title="Refresh Lyrics"
              icon={Icon.ArrowClockwise}
              shortcut={{ modifiers: ["cmd"], key: "r" }}
              onAction={async () => {
                const toast = await showToast({ style: Toast.Style.Animated, title: "Refreshing lyrics…" });
                await clearLyricsCacheForTrack(song.title, song.artist, song.album);
                await revalidate();
                await toast.hide();
              }}
            />
          </ActionPanel.Section>
        </ActionPanel>
      }
    />
  );
}

function SidebarToggleAction({ visible, onToggle }: { visible: boolean; onToggle: () => void }) {
  return (
    <Action
      title={visible ? "Hide Sidebar" : "Show Sidebar"}
      icon={visible ? Icon.EyeDisabled : Icon.Eye}
      onAction={onToggle}
    />
  );
}

// ============================================================
// Library section — ordered to match the user-facing spec.
// Play actions only render when the song isn't currently playing
// (livePosition=false), i.e. when entering this view from a list item.
// ============================================================

function LibraryActions({
  song,
  livePosition,
  isLoved,
  onLovedChanged,
  rating,
  onRated,
}: {
  song: SongRow;
  livePosition: boolean;
  isLoved: boolean;
  onLovedChanged: (next: boolean) => void;
  rating: number;
  onRated: (next: number) => void;
}) {
  const { push } = useNavigation();

  const { data: albumLovedData } = usePromise(
    async (id: string) => {
      const rows = await executeSQL<{ isLoved: number }>(
        dbPath,
        `SELECT isLoved FROM albums WHERE id = '${escapeSQL(id)}'`,
      );
      return rows[0]?.isLoved === 1;
    },
    [song.albumId],
    { execute: !!song.albumId },
  );
  const [isAlbumLovedLocal, setIsAlbumLovedLocal] = useState<boolean | undefined>(undefined);
  const isAlbumLoved = isAlbumLovedLocal ?? albumLovedData;

  // Extended tracks (inLibrary = 0): rating / album favoriting can't reach
  // them (rating is scripting-refused on shared tracks); favoriting works via
  // source-playlist scoping — same gating as SongItemActions.
  const isExtended = song.inLibrary === 0;
  return (
    <>
      {!livePosition && <PlayActionsForNonPlayingSong song={song} />}
      <FavoriteAction songId={song.id} isLoved={isLoved} isExtended={isExtended} onChanged={onLovedChanged} />
      {!isExtended && <RatingSubmenu songId={song.id} rating={rating} onRated={onRated} />}
      {song.albumId && !isExtended && (
        <Action
          title={isAlbumLoved ? "Unfavorite Album" : "Favorite Album"}
          icon={isAlbumLoved ? Icon.HeartDisabled : Icon.Heart}
          onAction={async () => {
            const newState = !isAlbumLoved;
            setIsAlbumLovedLocal(newState);
            await toggleAlbumFavorited(song.albumId, newState);
          }}
        />
      )}
      <Action
        title="Add to Playlist"
        icon={Icon.PlusCircle}
        shortcut={{ modifiers: ["cmd", "shift"], key: "+" }}
        onAction={() => push(<PlaylistPicker song={song} />)}
      />
      {song.album && !isExtended && (
        <Action
          title="View Album"
          icon={Icon.Cd}
          shortcut={{ modifiers: ["cmd", "shift"], key: "a" }}
          onAction={async () => {
            const tracks = await getAlbumTracks(song.albumId, song.album);
            push(<TrackList tracks={tracks} title={song.album} />);
          }}
        />
      )}
      <Action
        title="Open in Music"
        icon={Icon.Music}
        shortcut={{ modifiers: ["cmd", "shift"], key: "o" }}
        onAction={async () => {
          await (isExtended ? revealExtendedTrackInMusic(song.id) : revealTrackInMusic(song.id));
        }}
      />
      <ShareActions title={song.title} artist={song.artist} type="song" albumTitle={song.album} />
    </>
  );
}

function PlayActionsForNonPlayingSong({ song }: { song: SongRow }) {
  const shortcutInstalled = useShortcutInstalled();

  const playAction = (
    <Action
      key="play"
      title="Play"
      icon={Icon.Play}
      shortcut={{ modifiers: ["cmd", "shift"], key: "p" }}
      onAction={async () => {
        if (!(await confirmPlayWillClearQueue())) return;
        await playSongRow(song);
        await showToast({ style: Toast.Style.Success, title: `Playing: ${song.title}` });
      }}
    />
  );

  if (shortcutInstalled === "not-installed") {
    return (
      <>
        {playAction}
        <Action
          key="enable-queue-shortcut"
          title="Enable Play Next & Play Later"
          icon={Icon.PlusCircle}
          onAction={() => showInstallAlert()}
        />
      </>
    );
  }
  if (shortcutInstalled === "outdated") {
    return (
      <>
        {playAction}
        <Action
          key="update-queue-shortcut"
          title="Update Play Next & Play Later Shortcut"
          icon={Icon.Download}
          onAction={() => showUpdateAlert()}
        />
      </>
    );
  }
  return (
    <>
      {playAction}
      <Action
        key="play-next"
        title="Play Next"
        icon={Icon.Forward}
        shortcut={{ modifiers: ["cmd", "shift"], key: "n" }}
        onAction={() => fireQueueDispatch(() => queueTrackNext(song.id))}
      />
      <Action
        key="play-later"
        title="Play Later"
        icon={Icon.Clock}
        shortcut={{ modifiers: ["cmd", "shift"], key: "l" }}
        onAction={() => fireQueueDispatch(() => queueTrackLater(song.id))}
      />
    </>
  );
}

// ============================================================
// Default export — global "View Current Song" command entry point
// ============================================================

export default function ViewCurrentSong() {
  useJobNotices();
  return (
    <ShortcutUpdateGate>
      <ViewCurrentSongInner />
    </ShortcutUpdateGate>
  );
}

interface LiveTrack {
  persistentId: string;
  name: string;
  artist: string;
  album: string;
  duration: number;
  position: number;
  rating: number;
  loved: boolean;
}

function syntheticSongRow(track: LiveTrack): SongRow {
  return {
    id: track.persistentId,
    title: track.name,
    artist: track.artist,
    album: track.album,
    albumId: "",
    trackNumber: null,
    discNumber: null,
    duration: track.duration,
    rating: track.rating,
    isLoved: track.loved ? 1 : 0,
    playCount: 0,
    lastPlayedDate: null,
    dateAdded: null,
  };
}

export function ViewCurrentSongInner() {
  // Initial fetch of the currently-playing track. Subsequent updates come from
  // SongDetail's poll tick via the onTrackChanged callback below.
  const { isLoading: initialLoading, data: initialTrack } = usePromise(getCurrentTrack);
  const [liveTrack, setLiveTrack] = useState<LiveTrack | null>(null);

  useEffect(() => {
    if (initialTrack) setLiveTrack(initialTrack);
  }, [initialTrack]);

  // Look up the full SongRow for whatever track is currently playing. Re-fires
  // whenever the persistentId changes, so a track change drives a fresh DB
  // read in parallel with the SongDetail remount.
  const { data: songRow } = usePromise(
    async (persistentId: string) => {
      // Extended tracks resolve too — LibraryActions gates rate/favorite/album
      // per-row on inLibrary, so an extended current track gets a real detail
      // view with the actions that apply to it.
      const rows = await executeSQL<SongRow>(
        dbPath,
        `SELECT * FROM songs WHERE id = '${escapeSQL(persistentId)}' LIMIT 1`,
      );
      return rows[0] ?? null;
    },
    [liveTrack?.persistentId ?? ""],
    { execute: !!liveTrack?.persistentId && cacheExists() },
  );

  const handleTrackChanged = useCallback(({ persistentId, position }: { persistentId: string; position: number }) => {
    // We get the bare-minimum shape from the poll callback. Fill in the rest
    // by re-fetching the full track once — the SongRow usePromise above will
    // re-resolve in parallel, and SongDetail remounts as soon as we update
    // state with the new persistentId.
    getCurrentTrack()
      .then((next) => setLiveTrack(next))
      .catch(() => {
        // Race: track changed and then Music stopped before we could re-fetch.
        // Best effort — keep the partial we have so the view doesn't blank out.
        setLiveTrack((prev) => (prev ? { ...prev, persistentId, position } : prev));
      });
  }, []);

  if (!liveTrack && !initialLoading) {
    return <Detail markdown={"# Nothing playing\n\nStart a track in Music.app, then re-open this command."} />;
  }
  if (!liveTrack) {
    return <Detail isLoading markdown="" />;
  }

  // Prefer the DB-resolved SongRow when it matches the current track (it may
  // briefly lag behind during a track change while the new SELECT is in
  // flight); fall back to a synthetic row built from the live track info.
  const song: SongRow = songRow && songRow.id === liveTrack.persistentId ? songRow : syntheticSongRow(liveTrack);

  return (
    <SongDetail
      key={liveTrack.persistentId}
      song={song}
      livePosition={true}
      initialPosition={liveTrack.position}
      onTrackChanged={handleTrackChanged}
    />
  );
}
