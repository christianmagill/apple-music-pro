import { useEffect, useState } from "react";
import { Cache } from "@raycast/api";

// Cloud (Apple Music catalog) artwork via the iTunes Search API, for queue
// tracks not in the local library (no albumId — see enrichAlbumIds, which
// recovers a local albumId first when the album IS in the library). Two
// strategies, album-first:
//
//   1. Album search (entity=album, term="album artist") — PREFERRED for catalog
//      tracks. The album name in `ceQP` is Apple's canonical string, so it
//      matches Apple's own catalog reliably; it's the right granularity
//      (artwork is per-album); and one lookup serves every track on the album.
//      Cached by album+artist, so a 12-track album = 1 request.
//   2. Track search (entity=song, term="title artist") — FALLBACK only, used
//      when there's no album string or the album search found no match.
//      Decorated titles ("(feat. …)") match unreliably — that's exactly why
//      this is the fallback, not the primary. Cached by title+artist+album.
//
// Persistent Raycast Cache so URLs survive process restarts. Misses aren't
// cached, so a failed lookup retries next time.
const artworkCache = new Cache({ namespace: "cloud-artwork" });

const albumKeyOf = (album: string, artist: string) => `album\0${album}\0${artist}`;
const trackKeyOf = (title: string, artist: string, album: string) => `${title}\0${artist}\0${album}`;

// Fold for album comparison: lowercase, drop everything but alphanumerics so
// punctuation / spacing / unicode-dash drift between Music's string and iTunes'
// collectionName doesn't block a match.
function foldAlbum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

interface ITunesResult {
  artworkUrl100?: string;
  collectionName?: string;
}

async function search(
  entity: "album" | "song",
  term: string,
  limit: number,
  signal: AbortSignal,
): Promise<ITunesResult[]> {
  const res = await fetch(
    `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=${entity}&limit=${limit}`,
    {
      signal,
    },
  );
  const data = (await res.json()) as { results?: ITunesResult[] };
  return data.results ?? [];
}

// The result whose collectionName matches the track's album. Exact fold-match
// first, then only "result name CONTAINS ours" (so "Liberation 2" matches a
// "Liberation 2 (Deluxe Edition)" result). Deliberately NOT the reverse
// direction: "Liberation" must never match a "Liberation 2" track — that
// reverse-containment is how numbered sequels get the wrong cover. Returns
// undefined when nothing matches; callers decide whether to fall back.
function matchAlbum(results: ITunesResult[], album: string): string | undefined {
  const withArt = results.filter((r) => r.artworkUrl100);
  const target = foldAlbum(album);
  if (!target) return undefined;
  const exact = withArt.find((r) => r.collectionName && foldAlbum(r.collectionName) === target);
  if (exact) return exact.artworkUrl100;
  const contains = withArt.find((r) => r.collectionName && foldAlbum(r.collectionName).includes(target));
  return contains?.artworkUrl100;
}

export function useCloudArtwork(title: string, artist: string, album: string, isCloud: boolean): string | undefined {
  const albumKey = albumKeyOf(album, artist);
  const trackKey = trackKeyOf(title, artist, album);
  const [url, setUrl] = useState<string | undefined>(() => {
    if (!isCloud) return undefined;
    return (album ? artworkCache.get(albumKey) : undefined) || artworkCache.get(trackKey) || undefined;
  });

  useEffect(() => {
    if (!isCloud || (!title && !album)) return;
    const cached = (album ? artworkCache.get(albumKey) : undefined) || artworkCache.get(trackKey);
    if (cached) {
      setUrl(cached);
      return;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    (async () => {
      try {
        // 1. Album search (preferred) — only accept a real album match so we
        // never grab a different release.
        if (album) {
          const albumArt = matchAlbum(await search("album", `${album} ${artist}`, 10, controller.signal), album);
          if (albumArt) {
            artworkCache.set(albumKey, albumArt);
            setUrl(albumArt);
            return;
          }
        }
        // 2. Track-search fallback: album-matched result if present, else the
        // first result with art (last-resort, may be a wrong release).
        if (title) {
          const results = await search("song", `${title} ${artist}`, 25, controller.signal);
          const trackArt = matchAlbum(results, album) ?? results.find((r) => r.artworkUrl100)?.artworkUrl100;
          if (trackArt) {
            artworkCache.set(trackKey, trackArt);
            setUrl(trackArt);
          }
        }
      } catch {
        // aborted (unmount/timeout) or network error — leave url as-is
      } finally {
        clearTimeout(timeout);
      }
    })();
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [title, artist, album, isCloud, albumKey, trackKey]);

  return url;
}
