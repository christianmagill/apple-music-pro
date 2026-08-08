import { Alert, confirmAlert } from "@raycast/api";
import { playlistExistsByName } from "./db";

// Kept in sync with the queue playlist's reserved name — overwriting it would
// break the Save Queue as Playlist scratch flow. Both the queue-save and search
// export forms refuse it.
export const RESERVED_PLAYLIST_NAME = "Raycast Queue";

/** Default "<Prefix> YYYY-MM-DD HH:MM" playlist name from the current local time
 * (e.g. "Search 2026-07-10 14:05", "Queue 2026-07-10 14:05"). */
export function defaultPlaylistName(prefix: string): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${prefix} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Validate a proposed playlist name for a Form's inline error. Returns the
 * error string to show, or undefined when the name is acceptable. */
export function validatePlaylistName(name: string): string | undefined {
  const n = name.trim();
  if (!n) return "Name is required";
  if (n.toLowerCase() === RESERVED_PLAYLIST_NAME.toLowerCase()) {
    return `"${RESERVED_PLAYLIST_NAME}" is reserved — pick a different name`;
  }
  return undefined;
}

/** If a playlist named `name` already exists, prompt to overwrite. Returns true
 * to proceed (the name is free, or the user confirmed the destructive
 * overwrite) and false to abort. */
export async function confirmOverwriteIfExists(name: string): Promise<boolean> {
  if (!(await playlistExistsByName(name))) return true;
  return confirmAlert({
    title: "Playlist Already Exists",
    message: `A playlist named "${name}" already exists. Overwriting will replace its contents.`,
    primaryAction: { title: "Overwrite", style: Alert.ActionStyle.Destructive },
    dismissAction: { title: "Cancel" },
  });
}
