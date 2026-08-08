import { useRef, useState, useCallback, useEffect } from "react";
import { executeSQL } from "@raycast/utils";
import { Cache, getPreferenceValues } from "@raycast/api";
import { getLibraryDbPath, getArtworkDirPath, cacheExists, escapeSQL } from "./db";
import type { Preferences } from "./types";
import fs from "fs";
import path from "path";

// Read once at module level — getAlbumArtworkUrl runs per row in long
// tracklists, and calling getPreferenceValues per row added allocation
// pressure against Raycast's 100MB pagination cap. Same pattern as
// UnifiedSearchView.tsx (playAlbumsInOrder, autoShufflePlaylists). Trade-off:
// toggling the preference requires reopening the command, which matches the
// rest of the codebase.
const ARTWORK_DISABLED = !getPreferenceValues<Preferences>().displayAlbumArtwork;

// Persistent path cache keyed by albumId. Value is the resolved file path.
// Survives process restarts. LRU eviction handles long-tail growth
// automatically.
//
// NO negative entries: under the sync delta path, a db row can appear
// seconds-to-minutes before its artwork does — a cached miss then hid the
// cover forever (observed
// 2026-07-29: delta-added LP1 blank despite the file existing). A miss now
// costs one existsSync per render (~µs); old "" entries fall through the
// truthiness check and self-heal.
const albumArtworkCache = new Cache({ namespace: "album-artwork" });

/** Resolve an album's artwork file path by id. Sync, file-system-only — no
 * SQL anywhere in the lookup. Swift writes artwork during sync as
 * `<artworkDir>/<albumId>.jpg`, so the path is fully derivable from the
 * id. Returns undefined when the file doesn't exist or artwork is
 * disabled. */
export function getAlbumArtworkUrl(albumId: string | undefined): string | undefined {
  if (!albumId || ARTWORK_DISABLED) return undefined;

  const cached = albumArtworkCache.get(albumId);
  if (cached) {
    // Validate the cached path still resolves — Rebuild Artwork can wipe
    // files while the cache still believes they exist.
    if (fs.existsSync(cached)) return cached;
    albumArtworkCache.remove(albumId);
  }

  const dir = getArtworkDirPath();
  const jpg = path.join(dir, `${albumId}.jpg`);
  if (fs.existsSync(jpg)) {
    albumArtworkCache.set(albumId, jpg);
    return jpg;
  }
  return undefined;
}

// In-memory cache for artist-artwork lookups (Discogs-fetched files + the
// most-played-album fallback). Album artwork uses its own Cache above.
const artistArtworkCache = new Map<string, string>();

// Playlist row artwork needs no hook anymore: search rows carry the first
// track's albumId (PlaylistRow.artworkAlbumId), so callers resolve it with
// getAlbumArtworkUrl directly.

