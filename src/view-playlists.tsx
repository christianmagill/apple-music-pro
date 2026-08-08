import { Action, ActionPanel, Color, getPreferenceValues, Icon, List, useNavigation } from "@raycast/api";
import { useJobNotices } from "./hooks/useJobNotices";
import { useSQL } from "@raycast/utils";
import { PlaylistRow, Preferences } from "./lib/types";
import { getLibraryDbPath, escapeSQL } from "./lib/db";
import { PlaylistItemActions } from "./components/ItemActions";
import { CacheGate } from "./components/CacheGate";
import { PlayMode, usePlayMode, ListPlayModeDropdown } from "./lib/play-mode";
import { useShortcutInstalled, type ShortcutInstalledStatus } from "./queue/useShortcutInstalled";
import { useQueuedFlash } from "./hooks/useQueuedFlash";

const dbPath = getLibraryDbPath();
const { autoShufflePlaylists } = getPreferenceValues<Preferences>();

// Lightweight query — the large trackIds column stays in the DB; rows carry
// only its derived length. Artwork is icon-only in this view, so no
// artworkAlbumId lookup either.
const BROWSE_COLUMNS = "id, title, json_array_length(trackIds) AS trackCount, NULL AS artworkAlbumId, parentId, kind";

function PlaylistListItem({
  playlist,
  mode,
  shortcutInstalled,
}: {
  playlist: PlaylistRow;
  mode: PlayMode;
  shortcutInstalled: ShortcutInstalledStatus;
}) {
  const isSmart = playlist.kind === "smart";
  const { isQueued, flashQueued } = useQueuedFlash();
  return (
    <List.Item
      key={playlist.id}
      icon={isSmart ? Icon.Gear : Icon.List}
      title={playlist.title}
      accessories={[
        { text: `${playlist.trackCount} track${playlist.trackCount === 1 ? "" : "s"}` },
        isQueued
          ? { tag: { value: "\u2713 Queued", color: Color.Green } }
          : { tag: { value: isSmart ? "\u2699 Smart Playlist" : "Playlist", color: Color.Orange } },
      ]}
      actions={
        <ActionPanel>
          <PlaylistItemActions
            playlist={playlist}
            mode={mode}
            autoShufflePlaylists={autoShufflePlaylists}
            shortcutInstalled={shortcutInstalled}
            onQueued={flashQueued}
          />
        </ActionPanel>
      }
    />
  );
}

function FolderListItem({ folder }: { folder: PlaylistRow }) {
  const { push } = useNavigation();

  return (
    <List.Item
      key={folder.id}
      icon={Icon.Folder}
      title={folder.title}
      actions={
        <ActionPanel>
          <Action
            title="Open Folder"
            icon={Icon.Folder}
            onAction={() => push(<PlaylistLevelView folderId={folder.id} folderName={folder.title} />)}
          />
        </ActionPanel>
      }
    />
  );
}

// One level of the playlist tree. The root level (no folderId) lists
// top-level playlists/folders; a folder level lists that folder's children
// and shows a "Return to Parent Folder" row. The two differ only by the
// WHERE clause, the title/placeholder, and that back row.
function PlaylistLevelView({ folderId, folderName }: { folderId?: string; folderName?: string }) {
  const { pop } = useNavigation();
  const [mode, setMode] = usePlayMode();
  const shortcutInstalled = useShortcutInstalled();
  const where = folderId ? `parentId = '${escapeSQL(folderId)}'` : `parentId IS NULL OR parentId = ''`;
  const { data, isLoading, permissionView } = useSQL<PlaylistRow>(
    dbPath,
    `SELECT ${BROWSE_COLUMNS} FROM playlists WHERE ${where} ORDER BY (kind = 'folder') DESC, title COLLATE NOCASE`,
  );

  if (permissionView) return permissionView;

  const items = data ?? [];
  const folders = items.filter((p) => p.kind === "folder");
  const playlists = items.filter((p) => p.kind !== "folder");

  return (
    <List
      navigationTitle={folderName}
      isLoading={isLoading}
      searchBarPlaceholder={folderName ? `Filter ${folderName}...` : "Filter playlists..."}
      searchBarAccessory={<ListPlayModeDropdown mode={mode} onChange={setMode} />}
    >
      {folderId && (
        <List.Item
          key="__back"
          icon={Icon.ArrowLeft}
          title="Return to Parent Folder"
          actions={
            <ActionPanel>
              <Action title="Go Back" icon={Icon.ArrowLeft} onAction={pop} />
            </ActionPanel>
          }
        />
      )}
      {folders.map((folder) => (
        <FolderListItem key={folder.id} folder={folder} />
      ))}
      {playlists.map((playlist) => (
        <PlaylistListItem key={playlist.id} playlist={playlist} mode={mode} shortcutInstalled={shortcutInstalled} />
      ))}
    </List>
  );
}

export default function ViewPlaylists() {
  useJobNotices();
  return (
    <CacheGate>
      <PlaylistLevelView />
    </CacheGate>
  );
}
