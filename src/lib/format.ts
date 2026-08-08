export function formatDuration(seconds: number | null): string {
  if (!seconds) return "";
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/** Format a rating (0–100, 20-per-star) as a 5-star unicode accessory.
 * Returns "" for 0 so the accessory is hidden entirely. */
export function ratingAccessory(rating: number): string {
  if (!rating) return "";
  const stars = Math.round(rating / 20);
  return `${"★".repeat(stars)}${"☆".repeat(5 - stars)}`;
}

/** Count + noun with automatic plural: pluralize(1, "Album") → "1 Album",
 * pluralize(3, "Album") → "3 Albums". Pass an explicit plural for irregulars. */
export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** Truncate an ISO datetime to YYYY-MM-DD for "date added" display.
 * Returns "—" for null / empty so the column reads cleanly. */
export function formatDateAdded(iso: string | null): string {
  if (!iso) return "—";
  return iso.slice(0, 10);
}

/** Render an "also known as" line for an artist row's subtitle.
 *   1 name: `AKA "X"`
 *   2 names: `AKA "X" and "Y"`
 *   3+ names: `AKA "X", "Y", and "Z"`   (Oxford comma)
 *
 * Returns undefined for an empty array so callers can spread / coalesce
 * the result into a subtitle without producing an empty "AKA" string. */
export function formatAka(names: string[]): string | undefined {
  if (names.length === 0) return undefined;
  if (names.length === 1) return `AKA "${names[0]}"`;
  if (names.length === 2) return `AKA "${names[0]}" and "${names[1]}"`;
  const head = names
    .slice(0, -1)
    .map((n) => `"${n}"`)
    .join(", ");
  const tail = `"${names[names.length - 1]}"`;
  return `AKA ${head}, and ${tail}`;
}

/** Truncate a DISPLAY string to a max character count, adding an ellipsis when
 * cut. Callers pass a copy for rendering only — never the value used for
 * matching/scoring. maxChars ≤ 0 → "". */
export function truncate(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return text.slice(0, maxChars - 1).trimEnd() + "…";
}

// ── Glyph-width estimation ──────────────────────────────────────────────────
// Relative glyph advance widths, anchored so lowercase "n" = 1.0. This is what
// lets the row fitter see that an ALL-CAPS album ("BLOOD ON THE DANCE FLOOR") is
// far wider than its character count suggests (so it truncates enough to keep the
// tag), while a narrow title isn't as wide (so it isn't over-truncated) — the two
// cases a flat char count can't reconcile.
//
// MEASURED, not eyeballed: these are real SF Pro (the macOS system UI font
// Raycast renders in) advances captured once via CoreText's
// CTFontGetAdvancesForGlyphs and normalized to "n". Regenerate with
// scratchpad/measure-glyphs.swift if the font ever changes. Relative advances are
// size-independent within a font+weight, so one table serves title/subtitle/
// accessory alike (the title's larger size is handled by FIT.TITLE_W).
// prettier-ignore
const GLYPH_WIDTH: Record<string, number> = {
  " ": 0.48, "!": 0.53, '"': 0.82, "#": 1.08, "$": 1.08, "%": 1.59, "&": 1.22, "'": 0.5,
  "(": 0.65, ")": 0.65, "*": 0.81, "+": 1.08, ",": 0.5, "-": 0.81, ".": 0.5, "/": 0.52,
  "0": 1.08, "1": 0.79, "2": 1.04, "3": 1.08, "4": 1.1, "5": 1.06, "6": 1.09, "7": 0.98,
  "8": 1.1, "9": 1.09, ":": 0.5, ";": 0.5, "<": 1.08, "=": 1.08, ">": 1.08, "?": 0.88,
  "@": 1.58, "A": 1.16, "B": 1.13, "C": 1.23, "D": 1.25, "E": 1.02, "F": 0.98, "G": 1.28,
  "H": 1.28, "I": 0.45, "J": 0.92, "K": 1.13, "L": 0.97, "M": 1.5, "N": 1.28, "O": 1.33,
  "P": 1.09, "Q": 1.33, "R": 1.12, "S": 1.09, "T": 1.09, "U": 1.27, "V": 1.16, "W": 1.67,
  "X": 1.17, "Y": 1.12, "Z": 1.14, "[": 0.65, "\\": 0.52, "]": 0.65, "^": 1.08, "_": 1.0,
  "`": 0.86, "a": 0.95, "b": 1.05, "c": 0.96, "d": 1.05, "e": 0.98, "f": 0.62, "g": 1.05,
  "h": 1.01, "i": 0.42, "j": 0.42, "k": 0.93, "l": 0.43, "m": 1.5, "n": 1.0, "o": 1.01,
  "p": 1.05, "q": 1.05, "r": 0.65, "s": 0.9, "t": 0.62, "u": 1.0, "v": 0.93, "w": 1.33,
  "x": 0.9, "y": 0.93, "z": 0.92, "{": 0.65, "|": 0.44, "}": 0.65, "~": 1.08,
};

function glyphWidth(ch: string): number {
  return GLYPH_WIDTH[ch] ?? 1.0; // non-ASCII (accented, CJK, symbols) → assume ≈ one unit
}

function strWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += glyphWidth(ch);
  return w;
}

