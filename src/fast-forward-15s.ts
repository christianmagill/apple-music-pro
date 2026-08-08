import { showHUD } from "@raycast/api";
import { runAppleScript } from "@raycast/utils";

export default async function fastForward15s() {
  await runAppleScript(`
    tell application "Music"
      if player state is not stopped then
        set pos to player position
        set dur to duration of current track
        if pos + 15 < dur then
          set player position to pos + 15
        else
          set player position to dur
        end if
      end if
    end tell
  `);
  await showHUD("Fast-forwarded 15s");
}
