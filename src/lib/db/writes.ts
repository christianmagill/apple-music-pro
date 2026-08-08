import {
  updateSongField,
  updateAlbumField,
  updatePlaylistTrackIds,
  createAliasGroup,
  addArtistToAlias,
  removeArtistFromAlias,
  setDisplayName,
  dissolveAlias,
  mergeAliases,
  createPhantomArtist,
  addMembership,
  removeMembership,
  mergePhantomIntoReal,
  suppressPhantomMerge,
  createManualAlbumLinkGroup,
  addAlbumToManualLinkGroup,
  removeAlbumFromManualLinkGroup,
  approveRosterSuggestion,
  approveRosterSuggestionsBulk,
  dismissRosterSuggestion,
  excludeRosterSuggestionMember,
  createSplitProfile,
  moveAlbumToProfile,
  revertAlbumAttribution,
  removeSplitProfile,
  exportRelationships,
  importRelationships,
} from "swift:../../../swift";
import fs from "fs";
import { getPreferenceValues } from "@raycast/api";
import { readRebuildLock } from "../../sync/rebuild-lock";
import type { Preferences } from "../types";
import { getLibraryDbPath } from "./paths";

// Serialize cache writes through a single tail-chained promise. Two reasons:
//   1. Inter-write contention. DatabaseOperations.swift opens a fresh SQLite
//      handle per call without a busy_timeout and never inspects sqlite3_step's
//      return code — so a sibling write that lands while the file lock is held
//      gets SQLITE_BUSY and is silently dropped. Serializing eliminates the
//      collision.
//   2. Rebuild swap window. fetchLibrary writes to library.db.tmp and then
//      removeItem(outputPath) + moveItem(tmp → outputPath). A concurrent open
//      on outputPath either lands on the orphan inode (write lost) or, if it
//      hits the brief gap between remove and move, creates a phantom empty
//      file that makes moveItem throw and aborts the rebuild. waitForNoRebuild
//      below holds writes until the swap is done.
//
// Catching both branches of .then(fn, fn) is intentional: a thrown write
// shouldn't poison the queue for subsequent operations.
let writeTail: Promise<unknown> = Promise.resolve();
function enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeTail.then(fn, fn);
  writeTail = next.catch(() => {});
  return next as Promise<T>;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Record a write-through into the sync-events dataset
 * (<db>.sync-events.jsonl — the listener writes `notification`/`cycle`
 * records, the gate writes `verdict` records). Without these, an
 * extension-originated change looks identical to pure notification
 * noise: the db is already updated when Music's notification arrives,
 * so the gate verdicts clean — indistinguishable from an echo unless
 * the local write is on the record. Debug-gated like the other
 * emitters; best-effort. */
function appendLocalWriteEvent(kind: string, id: string, value: string | number): void {
  // ALWAYS-ON marker (v17, deliberately before the debug gate): the
  // listener's suspicion trigger vetoes arming when a write-through
  // happened within the last ~90s — a correctness input, so it can't
  // ride the debug-gated dataset. mtime is the only payload.
  try {
    fs.writeFileSync(getLibraryDbPath() + ".last-local-write", "");
  } catch {
    // best-effort: a missed touch can only cost one harmless extra rebuild
  }
  try {
    if (getPreferenceValues<Preferences>().debugMode !== true) return;
    const eventsPath = getLibraryDbPath() + ".sync-events.jsonl";
    try {
      if (fs.statSync(eventsPath).size > 50 * 1024 * 1024) {
        fs.renameSync(eventsPath, eventsPath + ".old");
      }
    } catch {
      // missing file — fine
    }
    fs.appendFileSync(
      eventsPath,
      JSON.stringify({ ts: new Date().toISOString(), type: "local-write", kind, id, value }) + "\n",
    );
  } catch {
    // Never let capture affect a write.
  }
}

// Wait until no rebuild lock is held. readRebuildLock applies its own
// staleness checks (heartbeat, PID liveness, age TTL), so a dead holder can't
// stall us indefinitely — the lock will report null once it's deemed stale.
async function waitForNoRebuild(): Promise<void> {
  while ((await readRebuildLock()) !== null) {
    await sleep(100);
  }
}

export async function updateSongRatingInDb(id: string, rating: number): Promise<void> {
  appendLocalWriteEvent("rating", id, rating);
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    await updateSongField(getLibraryDbPath(), id, "rating", rating);
  });
}

export async function updateSongFavoritedInDb(id: string, isLoved: boolean): Promise<void> {
  appendLocalWriteEvent("favorited", id, isLoved ? 1 : 0);
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    await updateSongField(getLibraryDbPath(), id, "isLoved", isLoved ? 1 : 0);
  });
}

