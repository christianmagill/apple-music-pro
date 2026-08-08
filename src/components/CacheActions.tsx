import { Action, Icon } from "@raycast/api";
import { clearArtworkCache } from "../lib/artwork";
import { runManualRebuild } from "../rebuild-cache";

// Calls runManualRebuild in-process so the rebuild runs WITHOUT popping
// the user back to the Raycast root the way launchCommand does. Both
// entry points (palette command and this inline action) share the same
// rebuild pipeline — rebuild lock, listener prefs
// refresh, perf tracking, and the formatted success toast with "Copy
// Stats". clearArtworkCache fires after the rebuild so the search view's
// in-memory artwork cache picks up any newly-extracted files.
export function CacheActions() {
  return (
    <Action
      title="Rebuild Music Cache"
      icon={Icon.ArrowClockwise}
      onAction={async () => {
        await runManualRebuild();
        clearArtworkCache();
      }}
    />
  );
}
