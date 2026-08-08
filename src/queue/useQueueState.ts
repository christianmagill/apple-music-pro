import { environment, getPreferenceValues, showToast, Toast } from "@raycast/api";
import { usePromise } from "@raycast/utils";
import { useCallback, useEffect, useRef, useState } from "react";
import fs from "fs";
import path from "path";
import { getQueue, moveTrack } from "./dacp/client";
import type { QueueState, QueueTrack } from "./dacp/types";
import type { Preferences } from "../lib/types";
import { isMusicRunning } from "../lib/applescript";
import { musicNotOpenToast } from "../lib/user-errors";
import { getCurrentTrack } from "../lib/applescript";
import { loadSongsByIds, lookupAlbumId } from "../lib/db/reads";
import { EMPTY_ROW_IDS, fingerprint, reconcileRowIds, type RowIdStore } from "./row-ids";
import { bufferedLog, markAction } from "../lib/log-window";

// 2s poll. The DACP subscriber is no longer wired up (it ran into a
// persistent 403 storm on macOS 26's playstatusupdate endpoint), so this
// poll is now the *only* source of truth for queue / nowPlaying changes.
// 2s halves the worst-case track-end and CP↔PN-reclassification detection
// lag versus 5s while keeping the playstatusupdate request rate at 0.5/s,
// well below the threshold that triggered the 403 storm we just escaped.
const POLL_INTERVAL = 2000;
// Once a hook has gone IDLE_TIMEOUT_MS without any user-driven action
// (move/refresh/shuffle/etc — anything that calls noteUserAction below) it
// stops polling. Resets on every action, so a user actively curating the queue
// is never idled out. This is the safety net for the "user closed View Queue
// but the React unmount cleanup never fired" case — the hook eventually puts
// itself to sleep instead of polling forever in a dead background process.
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
// Heartbeat file written on hook mount with this process's identity. Every
// poll tick reads it; if the identity on disk no longer matches ours, a newer
// View Queue instance (possibly in a different Node process — see the V2
// ghost-poll memory note) has taken over and we are a ghost. We then become
// inert: clear our interval, flip isMountedRef, stop hitting DACP. The
// newest mount always wins because the file is overwritten unconditionally.
const HEARTBEAT_FILE = "view-queue-active.json";
interface QueueHeartbeat {
  pid: number;
  instanceId: number;
  mountedAt: number;
}
function heartbeatPath(): string {
  return path.join(environment.supportPath, HEARTBEAT_FILE);
}
function writeHeartbeat(identity: QueueHeartbeat): void {
  try {
    if (!fs.existsSync(environment.supportPath)) {
      fs.mkdirSync(environment.supportPath, { recursive: true });
    }
    fs.writeFileSync(heartbeatPath(), JSON.stringify(identity));
  } catch (err) {
    // Best-effort — if we can't write, we just won't ghost-detect. Worst case
    // is the polling continues, which is what's already happening.
    console.error("[ViewQueue] Could not write heartbeat:", err);
  }
}
function isStillActiveInstance(identity: QueueHeartbeat): boolean {
  try {
    const raw = fs.readFileSync(heartbeatPath(), "utf8");
    const current = JSON.parse(raw) as QueueHeartbeat;
    return current.pid === identity.pid && current.instanceId === identity.instanceId;
  } catch {
    // Missing/unreadable file → assume we're still active. Failing open means
    // a file-system hiccup never kills a legit poll loop.
    return true;
  }
}
// After this many consecutive failed polls in a row, the poll body
// becomes a no-op until the user takes a refresh action. Without this,
// when Music.app is closed (or DACP is down for any reason) the ghost
// poll can burn ~3s of dns-sd discovery + DACP retry per tick forever.
// 3 was chosen so transient hiccups (one-off ECONNREFUSED that recovers
// on the next attempt) don't trip the brake, but a genuinely-down DACP
// stops doing work within ~15s.
const MAX_CONSECUTIVE_POLL_ERRORS = 3;
const debug = () => getPreferenceValues<Preferences>().debugMode;

// Diagnostics for Raycast V2 lifecycle issue: polling continues after the
// user dismisses View Queue. Module-level counters survive across hook
// instances so we can spot stacking (multiple alive at once) and tag each
// poll tick to correlate with [DACP] logs from the client.
let instanceCounter = 0;
let aliveInstances = 0;

/** Sections whose tracks can be reordered. History can't (it's already played),
 * and the now-playing slot isn't a section. Autoplay can — Music.app's own UI
 * allows dragging within it, and DACP accepts the same move-pair against the
 * global forward index. */
export type MovableSection = "pn" | "cp" | "auto";

/** Track-array key on QueueState for a movable section. */
const SECTION_TRACKS: Record<MovableSection, "playingNext" | "continuePlaying" | "autoplay"> = {
  pn: "playingNext",
  cp: "continuePlaying",
  auto: "autoplay",
};

/** Where a section's first track sits in the flat forward index space that
 * DACP's move-pair addresses. Read straight off the section table the response
 * carried rather than re-derived from section order, so a move can't target the
 * wrong track if Music.app ever lays the sections out differently. */
function sectionOffsetFor(q: QueueState, section: MovableSection): number {
  return q.sectionOffsets[SECTION_TRACKS[section]];
}

