import { Action, ActionPanel, Clipboard, environment, Form, Icon, showToast, Toast, useNavigation } from "@raycast/api";
import fs from "fs";
import path from "path";
import type { AlbumRow, SongRow } from "../lib/types";
import type { AlbumMatchResult } from "../lib/db";

// Mirrors ../lib/debug-log.tsx but scoped to the Compare Tracks Against Keeper
// flow. When the matcher pairs songs the user thinks shouldn't be paired (or
// fails to pair ones that obviously should), they snapshot the keeper, source,
// and match-result triple here so we can reproduce and tune the matching
// logic later. Snapshots are stored in environment.supportPath as JSON, the
// same shape as the unified-search debug log so tooling stays consistent.

interface AlbumSnapshot {
  id: string;
  title: string;
  artist: string;
  trackCount: number;
  reportedTrackCount: number;
}

interface TrackSnapshot {
  id: string;
  title: string;
  artist: string;
  album: string;
  discNumber: number | null;
  trackNumber: number | null;
  duration: number | null;
}

export interface CompareTracksSnapshot {
  id: string;
  timestamp: string;
  note: string;
  keeperAlbum: AlbumSnapshot;
  sourceAlbum: AlbumSnapshot;
  matches: Array<{ keeper: TrackSnapshot; source: TrackSnapshot }>;
  sourceOnly: TrackSnapshot[];
  keeperOnly: TrackSnapshot[];
}

const COMPARE_TRACKS_LOG_FILE = "compare-tracks-debug-log.json";

function getLogPath(): string {
  return path.join(environment.supportPath, COMPARE_TRACKS_LOG_FILE);
}

function readLog(): CompareTracksSnapshot[] {
  try {
    return JSON.parse(fs.readFileSync(getLogPath(), "utf-8"));
  } catch {
    return [];
  }
}

function appendSnapshot(snapshot: CompareTracksSnapshot): void {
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

function summarizeAlbum(a: AlbumRow): AlbumSnapshot {
  return {
    id: a.id,
    title: a.title,
    artist: a.artist,
    trackCount: a.trackCount,
    reportedTrackCount: a.reportedTrackCount,
  };
}

function summarizeTrack(s: SongRow): TrackSnapshot {
  return {
    id: s.id,
    title: s.title,
    artist: s.artist,
    album: s.album,
    discNumber: s.discNumber,
    trackNumber: s.trackNumber,
    duration: s.duration,
  };
}

export function CompareTracksSnapshotForm({
  keeperAlbum,
  sourceAlbum,
  match,
}: {
  keeperAlbum: AlbumRow;
  sourceAlbum: AlbumRow;
  match: AlbumMatchResult;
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
              const snapshot: CompareTracksSnapshot = {
                id: String(Date.now()),
                timestamp: new Date().toISOString(),
                note: values.note,
                keeperAlbum: summarizeAlbum(keeperAlbum),
                sourceAlbum: summarizeAlbum(sourceAlbum),
                matches: match.matches.map((m) => ({
                  keeper: summarizeTrack(m.keeper),
                  source: summarizeTrack(m.source),
                })),
                sourceOnly: match.sourceOnly.map(summarizeTrack),
                keeperOnly: match.keeperOnly.map(summarizeTrack),
              };
              appendSnapshot(snapshot);
              await showToast({ style: Toast.Style.Success, title: "Compare snapshot saved" });
              pop();
            }}
          />
        </ActionPanel>
      }
    >
      <Form.Description title="Keeper" text={`${keeperAlbum.title} — ${keeperAlbum.artist}`} />
      <Form.Description title="Duplicate" text={`${sourceAlbum.title} — ${sourceAlbum.artist}`} />
      <Form.Description
        title="Counts"
        text={`${match.matches.length} matched · ${match.sourceOnly.length} source-only · ${match.keeperOnly.length} keeper-only`}
      />
      <Form.TextArea
        id="note"
        title="What looked wrong?"
        placeholder="e.g. 'Track 3 source got paired to keeper track 5 — different songs'"
      />
    </Form>
  );
}

export function CompareTracksDebugActions({ onSnapshot }: { onSnapshot: () => void }) {
  return (
    <ActionPanel.Submenu title="Debug" icon={Icon.Bug}>
      <Action
        title="Snapshot Compare"
        icon={Icon.Camera}
        shortcut={{ modifiers: ["cmd", "opt"], key: "s" }}
        onAction={onSnapshot}
      />
      <Action
        title="Copy Debug Log"
        icon={Icon.Clipboard}
        shortcut={{ modifiers: ["cmd", "opt"], key: "c" }}
        onAction={async () => {
          await Clipboard.copy(getLogText());
          await showToast({ style: Toast.Style.Success, title: "Compare debug log copied" });
        }}
      />
      <Action
        title="Clear Debug Log"
        icon={Icon.Trash}
        style={Action.Style.Destructive}
        onAction={async () => {
          clearLog();
          await showToast({ style: Toast.Style.Success, title: "Compare debug log cleared" });
        }}
      />
    </ActionPanel.Submenu>
  );
}
