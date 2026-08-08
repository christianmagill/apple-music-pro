import { Action, ActionPanel, environment, Form, Icon, showToast, Toast, useNavigation } from "@raycast/api";
import { Clipboard } from "@raycast/api";
import fs from "fs";
import path from "path";
import v8 from "v8";
import type { ScoredUnifiedItem, BoostBreakdown } from "./types";

// --- Types ---

export interface SnapshotResult {
  type: "song" | "album" | "playlist" | "artist";
  score: number;
  boosts: BoostBreakdown;
  summary: string;
  id: string;
  // Structured fields (present based on type)
  title?: string;
  artist?: string;
  album?: string;
}

export interface SearchSnapshot {
  id: string;
  timestamp: string;
  searchText: string;
  note: string;
  results: SnapshotResult[];
}

// --- File storage ---

const DEBUG_LOG_FILE = "search-debug-log.json";

function getDebugLogPath(): string {
  return path.join(environment.supportPath, DEBUG_LOG_FILE);
}

function readDebugLog(): SearchSnapshot[] {
  try {
    const raw = fs.readFileSync(getDebugLogPath(), "utf-8");
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

function appendSnapshot(snapshot: SearchSnapshot): void {
  const log = readDebugLog();
  log.push(snapshot);
  if (!fs.existsSync(environment.supportPath)) {
    fs.mkdirSync(environment.supportPath, { recursive: true });
  }
  fs.writeFileSync(getDebugLogPath(), JSON.stringify(log, null, 2));
}

function clearDebugLog(): void {
  try {
    fs.unlinkSync(getDebugLogPath());
  } catch {
    // already gone
  }
}

function getDebugLogText(): string {
  return JSON.stringify(readDebugLog(), null, 2);
}

// --- Helpers ---

function summarizeItem(item: ScoredUnifiedItem): SnapshotResult {
  switch (item.type) {
    case "song":
      return {
        type: "song",
        score: item.score,
        boosts: item.boosts,
        summary: `${item.data.title} - ${item.data.artist}`,
        id: item.data.id,
        title: item.data.title,
        artist: item.data.artist,
        album: item.data.album,
      };
    case "album":
      return {
        type: "album",
        score: item.score,
        boosts: item.boosts,
        summary: `${item.data.title} by ${item.data.artist}`,
        id: item.data.id,
        title: item.data.title,
        artist: item.data.artist,
      };
    case "playlist":
      return {
        type: "playlist",
        score: item.score,
        boosts: item.boosts,
        summary: item.data.title,
        id: item.data.id,
        title: item.data.title,
      };
    case "artist":
      return {
        type: "artist",
        score: item.score,
        boosts: item.boosts,
        summary: item.data.artist,
        id: item.data.artist,
        artist: item.data.artist,
      };
  }
}

/**
 * Auto-record a relevance-cutoff label into the SAME debug log, no typing.
 * Workflow: search, arrow to the FIRST noise row, hit the shortcut. `rank` is
 * that row's 1-based position, so good results are ranks 1..rank-1 and noise
 * starts AT rank. The note encodes the boundary (`[cutoff@N]` + the fit drop
 * from the last good row) so the cutoff design can be fit to real ground truth.
 */
export function recordCutoffMark(searchText: string, results: ScoredUnifiedItem[], rank: number): void {
  const fitAt = (i: number) => results[i]?.boosts.matchScore ?? 0;
  const noise = results[rank - 1];
  const fit = fitAt(rank - 1);
  const top = fitAt(0);
  const prev = rank >= 2 ? fitAt(rank - 2) : undefined;
  const label = noise ? summarizeItem(noise).summary : "(no row)";
  const note =
    `[cutoff@${rank}] noise starts: "${label}" ` +
    `fit=${fit.toFixed(3)} top=${top.toFixed(3)}` +
    (prev !== undefined ? ` prevGood=${prev.toFixed(3)} drop=${(prev - fit).toFixed(3)}` : " (rank 1 — all noise)");
  appendSnapshot({
    id: String(Date.now()),
    timestamp: new Date().toISOString(),
    searchText,
    note,
    results: results.slice(0, 50).map(summarizeItem),
  });
}

// --- Components ---

export function SnapshotNoteForm({ searchText, results }: { searchText: string; results: ScoredUnifiedItem[] }) {
  const { pop } = useNavigation();

  return (
    <Form
      actions={
        <ActionPanel>
          <Action.SubmitForm
            title="Save Snapshot"
            icon={Icon.Camera}
            onSubmit={async (values: { note: string }) => {
              const snapshot: SearchSnapshot = {
                id: String(Date.now()),
                timestamp: new Date().toISOString(),
                searchText,
                note: values.note,
                results: results.slice(0, 50).map(summarizeItem),
              };
              appendSnapshot(snapshot);
              await showToast({ style: Toast.Style.Success, title: "Snapshot saved" });
              pop();
            }}
          />
        </ActionPanel>
      }
    >
      <Form.Description title="Query" text={searchText || "(empty)"} />
      <Form.Description title="Results" text={`${Math.min(results.length, 50)} of ${results.length} items`} />
      <Form.TextArea id="note" title="What felt wrong?" placeholder="Describe the issue with these results..." />
    </Form>
  );
}

// Sequential across a session so DevTools can diff snapshot N vs N+1. Resets on
// worker reload (fine — snapshots only compare within one live worker).
let heapSnapshotSeq = 0;

// Peek at current heap without writing a snapshot file. Toast goes RED past
// 85 MB so the color alone signals "near the 100 MB ceiling — grab a snapshot
// and stop" while you stay in the search. Cheap: no file, no big alloc.
async function showHeapUsage() {
  const m = process.memoryUsage();
  const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
  const nearLimit = m.heapUsed / 1024 / 1024 > 85;
  await showToast({
    style: nearLimit ? Toast.Style.Failure : Toast.Style.Success,
    title: `heapUsed ${mb(m.heapUsed)} MB${nearLimit ? " — near 100 MB limit" : ""}`,
    message: `rss ${mb(m.rss)} MB · external ${mb(m.external)} MB`,
  });
}

// Dump a V8 heap snapshot to supportPath and report live heapUsed in the
// toast. Take one as a baseline, page/scroll, take another — then load both
// in Chrome DevTools (Memory → Load) and use the Comparison view to see what grew.
// The toast alone shows whether heapUsed climbs, without even opening DevTools.
async function writeHeapSnapshotToSupport() {
  const seq = String(++heapSnapshotSeq).padStart(2, "0");
  const file = path.join(environment.supportPath, `heap-${seq}.heapsnapshot`);
  const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
  const toast = await showToast({ style: Toast.Style.Animated, title: `Writing heap snapshot ${seq}…` });
  try {
    v8.writeHeapSnapshot(file);
    const m = process.memoryUsage();
    toast.style = Toast.Style.Success;
    toast.title = `Heap snapshot ${seq} · heapUsed ${mb(m.heapUsed)} MB`;
    toast.message = `rss ${mb(m.rss)} MB · external ${mb(m.external)} MB\n${file}`;
  } catch (err) {
    toast.style = Toast.Style.Failure;
    toast.title = "Heap snapshot failed";
    toast.message = String(err);
  }
}

export function DebugActions({
  onSnapshot,
  onMarkCutoff,
  cutoffRank,
}: {
  onSnapshot: () => void;
  onMarkCutoff?: (rank: number) => void;
  cutoffRank?: number;
}) {
  return (
    <ActionPanel.Submenu title="Debug" icon={Icon.Bug}>
      <Action
        title="Snapshot Results"
        icon={Icon.Camera}
        shortcut={{ modifiers: ["cmd", "opt"], key: "s" }}
        onAction={onSnapshot}
      />
      {onMarkCutoff && cutoffRank != null && (
        <Action title="Mark Cutoff (Noise Starts Here)" icon={Icon.Gauge} onAction={() => onMarkCutoff(cutoffRank)} />
      )}
      <Action
        title="Show Heap Usage"
        icon={Icon.Gauge}
        shortcut={{ modifiers: ["cmd", "opt"], key: "m" }}
        onAction={showHeapUsage}
      />
      <Action
        title="Write Heap Snapshot"
        icon={Icon.Download}
        shortcut={{ modifiers: ["cmd", "opt"], key: "h" }}
        onAction={writeHeapSnapshotToSupport}
      />
      <Action
        title="Copy Debug Log"
        icon={Icon.Clipboard}
        shortcut={{ modifiers: ["cmd", "opt"], key: "c" }}
        onAction={async () => {
          await Clipboard.copy(getDebugLogText());
          await showToast({ style: Toast.Style.Success, title: "Debug log copied to clipboard" });
        }}
      />
      <Action
        title="Clear Debug Log"
        icon={Icon.Trash}
        style={Action.Style.Destructive}
        onAction={async () => {
          clearDebugLog();
          await showToast({ style: Toast.Style.Success, title: "Debug log cleared" });
        }}
      />
    </ActionPanel.Submenu>
  );
}
