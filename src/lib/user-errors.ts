import { open, Toast } from "@raycast/api";

/** The Stage-6 sync engine refuses to run while Music.app is closed —
 * thrown Swift-side and surfaced through the bridge as
 * "SwiftError: Music.app must be running for a library sync…". */
export function isMusicNotRunningError(e: unknown): boolean {
  return String(e).includes("Music.app must be running");
}

/** The shared "Music Isn't Open" failure toast. This is USER STATE, not
 * an error — no raw error text belongs anywhere in it, just the fix. */
export function musicNotOpenToast(
  message = "Open the Music app and try again — the library can only be read while it's running.",
): Toast.Options {
  return {
    style: Toast.Style.Failure,
    title: "Music Isn't Open",
    message,
    primaryAction: {
      title: "Open Music",
      onAction: () => {
        void open("/System/Applications/Music.app");
      },
    },
  };
}

/** Failure-toast options for sync/rebuild errors: a plain-language title
 * with the raw error demoted to the message for debugging — and when the
 * cause is just user state (Music closed), no raw error at all. */
export function syncFailureToast(e: unknown, fallbackTitle: string): Toast.Options {
  if (isMusicNotRunningError(e)) return musicNotOpenToast();
  return { style: Toast.Style.Failure, title: fallbackTitle, message: String(e) };
}
