import type { QueueState, QueueTrack } from "./dacp/types";

// --- Row id strategy: client-side UUIDs maintained across refreshes ---
//
// DACP gives us no per-instance handle. `ceQI` is `position + 1` and gets
// renumbered on every reorder, so it can't anchor a React identity. The
// obvious fallback — `${title}|${artist}|${album}|${dupIndex}` — has a
// subtle failure mode: when two adjacent identical tracks change order via
// `move-pair`, their dupIndex values swap, so the *ids swap between the two
// physical rows*. After a duplicate move, the cursor would track the
// displaced row's id and visibly stick to the wrong row.
//
// Each track instance instead gets a stable client-side UUID that we keep
// attached to that instance across queue refreshes and across the
// optimistic-then-confirmed move flow. Combined with controlled selection
// (selectedItemId, set programmatically after each optimistic move in
// useQueueState), the cursor follows the moved row through bursts,
// shuffles, and track-end shifts.
//
// Keys are section prefixes; arrays are parallel to the section's tracks
// (rowIds.pn[i] is the id for queue.playingNext[i] — *normally*).
//
// CAVEAT — rowId / track decoupling: handleMoveToTop in useQueueState
// deliberately breaks the rowIds[i] ↔ tracks[i] semantic mapping to keep
// the cursor pinned at the moved item's original visual position. After
// a pinned Move to Top, rowIds[i] is the React/Raycast identity for the
// row at position i, but the *track* at that position is whatever
// shifted into the slot. The reconciler below (pass 1) preserves this
// pinning across the DACP-confirmed refresh because positions match
// content-for-content. If you change reconcileRowIds, do NOT switch
// pass 1's "match prevTracks[i] === newTracks[i]" check to a
// content-pool lookup — that would reattach rowIds by content key and
// undo the pin every refresh.
export type RowIdStore = {
  pn: string[];
  cp: string[];
  auto: string[];
  hist: string[];
};

export const EMPTY_ROW_IDS: RowIdStore = { pn: [], cp: [], auto: [], hist: [] };

let _rowIdCounter = 0;
export function generateRowId(): string {
  return `row-${++_rowIdCounter}`;
}

export function contentKey(t: QueueTrack): string {
  return `${t.title}${t.artist}${t.album}`;
}

/** Build a fingerprint from queue state for change detection. */
export function fingerprint(q: QueueState): string {
  const np = q.nowPlaying?.title ?? "";
  const pn = q.playingNext.map((t) => t.title).join("|");
  const hist = q.history.map((t) => t.title).join("|");
  // Autoplay by title, not length: the list is a fixed 10 slots that Music.app
  // refills as tracks are consumed, so its length almost never moves while its
  // contents do. Cheap to compare — it's capped at 10 either way.
  const auto = q.autoplay.map((t) => t.title).join("|");
  return `${np}::${pn}::${q.continuePlaying.length}::${auto}::${hist}`;
}

/**
 * Reconcile previous ids against a new queue state, preserving instance
 * identity across DACP refreshes.
 *
 * Two id pools, both keyed by track content:
 *  - `futurePool` — unified across Playing Next + Continue Playing. Music.app
 *    can reclassify a track between these sections when the queue source
 *    changes (album finishes, auto-mix kicks in, etc); the user can't move
 *    a track across the section boundary themselves, but the boundary can
 *    shift under us. Sharing the pool lets a rowId follow the same logical
 *    track across that shift.
 *  - `histPool` — separate. Tracks only enter history (via now-playing →
 *    history when a track finishes); they never move back out. A track that
 *    plays through transits through the "now-playing" slot, which uses a
 *    static `"now-playing"` id outside `rowIds`, so the new top-of-history
 *    entry has no prior rowId to inherit and gets a fresh one. The hist
 *    pool exists for the steady-state history-stays-the-same case. Crucially
 *    it MUST be separate from futurePool: if the user re-adds a song that's
 *    in history (back into PN), that's a new instance — claiming the
 *    history entry's id would visibly steal it from the history row.
 *
 * Per-section reconciliation has two passes:
 *  1. Same-position content match (steady state, optimistic-confirmed). For
 *     each `new[i]` that matches `prev[i]` by content, claim the id at that
 *     position from the section's pool. Zero churn in steady state.
 *  2. Pool drain by content key, in order. Anything left unfilled takes the
 *     next id of matching content from the pool; if the pool's exhausted
 *     for that content, generate a fresh id. Cross-section migration
 *     (PN↔CP) is handled here implicitly: pass 1 fails (different prev
 *     content at the new index), pass 2 finds the id in `futurePool`.
 *
 * For two adjacent identical tracks, pass 1 preserves whichever id was at
 * which position — so an optimistic splice that put the moved id at the
 * new position stays put through the DACP-confirmed refresh.
 */
export function reconcileRowIds(prev: QueueState | null, prevIds: RowIdStore, next: QueueState): RowIdStore {
  const futurePool = new Map<string, string[]>();
  const histPool = new Map<string, string[]>();
  const seed = (pool: Map<string, string[]>, tracks: QueueTrack[], ids: string[]) => {
    for (let i = 0; i < tracks.length && i < ids.length; i++) {
      const key = contentKey(tracks[i]);
      let bucket = pool.get(key);
      if (!bucket) {
        bucket = [];
        pool.set(key, bucket);
      }
      bucket.push(ids[i]);
    }
  };
  if (prev) {
    seed(futurePool, prev.playingNext, prevIds.pn);
    seed(futurePool, prev.continuePlaying, prevIds.cp);
    // Autoplay shares the future pool: a track Music.app was going to autoplay
    // can end up in the real queue instead (the user promotes it, or the source
    // playlist grows), and sharing the pool lets its rowId follow it across.
    seed(futurePool, prev.autoplay, prevIds.auto);
    seed(histPool, prev.history, prevIds.hist);
  }

  const reconcile = (
    prevTracks: QueueTrack[],
    prevIdsArr: string[],
    newTracks: QueueTrack[],
    pool: Map<string, string[]>,
  ): string[] => {
    const result: (string | undefined)[] = new Array(newTracks.length).fill(undefined);

    for (let i = 0; i < newTracks.length && i < prevTracks.length; i++) {
      if (contentKey(newTracks[i]) !== contentKey(prevTracks[i])) continue;
      const id = prevIdsArr[i];
      if (!id) continue;
      const bucket = pool.get(contentKey(newTracks[i]));
      if (!bucket) continue;
      const idx = bucket.indexOf(id);
      if (idx === -1) continue;
      bucket.splice(idx, 1);
      result[i] = id;
    }

    for (let i = 0; i < newTracks.length; i++) {
      if (result[i] !== undefined) continue;
      const key = contentKey(newTracks[i]);
      const bucket = pool.get(key);
      if (bucket && bucket.length > 0) {
        result[i] = bucket.shift();
      } else {
        result[i] = generateRowId();
      }
    }

    return result as string[];
  };

  return {
    pn: reconcile(prev?.playingNext ?? [], prevIds.pn, next.playingNext, futurePool),
    cp: reconcile(prev?.continuePlaying ?? [], prevIds.cp, next.continuePlaying, futurePool),
    auto: reconcile(prev?.autoplay ?? [], prevIds.auto, next.autoplay, futurePool),
    hist: reconcile(prev?.history ?? [], prevIds.hist, next.history, histPool),
  };
}
