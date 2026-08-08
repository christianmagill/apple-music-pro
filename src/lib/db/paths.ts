import { environment } from "@raycast/api";
import fs from "fs";
import path from "path";
import { getRelationshipBackupsDir } from "swift:../../../swift";

// Suppress Node's `ExperimentalWarning` for `node:sqlite` (the engine that
// powers @raycast/utils' executeSQL). Without this, Raycast's sync log gets
// one warning line per background tick — drowns out our actual diagnostics.
// Only the SQLite experimental warning is filtered; everything else still
// surfaces through the re-emitted default behavior.
//
// Lives in paths.ts because every other db/ file transitively imports from
// here (for getLibraryDbPath), so the filter is installed as a side effect
// of any DB access path. Module load happens once per Node process.
(() => {
  const SQLITE_RE = /\bSQLite\b/i;
  process.removeAllListeners("warning");
  process.on("warning", (warning) => {
    if (warning.name === "ExperimentalWarning" && SQLITE_RE.test(warning.message)) return;
    console.warn(`${warning.name}: ${warning.message}`);
  });
})();

const LIBRARY_DB = "library.db";
const ARTWORK_DIR = "artwork";

export function getLibraryDbPath(): string {
  if (!fs.existsSync(environment.supportPath)) {
    fs.mkdirSync(environment.supportPath, { recursive: true });
  }
  return path.join(environment.supportPath, LIBRARY_DB);
}

export function getArtworkDirPath(): string {
  const dir = path.join(environment.supportPath, ARTWORK_DIR);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function getPhaseTimingsPath(): string {
  return getLibraryDbPath() + ".phase-timings";
}

export function cacheExists(): boolean {
  return fs.existsSync(path.join(environment.supportPath, LIBRARY_DB));
}

/** Returns the directory next to library.db where daily backups live and
 * where manual exports should be written by default. */
export async function getRelationshipBackupsDirPath(): Promise<string> {
  return getRelationshipBackupsDir(getLibraryDbPath());
}
