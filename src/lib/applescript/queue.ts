import { runAppleScript } from "@raycast/utils";
import { TIMEOUT, buildPlaylistFillScript, escapeForAppleScript } from "./core";
import { resolveExtendedSourceMap } from "../db/reads";

export async function prepareQueuePlaylist(persistentIds: string[], playlistName: string): Promise<void> {
  if (persistentIds.length === 0) throw new Error("No tracks to queue");
  const escaped = escapeForAppleScript(playlistName);
  // Extended ids (queue rows for playlist-only tracks) duplicate from a
  // containing playlist — the Library-scoped fill would silently skip them.
  const sourcePlaylistById = await resolveExtendedSourceMap(persistentIds);
  // disliked: false — this creates a USER playlist (Export Queue to Playlist),
  // not the hidden queue scratch playlist; marking it disliked wrongly told
  // Music's suggestion engine "Suggest Less" for the user's own saved music.
  const script = buildPlaylistFillScript(escaped, persistentIds, { disliked: false, sourcePlaylistById });
  await runAppleScript(script, { timeout: TIMEOUT });
}

export async function prepareQueueAndRunShortcut(
  persistentIds: string[],
  playlistName: string,
  shortcutName: string,
  input: string,
  timeoutMs?: number,
): Promise<void> {
  if (persistentIds.length === 0) throw new Error("No tracks to queue");
  const escapedPlaylist = escapeForAppleScript(playlistName);
  const escapedShortcut = escapeForAppleScript(shortcutName);
  const escapedInput = escapeForAppleScript(input);
  const script = `${buildPlaylistFillScript(escapedPlaylist, persistentIds, { disliked: true })}
    tell application "Shortcuts Events"
      try
        run shortcut "${escapedShortcut}" with input "${escapedInput}"
      end try
    end tell
  `;
  // Caller may supply a longer timeout for large batches — the queueing path
  // scales with track count (Music.app duplicate loop + per-track Shortcut
  // iteration), so the default TIMEOUT can't cover all chunk sizes.
  await runAppleScript(script, { timeout: timeoutMs ?? TIMEOUT });
}

export async function runShortcutWithInput(shortcutName: string, input: string): Promise<void> {
  const escapedShortcut = escapeForAppleScript(shortcutName);
  const escapedInput = escapeForAppleScript(input);
  const script = `
    tell application "Shortcuts Events"
      run shortcut "${escapedShortcut}" with input "${escapedInput}"
    end tell
  `;
  await runAppleScript(script, { timeout: TIMEOUT });
}
