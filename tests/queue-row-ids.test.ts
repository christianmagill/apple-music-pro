import { describe, it, expect } from "vitest";
import { reconcileRowIds, EMPTY_ROW_IDS, fingerprint } from "../src/queue/row-ids";
import type { QueueState, QueueTrack } from "../src/queue/dacp/types";

function track(title: string, artist = "A", album = "X"): QueueTrack {
  return { title, artist, album, genre: "", ceQI: 0, albumId: "", duration: 0 };
}

function qs(
  pn: QueueTrack[] = [],
  cp: QueueTrack[] = [],
  hist: QueueTrack[] = [],
  auto: QueueTrack[] = [],
): QueueState {
  return {
    nowPlaying: null,
    history: hist,
    playingNext: pn,
    continuePlaying: cp,
    autoplay: auto,
    playingNextCount: pn.length,
    // Forward sections run Playing Next -> Continue Playing -> Autoplay, which
    // is the layout the real section table reports.
    sectionOffsets: { playingNext: 0, continuePlaying: pn.length, autoplay: pn.length + cp.length },
  };
}

describe("reconcileRowIds", () => {
  it("assigns fresh ids on first load (no prev state)", () => {
    const next = qs([track("A"), track("B"), track("C")]);
    const result = reconcileRowIds(null, EMPTY_ROW_IDS, next);
    expect(result.pn).toHaveLength(3);
    expect(new Set(result.pn).size).toBe(3); // all unique
    expect(result.cp).toEqual([]);
    expect(result.hist).toEqual([]);
  });

  it("preserves ids in steady state (no queue changes)", () => {
    const next1 = qs([track("A"), track("B"), track("C")]);
    const first = reconcileRowIds(null, EMPTY_ROW_IDS, next1);
    const second = reconcileRowIds(next1, first, next1);
    expect(second.pn).toEqual(first.pn);
  });

  it("follows a track moved within Playing Next", () => {
    const prev = qs([track("A"), track("B"), track("C")]);
    const prevIds = reconcileRowIds(null, EMPTY_ROW_IDS, prev);
    // Move B from index 1 to index 0
    const next = qs([track("B"), track("A"), track("C")]);
    const result = reconcileRowIds(prev, prevIds, next);
    expect(result.pn[0]).toBe(prevIds.pn[1]); // B's id
    expect(result.pn[1]).toBe(prevIds.pn[0]); // A's id
    expect(result.pn[2]).toBe(prevIds.pn[2]); // C's id
  });

  it("preserves identity of two adjacent identical tracks across a swap (the V2 bug case)", () => {
    // The docstring failure mode: two adjacent identical tracks swap order
    // via move-pair. Per-position pass-1 reconciliation should keep each
    // physical slot's id attached to that slot, not have them swap.
    const prev = qs([track("Same"), track("Same"), track("Other")]);
    const prevIds = reconcileRowIds(null, EMPTY_ROW_IDS, prev);
    const next = qs([track("Same"), track("Same"), track("Other")]);
    const result = reconcileRowIds(prev, prevIds, next);
    // Content unchanged → ids unchanged at the same positions
    expect(result.pn).toEqual(prevIds.pn);
  });

  it("migrates a rowId across the Playing Next ↔ Continue Playing boundary", () => {
    // Music.app can shift tracks between PN and CP under us. Shared
    // futurePool means the rowId follows the same logical track across.
    const prev = qs([track("A"), track("B")], [track("C")]);
    const prevIds = reconcileRowIds(null, EMPTY_ROW_IDS, prev);
    // B moves from PN to CP
    const next = qs([track("A")], [track("B"), track("C")]);
    const result = reconcileRowIds(prev, prevIds, next);
    expect(result.pn[0]).toBe(prevIds.pn[0]); // A unchanged
    expect(result.cp[0]).toBe(prevIds.pn[1]); // B carries its old PN id
    expect(result.cp[1]).toBe(prevIds.cp[0]); // C unchanged
  });

  it("issues a fresh id for an inserted track and keeps existing ids stable", () => {
    const prev = qs([track("A"), track("C")]);
    const prevIds = reconcileRowIds(null, EMPTY_ROW_IDS, prev);
    // Insert B between A and C
    const next = qs([track("A"), track("B"), track("C")]);
    const result = reconcileRowIds(prev, prevIds, next);
    expect(result.pn[0]).toBe(prevIds.pn[0]); // A
    expect(result.pn[2]).toBe(prevIds.pn[1]); // C (was at index 1, now at 2)
    expect(result.pn[1]).not.toBe(prevIds.pn[0]); // B is new
    expect(result.pn[1]).not.toBe(prevIds.pn[1]);
  });

  it("preserves remaining ids when a track is removed", () => {
    const prev = qs([track("A"), track("B"), track("C")]);
    const prevIds = reconcileRowIds(null, EMPTY_ROW_IDS, prev);
    const next = qs([track("A"), track("C")]);
    const result = reconcileRowIds(prev, prevIds, next);
    expect(result.pn[0]).toBe(prevIds.pn[0]); // A
    expect(result.pn[1]).toBe(prevIds.pn[2]); // C
  });

  it("keeps history pool separate from future pool", () => {
    // If a song is in history AND gets re-added to PN, the new PN entry
    // should get a fresh id — claiming the history entry's id would
    // visibly steal it from history. The two pools must be disjoint.
    const prev = qs([], [], [track("Played")]);
    const prevIds = reconcileRowIds(null, EMPTY_ROW_IDS, prev);
    const next = qs([track("Played")], [], [track("Played")]);
    const result = reconcileRowIds(prev, prevIds, next);
    expect(result.hist[0]).toBe(prevIds.hist[0]); // history entry keeps its id
    expect(result.pn[0]).not.toBe(prevIds.hist[0]); // PN re-add is a fresh instance
  });

  it("assigns and preserves Autoplay ids in steady state", () => {
    const next1 = qs([], [], [], [track("Auto1"), track("Auto2")]);
    const first = reconcileRowIds(null, EMPTY_ROW_IDS, next1);
    expect(first.auto).toHaveLength(2);
    expect(new Set(first.auto).size).toBe(2);
    const second = reconcileRowIds(next1, first, next1);
    expect(second.auto).toEqual(first.auto);
  });

  it("follows a track promoted out of Autoplay into Playing Next", () => {
    // Autoplay shares the future pool with PN/CP precisely so this works: the
    // user promotes a suggestion, and the row keeps its identity rather than
    // being torn down and rebuilt as a new row.
    const prev = qs([], [], [], [track("Pick"), track("Other")]);
    const prevIds = reconcileRowIds(null, EMPTY_ROW_IDS, prev);
    const next = qs([track("Pick")], [], [], [track("Other")]);
    const result = reconcileRowIds(prev, prevIds, next);
    expect(result.pn[0]).toBe(prevIds.auto[0]); // Pick carried its id across
    expect(result.auto[0]).toBe(prevIds.auto[1]); // Other kept its own
  });

  it("keeps Autoplay ids disjoint from history", () => {
    // Same reasoning as the PN case above: Autoplay suggesting a track that is
    // already in history is a different instance, not the history row moving.
    const prev = qs([], [], [track("Played")]);
    const prevIds = reconcileRowIds(null, EMPTY_ROW_IDS, prev);
    const next = qs([], [], [track("Played")], [track("Played")]);
    const result = reconcileRowIds(prev, prevIds, next);
    expect(result.hist[0]).toBe(prevIds.hist[0]);
    expect(result.auto[0]).not.toBe(prevIds.hist[0]);
  });
});

describe("fingerprint", () => {
  it("produces identical fingerprints for unchanged state", () => {
    const a = qs([track("X"), track("Y")], [track("Z")], [track("Old")]);
    const b = qs([track("X"), track("Y")], [track("Z")], [track("Old")]);
    expect(fingerprint(a)).toBe(fingerprint(b));
  });

  it("changes when a Playing Next title changes", () => {
    const a = qs([track("X")]);
    const b = qs([track("Y")]);
    expect(fingerprint(a)).not.toBe(fingerprint(b));
  });

  it("changes when Continue Playing count changes", () => {
    const a = qs([], [track("A")]);
    const b = qs([], [track("A"), track("B")]);
    expect(fingerprint(a)).not.toBe(fingerprint(b));
  });

  it("changes when Autoplay contents change at a constant count", () => {
    // Autoplay is fingerprinted by title, not length, because Music.app refills
    // it to a fixed ten — the count barely moves while the contents turn over.
    // A length-based fingerprint would miss the refill entirely.
    const a = qs([], [], [], [track("A"), track("B")]);
    const b = qs([], [], [], [track("A"), track("C")]);
    expect(fingerprint(a)).not.toBe(fingerprint(b));
  });
});
