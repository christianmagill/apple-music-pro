import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { readJsonFile, workerSubdir, writeJsonAtomic } from "./heartbeat";

// Durable append buffer for queue adds (WORKER-PLAN-v2 §7). Unlike the one-shot
// job store, the queue is a STREAM: the user keeps adding while a single detached
// drainer consumes the buffer in order (queue position matters). Each add is an
// entry file `queue-buffer/<createdAt>-<rand>.qadd`; the filename's zero-free
// 13-digit ms prefix sorts lexically = chronological, so the drainer processes
// oldest-first. The drainer (`assets/runner.mjs`) reads + deletes these — keep
// the shape in sync with it.

export interface QueueEntry {
  /** Which Shortcut insert to run. */
  input: "play-next" | "play-later";
  /** Track persistent IDs in NATURAL order (the drainer owns all reordering).
   * For an album add this is empty and `albumId` is set instead — the detached
   * drainer resolves the album's tracks itself at drain time, so the view never
   * does a blocking DB read (a synchronous node:sqlite read on the UI thread
   * dropped the user's next keypress; songs/playlists carry their ids already). */
  ids: string[];
  /** When set, the drainer resolves this album's track IDs (ordered by disc then
   * track) via node:sqlite readonly, in place of the empty `ids`. */
  albumId?: string;
  /** When set, the drainer resolves this playlist's track IDs itself — live
   * from Music via AppleScript (fresh smart-playlist membership; cloud-only
   * playlist items keep the ids Music answers to), falling back to the
   * library.db trackIds blob — and fills the scratch playlist by duplicating
   * from THIS source playlist, which rescues cloud items that aren't in the
   * library. `ids` is empty, like album adds. */
  playlistId?: string;
  /** Shuffle the resolved ids before queueing (the Auto-Shuffle Playlists
   * preference, applied in the drainer now that the view no longer holds the
   * ids). Only meaningful with `playlistId`. */
  shuffle?: boolean;
  /** The versioned Shortcut name + scratch playlist, passed through so the bare
   * drainer needn't know the extension's constants. */
  shortcutName: string;
  queuePlaylist: string;
  createdAt: number;
}

function bufferDir(): string {
  return workerSubdir("queue-buffer");
}

/** Append one add to the durable buffer. Atomic tmp+rename (an id list can be
 * large, past the atomic-append size), so a reader never sees a partial entry. */
export function appendQueueEntry(entry: QueueEntry): void {
  const name = `${entry.createdAt}-${randomUUID().slice(0, 8)}.qadd`;
  writeJsonAtomic(path.join(bufferDir(), name), entry);
}

/** Count pending buffer entries — the supervisor uses this to decide whether a
 * stranded buffer needs a fresh drainer spawned. */
export function countQueueEntries(): number {
  try {
    return fs.readdirSync(bufferDir()).filter((n) => n.endsWith(".qadd")).length;
  } catch {
    return 0;
  }
}

/** Live-progress status the drainer writes as it works (WORKER-PLAN-v2 §5a); the
 * Queue view reads it for its "Queueing… N tracks" toast. `queued` is the
 * running count; use the drain lock (not `active`) as the authoritative
 * running/idle signal. */
export interface DrainStatus {
  active: boolean;
  queued: number;
  updatedAt: number;
}

export function readDrainStatus(): DrainStatus | null {
  return readJsonFile<DrainStatus>(path.join(bufferDir(), "drain-status.json"));
}
