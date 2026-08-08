import {
  Action,
  ActionPanel,
  Color,
  Icon,
  List,
  Toast,
  getPreferenceValues,
  open,
  openExtensionPreferences,
  showToast,
} from "@raycast/api";
import { usePromise } from "@raycast/utils";
import { useJobNotices } from "./hooks/useJobNotices";
import { useEffect, useState } from "react";
import { findLibraryMatch } from "./lib/db";
import { GeniusSearchError, GeniusSearchHit, searchSongsByLyric } from "./lyrics/genius-search";
import { SongItemActionsWithAlbumLovedLookup } from "./components/ItemActions";
import { ShareActions } from "./lib/share";
import { resolveLinks } from "./lib/catalog-links";
import { ListPlayModeDropdown, usePlayMode } from "./lib/play-mode";
import { LyricSearchDebugActions } from "./lyrics/debug-log";
import { useShortcutInstalled, type ShortcutInstalledStatus } from "./queue/useShortcutInstalled";
import type { Preferences, SongRow } from "./lib/types";

// Wait this long after the user stops typing before firing a Genius query.
// Genius's free tier doesn't publish a hard QPS limit, but it's friendlier
// to wait for a settled phrase than to fire on every keystroke. 400ms is
// the same range as Raycast's built-in `throttle` on List.
const DEBOUNCE_MS = 400;

interface ResultItem {
  hit: GeniusSearchHit;
  libraryMatch?: SongRow;
}

export default function FindSongByLyrics() {
  useJobNotices();
  const { geniusToken } = getPreferenceValues<Preferences>();
  const tokenSet = !!geniusToken?.trim();

  if (!tokenSet) {
    return (
      <List>
        <List.EmptyView
          icon={Icon.Key}
          title="Genius Token Required"
          description="Add your free API token in Extension Preferences (⌘ ⇧ ,) to use this feature."
          actions={
            <ActionPanel>
              <Action title="Open Extension Preferences" icon={Icon.Gear} onAction={openExtensionPreferences} />
            </ActionPanel>
          }
        />
      </List>
    );
  }

  return <SearchView token={geniusToken!} />;
}