export async function updateAlbumFavoritedInDb(id: string, isLoved: boolean): Promise<void> {
  appendLocalWriteEvent("albumFavorited", id, isLoved ? 1 : 0);
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    await updateAlbumField(getLibraryDbPath(), id, "isLoved", isLoved ? 1 : 0);
  });
}

export async function updatePlaylistTrackIdsInDb(playlistId: string, trackIds: string[]): Promise<void> {
  appendLocalWriteEvent("playlistTrackIds", playlistId, trackIds.length);
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    await updatePlaylistTrackIds(getLibraryDbPath(), playlistId, JSON.stringify(trackIds));
  });
}

// --- Artist alias write wrappers ---
// All alias mutations are serialized through enqueueWrite (same as song/album
// writes) so they don't collide with one another or with an in-flight rebuild.
// Bridge return strings: "ok" / "dissolved" / "error: ..." / a new groupId
// from createAliasGroup. Wrappers translate these into typed return values.

export async function createAliasGroupInDb(displayArtistId: string, aliasArtistId: string): Promise<string> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await createAliasGroup(getLibraryDbPath(), displayArtistId, aliasArtistId);
    if (result.startsWith("error:")) throw new Error(result);
    return result;
  });
}

// `anchorArtistId` is any existing member (or display) of the target group; the
// bridge resolves its canonical_id and links `artistId` to the same group.
export async function addArtistToAliasInDb(anchorArtistId: string, artistId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await addArtistToAlias(getLibraryDbPath(), anchorArtistId, artistId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

// Returns true when the removal dissolved the group (≤1 member left), false
// when the group survived. Callers use this to decide whether to pop a view.
export async function removeArtistFromAliasInDb(artistId: string): Promise<boolean> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await removeArtistFromAlias(getLibraryDbPath(), artistId);
    if (result.startsWith("error:")) throw new Error(result);
    return result === "dissolved";
  });
}

