import { getPreferenceValues } from "@raycast/api";
import { runAppleScript } from "@raycast/utils";
import { execSync } from "child_process";
import type { Preferences } from "../types";

/** 30s for most library / Music.app round trips. Replace-in-playlists uses
 * its own longer ceiling (REPLACE_PLAYLIST_TIMEOUT_MS in playlists.ts). */
export const TIMEOUT = 30000;

export const debug = () => getPreferenceValues<Preferences>().debugMode;

/** Order matters: backslashes must be doubled BEFORE quotes are escaped,
 * otherwise the inserted backslashes for quote escapes would themselves be
 * doubled. Module-internal helper — callers go through the higher-level
 * functions (playTrackById, addTrackToPlaylistById, etc.). */
export function escapeForAppleScript(str: string): string {
  return str.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Cheap check: is Music.app currently a running process? Uses `pgrep` so
 * we don't accidentally LAUNCH Music.app via an AppleScript `tell` block —
 * which is what the menu bar's old code was doing every 10s when Music.app
 * was closed. ~5ms vs. >>50ms (and a side-effect launch) for an AppleScript
 * round-trip. */
export function isMusicRunning(): boolean {
  try {
    execSync("/usr/bin/pgrep -x Music", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Generic `tell application "Music" to <command>` runner. Used by the
 * playback-control commands (toggle-play-pause, next-track, previous-track,
 * menu-bar-player) where the entire script is a one-liner. */
export async function tellMusic(command: string): Promise<string> {
  return runAppleScript(`tell application "Music" to ${command}`, { timeout: TIMEOUT });
}

/** The shared `tell application "Music"` block that ensures a playlist named
 * `escapedName` exists, clears it, and refills it (in order) with `persistentIds`
 * — the common body behind prepareQueuePlaylist / prepareQueueAndRunShortcut.
 * `escapedName` MUST already be run through escapeForAppleScript. `disliked: true`
 * marks the playlist hidden — the queue scratch playlist wants this so it doesn't
 * clutter the sidebar.
 *
 * Callers append their own trailing blocks (prepareQueueAndRunShortcut adds a
 * `tell application "Shortcuts Events"` block after this one). Cost note: each
 * `whose persistent ID is pid` is a linear Library scan and each `duplicate` costs
 * ~18ms of Apple-Event/DB overhead, so filling N tracks is genuinely slow. Async
 * dispatch (`ignoring application responses`) was measured and does NOT help here:
 * these callers must wait for the fill to finish (before returning, or before
 * prepareQueueAndRunShortcut's Shortcut reads the playlist), and Music still
 * processes the queue at ~18ms/track in the background regardless. */
export function buildPlaylistFillScript(
  escapedName: string,
  persistentIds: string[],
  opts: { disliked: boolean; sourcePlaylistById?: Map<string, string> },
): string {
  // `disliked` is set EXPLICITLY (not only at create) so a playlist that
  // already exists under this name is corrected too — the save-queue export
  // shipped with disliked:true for a while, so re-saving over an affected
  // playlist heals its "Suggest Less" state.
  const createBody = `make new playlist with properties {name:"${escapedName}"}`;
  // Segment consecutive same-source runs so a source playlist resolves once
  // per run, not once per track. `sourcePlaylistById` maps EXTENDED track ids
  // (inLibrary = 0, absent from playlist "Library") to a containing playlist
  // to duplicate from; unmapped ids take the Library path. Order is preserved
  // (segments are consecutive runs), and each source-scoped duplicate falls
  // back to Library per track. Same shape as the queue drainer's fill.
  const segments: { src: string; ids: string[] }[] = [];
  for (const id of persistentIds) {
    const src = opts.sourcePlaylistById?.get(id) ?? "";
    const last = segments[segments.length - 1];
    if (last && last.src === src) last.ids.push(id);
    else segments.push({ src, ids: [id] });
  }
  const fillBody = segments
    .map((seg) => {
      const idList = seg.ids.map((id) => `"${id}"`).join(", ");
      if (!seg.src) {
        return `repeat with pid in {${idList}}
        try
          duplicate (first track of playlist "Library" whose persistent ID is pid) to playlist "${escapedName}"
        end try
      end repeat`;
      }
      return `set srcPl to missing value
      try
        set srcPl to (first playlist whose persistent ID is "${seg.src}")
      end try
      if srcPl is missing value then set srcPl to playlist "Library"
      repeat with pid in {${idList}}
        try
          duplicate (first track of srcPl whose persistent ID is pid) to playlist "${escapedName}"
        on error
          try
            duplicate (first track of playlist "Library" whose persistent ID is pid) to playlist "${escapedName}"
          end try
        end try
      end repeat`;
    })
    .join("\n      ");
  return `
    tell application "Music"
      if not (exists playlist "${escapedName}") then
        ${createBody}
      end if
      set disliked of playlist "${escapedName}" to ${opts.disliked}
      try
        delete every track of playlist "${escapedName}"
      end try
      ${fillBody}
    end tell`;
}
