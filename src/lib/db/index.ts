// Re-export everything so existing import sites (`from "./lib/db"`) keep
// working without changes.
//
// Internals (the executeSQL warning filter in paths.ts, enqueueWrite +
// writeTail in writes.ts, normalizeGroupKey in reads.ts) are NOT re-exported
// — they're module-private machinery.

export type { SongRow, AlbumRow, PlaylistRow } from "../types";

export {
  getLibraryDbPath,
  getArtworkDirPath,
  getPhaseTimingsPath,
  cacheExists,
  getRelationshipBackupsDirPath,
} from "./paths";

export {
  escapeSQL,
  canonicalArtistNameSubquery,
  aliasExpandSelect,
  aliasSiblingsExpand,
  resolveArtistNameExpr,
  albumDisplayColumns,
  ALBUM_DISPLAY_JOIN,
} from "./sql-helpers";

export { parsePlaylistTrackIds, matchAlbumTracks, type AlbumTrackMatch, type AlbumMatchResult } from "./parsers";

export {
  getAlbumTrackIds,
  lookupPersistentId,
  lookupLibraryTrack,
  findLibraryMatch,
  findSourcePlaylistIds,
  playlistExistsByName,
  getPlaylistTrackIds,
  getRecentlyAddedSongs,
  getMultiVersionAlbums,
  loadAlbumSongs,
  buildPlaylistMembershipIndex,
  loadSongsByIds,
  type MultiVersionAlbumGroup,
} from "./reads";

export {
  updateSongRatingInDb,
  updateSongFavoritedInDb,
  updateAlbumFavoritedInDb,
  updatePlaylistTrackIdsInDb,
  createAliasGroupInDb,
  addArtistToAliasInDb,
  removeArtistFromAliasInDb,
  setAliasDisplayNameInDb,
  dissolveAliasInDb,
  mergeAliasesInDb,
  createPhantomArtistInDb,
  createPhantomAndLinkInDb,
  addMembershipInDb,
  removeMembershipInDb,
  mergePhantomIntoRealInDb,
  suppressPhantomMergeInDb,
  createManualAlbumLinkGroupInDb,
  addAlbumToManualLinkGroupInDb,
  removeAlbumFromManualLinkGroupInDb,
  approveRosterSuggestionInDb,
  approveRosterSuggestionsBulkInDb,
  dismissRosterSuggestionInDb,
  excludeRosterSuggestionMemberInDb,
  createSplitProfileInDb,
  moveAlbumToProfileInDb,
  revertAlbumAttributionInDb,
  removeSplitProfileInDb,
  exportRelationshipsToFile,
  importRelationshipsFromFile,
  type RosterMemberSpec,
  type RosterApprovalBatchEntry,
} from "./writes";
