import { runAppleScript } from "@raycast/utils";
import { TIMEOUT, escapeForAppleScript } from "./core";
import { findSourcePlaylistIds } from "../db/reads";

/** Replace-in-playlists scales with playlist size — shadow build, swap, and
 * verify can each take minutes on 3k+ playlists. Apple's per-script timeout
 * (`with timeout of 600 seconds` inside the script) caps individual Apple
 * events; this caps the JS-side `runAppleScript` call. */
const REPLACE_PLAYLIST_TIMEOUT_MS = 5 * 60 * 1000;

export async function addTrackToPlaylistById(persistentId: string, playlistName: string): Promise<void> {
  const escapedPlaylist = escapeForAppleScript(playlistName);
  const script = `
    tell application "Music"
      duplicate (first track of playlist "Library" whose persistent ID is "${persistentId}") to playlist "${escapedPlaylist}"
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

/** Add an extended track (songs.inLibrary = 0) to a playlist by duplicating it
 * from a playlist that already contains it — extended tracks don't exist in
 * `playlist "Library"`, so the standard add would error. The duplicate keeps
 * the same persistent ID (probed 2026-07-18), so the destination playlist
 * references the identical track. Candidates are tried in order until one
 * still resolves in live Music. */
export async function addExtendedTrackToPlaylistById(persistentId: string, playlistName: string): Promise<void> {
  const candidates = await findSourcePlaylistIds(persistentId);
  if (candidates.length === 0) throw new Error("Song not found in any playlist");
  const escapedPlaylist = escapeForAppleScript(playlistName);
  const plList = candidates.map((id) => `"${id}"`).join(", ");
  const script = `
    tell application "Music"
      set plIds to {${plList}}
      repeat with plId in plIds
        try
          duplicate (first track of (first playlist whose persistent ID is plId) whose persistent ID is "${persistentId}") to playlist "${escapedPlaylist}"
          return
        end try
      end repeat
      error "Song not found in any of its playlists"
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

export async function ensurePlaylistExists(name: string): Promise<void> {
  const escaped = escapeForAppleScript(name);
  const script = `
    tell application "Music"
      if not (exists playlist "${escaped}") then
        set newPl to (make new playlist with properties {name:"${escaped}"})
        set disliked of newPl to true
      end if
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

export async function clearPlaylist(name: string): Promise<void> {
  const escaped = escapeForAppleScript(name);
  const script = `
    tell application "Music"
      if exists playlist "${escaped}" then
        delete every track of playlist "${escaped}"
      end if
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}

/** Batch-classify a set of playlist persistent IDs via one AppleScript call.
 * Returns `{ className, isSmart }` per id (missing ids are dropped).
 *
 * Used to filter out non-mutable playlists (subscription playlists, smart
 * playlists slipped through, folders) from the membership index before the
 * Replace in Playlists / Remove Duplicate Album flows count or act on
 * them. iTunesLibrary's `ITLibPlaylist.Kind` doesn't distinguish
 * subscription playlists from regular ones, so the cache stores them as
 * `kind='regular'` — runtime AppleScript is the only way to tell them
 * apart without a full sync-time pass.
 *
 * Cost: one Apple Event per call, scaling roughly with `playlistIds.length *
 * libraryPlaylistCount` (each `whose persistent ID is X` is a linear scan).
 * For a typical case (10 affected playlists, 200 in the library) that's
 * 2k comparisons — sub-millisecond inside Music.app.
 */
export async function classifyPlaylistsByPid(
  playlistIds: string[],
): Promise<Map<string, { className: string; isSmart: boolean }>> {
  const out = new Map<string, { className: string; isSmart: boolean }>();
  if (playlistIds.length === 0) return out;
  // Build an AppleScript list literal. PIDs are uppercase hex from
  // Music.app (validated upstream); we still defensively keep them safe by
  // refusing entries that aren't pure [A-F0-9].
  const safeIds = playlistIds.filter((id) => /^[A-F0-9]+$/i.test(id));
  if (safeIds.length === 0) return out;
  const listLiteral = safeIds.map((id) => `"${id}"`).join(", ");
  const script = `
    with timeout of 120 seconds
      tell application "Music"
        set results to ""
        set firstOne to true
        repeat with idStr in {${listLiteral}}
          if firstOne then
            set firstOne to false
          else
            set results to results & "###"
          end if
          set matches to (every playlist whose persistent ID is idStr)
          if (count of matches) is 0 then
            set results to results & (idStr & "|||MISSING|||false")
          else
            set p to item 1 of matches
            set cls to (class of p) as text
            set sm to "false"
            try
              if (smart of p) then set sm to "true"
            end try
            set results to results & (idStr & "|||" & cls & "|||" & sm)
          end if
        end repeat
        return results
      end tell
    end timeout
  `;
  const raw = await runAppleScript(script, { timeout: REPLACE_PLAYLIST_TIMEOUT_MS });
  if (!raw) return out;
  for (const row of raw.split("###")) {
    const parts = row.split("|||");
    if (parts.length < 3) continue;
    const id = parts[0].trim();
    const cls = parts[1].trim();
    if (cls === "MISSING") continue;
    out.set(id, { className: cls, isSmart: parts[2].trim() === "true" });
  }
  return out;
}

/** Returns true when a playlist's class + smart flag indicate it supports
 * track substitution (delete + duplicate). False for subscription
 * playlists, smart playlists, folders, library playlists, etc. */
export function isModifiableUserPlaylist(meta: { className: string; isSmart: boolean }): boolean {
  return meta.className.toLowerCase() === "user playlist" && !meta.isSmart;
}
