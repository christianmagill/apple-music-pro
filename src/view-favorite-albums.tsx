import { ActionPanel, getPreferenceValues, Grid, Icon } from "@raycast/api";
import { useJobNotices } from "./hooks/useJobNotices";
import { usePromise } from "@raycast/utils";
import { useState, useEffect } from "react";
import { AlbumRow, Preferences } from "./lib/types";
import { getFavoriteAlbumsFromDb } from "./lib/favorites";
import { PlayMode, usePlayMode, GridPlayModeDropdown } from "./lib/play-mode";
import { AlbumItemActions } from "./components/ItemActions";
import { CacheGate } from "./components/CacheGate";
import { getAlbumArtworkUrl } from "./lib/artwork";
import { useShortcutInstalled, type ShortcutInstalledStatus } from "./queue/useShortcutInstalled";

const { playAlbumsInOrder } = getPreferenceValues<Preferences>();

function AlbumItem({
  album,
  mode,
  shortcutInstalled,
  onUnfavorite,
}: {
  album: AlbumRow;
  mode: PlayMode;
  shortcutInstalled: ShortcutInstalledStatus;
  onUnfavorite: () => void;
}) {
  const artworkUrl = getAlbumArtworkUrl(album.id);

  return (
    <Grid.Item
      key={album.id}
      content={artworkUrl ? { source: artworkUrl } : Icon.Cd}
      title={album.title}
      subtitle={album.artist}
      actions={
        <ActionPanel>
          <AlbumItemActions
            album={album}
            mode={mode}
            playAlbumsInOrder={playAlbumsInOrder}
            shortcutInstalled={shortcutInstalled}
            onFavoriteChange={onUnfavorite}
          />
        </ActionPanel>
      }
    />
  );
}

export default function ShowFavoriteAlbums() {
  useJobNotices();
  return (
    <CacheGate>
      <FavoriteAlbumsView />
    </CacheGate>
  );
}

function FavoriteAlbumsView() {
  const [albums, setAlbums] = useState<AlbumRow[]>([]);
  const [mode, setMode] = usePlayMode();
  const shortcutInstalled = useShortcutInstalled();

  // fetchLibrary populates favorited albums into the DB on every rebuild
  // (read live from Music via AppleScript — see docs/FAVORITE-ALBUMS.md). The
  // view is just a reader.
  const { data: dbAlbums, isLoading } = usePromise(getFavoriteAlbumsFromDb);

  useEffect(() => {
    if (dbAlbums !== undefined) setAlbums(dbAlbums);
  }, [dbAlbums]);

  return (
    <Grid
      isLoading={isLoading}
      searchBarPlaceholder="Filter favorite albums..."
      columns={5}
      searchBarAccessory={<GridPlayModeDropdown mode={mode} onChange={setMode} />}
    >
      {albums.map((album) => (
        <AlbumItem
          key={album.id}
          album={album}
          mode={mode}
          shortcutInstalled={shortcutInstalled}
          onUnfavorite={() => setAlbums((prev) => prev.filter((a) => a.id !== album.id))}
        />
      ))}
    </Grid>
  );
}