export interface UseQueueStateResult {
  queue: QueueState | null;
  rowIds: RowIdStore;
  isLoading: boolean;
  /** Pass to <List onSelectionChange>. Tracks the user's manual cursor
   * navigation for diagnostics and resets the idle-timeout (any keyboard
   * movement counts as activity, not just moves/refresh). The List runs
   * uncontrolled — we don't pass selectedItemId at all — so Raycast owns
   * cursor position. See cursorRowIdRef in the hook body for the why. */
  onSelectionChange: (id: string | null) => void;
  handleMoveUp: (rowId: string, sectionPrefix: MovableSection) => void;
  handleMoveDown: (rowId: string, sectionPrefix: MovableSection) => void;
  handleMoveToTop: (rowId: string, sectionPrefix: MovableSection) => void;
  handleShufflePlayingNext: () => Promise<void>;
  handleShuffleContinuePlaying: () => Promise<void>;
  handleRefresh: () => Promise<void>;
}

// Recover albumId for queue tracks whose DACP entry lacks `asai`. Tracks played
// from the Apple Music *catalog* page (vs the Library page) serialize in the
// sparse cloud format (ceQP, no asai) even when the album is downloaded in the
// library — which would force them onto the unreliable iTunes cloud-artwork
// lookup (missed / wrong-album covers). Resolve the local albumId from the DB by
// album+artist so they use local artwork; tracks genuinely not in the library
// resolve to "" and correctly stay on the cloud path. Cached by album + artist
// (queue tracks overwhelmingly share an album, so this collapses to few queries).
const albumIdCache = new Map<string, string>();
async function resolveAlbumId(album: string, artist: string): Promise<string> {
  const key = `${album}\u0000${artist}`;
  const hit = albumIdCache.get(key);
  if (hit !== undefined) return hit;
  const id = (await lookupAlbumId(album, artist)) ?? "";
  albumIdCache.set(key, id);
  return id;
}
async function enrichAlbumIds(tracks: QueueTrack[]): Promise<void> {
  await Promise.all(
    tracks.map(async (t) => {
      if (t.albumId || !t.album) return;
      const id = await resolveAlbumId(t.album, t.artist);
      if (id) t.albumId = id;
    }),
  );
}

