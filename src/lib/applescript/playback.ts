import { runAppleScript } from "@raycast/utils";
import type { ShuffleMode, SongRow } from "../types";
import { TIMEOUT, escapeForAppleScript, isMusicRunning } from "./core";
import { findSourcePlaylistIds, loadSongsByIds, lookupAlbumId } from "../db/reads";

/** Lightweight player-position read for use in polling loops (e.g. synced
 * lyrics highlighting). Returns seconds-into-track, or null if Music.app is
 * stopped or unreachable. Skips the metadata serialization that
 * `getCurrentTrack` does so it's cheap to call once a second. */
export async function getPlayerPosition(): Promise<number | null> {
  try {
    const result = await runAppleScript(
      `tell application "Music"\n  if player state is stopped then return ""\n  return (player position) as text\nend tell`,
      // Diagnostic: bumped from 5000 → 4000 to fingerprint our timeout
      // distinct from Raycast's internal 5000ms IPC default. If the
      // post-wake "Request timeout after Nms" error keeps reading 5000,
      // it's not coming from our code path.
      { timeout: 4000 },
    );
    if (!result) return null;
    const num = parseFloat(result);
    return Number.isFinite(num) ? num : null;
  } catch {
    return null;
  }
}

export async function playTrackById(persistentId: string): Promise<void> {
  const script = `
    tell application "Music"
      play (first track of playlist "Library" whose persistent ID is "${persistentId}")
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

/** Play an extended track (songs.inLibrary = 0). These don't exist in
 * `playlist "Library"`, so the track is resolved through a playlist that
 * contains it. Every candidate from the db is tried in order — the cached
 * membership can be stale for any single playlist (track removed since the
 * last rebuild), but a track that's still in ANY playlist plays. */
export async function playExtendedTrackById(persistentId: string): Promise<void> {
  const candidates = await findSourcePlaylistIds(persistentId);
  if (candidates.length === 0) throw new Error("Song not found in any playlist");
  const plList = candidates.map((id) => `"${id}"`).join(", ");
  const script = `
    tell application "Music"
      set plIds to {${plList}}
      repeat with plId in plIds
        try
          play (first track of (first playlist whose persistent ID is plId) whose persistent ID is "${persistentId}")
          return
        end try
      end repeat
      error "Song not found in any of its playlists"
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

/** Route a song play by its inLibrary flag: Library-scoped for library songs,
 * source-playlist-scoped for extended ones. Single entry point for every
 * "Play" action that holds a SongRow. */
export async function playSongRow(song: SongRow): Promise<void> {
  if (song.inLibrary === 0) return playExtendedTrackById(song.id);
  return playTrackById(song.id);
}

export async function playAlbumById(trackPersistentIds: string[], shuffle?: ShuffleMode): Promise<void> {
  if (trackPersistentIds.length === 0) throw new Error("No tracks to play");
  const idList = trackPersistentIds.map((id) => `"${id}"`).join(", ");
  const shuffleLines =
    shuffle === "on"
      ? "set shuffle enabled to true\nset shuffle mode to songs"
      : shuffle === "off"
        ? "set shuffle enabled to false"
        : "";
  // Marking the staging playlist `disliked` keeps Music.app's Genius / "Up Next"
  // suggestion engine from learning from these one-off plays — otherwise queueing
  // an album would pollute the user's recommendations.
  // Per-track try blocks: when a persistentId from our cached DB has been removed
  // from the user's library since the last sync, we skip that track instead of
  // aborting the whole queue operation.
  const script = `
    tell application "Music"
      set idList to {${idList}}
      if not (exists playlist "Raycast Queue") then
        set newPl to (make new playlist with properties {name:"Raycast Queue"})
        set disliked of newPl to true
      end if
      try
        delete every track of playlist "Raycast Queue"
      end try
      repeat with pid in idList
        try
          duplicate (first track of playlist "Library" whose persistent ID is pid) to playlist "Raycast Queue"
        end try
      end repeat
      ${shuffleLines}
      play playlist "Raycast Queue"
      ${shuffleLines}
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

/** Resume playback without disturbing the queue — the idle menu's Play.
 *
 * A targetless `play` is the right primitive here because it resumes in place
 * rather than replacing Up Next the way `play <item>` does. But it only works
 * when a current track exists: from a STOPPED player it is a no-op even with a
 * full Continue Playing queue, which is exactly the state the idle menu appears
 * in, so the button silently did nothing.
 *
 * `next track` fixes that by cuing the queue's next track — paused, leaving the
 * rest of the queue intact, and touching no play or skip counts — which gives
 * `play` something to resume. It is only sent when there is genuinely no
 * current track, since skipping one the user had cued would cost them their
 * place and bump its skip count. With nothing queued at all it is inert, and
 * the `play` below is then the same no-op it always was. */
export async function resumePlayback(): Promise<void> {
  const script = `
    tell application "Music"
      set hasTrack to true
      try
        get name of current track
      on error
        set hasTrack to false
      end try
      if not hasTrack then
        try
          next track
        end try
        repeat with i from 1 to 20
          try
            get name of current track
            set hasTrack to true
          end try
          if hasTrack then exit repeat
          delay 0.05
        end repeat
      end if
      play
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

export async function playPlaylistByName(name: string, shuffle?: ShuffleMode): Promise<void> {
  const escaped = escapeForAppleScript(name);

  // Two separate Music.app quirks make "shuffle this playlist" harder than it
  // looks. Both are measured, and neither is what it appears to be:
  //
  //   1. `set shuffle enabled to true` is a SILENT NO-OP while nothing has a
  //      playback context. It doesn't error — the value simply never changes.
  //      Turning shuffle OFF always works, so this is specific to enabling,
  //      which is intuitive enough: there's nothing to shuffle yet. Starting
  //      something first is the only way to make the setter take, and that is
  //      the prime's entire job.
  //   2. Even where it works, the false->true write takes 400-900ms to land.
  //      A `play` issued inside that window reads the OLD value and starts the
  //      playlist in track order.
  //
  // Quirk 2 is the one that actually breaks playback, and it is NOT
  // cold-specific: anyone whose global shuffle is off hits the same race on an
  // ordinary warm play, with no prime involved. Hence the poll — we wait for
  // the flag to read back true rather than trusting the write. It exits on the
  // first read when shuffle is already on, so warm plays pay nothing.
  //
  // The prime plays the target playlist rather than a random track out of it,
  // so a mis-fire looks like an ordinary start instead of a stray song. It
  // waits for playback to genuinely begin before pausing, because `pause`
  // issued before playback has started is itself a no-op and leaves the music
  // running — which is also why the prime can't simply be made inaudible by
  // pausing fast enough.
  //
  // Instead the prime runs at zero volume and restores the prior level before
  // the real play, so a cold start is silent rather than leaking a fragment of
  // the playlist's first track. `sound volume` is used rather than `mute`
  // because `mute` throws while the player is stopped — the same family of
  // restriction as the shuffle setter above.
  //
  // The restore sits AFTER the try rather than inside both its branches, so it
  // runs whether the prime succeeded or failed, and it RE-ISSUES the set until
  // the value reads back. Both details are load-bearing. Volume writes are
  // rate-limited: a second write issued immediately after a first one is
  // dropped — and dropped, not deferred. Measured: set 60 then instantly set
  // 100 still reads 60 three seconds later, while the same write one second
  // apart lands at once. So waiting cannot rescue a rejected restore; only
  // re-issuing can. It surfaces solely when the prime fails fast, since on the
  // happy path the play/poll/pause in between is spacing enough to hide it —
  // which is exactly how the first version of this passed its happy-path test
  // and still left the user muted on the error path.
  if (shuffle === "on") {
    const script = `
      tell application "Music"
        if player state is stopped then
          set priorVolume to sound volume
          set primeError to missing value
          try
            set sound volume to 0
            play playlist "${escaped}"
            repeat with i from 1 to 20
              if player state is playing then exit repeat
              delay 0.05
            end repeat
            pause
          on error caught
            set primeError to caught
          end try
          repeat with i from 1 to 20
            set sound volume to priorVolume
            if (sound volume) is priorVolume then exit repeat
            delay 0.1
          end repeat
          if primeError is not missing value then error primeError
        end if
        set shuffle enabled to true
        repeat with i from 1 to 30
          if shuffle enabled then exit repeat
          delay 0.1
        end repeat
        set shuffle mode to songs
        play playlist "${escaped}"
      end tell
    `;
    await runAppleScript(script, { timeout: TIMEOUT });
    return;
  }

  // For shuffle="off", just send the off command — disabling shuffle is
  // accepted with or without a playback context, so none of the machinery
  // above applies.
  if (shuffle === "off") {
    const script = `
      tell application "Music"
        set shuffle enabled to false
        play playlist "${escaped}"
      end tell
    `;
    await runAppleScript(script, { timeout: TIMEOUT });
    return;
  }

  // shuffle="current" / undefined — defer to whatever Music.app's current
  // shuffle setting is.
  await runAppleScript(`tell application "Music" to play playlist "${escaped}"`, { timeout: TIMEOUT });
}

// AppleScript can't return structured records to JXA cleanly, so we serialize
// fields with a "|||" delimiter (rare enough that real metadata never collides).
// Multi-record returns (e.g. lookupAlbumTracksInLibrary) use "###" between rows
// and "|||" between fields within a row.
export async function getCurrentTrack(): Promise<{
  name: string;
  artist: string;
  album: string;
  duration: number;
  position: number;
  rating: number;
  loved: boolean;
  persistentId: string;
}> {
  const script = `
    tell application "Music"
      if player state is not stopped then
        set t to current track
        set props to {name of t, artist of t, album of t, duration of t, player position, rating of t, favorited of t, persistent ID of t}
        set output to ""
        repeat with i from 1 to count of props
          if i > 1 then set output to output & "|||"
          set output to output & (item i of props as text)
        end repeat
        return output
      else
        return ""
      end if
    end tell
  `;
  const result = await runAppleScript(script, { timeout: TIMEOUT });
  if (!result) throw new Error("No track currently playing");
  const parts = result.split("|||");
  return {
    name: parts[0],
    artist: parts[1],
    album: parts[2],
    duration: parseFloat(parts[3]),
    position: parseFloat(parts[4]),
    rating: parseInt(parts[5]),
    loved: parts[6] === "true",
    persistentId: parts[7],
  };
}

export async function getMenuBarState(): Promise<{
  name: string;
  artist: string;
  album: string;
  albumId: string;
  loved: boolean;
  persistentId: string;
  playerState: "playing" | "paused";
} | null> {
  // Skip the AppleScript entirely if Music.app isn't running. `tell
  // application "Music"` would otherwise launch the app every 10s, which
  // was the bulk of the menu bar's perf cost when Music wasn't open.
  if (!isMusicRunning()) return null;

  // NOTE: do NOT read `album persistent ID of t` here. That property no
  // longer exists on tracks in Music.app's scripting dictionary (verified
  // absent from the full sdef; only the track's own `persistent ID` /
  // pPIS remains). Because AppleScript compiles the whole script before
  // running it, that one dead term is a COMPILE error (-2740 "a property
  // can't go after this property") that takes down the entire script —
  // every field returns nothing and the menu bar goes fully blank. It
  // fails identically for library file tracks, so it is not a cloud-track
  // limitation. We instead resolve albumId from library.db by the track's
  // persistent ID below (it's a library concept anyway): library tracks
  // get their albumId for local artwork; cloud/catalog tracks aren't in
  // the DB and fall through to empty -> cloud-artwork lookup downstream.
  const script = `
    tell application "Music"
      if player state is stopped then return ""
      set t to current track
      set tname to name of t
      set tartist to artist of t
      set talbum to album of t
      set tloved to favorited of t
      set tpid to persistent ID of t
      set tps to player state as text
      return tname & "|||" & tartist & "|||" & talbum & "|||" & tloved & "|||" & tpid & "|||" & tps
    end tell
  `;
  // Swallow transient errors (script compile failures, Music.app between
  // tracks, etc.) — the menu bar polls every 10s, so a single failed
  // poll just delays the update by one cycle. Surfacing these as toasts
  // produces noisy "Failed to fetch latest data" messages for blips that
  // self-resolve on the next tick.
  let result: string;
  try {
    result = await runAppleScript(script, { timeout: TIMEOUT });
  } catch {
    return null;
  }
  if (!result) return null;
  const parts = result.split("|||");
  const persistentId = parts[4];
  // Resolve albumId from the library DB by the track's persistent ID (see
  // the script comment for why it can't come from AppleScript). A cloud/
  // catalog track isn't in the library, so this yields "" and artwork
  // falls back to the cloud lookup. Best-effort: a DB hiccup just leaves
  // albumId empty rather than blanking the whole menu bar.
  let albumId = "";
  try {
    const rows = await loadSongsByIds([persistentId]);
    albumId = rows[0]?.albumId ?? "";
    // A track played from the Apple Music catalog page carries the catalog
    // persistent ID, which won't match the downloaded library file in the DB —
    // so fall back to album+artist (the same recovery the queue does in
    // enrichAlbumIds) before giving up to the cloud lookup.
    if (!albumId && parts[2]) albumId = (await lookupAlbumId(parts[2], parts[1])) ?? "";
  } catch {
    // leave albumId empty
  }
  return {
    name: parts[0],
    artist: parts[1],
    album: parts[2],
    albumId,
    loved: parts[3] === "true",
    persistentId,
    playerState: parts[5] === "playing" ? "playing" : "paused",
  };
}

export async function setRatingById(persistentId: string, rating: number): Promise<void> {
  const script = `
    tell application "Music"
      set rating of (first track of playlist "Library" whose persistent ID is "${persistentId}") to ${rating}
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

export async function setSongFavorited(persistentId: string, favorited: boolean): Promise<void> {
  const script = `
    tell application "Music"
      set favorited of (first track of playlist "Library" whose persistent ID is "${persistentId}") to ${favorited}
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

/** Favorite/unfavorite an extended track (songs.inLibrary = 0) via its source
 * playlist. Probed 2026-07-19: the playlist-scoped `set favorited` WORKS on a
 * shared track, does NOT add it to the library (addedDate stays nil), and the
 * track lands in the "Favorite Songs" distinguished playlist — which is where
 * the rebuild's lovedSongIds already come from, so the state round-trips into
 * the cache with no rebuild changes. (Rating is different: Music's scripting
 * REFUSES `set rating` on shared tracks with error -54 even though its UI
 * allows rating them, so the rating action stays library-only.) */
export async function setExtendedSongFavorited(persistentId: string, favorited: boolean): Promise<void> {
  const candidates = await findSourcePlaylistIds(persistentId);
  if (candidates.length === 0) throw new Error("Song not found in any playlist");
  const plList = candidates.map((id) => `"${id}"`).join(", ");
  const script = `
    tell application "Music"
      set plIds to {${plList}}
      repeat with plId in plIds
        try
          set favorited of (first track of (first playlist whose persistent ID is plId) whose persistent ID is "${persistentId}") to ${favorited}
          return
        end try
      end repeat
      error "Song not found in any of its playlists"
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

export async function setAlbumFavorited(trackIds: string[], favorited: boolean): Promise<void> {
  if (trackIds.length === 0) return;
  const idList = trackIds.map((id) => `"${id}"`).join(", ");
  // Fire-and-forget: setting the flag on every album track is order-independent
  // and nothing downstream reads it back synchronously (favorited state comes from
  // the DB cache, refreshed on sync). Dispatching with `ignoring application
  // responses` fires the sets no-reply — ~sub-ms/track instead of ~18ms — and
  // Music applies them in the background; the events survive the process exiting.
  // A missing PID is skipped (its set silently does nothing under `ignoring`).
  const script = `
    tell application "Music"
      set idList to {${idList}}
      ignoring application responses
        repeat with pid in idList
          set album favorited of (first track of playlist "Library" whose persistent ID is pid) to ${favorited}
        end repeat
      end ignoring
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}