// Truncate to a WIDTH budget (glyph-width units), reserving room for the ellipsis.
function truncateToWidth(text: string, widthBudget: number): string {
  if (strWidth(text) <= widthBudget) return text;
  const ellipsis = 1.0;
  let w = 0;
  let out = "";
  for (const ch of text) {
    if (w + glyphWidth(ch) + ellipsis > widthBudget) break;
    w += glyphWidth(ch);
    out += ch;
  }
  return out.trimEnd() + "…";
}

// ── Search-view song-row fitting ────────────────────────────────────────────
// Raycast V2 doesn't truncate the album accessory, and a long title steals row
// space too (calibrated in Layout Lab: with a short title the tag drops ~album
// 65 chars; a ~45-char title alone pushes the tag off). So the whole row shares
// one budget. We reserve the fixed trailing bits (duration + tag pill), then
// hand the rest to title/artist/album by priority with floors, so the tag ALWAYS
// stays visible. Everything is measured in GLYPH-WIDTH units (strWidth) so caps-
// heavy and narrow content are both handled correctly; title chars scale by
// TITLE_W on top (its font is bigger). A small SAFETY margin covers slop.
// DISPLAY-ONLY — raw values are untouched (matching runs Swift-side on the DB).
const FIT = {
  CAPACITY: 88, // total row width, in glyph-width units (lowercase "n" = 1.0).
  // Calibrated in Layout Lab against the real render — 94 was too generous and let
  // caps-heavy rows ("Puppet Master" / "Dr. Dre…" / "Muggs Presents…") overflow
  // past the tag pill. This is the single knob to tune if rows clip or over-trim.
  SAFETY: 0.98, // tiny margin — glyph widths handle wide-glyph outliers directly,
  // so we no longer need a big blunt haircut (it was over-trimming rows that fit)
  TITLE_W: 1.02, // title font is heavier but ~same point size as subtitle/accessory,
  // so it's only marginally wider per glyph (was 1.15, which over-inflated titles
  // and stole album space on long-title rows)
  DURATION_W: 5, // "3:57" + spacing
  TAG_PAD: 10, // fixed right-side chrome NOT in the text widths: the tag pill's own
  // horizontal padding + the inter-accessory gaps (album→duration→tag). Debug
  // tooltips proved rows trimmed to fill the old budget still overflowed by ~4–5
  // units, uniformly regardless of title/album split — i.e. this overhead was
  // undercounted (was 5.5). Also keeps headroom for "✓ Queued", the widest tag.
  TITLE_MIN: 14, // floors, in glyph-width units (≈ chars of normal text)
  TITLE_MAX: 40, // cap so a very long title can't dominate the row
  ARTIST_MIN: 10, // floor; artist has NO max — album's floor is what protects it
  ALBUM_MIN: 14, // always show some album for context (this is its cut-to-min)
};