export function useQueueState(): UseQueueStateResult {
  const [queue, setQueue] = useState<QueueState | null>(null);
  const [rowIds, setRowIds] = useState<RowIdStore>(EMPTY_ROW_IDS);
  const [isLoading, setIsLoading] = useState(true);
  // Ref tracking where Raycast's cursor actually is, updated by
  // onSelectionChange. We run the List fully uncontrolled (no selectedItemId
  // prop) because passing it forces Raycast into centered-cursor mode that
  // breaks natural arrow-key navigation feel, and Raycast's selectedItemId
  // doesn't trigger scroll-into-view anyway — its docstring is literally
  // "Selects the item with the specified id." So the cursor lives in
  // Raycast under uncontrolled selection; we just listen via
  // onSelectionChange to record the position for diagnostics and the
  // idle-timeout activity ping.
  const cursorRowIdRef = useRef<string | undefined>(undefined);

  // Refs that mirror the latest committed queue + ids. Move handlers and
  // reconciliation read these synchronously (outside any useState updater),
  // because React state setters don't expose the post-update value until the
  // next render and we may have multiple updates landing in one event.
  const queueRef = useRef<QueueState | null>(null);
  const rowIdsRef = useRef<RowIdStore>(EMPTY_ROW_IDS);
  // Fingerprint of the last DACP-confirmed queue. Polling compares against
  // this to detect actual changes; the post-move refresh waits for it to
  // change before reconciling, so we don't commit a stale pre-move read.
  const lastFingerprint = useRef("");
  // Count of in-flight user-initiated mutations. Polling skips refreshes
  // while > 0 so it can't clobber an in-progress optimistic update with a
  // still-pre-mutation DACP read. Counter (rather than boolean) so chained
  // rapid keypresses don't drop the guard between overlapping moves.
  const mutatingRef = useRef(0);
  // Consecutive poll-failure counter. Increments each time fetchQueue(true)
  // returns null; resets to 0 on a successful poll OR a user-initiated
  // refresh. When it crosses MAX_CONSECUTIVE_POLL_ERRORS the poll body
  // becomes a no-op so we stop hammering dns-sd / DACP every 2s on a dead
  // Music.app. The user resumes polling by triggering handleRefresh
  // (e.g. via the Refresh action), which resets the counter.
  const consecutivePollErrorsRef = useRef(0);
  // In-flight guard for the poll loop. setInterval fires every 2s
  // regardless of whether the previous tick's fetchQueue has returned;
  // each fetch can hang up to 10s on DACP timeout. Without this flag,
  // a stuck Music.app produces 5+ overlapping in-flight fetches before
  // the consecutive-failure brake even registers its first failure,
  // and trailing timeouts continue spamming the log for ~10s after the
  // brake engages. With the guard, at most ONE fetch is in flight at a
  // time — cascade reduces to a clean "fetch → timeout → fetch → ..." sequence.
  const pollInFlightRef = useRef(false);
  // Hook-scoped mount flag. Hoisted out of the polling useEffect so all
  // toast-emitting paths (initial load, manual refresh, post-move refresh,
  // poll) can gate on it. Without this, an in-flight DACP request whose
  // promise resolves AFTER the view is dismissed would still toast onto
  // whatever view the user has navigated to (e.g. Search Music) — exactly
  // the cross-view toast leakage the user reported. Also belt-and-braces
  // protection against Raycast V2's late-unmount cleanup.
  const isMountedRef = useRef(true);
  // Timestamp of the last user-driven action (move, refresh, shuffle, etc).
  // Polling compares Date.now() - lastActionAt against IDLE_TIMEOUT_MS; if the
  // user has been idle longer than that, the poll body goes inert. Initialised
  // to mount time so a freshly opened view gets the full idle budget.
  const lastActionAtRef = useRef(Date.now());
  const noteUserAction = useCallback(() => {
    lastActionAtRef.current = Date.now();
  }, []);
  // Wired to <List onSelectionChange>. Records the user's manual cursor
  // movement AND counts it as user activity for the idle-timeout — without
  // the noteUserAction call here, a user who's actively scrolling the
  // queue but not pressing action keys would still get idled out at 30min.
  const onSelectionChange = useCallback(
    (id: string | null) => {
      const next = id ?? undefined;
      if (debug())
        bufferedLog(`[Selection] onSelectionChange prev=${cursorRowIdRef.current ?? "undef"} next=${next ?? "undef"}`);
      cursorRowIdRef.current = next;
      noteUserAction();
    },
    [noteUserAction],
  );
  // Set when fetchAndApply runs during an active mutation (mutatingRef > 0).
  // The mutation's finally drains this flag and refreshes once the
  // burst/shuffle completes — so a track-end mid-shuffle doesn't leave the
  // queue stale until the next 2s auto-poll.
  const pendingPlayerEventRef = useRef(false);
  // Re-entry guard for handleShufflePlayingNext. Single moves are allowed to
  // overlap (mutatingRef tracks those), but a second shuffle triggered while
  // the first is in flight would Fisher-Yates over partially-shuffled
  // optimistic state, scrambling both runs' move plans. Dedicated flag so we
  // can block shuffle-on-shuffle without affecting single moves.
  const isShufflingRef = useRef(false);

  // `silent` suppresses error toasts. The poll-driven path passes silent=true
  // because Raycast's V2 lifecycle leaves polls firing after the view is
  // dismissed (see the useEffect comment below), and a DACP timeout from a
  // ghost poll would otherwise pop a system-level toast even when Raycast
  // itself is hidden. User-initiated loads (initial / manual refresh /
  // post-move refresh) still toast normally — but only when the view is
  // still mounted. After unmount every path is silent, regardless of `silent`.
  const fetchQueue = useCallback(async (silent = false) => {
    const startedAt = Date.now();
    try {
      // Pass last known nowPlaying so getQueue can preserve it if the
      // playstatusupdate request fails (rate-limited, etc) while
      // playqueue-contents still succeeds. Prevents nowPlaying from flipping
      // null↔value and churning the UI on transient endpoint failures.
      const result = await getQueue(queueRef.current?.nowPlaying);
      if (!result) {
        // The actual reason was logged inside getQueue (see client.ts) — this
        // line just records that the View Queue caller saw a null.
        console.error(`[ViewQueue] getQueue() returned null after ${Date.now() - startedAt}ms`);
        if (!silent && isMountedRef.current) {
          // User state, not a code error: a null queue means no DACP
          // session — Music closed, or Home Sharing off.
          await showToast(
            isMusicRunning()
              ? {
                  style: Toast.Style.Failure,
                  title: "Couldn't Load Queue",
                  message: "Make sure Home Sharing is enabled in System Settings → General → Sharing.",
                }
              : musicNotOpenToast("The queue can only be read while Music is running."),
          );
        } else if (!silent) {
          // Unconditional — user wants to know when a toast was suppressed
          // so they can correlate ghost-poll diagnostics in the log.
          console.log("[ViewQueue] Suppressed 'Could not fetch queue' toast — hook unmounted");
        }
        return null;
      }
      // DACP can't name Apple Music catalog (URL) tracks — it omits the
      // now-playing strings for them (see getNowPlaying), so nowPlaying comes
      // back null even mid-playback. Resolve via AppleScript `current track`,
      // which works for URL tracks. Runs every poll while a catalog track
      // plays (so catalog→catalog track changes stay fresh); the queue
      // fingerprint dedups by title, so a stable track won't re-render.
      // albumId from the library DB by persistent ID — empty for catalog
      // tracks, so Now Playing artwork falls back to the cloud lookup.
      if (!result.nowPlaying) {
        try {
          const ct = await getCurrentTrack();
          if (ct.name) {
            const rows = await loadSongsByIds([ct.persistentId]);
            result.nowPlaying = { title: ct.name, artist: ct.artist, album: ct.album, albumId: rows[0]?.albumId ?? "" };
          }
        } catch {
          // getCurrentTrack throws when stopped — leave nowPlaying null.
        }
      }
      // Recover local albumId for catalog-played tracks missing asai (see
      // enrichAlbumIds) so they use reliable local artwork instead of the
      // hit-or-miss per-title cloud lookup. Covers every section + now playing.
      await Promise.all([
        enrichAlbumIds(result.history),
        enrichAlbumIds(result.continuePlaying),
        enrichAlbumIds(result.playingNext),
        enrichAlbumIds(result.autoplay),
      ]);
      if (result.nowPlaying && !result.nowPlaying.albumId && result.nowPlaying.album) {
        const id = await resolveAlbumId(result.nowPlaying.album, result.nowPlaying.artist);
        if (id) result.nowPlaying.albumId = id;
      }
      if (debug()) {
        bufferedLog(
          `[ViewQueue] Queue loaded in ${Date.now() - startedAt}ms: nowPlaying=${result.nowPlaying?.title ?? "none"}, PN=${result.playingNextCount} tracks, CP=${result.continuePlaying.length} tracks, Autoplay=${result.autoplay.length} tracks`,
        );
      }
      return result;
    } catch (err) {
      console.error(`[ViewQueue] getQueue() threw after ${Date.now() - startedAt}ms:`, err);
      if (!silent && isMountedRef.current) {
        await showToast({ style: Toast.Style.Failure, title: "Couldn't Load Queue", message: String(err) });
      } else if (!silent) {
        console.log("[ViewQueue] Suppressed 'Queue error' toast — hook unmounted");
      }
      return null;
    }
  }, []);

  /**
   * Commit a fresh DACP queue. Reconciles row ids against the latest local
   * state so existing instance ids stay attached to the same logical tracks
   * across the refresh. Updates refs synchronously *before* scheduling the
   * re-render, so any handler that fires before the next render reads
   * consistent data from the refs.
   */
  const applyQueueUpdate = useCallback((newQueue: QueueState) => {
    const newIds = reconcileRowIds(queueRef.current, rowIdsRef.current, newQueue);
    queueRef.current = newQueue;
    rowIdsRef.current = newIds;
    lastFingerprint.current = fingerprint(newQueue);
    setQueue(newQueue);
    setRowIds(newIds);
    if (debug()) {
      const sel = cursorRowIdRef.current;
      // "now-playing" is the static id for the NowPlayingSection row, not a
      // reconciled rowId — it lives outside rowIds and shouldn't be flagged.
      if (sel && sel !== "now-playing") {
        const found = (["pn", "cp", "auto", "hist"] as const).find((k) => newIds[k].includes(sel));
        if (!found) {
          bufferedLog(
            `[Selection] applyQueueUpdate: selectedItemId=${sel} NOT FOUND in new rowIds ` +
              `(pn=${newIds.pn.length} cp=${newIds.cp.length} auto=${newIds.auto.length} hist=${newIds.hist.length})`,
          );
        } else {
          bufferedLog(
            `[Selection] applyQueueUpdate: selectedItemId=${sel} resolved to ${found}[${newIds[found].indexOf(sel)}]`,
          );
        }
      }
    }
  }, []);

  /**
   * Optimistic move: re-arrange a section's tracks AND ids in lockstep
   * without waiting for DACP to confirm. Because the moved track keeps its
   * stable row id across the splice, Raycast's id-following moves the cursor
   * to the new visible position immediately — no programmatic
   * `selectedItemId` assignment needed (which is good, because V2 ignores
   * those — see the row-id strategy block comment in queue/row-ids.ts).
   *
   * Used by Move Up and Move Down. Move to Top uses a sibling variant
   * (applyOptimisticMoveToTopPinned, below) that decouples rowIds from
   * tracks so the cursor pins at the original visual slot instead of
   * chasing the moved row all the way to the top.
   *
   * Deliberately does NOT touch `lastFingerprint`. That ref tracks
   * DACP-confirmed state and only advances inside `applyQueueUpdate`.
   * Leaving it on the pre-move value lets the post-move refresh poll detect
   * when DACP has actually applied the change.
   */
  const applyOptimisticMove = useCallback((sectionPrefix: MovableSection, from: number, to: number) => {
    const prevQueue = queueRef.current;
    const prevIds = rowIdsRef.current;
    if (!prevQueue) return;
    const tracksKey = SECTION_TRACKS[sectionPrefix];
    const tracks = prevQueue[tracksKey];
    const ids = prevIds[sectionPrefix];
    if (from === to || from < 0 || from >= tracks.length || to < 0 || to >= tracks.length) return;

    const newTracks = tracks.slice();
    const newIds = ids.slice();
    const [movedTrack] = newTracks.splice(from, 1);
    const [movedId] = newIds.splice(from, 1);
    newTracks.splice(to, 0, movedTrack);
    newIds.splice(to, 0, movedId);

    const newQueue: QueueState = { ...prevQueue, [tracksKey]: newTracks };
    const newRowIds: RowIdStore = { ...prevIds, [sectionPrefix]: newIds };
    queueRef.current = newQueue;
    rowIdsRef.current = newRowIds;
    setQueue(newQueue);
    setRowIds(newRowIds);
  }, []);

  /**
   * Move-to-Top variant that pins the cursor visually instead of letting
   * it follow the moved row to the top. Two-part trick:
   *
   *   1. Rotate the track to the top WITHOUT moving its rowId — the
   *      rowIds[i] ↔ tracks[i] semantic mapping is deliberately broken;
   *      each rowId is now just the React/Raycast row identity for
   *      whichever track happens to be in slot i.
   *   2. Swap the moved item's rowId with the one immediately below it
   *      (rowIds[from] ↔ rowIds[from+1]). This nudges the cursor's
   *      tracked id down by one slot, so Raycast lands the cursor on
   *      the track that used to sit just below the moved one — the
   *      least-jarring landing spot.
   *
   * Edge case: when the moved item is the LAST row in its section there's
   * no "below" row to swap with, so we skip the swap and the cursor
   * stays at the original visual index, which now shows the track that
   * shifted down from immediately above. Acceptable fallback.
   *
   * Why not selectedItemId: we tried two variants — passing
   * selectedItemId to controlled-nudge the cursor onto the target row,
   * and a conditional-spread version that flipped to uncontrolled after
   * Raycast acknowledged. Both produced a visible two-step motion
   * (cursor follows moved row to top, then jumps to Now Playing) because
   * Raycast bounces back to its default first-row selection when control
   * is released. The rowId pin is the only approach that gives a clean
   * single-step landing without ever putting the List into controlled
   * mode.
   *
   * Reconciler interaction: applyQueueUpdate compares this optimistic
   * state to the DACP-confirmed state position-by-position. When DACP
   * confirms the move, both states have identical [moved, ...others]
   * order, so reconcileRowIds pass 1 preserves the rowIds at their
   * pinned positions through the refresh. (See the CAVEAT block at the
   * top of row-ids.ts.)
   *
   * Graceful degrade — if an external DACP client reorders the queue
   * while a pin is in effect, pass 1 misses (positions diverge) and
   * pass 2 reattaches rowIds by content key, undoing the pin. The
   * cursor falls back to following the moved track wherever it lives.
   * Acceptable for a rare corner case.
   *
   * Subsequent move operations on pinned rows still work: handleMoveUp
   * and handleMoveDown look up the row by its current rowId (which is
   * whatever id is at the cursor's visual position) and compute the
   * DACP move-pair against that position. The optimistic apply and the
   * DACP confirmation produce identical resulting orderings, so the
   * reconciler preserves whatever state the pin left things in.
   */
  const applyOptimisticMoveToTopPinned = useCallback((sectionPrefix: MovableSection, from: number) => {
    const prevQueue = queueRef.current;
    const prevIds = rowIdsRef.current;
    if (!prevQueue) return;
    const tracksKey = SECTION_TRACKS[sectionPrefix];
    const tracks = prevQueue[tracksKey];
    const ids = prevIds[sectionPrefix];
    if (from <= 0 || from >= tracks.length) return;

    const newTracks = tracks.slice();
    const [movedTrack] = newTracks.splice(from, 1);
    newTracks.splice(0, 0, movedTrack);

    // Cursor-landing nudge: swap the moved row's id with the one directly
    // below it so Raycast's id-tracked cursor moves down to the visual
    // slot where the next track now lives. Skipped when the moved row is
    // last in its section — no "below" to swap with, fall back to
    // landing on the row that shifted in from above.
    let newIds = ids;
    if (from < ids.length - 1) {
      newIds = ids.slice();
      [newIds[from], newIds[from + 1]] = [newIds[from + 1], newIds[from]];
    }

    const newQueue: QueueState = { ...prevQueue, [tracksKey]: newTracks };
    const newRowIds: RowIdStore = newIds === ids ? prevIds : { ...prevIds, [sectionPrefix]: newIds };
    queueRef.current = newQueue;
    rowIdsRef.current = newRowIds;
    setQueue(newQueue);
    if (newIds !== ids) setRowIds(newRowIds);
  }, []);

  /**
   * Fetch the current DACP queue and apply it unconditionally — unless a
   * mutation has started in the meantime, in which case set the pending
   * flag so the mutation's finally drains us once it completes.
   *
   * Called from the mutation finally-blocks (performMove / handleMoveToTop /
   * shuffle) to drain a player event that landed mid-mutation. The flag
   * guards against the same read/write race the per-move refresh hit —
   * the fetch can start, the user starts a burst mid-fetch, the fetch
   * returns with pre-burst state. Without the mutating-ref check we'd
   * overwrite the optimistic state.
   */
  const fetchAndApply = useCallback(async () => {
    const result = await fetchQueue(true);
    if (!result) return;
    if (mutatingRef.current > 0) {
      pendingPlayerEventRef.current = true;
      return;
    }
    applyQueueUpdate(result);
  }, [fetchQueue, applyQueueUpdate]);

  // Initial load
  usePromise(async () => {
    setIsLoading(true);
    const result = await fetchQueue();
    if (result) applyQueueUpdate(result);
    setIsLoading(false);
  }, []);

  // Auto-poll every POLL_INTERVAL — skip while mutating, skip after unmount,
  // and become inert if a newer hook instance has taken over (heartbeat file)
  // or the user has been idle past IDLE_TIMEOUT_MS.
  //
  // The mountedRef guard is belt-and-suspenders for Raycast V2: in some pop /
  // navigate-away scenarios the React unmount cleanup runs LATE relative to
  // when the user perceives the view as dismissed, which leaves the polling
  // firing in the background and spamming [DACP] logs. The heartbeat file +
  // idle timeout below catch the cases where mountedRef alone isn't enough:
  // ghosts in a different Node process (V2 dev-mode stale processes), and
  // hooks that survived an entire user-walks-away session.
  useEffect(() => {
    isMountedRef.current = true;
    const instanceId = ++instanceCounter;
    aliveInstances++;
    const tag = `[ViewQueue:#${instanceId}]`;
    const identity: QueueHeartbeat = { pid: process.pid, instanceId, mountedAt: Date.now() };
    writeHeartbeat(identity);
    lastActionAtRef.current = identity.mountedAt;
    if (debug()) console.log(`${tag} Hook mounted (alive=${aliveInstances}, pid=${identity.pid})`);

    // NOTE: subscribePlayState is intentionally NOT wired here. On macOS 26,
    // Music.app's playstatusupdate endpoint enters a persistent 403 state
    // under sustained load that survives session re-login — once tripped,
    // every long-poll on a fresh session also 403s. The subscriber's recovery
    // loop then runs continuously, spamming dns-sd discovery, and getNowPlaying
    // (same endpoint) starts intermittently failing too, flipping the UI's
    // nowPlaying null↔value and visually jumping the list. The 2s auto-poll
    // below is now the sole event source; the long-poll subscriber was
    // removed, and could be reintroduced in a future rate-limit-aware version.

    const stopPolling = (reason: string): void => {
      isMountedRef.current = false;
      clearInterval(interval);
      console.log(`${tag} ${reason} — going inert`);
    };
    const interval = setInterval(async () => {
      if (!isMountedRef.current) return;
      if (mutatingRef.current > 0) return;
      // Ghost check: if a newer View Queue instance has taken over (possibly
      // in a different Node process), the heartbeat file no longer carries
      // our identity. Become inert.
      if (!isStillActiveInstance(identity)) {
        stopPolling(`Superseded by newer instance (pid=${identity.pid})`);
        return;
      }
      // Idle timeout: nothing user-driven in IDLE_TIMEOUT_MS. Most likely the
      // user walked away and the unmount cleanup never fired. Stop polling
      // until they come back and do something (any user action resets the
      // timer; reopening View Queue gets them a fresh hook anyway).
      if (Date.now() - lastActionAtRef.current > IDLE_TIMEOUT_MS) {
        stopPolling(`Idle timeout (${IDLE_TIMEOUT_MS / 60000}min)`);
        return;
      }
      // Auto-stop: once we've seen MAX_CONSECUTIVE_POLL_ERRORS in a row,
      // the poll body skips all work (no DACP HTTP, no dns-sd discovery)
      // until the user explicitly refreshes. This is what kills the
      // ghost-poll busywork when Music.app is closed and a stale ViewQueue
      // hook is still alive. Logs once when we cross the threshold so the
      // user can see in the console why polling went quiet.
      if (consecutivePollErrorsRef.current >= MAX_CONSECUTIVE_POLL_ERRORS) return;
      // Skip when the previous tick's fetch hasn't returned yet. Without
      // this, a 10s DACP timeout overlaps with ~4 subsequent ticks and
      // produces a cascade of trailing timeout logs (see comment on
      // pollInFlightRef).
      if (pollInFlightRef.current) return;
      if (debug()) bufferedLog(`${tag} Poll tick (alive=${aliveInstances})`);
      pollInFlightRef.current = true;
      let result;
      try {
        result = await fetchQueue(true);
      } finally {
        pollInFlightRef.current = false;
      }
      if (!isMountedRef.current) return;
      if (result === null) {
        consecutivePollErrorsRef.current++;
        if (consecutivePollErrorsRef.current === MAX_CONSECUTIVE_POLL_ERRORS) {
          console.log(
            `${tag} Auto-stopped after ${MAX_CONSECUTIVE_POLL_ERRORS} consecutive failed polls. Use Refresh to retry.`,
          );
        }
        return;
      }
      consecutivePollErrorsRef.current = 0;
      const newFP = fingerprint(result);
      if (newFP !== lastFingerprint.current) {
        if (debug()) console.log(`${tag} Poll detected change, updating`);
        applyQueueUpdate(result);
      }
    }, POLL_INTERVAL);
    return () => {
      isMountedRef.current = false;
      aliveInstances--;
      clearInterval(interval);
      if (debug()) console.log(`${tag} Poll cleanup ran (alive=${aliveInstances})`);
    };
  }, [fetchQueue, applyQueueUpdate]);

  /**
   * Poll DACP until its fingerprint differs from `target` (the snapshot
   * taken before a mutation), then reconcile. If DACP doesn't change after
   * 5 attempts (~750ms), commit whatever we have so the user isn't left
   * with permanently stale data.
   */
  const refresh = useCallback(
    async (target?: string) => {
      const baseline = target ?? lastFingerprint.current;
      for (let attempt = 0; attempt < 5; attempt++) {
        await new Promise((r) => setTimeout(r, 150));
        const result = await fetchQueue();
        if (result) {
          const newFP = fingerprint(result);
          if (newFP !== baseline || attempt === 4) {
            applyQueueUpdate(result);
            return;
          }
        }
      }
    },
    [fetchQueue, applyQueueUpdate],
  );

  /**
   * Move pipeline: optimistic apply → DACP → reconcile.
   *
   * `getMovePair` receives the row's current section-local index and the
   * section's global offset; it returns the DACP `move-pair` (1-based
   * `from`, 0-based `to`) and the local destination index used for the
   * optimistic splice. Returns null when the move is a no-op (e.g. already
   * at the top).
   */
  const performMove = useCallback(
    async (
      rowId: string,
      sectionPrefix: MovableSection,
      getMovePair: (localIndex: number, sectionOffset: number) => { from: number; to: number; localTo: number } | null,
    ) => {
      const local = queueRef.current;
      if (!local) return;
      // Look up the row's current position via its stable id rather than by
      // content-matching. The id is the source of truth for "which row did
      // the user act on" — content matching breaks for adjacent duplicates
      // since they share title/artist/album.
      const localIndex = rowIdsRef.current[sectionPrefix].indexOf(rowId);
      if (localIndex === -1) {
        await showToast({ style: Toast.Style.Failure, title: "Track No Longer in Queue" });
        await refresh();
        return;
      }
      const sectionOffset = sectionOffsetFor(local, sectionPrefix);
      const move = getMovePair(localIndex, sectionOffset);
      if (!move) return;

      // Flush pre-action poll buffer and open the live-log window so we
      // see the before/after picture around this mutation.
      markAction();
      noteUserAction();
      mutatingRef.current++;
      try {
        // Snapshot fingerprint BEFORE optimistic update so the failure-path
        // refresh below can wait for DACP to actually diverge from it.
        const preMoveFP = lastFingerprint.current;
        applyOptimisticMove(sectionPrefix, localIndex, move.localTo);
        // No programmatic selectedItemId set — the List runs uncontrolled.
        // Raycast's row-id matching keeps the cursor on the moved row as it
        // shifts position (because rowId is stable across the optimistic
        // splice), but the viewport does NOT scroll to follow it past the
        // visible edge. We tried controlled selection and several pin/
        // toggle variants; all either broke navigation feel or didn't
        // actually scroll the viewport. Awaiting Raycast API support for
        // imperative scroll-into-view.
        if (debug()) bufferedLog(`[Selection] performMove move=${rowId} (cursor=${cursorRowIdRef.current ?? "undef"})`);
        cursorRowIdRef.current = rowId;

        if (debug())
          console.log(
            `[ViewQueue] Move: rowId=${rowId} prefix=${sectionPrefix} ` +
              `localIndex=${localIndex} → ${move.localTo} (DACP move-pair:${move.from},${move.to})`,
          );

        const moveOk = await moveTrack(move.from, move.to);
        if (debug()) console.log(`[ViewQueue] moveTrack returned ${moveOk}`);
        if (!moveOk) {
          await showToast({ style: Toast.Style.Failure, title: "Couldn't Move Track" });
          // Only refresh on failure — that's when optimistic state and server
          // state actually diverge. On success we trust optimistic; the 2s
          // auto-poll syncs back any drift. Refreshing on every success was
          // the root cause of the "row snaps back during a burst" glitch:
          // a refresh's fetchQueue could race with later in-flight move-pair
          // sends and apply a server state where the moved row was at a
          // lower position than its optimistic state.
          await refresh(preMoveFP);
        }
      } finally {
        mutatingRef.current--;
        // Drain any player event that fired during this mutation (track-end
        // mid-burst, etc). Last mutation in a chain wins — no need to fire
        // for intermediate mutations since mutatingRef stays > 0 until the
        // burst is fully drained.
        if (mutatingRef.current === 0 && pendingPlayerEventRef.current) {
          pendingPlayerEventRef.current = false;
          void fetchAndApply();
        }
      }
    },
    [refresh, applyOptimisticMove, noteUserAction, fetchAndApply],
  );

  const handleMoveUp = useCallback(
    (rowId: string, sectionPrefix: MovableSection) => {
      performMove(rowId, sectionPrefix, (localIndex, sectionOffset) => {
        if (localIndex <= 0) return null;
        const globalIndex = sectionOffset + localIndex;
        return { from: globalIndex + 1, to: globalIndex - 1, localTo: localIndex - 1 };
      });
    },
    [performMove],
  );

  const handleMoveDown = useCallback(
    (rowId: string, sectionPrefix: MovableSection) => {
      performMove(rowId, sectionPrefix, (localIndex, sectionOffset) => {
        const globalIndex = sectionOffset + localIndex;
        return { from: globalIndex + 2, to: globalIndex, localTo: localIndex + 1 };
      });
    },
    [performMove],
  );

  // Move to Top has its own pipeline (not performMove) because the
  // optimistic update pins rowIds in place to keep the cursor at its
  // original visual position — see applyOptimisticMoveToTopPinned. The
  // shape is otherwise identical to performMove: mutating-ref guard,
  // DACP move, failure-only refresh.
  const handleMoveToTop = useCallback(
    async (rowId: string, sectionPrefix: MovableSection) => {
      const local = queueRef.current;
      if (!local) return;
      const localIndex = rowIdsRef.current[sectionPrefix].indexOf(rowId);
      if (localIndex === -1) {
        await showToast({ style: Toast.Style.Failure, title: "Track No Longer in Queue" });
        await refresh();
        return;
      }
      if (localIndex === 0) return; // already at top
      const sectionOffset = sectionOffsetFor(local, sectionPrefix);
      const globalIndex = sectionOffset + localIndex;
      const moveFrom = globalIndex + 1; // DACP move-pair: 1-based source
      const moveTo = sectionOffset; // 0-based destination

      markAction();
      noteUserAction();
      mutatingRef.current++;
      try {
        const preMoveFP = lastFingerprint.current;
        applyOptimisticMoveToTopPinned(sectionPrefix, localIndex);
        // cursorRowIdRef intentionally NOT updated — the rowId stays at
        // its original position (the whole point of the pin), so the
        // cursor location our diagnostics track is unchanged.
        if (debug())
          console.log(
            `[ViewQueue] MoveToTop (pinned): rowId=${rowId} prefix=${sectionPrefix} ` +
              `localIndex=${localIndex} (DACP move-pair:${moveFrom},${moveTo})`,
          );
        const moveOk = await moveTrack(moveFrom, moveTo);
        if (debug()) console.log(`[ViewQueue] moveTrack returned ${moveOk}`);
        if (!moveOk) {
          await showToast({ style: Toast.Style.Failure, title: "Couldn't Move Track" });
          await refresh(preMoveFP);
        }
      } finally {
        mutatingRef.current--;
        if (mutatingRef.current === 0 && pendingPlayerEventRef.current) {
          pendingPlayerEventRef.current = false;
          void fetchAndApply();
        }
      }
    },
    [applyOptimisticMoveToTopPinned, refresh, noteUserAction, fetchAndApply],
  );

  /**
   * Shuffle the Playing Next section in place. Use case: queue gets built
   * linearly (album by album, playlist by playlist) but the user wants
   * non-album playback order.
   *
   * Strategy: full Fisher-Yates target permutation + minimum-moves
   * derivation. Compute a uniform random permutation of stable row ids,
   * then walk left-to-right fixing each position by moving the correct id
   * from wherever it currently sits. Positions already correct after
   * earlier moves are skipped (cumulative permutation often leaves a
   * handful of tracks in place; expected fixed points = 1 in a uniform
   * random permutation).
   *
   * Cost: ~N moves on average for an N-track shuffle (skipped positions
   * trim a few). For N=91, expect ~85-90 DACP move-pair calls and ~15s
   * total wall time including inter-move pacing. Quality: uniform random
   * — adjacent-pair survival rate drops to ~2/N (~2% for N=91), so album
   * structure is fully scrambled.
   *
   * Single mutatingRef increment + per-move optimistic updates + one final
   * refresh, instead of N independent move pipelines (which would each
   * fingerprint-poll, multiplying overhead by an order of magnitude).
   */
  const shuffleSection = useCallback(
    async (sectionPrefix: "pn" | "cp") => {
      if (isShufflingRef.current) {
        await showToast({ style: Toast.Style.Failure, title: "Shuffle Already in Progress" });
        return;
      }
      const local = queueRef.current;
      const ids = rowIdsRef.current[sectionPrefix];
      if (!local || ids.length < 2) return;
      const label = sectionPrefix === "pn" ? "Playing Next" : "Continue Playing";
      const sectionOffset = sectionOffsetFor(local, sectionPrefix);

      // Fisher-Yates target permutation.
      const targetIds = [...ids];
      for (let i = targetIds.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [targetIds[i], targetIds[j]] = [targetIds[j], targetIds[i]];
      }
      // Edge case: random shuffle landed on the identity permutation. Force
      // a swap so the user sees something change.
      if (targetIds.every((id, i) => id === ids[i])) {
        [targetIds[0], targetIds[1]] = [targetIds[1], targetIds[0]];
      }

      // Derive the minimum move sequence: walk left-to-right, fix each
      // position by moving target[i] from wherever it currently sits.
      // Tracks already in the right spot are skipped.
      const state = [...ids];
      const moves: Array<{ fromLocal: number; toLocal: number }> = [];
      for (let i = 0; i < state.length; i++) {
        if (state[i] === targetIds[i]) continue;
        const fromIdx = state.indexOf(targetIds[i]);
        if (fromIdx === -1 || fromIdx === i) continue;
        moves.push({ fromLocal: fromIdx, toLocal: i });
        const [moved] = state.splice(fromIdx, 1);
        state.splice(i, 0, moved);
      }
      if (moves.length === 0) return;

      markAction();
      noteUserAction();
      isShufflingRef.current = true;
      mutatingRef.current++;
      const preMoveFP = lastFingerprint.current;
      const progressToast = await showToast({
        style: Toast.Style.Animated,
        title: `Shuffling ${label}…`,
        message: `0 of ${moves.length}`,
      });

      try {
        for (let i = 0; i < moves.length; i++) {
          const m = moves[i];
          // DACP move-pair: from is 1-based, to is 0-based — both global, so
          // offset by sectionOffset (0 for Playing Next, the PN count for CP).
          applyOptimisticMove(sectionPrefix, m.fromLocal, m.toLocal);
          const ok = await moveTrack(sectionOffset + m.fromLocal + 1, sectionOffset + m.toLocal);
          if (!ok) {
            console.error(`[Shuffle] Move ${i + 1}/${moves.length} failed (from=${m.fromLocal + 1}, to=${m.toLocal})`);
            await progressToast.hide();
            await showToast({
              style: Toast.Style.Failure,
              title: "Shuffle Interrupted",
              message: `${i} of ${moves.length} moves succeeded`,
            });
            await refresh(preMoveFP);
            return;
          }
          progressToast.message = `${i + 1} of ${moves.length}`;
          // 30ms inter-move gap. Without it, mediasharingd appears to accumulate
          // rate-limit state across sustained move-pair bursts (observed: 1000+
          // moves across back-to-back shuffles starts returning 403s that only
          // clear on Music.app restart). 30ms × ~80 moves ≈ 2.5s added latency
          // per shuffle — visible in the progress toast but not painful.
          await new Promise((r) => setTimeout(r, 30));
        }
        await progressToast.hide();
        await refresh(preMoveFP);
        await showToast({ style: Toast.Style.Success, title: `Shuffled ${label}` });
      } finally {
        mutatingRef.current--;
        isShufflingRef.current = false;
        // Drain any player event that landed during the shuffle (track-end is
        // much more likely here than for a single-press burst since a long
        // shuffle can run several seconds).
        if (mutatingRef.current === 0 && pendingPlayerEventRef.current) {
          pendingPlayerEventRef.current = false;
          void fetchAndApply();
        }
      }
    },
    [refresh, applyOptimisticMove, noteUserAction, fetchAndApply],
  );

  const handleShufflePlayingNext = useCallback(() => shuffleSection("pn"), [shuffleSection]);
  const handleShuffleContinuePlaying = useCallback(() => shuffleSection("cp"), [shuffleSection]);

  // Refresh callback for non-move actions (remove, clear, manual refresh).
  // Also clears the auto-stop guard so polling resumes after a user-driven
  // recovery attempt (e.g. they restarted Music.app and want the queue
  // view to come back to life).
  const handleRefresh = useCallback(() => {
    markAction();
    noteUserAction();
    consecutivePollErrorsRef.current = 0;
    return refresh();
  }, [refresh, noteUserAction]);

  return {
    queue,
    rowIds,
    isLoading,
    onSelectionChange,
    handleMoveUp,
    handleMoveDown,
    handleMoveToTop,
    handleShufflePlayingNext,
    handleShuffleContinuePlaying,
    handleRefresh,
  };
}
