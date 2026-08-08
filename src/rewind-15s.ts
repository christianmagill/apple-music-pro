import { showHUD } from "@raycast/api";
import { runAppleScript } from "@raycast/utils";

export default async function rewind15s() {
  await runAppleScript(`
    tell application "Music"
      if player state is not stopped then
        set pos to player position
        if pos > 15 then
          set player position to pos - 15
        else
          set player position to 0
        end if
      end if
    end tell
  `);
  await showHUD("Rewound 15s");
}
