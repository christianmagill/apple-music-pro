import { runAppleScript } from "@raycast/utils";
import { TIMEOUT, escapeForAppleScript } from "./core";
import { findSourcePlaylistIds } from "../db/reads";

/**
 * Permanently delete tracks from the user's Music.app library. Music.app
 * routes the underlying audio file to the Trash according to the user's
 * "When deleting tracks" preference (Settings > Files). Operation is
 * batched into a single AppleScript with a `try` wrapper per ID so a
 * missing track skips silently rather than aborting the whole batch.
 *
 * Caller must confirm with the user before invoking this — there is no
 * undo from the extension's side.
 */
export async function revealTrackInMusic(persistentId: string): Promise<void> {
  const script = `
    tell application "Music"
      activate
      if (count of windows) is 0 then make new browser window
      try
        set targetTrack to (first track of playlist "Library" whose persistent ID is "${persistentId}")
        reveal targetTrack
      end try
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

/** Reveal an extended track (songs.inLibrary = 0) in Music.app. Not reachable
 * via `playlist "Library"`, so it's revealed inside the first containing
 * playlist that still resolves — which is also where the user would expect to
 * land, since a playlist is the only place the track exists. */
export async function revealExtendedTrackInMusic(persistentId: string): Promise<void> {
  const candidates = await findSourcePlaylistIds(persistentId);
  if (candidates.length === 0) return;
  const plList = candidates.map((id) => `"${id}"`).join(", ");
  const script = `
    tell application "Music"
      activate
      if (count of windows) is 0 then make new browser window
      set plIds to {${plList}}
      repeat with plId in plIds
        try
          reveal (first track of (first playlist whose persistent ID is plId) whose persistent ID is "${persistentId}")
          return
        end try
      end repeat
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

export async function revealAlbumInMusic(albumTitle: string, artist: string): Promise<void> {
  const escapedTitle = escapeForAppleScript(albumTitle);
  const escapedArtist = escapeForAppleScript(artist);
  const script = `
    tell application "Music"
      activate
      if (count of windows) is 0 then make new browser window
      try
        set targetTrack to (first track of playlist "Library" whose album is "${escapedTitle}" and artist is "${escapedArtist}")
        reveal targetTrack
      end try
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

export async function revealPlaylistInMusic(name: string): Promise<void> {
  const escaped = escapeForAppleScript(name);
  const script = `
    tell application "Music"
      reveal playlist "${escaped}"
      activate
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

export async function lookupSongInLibrary(
  title: string,
  artist: string,
  albumTitle?: string,
): Promise<{
  id: string;
  title: string;
  artist: string;
  album: string;
  albumId: string;
  trackNumber: number | null;
  discNumber: number | null;
  duration: number | null;
  rating: number;
  isLoved: number;
  playCount: number;
}> {
  const escapedTitle = escapeForAppleScript(title);
  const escapedArtist = escapeForAppleScript(artist);
  const albumFilter = albumTitle ? ` and album is "${escapeForAppleScript(albumTitle)}"` : "";
  const script = `
    tell application "Music"
      set t to first track of playlist "Library" whose name is "${escapedTitle}" and artist is "${escapedArtist}"${albumFilter}
      set pid to persistent ID of t
      set albumPid to ""
      try
        set albumPid to persistent ID of (first track of playlist "Library" whose album is (album of t) and artist is "${escapedArtist}")
      end try
      set props to {pid, name of t, artist of t, album of t, albumPid, track number of t, disc number of t, duration of t, rating of t, favorited of t, played count of t}
      set output to ""
      repeat with i from 1 to count of props
        if i > 1 then set output to output & "|||"
        set output to output & (item i of props as text)
      end repeat
      return output
    end tell
  `;
  const result = await runAppleScript(script, { timeout: TIMEOUT });
  const parts = result.split("|||");
  return {
    id: parts[0],
    title: parts[1],
    artist: parts[2],
    album: parts[3],
    albumId: parts[4] || parts[0],
    trackNumber: parts[5] ? parseInt(parts[5]) : null,
    discNumber: parts[6] ? parseInt(parts[6]) : null,
    duration: parts[7] ? parseFloat(parts[7]) : null,
    rating: parseInt(parts[8]) || 0,
    isLoved: parts[9] === "true" ? 1 : 0,
    playCount: parseInt(parts[10]) || 0,
  };
}

export async function lookupAlbumTracksInLibrary(
  albumTitle: string,
  artist: string,
): Promise<{
  albumId: string;
  tracks: Array<{
    id: string;
    title: string;
    artist: string;
    album: string;
    albumId: string;
    trackNumber: number | null;
    discNumber: number | null;
    duration: number | null;
    rating: number;
    isLoved: number;
    playCount: number;
  }>;
}> {
  const escapedAlbum = escapeForAppleScript(albumTitle);
  const escapedArtist = escapeForAppleScript(artist);
  const script = `
    tell application "Music"
      set albumTracks to every track of playlist "Library" whose album is "${escapedAlbum}" and artist is "${escapedArtist}"
      set output to ""
      repeat with t in albumTracks
        if output is not "" then set output to output & "###"
        set props to {persistent ID of t, name of t, artist of t, album of t, track number of t, disc number of t, duration of t, rating of t, favorited of t, played count of t}
        set line_out to ""
        repeat with i from 1 to count of props
          if i > 1 then set line_out to line_out & "|||"
          set line_out to line_out & (item i of props as text)
        end repeat
        set output to output & line_out
      end repeat
      return output
    end tell
  `;
  const result = await runAppleScript(script, { timeout: TIMEOUT });
  if (!result) return { albumId: "", tracks: [] };

  const trackStrings = result.split("###");
  let albumId = "";
  const tracks = trackStrings.map((trackStr) => {
    const parts = trackStr.split("|||");
    const id = parts[0];
    if (!albumId) albumId = id; // Use first track's persistent ID as album ID proxy
    return {
      id,
      title: parts[1],
      artist: parts[2],
      album: parts[3],
      albumId: "", // Will be set after we determine albumId
      trackNumber: parts[4] ? parseInt(parts[4]) : null,
      discNumber: parts[5] ? parseInt(parts[5]) : null,
      duration: parts[6] ? parseFloat(parts[6]) : null,
      rating: parseInt(parts[7]) || 0,
      isLoved: parts[8] === "true" ? 1 : 0,
      playCount: parseInt(parts[9]) || 0,
    };
  });

  // Set albumId on all tracks (use a hash of album+artist as a stable ID)
  const stableAlbumId = albumId;
  tracks.forEach((t) => (t.albumId = stableAlbumId));

  return { albumId: stableAlbumId, tracks };
}
