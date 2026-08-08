import {
  Icon,
  MenuBarExtra,
  environment,
  getPreferenceValues,
  open,
  LaunchType,
  launchCommand,
  WindowManagement,
} from "@raycast/api";
import { useCachedPromise } from "@raycast/utils";
import { getMenuBarState, tellMusic, setSongFavorited, resumePlayback } from "./lib/applescript";
import { updateSongFavoritedInDb } from "./lib/db";
import { useTrackArtwork } from "./queue/useTrackArtwork";

interface Preferences {
  showArtist: boolean;
  maxTitleLength: string;
  maxTitleLengthExternal: string;
  hideWhenIdle: boolean;
}

export default function MenuBarPlayer() {
  const { showArtist, maxTitleLength, maxTitleLengthExternal, hideWhenIdle } = getPreferenceValues<Preferences>();

  const { data: desktops } = useCachedPromise(() => WindowManagement.getDesktops(), [], {
    keepPreviousData: true,
  });
  const activeWidth = desktops?.find((d) => d.active)?.size.width ?? 0;
  const isExternal = activeWidth > 1800;
  const maxLen = parseInt(isExternal ? maxTitleLengthExternal : maxTitleLength) || 30;

  const {
    data: state,
    isLoading,
    mutate,
  } = useCachedPromise(getMenuBarState, [], {
    keepPreviousData: true,
  });

  // Shared with the queue views: local album artwork when known, else iTunes
  // cloud lookup. getMenuBarState already recovers albumId for catalog-played
  // library tracks, so local artwork wins whenever the album is in the library.
  const { artworkUrl } = useTrackArtwork(state?.name ?? "", state?.artist ?? "", state?.album ?? "", state?.albumId);
  const menuBarIcon = artworkUrl ? { source: artworkUrl } : Icon.Music;

  function truncate(text: string, max: number) {
    return text.length > max ? text.slice(0, max - 1) + "…" : text;
  }

  const loved = state?.loved ? "♡ " : "";
  const title = state
    ? truncate(showArtist ? `${loved}${state.name} - ${state.artist}` : `${loved}${state.name}`, maxLen)
    : undefined;

  const tooltip = state ? `${state.name} — ${state.artist} — ${state.album}` : "Not Playing";

  async function handlePlayPause() {
    if (!state) return;
    await mutate(tellMusic("playpause"), {
      optimisticUpdate: () => ({
        ...state,
        playerState: state.playerState === "playing" ? ("paused" as const) : ("playing" as const),
      }),
    });
  }

  // Resumes in place rather than replacing Up Next the way `play <item>` does
  // (see queue/play-warning.ts). `resumePlayback` also covers the state this
  // menu actually appears in — stopped, where a bare `play` does nothing at all
  // even with a queue waiting.
  async function handleIdlePlay() {
    await resumePlayback();
    await mutate();
  }

  async function handleNext() {
    await tellMusic("next track");
    await mutate();
  }

  async function handlePrevious() {
    await tellMusic("previous track");
    await mutate();
  }

  async function handleFavorite() {
    if (!state) return;
    const newLoved = !state.loved;
    await mutate(setSongFavorited(state.persistentId, newLoved), {
      optimisticUpdate: () => ({ ...state, loved: newLoved }),
    });
    // Write-through to library.db like RatingActions does, so search shows
    // the new state immediately instead of waiting for change detection.
    // No-ops harmlessly when the current track isn't a library row
    // (catalog urlTrack).
    updateSongFavoritedInDb(state.persistentId, newLoved).catch(() => {});
  }

  async function handleViewCurrentSong() {
    try {
      await launchCommand({ name: "view-current-song", type: LaunchType.UserInitiated });
    } catch {
      await open(
        `raycast://extensions/${environment.ownerOrAuthorName}/${environment.extensionName}/view-current-song`,
      );
    }
  }

  async function handleViewQueue() {
    try {
      await launchCommand({ name: "view-queue", type: LaunchType.UserInitiated });
    } catch {
      await open(`raycast://extensions/${environment.ownerOrAuthorName}/${environment.extensionName}/view-queue`);
    }
  }

  if (!state && !isLoading) {
    if (hideWhenIdle) return null;
    return (
      <MenuBarExtra icon={menuBarIcon} tooltip="Not Playing">
        <MenuBarExtra.Section title="Controls">
          <MenuBarExtra.Item icon={Icon.Play} title="Play" onAction={handleIdlePlay} />
        </MenuBarExtra.Section>
        <MenuBarExtra.Section title="Actions">
          <MenuBarExtra.Item icon={Icon.List} title="View Queue" onAction={handleViewQueue} />
        </MenuBarExtra.Section>
      </MenuBarExtra>
    );
  }

  return (
    <MenuBarExtra icon={menuBarIcon} title={title} tooltip={tooltip} isLoading={isLoading}>
      {state && (
        <>
          <MenuBarExtra.Section title="Track Info">
            <MenuBarExtra.Item icon={Icon.Music} title={state.name} />
            <MenuBarExtra.Item icon={Icon.Person} title={state.artist} />
            <MenuBarExtra.Item icon={Icon.Cd} title={state.album} />
          </MenuBarExtra.Section>

          <MenuBarExtra.Section title="Controls">
            <MenuBarExtra.Item
              icon={state.playerState === "playing" ? Icon.Pause : Icon.Play}
              title={state.playerState === "playing" ? "Pause" : "Play"}
              onAction={handlePlayPause}
            />
            <MenuBarExtra.Item icon={Icon.Forward} title="Next Track" onAction={handleNext} />
            <MenuBarExtra.Item icon={Icon.Rewind} title="Previous Track" onAction={handlePrevious} />
          </MenuBarExtra.Section>

          <MenuBarExtra.Section title="Actions">
            <MenuBarExtra.Item
              icon={state.loved ? Icon.HeartDisabled : Icon.Heart}
              title={state.loved ? "Unfavorite" : "Favorite"}
              onAction={handleFavorite}
            />
            <MenuBarExtra.Item icon={Icon.Eye} title="View Current Song" onAction={handleViewCurrentSong} />
            <MenuBarExtra.Item icon={Icon.List} title="View Queue" onAction={handleViewQueue} />
          </MenuBarExtra.Section>
        </>
      )}
    </MenuBarExtra>
  );
}
