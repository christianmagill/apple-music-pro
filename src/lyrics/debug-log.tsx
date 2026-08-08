import { Action, ActionPanel, Clipboard, environment, Form, Icon, showToast, Toast, useNavigation } from "@raycast/api";
import { executeSQL } from "@raycast/utils";
import fs from "fs";
import path from "path";
import { escapeSQL, getLibraryDbPath } from "../lib/db";
import { foldUnicode, stripFeaturedArtists, stripMasteringSuffix } from "../lib/title-normalize";
import type { GeniusSearchHit } from "./genius-search";
import type { SongRow } from "../lib/types";

// Mirrors duplicates/compare-tracks-debug-log.tsx but scoped to the Find Song by
// Lyrics flow. When a Genius result *should* cross-check to a library track
// (the user knows they own it) but doesn't, snapshot here so we can see the
// raw bytes on both sides — most cross-check failures are unicode drift
// (curly vs straight apostrophes, precomposed vs decomposed accents) that's
// invisible in display strings but obvious in hex.
//
// Snapshots capture the Genius hit's bytes, the library candidates the
// artist-scoped SQL filter returned (and their bytes), plus the user's note
// describing what should have matched. Stored as JSON in environment.supportPath.

const LOG_FILE = "lyric-search-debug-log.json";

interface HitSnapshot {
  id: number;
  title: string;
  titleHex: string;
  artist: string;
  artistHex: string;
  fullTitle: string;
  url: string;
  matchedWords: number;
  exactWords: number;
  typos: number;
}

interface CandidateSnapshot {
  id: string;
  title: string;
  titleHex: string;
  artist: string;
  artistHex: string;
  album: string;
  normalizedTitle: string;
}

export interface LyricSearchSnapshot {
  id: string;
  timestamp: string;
  note: string;
  searchQuery: string;
  hit: HitSnapshot;
  /** Did the live cross-check return a match? (Captured at snapshot time, may
   * differ from when the user noticed the issue if logic has since changed.) */
  crossCheckMatched: boolean;
  matchedSongId?: string;
  /** How many candidates the artist-NOCASE SQL filter returned. Zero means
   * the artist itself drifts between Genius and library. */
  candidatesCount: number;
  /** Up to 50 candidates — enough for prolific artists without bloating the log. */
  candidatesSample: CandidateSnapshot[];
}

function getLogPath(): string {
  return path.join(environment.supportPath, LOG_FILE);
}

function readLog(): LyricSearchSnapshot[] {
  try {
    return JSON.parse(fs.readFileSync(getLogPath(), "utf-8"));
  } catch {
    return [];
  }
}

function appendSnapshot(snapshot: LyricSearchSnapshot): void {
  const log = readLog();
  log.push(snapshot);
  if (!fs.existsSync(environment.supportPath)) {
    fs.mkdirSync(environment.supportPath, { recursive: true });
  }
  fs.writeFileSync(getLogPath(), JSON.stringify(log, null, 2));
}

function clearLog(): void {
  try {
    fs.unlinkSync(getLogPath());
  } catch {
    // already gone
  }
}

function getLogText(): string {
  return JSON.stringify(readLog(), null, 2);
}

function toHex(s: string): string {
  return Buffer.from(s, "utf-8").toString("hex").toUpperCase();
}

function normalizeTitle(t: string): string {
  return foldUnicode(stripFeaturedArtists(stripMasteringSuffix(t)))
    .toLowerCase()
    .trim();
}

async function fetchCandidates(artist: string): Promise<SongRow[]> {
  return executeSQL<SongRow>(
    getLibraryDbPath(),
    `SELECT * FROM songs WHERE artist = '${escapeSQL(artist)}' COLLATE NOCASE`,
  );
}

export function LyricSearchSnapshotForm({
  hit,
  libraryMatch,
  searchQuery,
}: {
  hit: GeniusSearchHit;
  libraryMatch?: SongRow;
  searchQuery: string;
}) {
  const { pop } = useNavigation();

  return (
    <Form
      actions={
        <ActionPanel>
          <Action.SubmitForm
            title="Save Snapshot"
            icon={Icon.Camera}
            onSubmit={async (values: { note: string }) => {
              const candidates = await fetchCandidates(hit.artist);
              const sample = candidates.slice(0, 50).map((c) => ({
                id: c.id,
                title: c.title,
                titleHex: toHex(c.title),
                artist: c.artist,
                artistHex: toHex(c.artist),
                album: c.album,
                normalizedTitle: normalizeTitle(c.title),
              }));
              const snapshot: LyricSearchSnapshot = {
                id: String(Date.now()),
                timestamp: new Date().toISOString(),
                note: values.note,
                searchQuery,
                hit: {
                  id: hit.id,
                  title: hit.title,
                  titleHex: toHex(hit.title),
                  artist: hit.artist,
                  artistHex: toHex(hit.artist),
                  fullTitle: hit.fullTitle,
                  url: hit.url,
                  matchedWords: hit.matchedWords,
                  exactWords: hit.exactWords,
                  typos: hit.typos,
                },
                crossCheckMatched: !!libraryMatch,
                matchedSongId: libraryMatch?.id,
                candidatesCount: candidates.length,
                candidatesSample: sample,
              };
              appendSnapshot(snapshot);
              await showToast({ style: Toast.Style.Success, title: "Lyric search snapshot saved" });
              pop();
            }}
          />
        </ActionPanel>
      }
    >
      <Form.Description title="Search Query" text={searchQuery} />
      <Form.Description title="Hit" text={`${hit.title} — ${hit.artist}`} />
      <Form.Description title="Cross-check" text={libraryMatch ? `Matched ${libraryMatch.id}` : "No library match"} />
      <Form.Description title="Hit bytes" text={`title=0x${toHex(hit.title)}\nartist=0x${toHex(hit.artist)}`} />
      <Form.TextArea
        id="note"
        title="What should have matched?"
        placeholder="e.g. 'I own Why (What's Goin On?) by The Roots — should show In Library tag'"
      />
    </Form>
  );
}

export function LyricSearchDebugActions({
  hit,
  libraryMatch,
  searchQuery,
}: {
  hit: GeniusSearchHit;
  libraryMatch?: SongRow;
  searchQuery: string;
}) {
  const { push } = useNavigation();
  return (
    <ActionPanel.Submenu title="Debug" icon={Icon.Bug} shortcut={{ modifiers: ["cmd", "opt"], key: "d" }}>
      <Action
        title="Snapshot This Result"
        icon={Icon.Camera}
        shortcut={{ modifiers: ["cmd", "opt"], key: "s" }}
        onAction={() =>
          push(<LyricSearchSnapshotForm hit={hit} libraryMatch={libraryMatch} searchQuery={searchQuery} />)
        }
      />
      <Action
        title="Copy Debug Log"
        icon={Icon.Clipboard}
        shortcut={{ modifiers: ["cmd", "opt"], key: "c" }}
        onAction={async () => {
          await Clipboard.copy(getLogText());
          await showToast({ style: Toast.Style.Success, title: "Lyric-search debug log copied" });
        }}
      />
      <Action
        title="Clear Debug Log"
        icon={Icon.Trash}
        style={Action.Style.Destructive}
        onAction={async () => {
          clearLog();
          await showToast({ style: Toast.Style.Success, title: "Lyric-search debug log cleared" });
        }}
      />
    </ActionPanel.Submenu>
  );
}
