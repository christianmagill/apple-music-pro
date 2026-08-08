// Diagnostic file logger for the rebuild pipeline. console.log is invisible
// in production, so we mirror every diagnostic to a sync.log alongside
// library.db. fs.appendFileSync is synchronous on purpose: the JS context
// can be suspended mid-await in Raycast V2 dev mode (and possibly in prod
// background commands), and an async write that's already queued can be
// dropped — sync writes hit the disk before control returns.
import { environment } from "@raycast/api";
import fs from "fs";
import path from "path";

const LOG_FILE = "sync.log";

/** Per-file size cap before rotation kicks in. At ~150 bytes/line this
 * is ~70k lines per file — weeks of activity at typical rates. */
const MAX_LOG_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

/** Number of rotated-out backup files retained: sync.log.1, sync.log.2.
 * Combined with the active sync.log, disk usage stays under ~30 MB
 * regardless of how long the extension has been installed. */
const MAX_LOG_BACKUPS = 2;

function logFilePath(): string {
  if (!fs.existsSync(environment.supportPath)) {
    fs.mkdirSync(environment.supportPath, { recursive: true });
  }
  return path.join(environment.supportPath, LOG_FILE);
}

/** Master gate for sync.log writes. All calls to logSync become silent
 * no-ops when this is false. Each entry point (background-library-sync tick, manual
 * rebuild, etc.) is responsible for calling setLogSyncEnabled with the
 * current debugMode pref before doing any logging-relevant work.
 *
 * Default: false. Lost log lines during the brief window between
 * process start and the first setLogSyncEnabled call are intentional —
 * the alternative is sometimes-on, sometimes-off behavior depending on
 * import order, which is harder to reason about. */
let logSyncEnabled = false;

export function setLogSyncEnabled(enabled: boolean): void {
  logSyncEnabled = enabled;
}

/** Rotate sync.log if it exceeds the size cap. Cascade:
 *   sync.log.<MAX> dropped, .N → .(N+1) shuffled, sync.log → sync.log.1.
 * Safe under concurrent calls from multiple processes (TS + Swift child):
 * each step ignores ENOENT, so a second caller that loses the race just
 * no-ops and appends to whatever sync.log exists. */
function rotateIfNeeded(target: string): void {
  let size = 0;
  try {
    size = fs.statSync(target).size;
  } catch {
    return; // file doesn't exist yet — nothing to rotate
  }
  if (size < MAX_LOG_SIZE_BYTES) return;

  // Drop the oldest.
  try {
    fs.unlinkSync(`${target}.${MAX_LOG_BACKUPS}`);
  } catch {
    // ignore (didn't exist)
  }
  // Shift each backup one slot older. Iterate from oldest→newest so we
  // never overwrite a file we still need.
  for (let i = MAX_LOG_BACKUPS - 1; i >= 1; i--) {
    try {
      fs.renameSync(`${target}.${i}`, `${target}.${i + 1}`);
    } catch {
      // ignore (source didn't exist, or another process won the race)
    }
  }
  // Promote active to .1. A concurrent process may have already done
  // this — we silently no-op.
  try {
    fs.renameSync(target, `${target}.1`);
  } catch {
    // ignore
  }
}

export function logSync(msg: string): void {
  if (!logSyncEnabled) return;
  const target = logFilePath();
  rotateIfNeeded(target);
  const line = `${new Date().toISOString()} ${msg}\n`;
  try {
    fs.appendFileSync(target, line);
  } catch {
    // Swallow — diagnostic logging must never break the sync flow.
  }
  console.log(msg);
}
