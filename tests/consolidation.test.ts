import { describe, it, expect } from "vitest";
import { computeMetadataChanges, shouldTransferAlbumFavorite } from "../src/duplicates/consolidation";
import type { AlbumRow, SongRow } from "../src/lib/types";

function song(id: string, rating: number, isLoved: 0 | 1): SongRow {
  return {
    id,
    title: id,
    artist: "X",
    album: "Y",
    albumId: "AL",
    trackNumber: null,
    discNumber: null,
    duration: null,
    rating,
    isLoved,
    playCount: 0,
    lastPlayedDate: null,
    dateAdded: null,
  };
}

function album(id: string, isLoved: 0 | 1): AlbumRow {
  return {
    id,
    title: id,
    artist: "X",
    artistId: "AR",
    trackCount: 10,
    reportedTrackCount: 10,
    isLoved,
    totalPlayCount: 0,
    lastPlayedDate: null,
    dateAdded: null,
  };
}

describe("computeMetadataChanges", () => {
  it("returns no changes when keeper already wins on both axes", () => {
    const matches = [{ keeper: song("K1", 100, 1), source: song("S1", 60, 0) }];
    expect(computeMetadataChanges(matches)).toEqual([]);
  });

  it("returns no changes when both keeper and source are equally flat", () => {
    const matches = [{ keeper: song("K1", 0, 0), source: song("S1", 0, 0) }];
    expect(computeMetadataChanges(matches)).toEqual([]);
  });

  it("promotes keeper rating when source is higher (max-fold)", () => {
    const matches = [{ keeper: song("K1", 60, 0), source: song("S1", 100, 0) }];
    const result = computeMetadataChanges(matches);
    expect(result).toHaveLength(1);
    expect(result[0].newRating).toBe(100);
    expect(result[0].newLoved).toBe(false);
  });

  it("does not demote a keeper rating when source is lower", () => {
    const matches = [{ keeper: song("K1", 100, 0), source: song("S1", 40, 0) }];
    expect(computeMetadataChanges(matches)).toEqual([]);
  });

  it("transfers favorited from source to keeper (OR-fold)", () => {
    const matches = [{ keeper: song("K1", 60, 0), source: song("S1", 60, 1) }];
    const result = computeMetadataChanges(matches);
    expect(result).toHaveLength(1);
    expect(result[0].newLoved).toBe(true);
    expect(result[0].newRating).toBe(60); // unchanged
  });

  it("does not un-favorite a keeper when source is not favorited", () => {
    const matches = [{ keeper: song("K1", 60, 1), source: song("S1", 60, 0) }];
    expect(computeMetadataChanges(matches)).toEqual([]);
  });

  it("transfers both axes when both source values win", () => {
    const matches = [{ keeper: song("K1", 40, 0), source: song("S1", 100, 1) }];
    const result = computeMetadataChanges(matches);
    expect(result).toHaveLength(1);
    expect(result[0].newRating).toBe(100);
    expect(result[0].newLoved).toBe(true);
  });

  it("processes multiple matches independently", () => {
    const matches = [
      { keeper: song("K1", 0, 0), source: song("S1", 80, 0) }, // rating bumped
      { keeper: song("K2", 100, 1), source: song("S2", 60, 1) }, // no change
      { keeper: song("K3", 100, 0), source: song("S3", 0, 1) }, // love added
    ];
    const result = computeMetadataChanges(matches);
    expect(result).toHaveLength(2);
    expect(result.map((c) => c.keeper.id)).toEqual(["K1", "K3"]);
  });
});

describe("shouldTransferAlbumFavorite", () => {
  it("returns true when source is favorited and keeper is not", () => {
    expect(shouldTransferAlbumFavorite(album("K", 0), album("S", 1))).toBe(true);
  });

  it("returns false when keeper is already favorited", () => {
    expect(shouldTransferAlbumFavorite(album("K", 1), album("S", 1))).toBe(false);
    expect(shouldTransferAlbumFavorite(album("K", 1), album("S", 0))).toBe(false);
  });

  it("returns false when neither is favorited", () => {
    expect(shouldTransferAlbumFavorite(album("K", 0), album("S", 0))).toBe(false);
  });
});