function SearchView({ token }: { token: string }) {
  const { debugMode } = getPreferenceValues<Preferences>();
  const shortcutInstalled = useShortcutInstalled();
  const [searchText, setSearchText] = useState("");
  const [debounced, setDebounced] = useState("");
  const [mode, setMode] = usePlayMode();

  useEffect(() => {
    const handle = setTimeout(() => setDebounced(searchText.trim()), DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [searchText]);

  const { data, isLoading, error } = usePromise(
    async (q: string, t: string) => {
      const hits = await searchSongsByLyric(q, t);
      return Promise.all(
        hits.map(async (h) => ({
          hit: h,
          libraryMatch: (await findLibraryMatch(h.title, h.artist)) ?? undefined,
        })),
      );
    },
    [debounced, token],
    { execute: debounced.length > 0 },
  );

  const errorMessage = error
    ? error instanceof GeniusSearchError
      ? error.message
      : (error as Error).message || "Search failed."
    : undefined;
  const items = data ?? [];
  const showLoading = isLoading || (searchText.trim().length > 0 && searchText.trim() !== debounced);

  return (
    <List
      isLoading={showLoading}
      onSearchTextChange={setSearchText}
      searchBarPlaceholder="Type a lyric phrase or artist name..."
      searchBarAccessory={<ListPlayModeDropdown mode={mode} onChange={setMode} />}
    >
      {!debounced && (
        <List.EmptyView
          icon={Icon.MagnifyingGlass}
          title="Find Song by Lyrics"
          description="Search by a lyric phrase. Adding the artist's name helps, and minor typos are fine! Just remember to only type words you are sure about, as completely misheard lyrics won't return a match."
        />
      )}
      {debounced && errorMessage && (
        <List.EmptyView
          icon={Icon.ExclamationMark}
          title="Lyric Search Failed"
          description={errorMessage}
          actions={
            <ActionPanel>
              <Action title="Open Extension Preferences" icon={Icon.Gear} onAction={openExtensionPreferences} />
            </ActionPanel>
          }
        />
      )}
      {debounced && !errorMessage && !showLoading && items.length === 0 && (
        <List.EmptyView icon={Icon.MagnifyingGlass} title="No Matches" description="Try rephrasing the lyric." />
      )}
      {(() => {
        if (items.length === 0) return null;
        // Split into two sections: owned tracks first (more actionable —
        // full Play / Play Next / Play Later available), then catalog-only
        // hits. Within each group, preserve Genius's relevance ranking.
        const owned = items.filter((i) => i.libraryMatch);
        const other = items.filter((i) => !i.libraryMatch);
        return (
          <>
            {owned.length > 0 && (
              <List.Section
                title="In Your Library"
                subtitle={owned.length === 1 ? "1 match" : `${owned.length} matches`}
              >
                {owned.map((item, i) => (
                  <ResultListItem
                    key={`owned-${item.hit.id}-${i}`}
                    item={item}
                    mode={mode}
                    debugMode={debugMode}
                    shortcutInstalled={shortcutInstalled}
                    searchQuery={debounced}
                  />
                ))}
              </List.Section>
            )}
            {other.length > 0 && (
              <List.Section
                title="Other Matches"
                subtitle={other.length === 1 ? "1 from Genius" : `${other.length} from Genius`}
              >
                {other.map((item, i) => (
                  <ResultListItem
                    key={`other-${item.hit.id}-${i}`}
                    item={item}
                    mode={mode}
                    debugMode={debugMode}
                    shortcutInstalled={shortcutInstalled}
                    searchQuery={debounced}
                  />
                ))}
              </List.Section>
            )}
          </>
        );
      })()}
    </List>
  );
}

function ResultListItem({
  item,
  mode,
  debugMode,
  shortcutInstalled,
  searchQuery,
}: {
  item: ResultItem;
  mode: ReturnType<typeof usePlayMode>[0];
  debugMode: boolean;
  shortcutInstalled: ShortcutInstalledStatus;
  searchQuery: string;
}) {
  const inLibrary = !!item.libraryMatch;
  const accessories: List.Item.Accessory[] = [];
  if (inLibrary) accessories.push({ tag: { value: "In Library", color: Color.Green } });

  // Match-quality summary. Zero typos = all-exact match; typos > 0 means
  // the matcher had to stretch — useful signal for the user when scanning
  // a list of fuzzy results.
  const matchTag =
    item.hit.typos === 0
      ? { value: `${item.hit.exactWords} exact`, color: Color.Green }
      : { value: `${item.hit.exactWords} exact + ${item.hit.typos} typo`, color: Color.Yellow };
  accessories.push({ tag: matchTag });

  return (
    <List.Item
      title={item.hit.title}
      subtitle={item.hit.artist}
      accessories={accessories}
      icon={item.hit.artworkUrl ? { source: item.hit.artworkUrl } : Icon.Music}
      actions={
        <ActionPanel>
          {inLibrary ? (
            // For owned tracks, reuse the same actions panel the rest of the
            // app uses — gives Play / Play Next / Play Later in current-mode
            // order, plus View Song Details / Rate / Favorite / etc.
            <SongItemActionsWithAlbumLovedLookup
              song={item.libraryMatch!}
              mode={mode}
              shortcutInstalled={shortcutInstalled}
              hideViewDetails={false}
            />
          ) : (
            <CatalogActions hit={item.hit} />
          )}
          {debugMode && (
            <LyricSearchDebugActions hit={item.hit} libraryMatch={item.libraryMatch} searchQuery={searchQuery} />
          )}
        </ActionPanel>
      }
    />
  );
}

// Action panel for results that aren't in the local library. Resolves the
// track to its canonical Apple Music URL only when the user actually clicks
// "Open in Apple Music" — no eager fetch on focus. The deep link is the
// same iTunes Search-resolved URL with `https:` swapped to `music:` so
// Music.app picks it up via the OS URL scheme handler.
function CatalogActions({ hit }: { hit: GeniusSearchHit }) {
  return (
    <>
      <Action
        title="Open in Apple Music"
        icon={Icon.Music}
        onAction={async () => {
          const toast = await showToast({ style: Toast.Style.Animated, title: "Resolving link…" });
          const links = await resolveLinks(hit.title, hit.artist, "song", undefined);
          if (links.appleMusicUrl) {
            await open(links.appleMusicUrl.replace(/^https:/, "music:"));
            toast.style = Toast.Style.Success;
            toast.title = hit.title;
            toast.message = hit.artist;
          } else {
            const searchUrl = `https://music.apple.com/us/search?term=${encodeURIComponent(`${hit.artist} ${hit.title}`)}`;
            await open(searchUrl, "Music");
            toast.style = Toast.Style.Failure;
            toast.title = "Track not found — opened search";
          }
        }}
      />
      <Action.OpenInBrowser title="Open on Genius" url={hit.url} shortcut={{ modifiers: ["cmd"], key: "o" }} />
      <ShareActions title={hit.title} artist={hit.artist} type="song" />
      <Action.CopyToClipboard
        title="Copy Title and Artist"
        content={`${hit.title} — ${hit.artist}`}
        shortcut={{ modifiers: ["cmd", "shift"], key: "c" }}
      />
    </>
  );
}
