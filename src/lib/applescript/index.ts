// Re-export everything so existing import sites (`from "./lib/applescript"`)
// keep working without changes. Internals (`escapeForAppleScript`, `debug`)
// are NOT re-exported — they're module-private helpers.
export { isMusicRunning, tellMusic, TIMEOUT } from "./core";

export {
  getCurrentTrack,
  getMenuBarState,
  getPlayerPosition,
  playAlbumById,
  playExtendedTrackById,
  playPlaylistByName,
  playSongRow,
  playTrackById,
  resumePlayback,
  setAlbumFavorited,
  setExtendedSongFavorited,
  setRatingById,
  setSongFavorited,
} from "./playback";

export {
  lookupAlbumTracksInLibrary,
  lookupSongInLibrary,
  revealAlbumInMusic,
  revealExtendedTrackInMusic,
  revealPlaylistInMusic,
  revealTrackInMusic,
} from "./library";

export {
  addExtendedTrackToPlaylistById,
  addTrackToPlaylistById,
  classifyPlaylistsByPid,
  clearPlaylist,
  ensurePlaylistExists,
  isModifiableUserPlaylist,
} from "./playlists";

export { prepareQueueAndRunShortcut, prepareQueuePlaylist, runShortcutWithInput } from "./queue";
