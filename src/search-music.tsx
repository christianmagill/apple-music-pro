import { getPreferenceValues, List, showToast, Toast } from "@raycast/api";
import { useJobNotices } from "./hooks/useJobNotices";
import { usePromise } from "@raycast/utils";
import { useState } from "react";
import { Preferences } from "./lib/types";
import { getLibraryDbPath, getArtworkDirPath, cacheExists } from "./lib/db";
import { clearArtistArtworkFiles } from "./lib/artwork";
import { applyLoggingAndListenerPrefs } from "./sync/listener";
import { UnifiedSearchView } from "./components/UnifiedSearchView";
import { ShortcutUpdateGate } from "./components/ShortcutUpdateGate";
import { fetchLibrary } from "swift:../swift";

// Wrapper: handles first-run cache building, then mounts SearchView once DB exists.
// useSQL throws synchronously if the DB file doesn't exist (ignores execute:false),
// so we must avoid rendering useSQL hooks until the file is on disk.
export default function SearchMusic() {
  useJobNotices();
  const [dbReady, setDbReady] = useState(cacheExists());

  const { isLoading: isBuildingCache, error } = usePromise(
    async () => {
      if (cacheExists()) {
        setDbReady(true);
        return;
      }
      await showToast({ style: Toast.Style.Animated, title: "Building music cache for the first time..." });
      const { displayAlbumArtwork } = getPreferenceValues<Preferences>();

      // Apply logging gate + refresh prefs file so the Swift child reads
      // the current debugMode at its own startup.
      applyLoggingAndListenerPrefs();

      clearArtistArtworkFiles();
      const result = await fetchLibrary(getLibraryDbPath(), getArtworkDirPath(), false, !displayAlbumArtwork);
      await showToast({ style: Toast.Style.Success, title: result });
      setDbReady(true);
    },
    [],
    { execute: !dbReady },
  );

  if (!dbReady) {
    return (
      <List isLoading={isBuildingCache}>
        {error && (
          <List.EmptyView
            title="Library Load Failed"
            description={`Could not read local database. (${String(error)})`}
          />
        )}
        {!error && <List.EmptyView title="Building music cache..." description="This may take a moment." />}
      </List>
    );
  }

  return (
    <ShortcutUpdateGate>
      <UnifiedSearchView />
    </ShortcutUpdateGate>
  );
}