// Promotes `newDisplayArtistId` (a member of its group) to the group's display.
export async function setAliasDisplayNameInDb(newDisplayArtistId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await setDisplayName(getLibraryDbPath(), newDisplayArtistId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

// `artistId` is any member of the group to dissolve.
export async function dissolveAliasInDb(artistId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await dissolveAlias(getLibraryDbPath(), artistId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

// `primaryArtistId` / `secondaryArtistId` are members of the two groups to
// merge; the surviving group keeps primary's display.
export async function mergeAliasesInDb(primaryArtistId: string, secondaryArtistId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await mergeAliases(getLibraryDbPath(), primaryArtistId, secondaryArtistId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

// --- Artist membership write wrappers ---
// Same serialization layer as alias writes. Bridge return strings:
// "ok" / "<uuid>" (createPhantomArtist) / "phantom-deleted:<id>" or
// "phantoms-deleted:<id1>,<id2>" (removeMembership) / "error: ...".

export async function createPhantomArtistInDb(name: string): Promise<string> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await createPhantomArtist(getLibraryDbPath(), name);
    if (result.startsWith("error:")) throw new Error(result);
    return result;
  });
}

// Convenience: create a phantom and immediately wire it into a membership
// edge with `currentArtistId`. Used by both the inline "Add Missing"
// action in ManageMembershipsView and the CreatePhantomArtistForm.
// Direction matches the surrounding view's direction — "roster" puts
// the phantom on the member side; "affiliations" puts it on the group
// side. Returns the new phantom's UUID.
export async function createPhantomAndLinkInDb(
  name: string,
  currentArtistId: string,
  direction: "roster" | "affiliations",
): Promise<string> {
  const phantomId = await createPhantomArtistInDb(name);
  const [groupId, memberId] = direction === "roster" ? [currentArtistId, phantomId] : [phantomId, currentArtistId];
  await addMembershipInDb(groupId, memberId);
  return phantomId;
}

export async function addMembershipInDb(groupId: string, memberId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await addMembership(getLibraryDbPath(), groupId, memberId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

// Returns the list of phantom IDs that were auto-deleted as a result of
// this removal (0, 1, or 2 — the group side, the member side, or both).
// Caller uses this to decide between the "Member/Affiliation Removed"
// toast and the "Profile Cleaned Up" toast.
export async function removeMembershipInDb(groupId: string, memberId: string): Promise<string[]> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await removeMembership(getLibraryDbPath(), groupId, memberId);
    if (result.startsWith("error:")) throw new Error(result);
    if (result === "ok") return [];
    if (result.startsWith("phantom-deleted:")) return [result.slice("phantom-deleted:".length)];
    if (result.startsWith("phantoms-deleted:")) return result.slice("phantoms-deleted:".length).split(",");
    return [];
  });
}

export async function mergePhantomIntoRealInDb(phantomId: string, realArtistId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await mergePhantomIntoReal(getLibraryDbPath(), phantomId, realArtistId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

export async function suppressPhantomMergeInDb(phantomId: string, realArtistId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await suppressPhantomMerge(getLibraryDbPath(), phantomId, realArtistId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

// --- Manual album link write wrappers ---
// User-curated multi-version-album sets. Same serialization layer as the
// alias / membership writes. Bridge return strings: "ok" / new groupId
// (createManualAlbumLinkGroup) / "error: ...".

export async function createManualAlbumLinkGroupInDb(firstAlbumId: string): Promise<string> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await createManualAlbumLinkGroup(getLibraryDbPath(), firstAlbumId);
    if (result.startsWith("error:")) throw new Error(result);
    return result;
  });
}

export async function addAlbumToManualLinkGroupInDb(groupId: string, albumId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await addAlbumToManualLinkGroup(getLibraryDbPath(), groupId, albumId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

export async function removeAlbumFromManualLinkGroupInDb(albumId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await removeAlbumFromManualLinkGroup(getLibraryDbPath(), albumId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

// --- Suggested Roster write wrappers ---
// approveRosterSuggestion takes a JSON array of {id?, name?} entries —
// id-only = existing artist/phantom, name-only = create phantom inline.

export type RosterMemberSpec = { id: string } | { name: string };

export async function approveRosterSuggestionInDb(collabArtistId: string, members: RosterMemberSpec[]): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await approveRosterSuggestion(getLibraryDbPath(), collabArtistId, JSON.stringify(members));
    if (result.startsWith("error:")) throw new Error(result);
  });
}

// Bulk variant — see Swift bridge comment. Single DB open + one
// transaction for the whole batch, scaling to thousands of entries
// in ~100-300ms instead of seconds. Returns the Swift result string
// ("ok: approved N, skipped M") so callers can show a real summary.
export interface RosterApprovalBatchEntry {
  collabArtistId: string;
  members: RosterMemberSpec[];
}

export async function approveRosterSuggestionsBulkInDb(entries: RosterApprovalBatchEntry[]): Promise<string> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await approveRosterSuggestionsBulk(getLibraryDbPath(), JSON.stringify(entries));
    if (result.startsWith("error:")) throw new Error(result);
    return result;
  });
}

export async function dismissRosterSuggestionInDb(collabArtistId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await dismissRosterSuggestion(getLibraryDbPath(), collabArtistId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

export async function excludeRosterSuggestionMemberInDb(collabArtistId: string, excludedName: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await excludeRosterSuggestionMember(
      getLibraryDbPath(),
      collabArtistId,
      excludedName.toLowerCase().trim(),
    );
    if (result.startsWith("error:")) throw new Error(result);
  });
}

// --- Manual album attribution write wrappers (Split Artist feature) ---
// Same serialization layer as the alias / membership / manual-link writes.
// createSplitProfile returns the new phantom UUID; the rest return "ok"
// (with a "ok-phantom-kept" variant on removeSplitProfile when the
// phantom still has membership edges and was preserved).

export async function createSplitProfileInDb(name: string): Promise<string> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await createSplitProfile(getLibraryDbPath(), name);
    if (result.startsWith("error:")) throw new Error(result);
    return result;
  });
}

export async function moveAlbumToProfileInDb(albumId: string, targetPhantomId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await moveAlbumToProfile(getLibraryDbPath(), albumId, targetPhantomId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

export async function revertAlbumAttributionInDb(albumId: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await revertAlbumAttribution(getLibraryDbPath(), albumId);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

export async function removeSplitProfileInDb(phantomId: string): Promise<{ phantomKept: boolean }> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await removeSplitProfile(getLibraryDbPath(), phantomId);
    if (result.startsWith("error:")) throw new Error(result);
    return { phantomKept: result === "ok-phantom-kept" };
  });
}

// --- Relationships export / import ---
// Export writes a JSON snapshot of every user-curated table to outputPath.
// Import reads such a file and applies in either "merge" (preserve local;
// imported wins on PK collision) or "replace" mode (wipe local first).
// Returns the bridge's success summary string so the UI can surface it.

export async function exportRelationshipsToFile(outputPath: string): Promise<void> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await exportRelationships(getLibraryDbPath(), outputPath);
    if (result.startsWith("error:")) throw new Error(result);
  });
}

export async function importRelationshipsFromFile(inputPath: string, mode: "merge" | "replace"): Promise<string> {
  return enqueueWrite(async () => {
    await waitForNoRebuild();
    const result = await importRelationships(getLibraryDbPath(), inputPath, mode);
    if (result.startsWith("error:")) throw new Error(result);
    return result;
  });
}