// Debug metrics attached to fitSongRow's result when we need to see WHY a row
// truncated (only read under debugMode). `trimmed` tells the decisive thing: if
// false, we emitted the album at full width and anything clipped on-screen was
// Raycast's doing, not ours; if true, we cut it and `albumGrant` vs `wantAlbum`
// shows by how much. All widths are in glyph-width units.
export type FitDebug = {
  budget: number;
  reserved: number;
  wantTitle: number;
  wantArtist: number;
  wantAlbum: number;
  albumGrant: number; // width budget the album was actually allowed
  trimmed: boolean; // did we take the over-budget path (i.e. WE truncated)?
};

export function fitSongRow(
  title: string,
  artist: string,
  album: string,
  tagText: string,
): { title: string; artist: string; album: string; debug: FitDebug } {
  const reserved = FIT.DURATION_W + strWidth(tagText) + FIT.TAG_PAD;
  const budget = (FIT.CAPACITY - reserved) * FIT.SAFETY; // width units for title+artist+album

  // Measure everything at FULL length. TITLE_MAX / ARTIST_MAX are SOFT — they
  // only bound how much a field may claim when the row is over budget, so a long
  // artist next to a short album (plenty of room) still shows in full.
  const wantTitle = strWidth(title) * FIT.TITLE_W;
  const wantArtist = strWidth(artist);
  const wantAlbum = strWidth(album);

  if (wantTitle + wantArtist + wantAlbum <= budget) {
    // whole row fits — nothing truncated (any on-screen clip is Raycast's)
    const debug: FitDebug = {
      budget,
      reserved,
      wantTitle,
      wantArtist,
      wantAlbum,
      albumGrant: wantAlbum,
      trimmed: false,
    };
    return { title, artist, album, debug };
  }

  // Over budget: grant floors, then hand the surplus out by priority
  // (title → artist → album), each capped at a reasonable max so no single field
  // hogs the row. Artist beats album for leftover so short names like "Dead
  // Prez" stay whole; the album keeps its context floor and absorbs the rest.
  // All in width units.
  // Reserve each field only what it actually NEEDS, up to its floor. A field
  // shorter than its floor (e.g. a one-word artist like "J.PERIOD" < ARTIST_MIN)
  // must not lock up space it won't use — that slack has to flow to the album,
  // otherwise `used` lands below budget while the album is still truncated, i.e.
  // a visible right-side gap. min(want, floor) instead of the flat floor.
  const titleFloor = Math.min(wantTitle, FIT.TITLE_MIN * FIT.TITLE_W);
  const artistFloor = Math.min(wantArtist, FIT.ARTIST_MIN);
  const albumFloor = Math.min(wantAlbum, FIT.ALBUM_MIN);
  let surplus = Math.max(0, budget - titleFloor - artistFloor - albumFloor);
  // Title is capped (can't dominate); artist + album take what's left in
  // priority order, each only reduced as far as needed (floor = the stopping
  // point, not a target). So a long artist by a short album keeps all its space.
  const titleRoom = (FIT.TITLE_MAX - FIT.TITLE_MIN) * FIT.TITLE_W;
  const giveTitle = Math.min(Math.max(0, wantTitle - titleFloor), surplus, titleRoom);
  surplus -= giveTitle;
  const giveArtist = Math.min(Math.max(0, wantArtist - artistFloor), surplus);
  surplus -= giveArtist;
  const giveAlbum = Math.min(Math.max(0, wantAlbum - albumFloor), surplus);
  const albumGrant = albumFloor + giveAlbum;

  const debug: FitDebug = { budget, reserved, wantTitle, wantArtist, wantAlbum, albumGrant, trimmed: true };
  return {
    // Title budget is in shared units; divide by TITLE_W to walk it in the
    // title's own glyph-width space.
    title: truncateToWidth(title, (titleFloor + giveTitle) / FIT.TITLE_W),
    artist: truncateToWidth(artist, artistFloor + giveArtist),
    album: truncateToWidth(album, albumGrant),
    debug,
  };
}

export function shuffled<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