export function useArtistArtwork(artistName: string | undefined, aliasNames?: string[]): string | undefined {
  const lookupKey = !ARTWORK_DISABLED && artistName ? `artist:${artistName}` : undefined;

  const [url, setUrl] = useState<string | undefined>(() => {
    if (!lookupKey) return undefined;
    const cached = artistArtworkCache.get(lookupKey);
    return cached || undefined;
  });

  const lookupKeyRef = useRef(lookupKey);
  lookupKeyRef.current = lookupKey;
  // Stable string version of the alias list for useCallback's dep array.
  // Object/array identity is unstable across renders from the caller's
  // `artist.aliasNames`, but the contents are; comparing the joined string
  // avoids needless refetches.
  const aliasKey = (aliasNames ?? []).join("|");

  const fetchArtwork = useCallback(async () => {
    if (!lookupKey || !artistName || !cacheExists()) return;
    const cached = artistArtworkCache.get(lookupKey);
    if (cached !== undefined) {
      setUrl(cached || undefined);
      return;
    }

    try {
      // Artist artwork isn't stored anywhere in the local iTunes library, so we
      // either fetch from Discogs (if a token is configured) or fall back to the
      // most-played album's cover as a stand-in. The Discogs path goes through
      // the artist-detail endpoint because the basic search returns landscape
      // band photos; only the detail "images" array gives us square-ish options.
      const { discogsToken } = getPreferenceValues<Preferences>();
      if (discogsToken) {
        const sanitizedName = artistName.replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();
        const artworkDir = getArtworkDirPath();
        const cachedPath = path.join(artworkDir, `artist-${sanitizedName}.jpg`);

        if (fs.existsSync(cachedPath)) {
          artistArtworkCache.set(lookupKey, cachedPath);
          if (lookupKeyRef.current === lookupKey) setUrl(cachedPath);
          return;
        }

        try {
          const headers = { "User-Agent": "AppleMusicPro/1.0" };
          const response = await fetch(
            `https://api.discogs.com/database/search?q=${encodeURIComponent(artistName)}&type=artist&token=${discogsToken}`,
            { headers },
          );
          if (response.ok) {
            const data = (await response.json()) as {
              results?: { id?: number; cover_image?: string; thumb?: string }[];
            };
            const firstResult = data.results?.[0];
            if (firstResult) {
              let imageUrl: string | undefined;

              // Try to get a square image from the artist detail endpoint
              if (firstResult.id) {
                try {
                  const detailResponse = await fetch(`https://api.discogs.com/artists/${firstResult.id}`, {
                    headers: { ...headers, Authorization: `Discogs token=${discogsToken}` },
                  });
                  if (detailResponse.ok) {
                    const detail = (await detailResponse.json()) as {
                      images?: { type: string; uri: string; uri150: string; width: number; height: number }[];
                    };
                    if (detail.images && detail.images.length > 0) {
                      const candidates = detail.images
                        .filter((img) => img.width >= 150 && img.height >= 150)
                        .map((img) => ({
                          ...img,
                          aspectScore: Math.abs(img.width / img.height - 1),
                        }))
                        .sort((a, b) => {
                          // Prefer square-ish images (aspect ratio ≤ 1.3), then primary type as tiebreaker
                          const aGood = a.aspectScore <= 0.3;
                          const bGood = b.aspectScore <= 0.3;
                          if (aGood !== bGood) return aGood ? -1 : 1;
                          if (a.type === "primary" && b.type !== "primary") return -1;
                          if (b.type === "primary" && a.type !== "primary") return 1;
                          return a.aspectScore - b.aspectScore;
                        });
                      if (candidates.length > 0) {
                        imageUrl = candidates[0].uri;
                      }
                    }
                  }
                } catch {
                  // Fall through to thumb/cover_image fallback
                }
              }

              // Fallback chain: thumb (150x150 square) → cover_image. Discogs
              // returns "spacer.gif" as a placeholder when no real image exists,
              // so filter that out instead of caching a useless transparent pixel.
              if (!imageUrl && firstResult.thumb && !firstResult.thumb.includes("spacer.gif")) {
                imageUrl = firstResult.thumb;
              }
              if (!imageUrl && firstResult.cover_image && !firstResult.cover_image.includes("spacer.gif")) {
                imageUrl = firstResult.cover_image;
              }

              if (imageUrl) {
                const imgResponse = await fetch(imageUrl, { headers });
                if (imgResponse.ok) {
                  const buffer = Buffer.from(await imgResponse.arrayBuffer());
                  fs.writeFileSync(cachedPath, buffer);
                  artistArtworkCache.set(lookupKey, cachedPath);
                  if (lookupKeyRef.current === lookupKey) setUrl(cachedPath);
                  return;
                }
              }
            }
          }
        } catch {
          // Fall through to album artwork fallback
        }
      }

      // Fallback: most-played album's artwork for this artist. SELECT just the
      // album id (not artworkUrl — that column is gone) and resolve the path
      // via getAlbumArtworkUrl. When an alias group is provided, expand the
      // search to every member name — without this, phantom-display aliases
      // like "Yasiin Bey" (all albums tagged "Mos Def") find zero rows.
      const allNames = aliasKey ? [artistName, ...aliasKey.split("|")] : [artistName];
      const placeholders = allNames.map((n) => `'${escapeSQL(n)}'`).join(",");
      const rows = await executeSQL<{ id: string }>(
        getLibraryDbPath(),
        `SELECT id FROM albums WHERE artist IN (${placeholders}) ORDER BY totalPlayCount DESC LIMIT 1`,
      );
      const albumId = rows[0]?.id;
      const resolved = albumId ? getAlbumArtworkUrl(albumId) : undefined;
      const result = resolved ?? "";
      artistArtworkCache.set(lookupKey, result);
      if (lookupKeyRef.current === lookupKey) {
        setUrl(result || undefined);
      }
    } catch {
      artistArtworkCache.set(lookupKey, "");
    }
  }, [lookupKey, artistName, aliasKey]);

  useEffect(() => {
    fetchArtwork();
  }, [fetchArtwork]);

  return url;
}

export function clearArtworkCache(): void {
  artistArtworkCache.clear();
  albumArtworkCache.clear();
}

export function clearArtistArtworkFiles(): void {
  const artworkDir = getArtworkDirPath();
  if (!fs.existsSync(artworkDir)) return;
  for (const file of fs.readdirSync(artworkDir)) {
    if (file.startsWith("artist-") && file.endsWith(".jpg")) {
      fs.unlinkSync(path.join(artworkDir, file));
    }
  }
}
