import { describe, it, expect } from "vitest";
import { formatAka, formatDuration, ratingAccessory, formatDateAdded } from "../src/lib/format";

describe("formatAka", () => {
  it("returns undefined for an empty list", () => {
    expect(formatAka([])).toBeUndefined();
  });

  it("formats a single name without a conjunction", () => {
    expect(formatAka(["Mos Def"])).toBe('AKA "Mos Def"');
  });

  it("formats two names with 'and', no Oxford comma", () => {
    expect(formatAka(["Mos Def", "Black Star"])).toBe('AKA "Mos Def" and "Black Star"');
  });

  it("formats three names with Oxford comma", () => {
    expect(formatAka(["Mos Def", "Black Star", "Yasiin Bey"])).toBe(
      'AKA "Mos Def", "Black Star", and "Yasiin Bey"',
    );
  });

  it("formats four names", () => {
    expect(formatAka(["W", "X", "Y", "Z"])).toBe('AKA "W", "X", "Y", and "Z"');
  });

  it("preserves the names verbatim (no normalization at format time)", () => {
    // Filtering / normalization is the SearchEngine's job — formatAka
    // just renders. Verify it doesn't accidentally edit the inputs.
    expect(formatAka(["Talib Kweli & Mos Def"])).toBe('AKA "Talib Kweli & Mos Def"');
  });
});

describe("formatDuration", () => {
  it("returns empty for null / 0", () => {
    expect(formatDuration(null)).toBe("");
    expect(formatDuration(0)).toBe("");
  });

  it("formats seconds as m:ss with leading zero", () => {
    expect(formatDuration(65)).toBe("1:05");
    expect(formatDuration(125)).toBe("2:05");
    expect(formatDuration(3600)).toBe("60:00");
  });
});

describe("ratingAccessory", () => {
  it("returns empty string for 0", () => {
    expect(ratingAccessory(0)).toBe("");
  });

  it("rounds rating/20 into 5 filled stars + empty stars", () => {
    expect(ratingAccessory(20)).toBe("★☆☆☆☆");
    expect(ratingAccessory(60)).toBe("★★★☆☆");
    expect(ratingAccessory(100)).toBe("★★★★★");
  });
});

describe("formatDateAdded", () => {
  it("renders em-dash for null", () => {
    expect(formatDateAdded(null)).toBe("—");
  });

  it("truncates ISO datetime to YYYY-MM-DD", () => {
    expect(formatDateAdded("2024-03-15T12:34:56Z")).toBe("2024-03-15");
  });
});
