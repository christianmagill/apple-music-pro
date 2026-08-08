import { Action, ActionPanel, Clipboard, Icon, Toast, open, showToast } from "@raycast/api";
import { isCatalogUrl, resolveLinks } from "./catalog-links";

interface ShareProps {
  title: string;
  artist: string;
  appleMusicUrl?: string;
  type: "song" | "album";
  albumTitle?: string;
}

function buildAppleMusicSearchUrl(query: string): string {
  return `https://music.apple.com/us/search?term=${encodeURIComponent(query)}`;
}

// Spotify's web search supports the same field operators as their API
// (track:, artist:, album:), and they pass through the URL path. Using
// them makes the fallback search result page much more precise than the
// flat `${artist} ${title}` query — the canonical track surfaces first
// instead of getting buried under tribute albums and karaoke covers.
// Including `album:` when we have it narrows further still (e.g. picks the
// canonical "...And Then There Was X" entry of "Party Up" over the dozens
// of compilation reuses).
function buildSpotifySearchUrl(title: string, artist: string, albumTitle?: string): string {
  const cleanTitle = title.replace(/"/g, "").trim();
  const cleanArtist = artist.replace(/"/g, "").trim();
  const cleanAlbum = albumTitle?.replace(/"/g, "").trim() ?? "";
  const parts = [`track:"${cleanTitle}"`, `artist:"${cleanArtist}"`];
  if (cleanAlbum) parts.push(`album:"${cleanAlbum}"`);
  return `https://open.spotify.com/search/${encodeURIComponent(parts.join(" "))}`;
}

function buildSongLinkUrl(appleMusicUrl: string): string {
  return `https://song.link/${encodeURIComponent(appleMusicUrl)}`;
}

// Lazy resolver — only called from action handlers, so the iTunes/Odesli
// round-trip happens on user click rather than on every list-item focus.
// Returns BOTH the canonical resolved URLs (which may be empty if Odesli
// missed) and the search-shape fallbacks (always populated).
async function resolve(props: ShareProps): Promise<{
  amUrl: string;
  spotifyUrl: string;
  amIsCatalog: boolean;
  spotifyIsCatalog: boolean;
}> {
  const { title, artist, type, albumTitle, appleMusicUrl } = props;
  const searchAmUrl = buildAppleMusicSearchUrl(`${artist} ${title}`);
  const searchSpotifyUrl = buildSpotifySearchUrl(title, artist, type === "song" ? albumTitle : undefined);

  const links = await resolveLinks(title, artist, type, albumTitle, appleMusicUrl);
  const amIsCatalog = !!links.appleMusicUrl && isCatalogUrl(links.appleMusicUrl);
  const spotifyIsCatalog = !!links.spotifyUrl && isCatalogUrl(links.spotifyUrl);

  return {
    amUrl: amIsCatalog ? links.appleMusicUrl : searchAmUrl,
    spotifyUrl: spotifyIsCatalog ? links.spotifyUrl : searchSpotifyUrl,
    amIsCatalog,
    spotifyIsCatalog,
  };
}

async function runWithToast<T>(loadingTitle: string, successTitle: string, fn: () => Promise<T>): Promise<T | null> {
  const toast = await showToast({ style: Toast.Style.Animated, title: loadingTitle });
  try {
    const result = await fn();
    toast.style = Toast.Style.Success;
    toast.title = successTitle;
    return result;
  } catch (e) {
    toast.style = Toast.Style.Failure;
    toast.title = e instanceof Error ? e.message : "Failed";
    return null;
  }
}

export function ShareActions(props: ShareProps) {
  const { type } = props;

  return (
    <ActionPanel.Submenu title={`Share ${type === "song" ? "Song" : "Album"}`} icon={Icon.Link}>
      <Action
        title="Copy Universal Link"
        icon={Icon.Link}
        onAction={async () => {
          await runWithToast("Resolving link…", "Universal link copied", async () => {
            const { amUrl, amIsCatalog } = await resolve(props);
            // song.link wrappers only make sense on a real catalog URL; if
            // the caller's AM resolution missed, fall back to the AM URL
            // directly so the user still gets *something* useful.
            const url = amIsCatalog ? buildSongLinkUrl(amUrl) : amUrl;
            await Clipboard.copy(url);
          });
        }}
      />
      <Action
        title="Copy Apple Music Link"
        icon={Icon.Music}
        onAction={async () => {
          await runWithToast("Resolving link…", "Apple Music link copied", async () => {
            const { amUrl } = await resolve(props);
            await Clipboard.copy(amUrl);
          });
        }}
      />
      <Action
        title="Copy Spotify Link"
        icon={Icon.Globe}
        onAction={async () => {
          await runWithToast("Resolving link…", "Spotify link copied", async () => {
            const { spotifyUrl } = await resolve(props);
            await Clipboard.copy(spotifyUrl);
          });
        }}
      />
      <Action
        title="Open Universal Link"
        icon={Icon.Link}
        onAction={async () => {
          await runWithToast("Resolving link…", "Opened universal link", async () => {
            const { amUrl, amIsCatalog } = await resolve(props);
            await open(amIsCatalog ? buildSongLinkUrl(amUrl) : amUrl);
          });
        }}
      />
      <Action
        title="Open in Apple Music"
        icon={Icon.Music}
        onAction={async () => {
          await runWithToast("Resolving link…", "Opened in Apple Music", async () => {
            const { amUrl } = await resolve(props);
            await open(amUrl);
          });
        }}
      />
      <Action
        title="Open in Spotify"
        icon={Icon.Globe}
        onAction={async () => {
          await runWithToast("Resolving link…", "Opened in Spotify", async () => {
            const { spotifyUrl } = await resolve(props);
            await open(spotifyUrl);
          });
        }}
      />
    </ActionPanel.Submenu>
  );
}
