import { Action, ActionPanel, Alert, confirmAlert, Icon, List, showToast, Toast, useNavigation } from "@raycast/api";
import { executeSQL } from "@raycast/utils";
import { useEffect, useState } from "react";
import { SongRow } from "../lib/types";
import { getLibraryDbPath, parsePlaylistTrackIds, updatePlaylistTrackIdsInDb } from "../lib/db";
import { addExtendedTrackToPlaylistById, addTrackToPlaylistById } from "../lib/applescript";

const dbPath = getLibraryDbPath();

interface PickerPlaylist {
  id: string;
  title: string;
  trackIds: string;
  parentId: string | null;
  path: string;
}

interface FolderRow {
  id: string;
  title: string;
  parentId: string | null;
}

function buildFolderPaths(folders: FolderRow[]): Map<string, string> {
  const folderMap = new Map(folders.map((f) => [f.id, f]));
  const pathCache = new Map<string, string>();

  function resolve(id: string): string {
    if (pathCache.has(id)) return pathCache.get(id)!;
    const folder = folderMap.get(id);
    if (!folder) return "";
    const parentPath = folder.parentId ? resolve(folder.parentId) : "";
    const path = parentPath ? `${parentPath} > ${folder.title}` : folder.title;
    pathCache.set(id, path);
    return path;
  }

  for (const folder of folders) resolve(folder.id);
  return pathCache;
}

export function PlaylistPicker({ song }: { song: SongRow }) {
  const { pop } = useNavigation();
  const [playlists, setPlaylists] = useState<PickerPlaylist[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    (async () => {
      const [regularPlaylists, folders] = await Promise.all([
        executeSQL<{ id: string; title: string; trackIds: string; parentId: string | null }>(
          dbPath,
          `SELECT id, title, trackIds, parentId FROM playlists WHERE kind = 'regular' ORDER BY title COLLATE NOCASE`,
        ),
        executeSQL<FolderRow>(dbPath, `SELECT id, title, parentId FROM playlists WHERE kind = 'folder'`),
      ]);

      const folderPaths = buildFolderPaths(folders);

      setPlaylists(
        regularPlaylists.map((p) => ({
          ...p,
          path: p.parentId ? (folderPaths.get(p.parentId) ?? "") : "",
        })),
      );
      setIsLoading(false);
    })();
  }, []);

  async function addToPlaylist(playlist: PickerPlaylist) {
    const trackIds = parsePlaylistTrackIds(playlist.trackIds);
    const alreadyExists = trackIds.includes(song.id);

    if (alreadyExists) {
      const confirmed = await confirmAlert({
        title: "Song Already in Playlist",
        message: `"${song.title}" is already in "${playlist.title}". Add it anyway?`,
        primaryAction: { title: "Add Anyway", style: Alert.ActionStyle.Default },
        dismissAction: { title: "Cancel" },
      });
      if (!confirmed) return;
    }

    try {
      // Extended tracks aren't in playlist "Library" — duplicate them from a
      // playlist that already has them (same persistent ID either way).
      await (song.inLibrary === 0
        ? addExtendedTrackToPlaylistById(song.id, playlist.title)
        : addTrackToPlaylistById(song.id, playlist.title));
      const updatedIds = [...trackIds, song.id];
      updatePlaylistTrackIdsInDb(playlist.id, updatedIds).catch(() => {});
      await showToast({ style: Toast.Style.Success, title: `Added to "${playlist.title}"` });
      pop();
    } catch (error) {
      await showToast({ style: Toast.Style.Failure, title: "Failed to add to playlist", message: String(error) });
    }
  }

  return (
    <List
      navigationTitle={`Add "${song.title}" to Playlist`}
      isLoading={isLoading}
      searchBarPlaceholder="Filter playlists..."
    >
      {playlists.map((playlist) => (
        <List.Item
          key={playlist.id}
          icon={Icon.List}
          title={playlist.title}
          subtitle={playlist.path}
          actions={
            <ActionPanel>
              <Action title="Add to Playlist" icon={Icon.PlusCircle} onAction={() => addToPlaylist(playlist)} />
            </ActionPanel>
          }
        />
      ))}
    </List>
  );
}
