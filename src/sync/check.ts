import { executeSQL } from "@raycast/utils";
import { cacheExists, getLibraryDbPath } from "../lib/db";

// Schema version this build of the extension expects to read. Bump in
// lockstep with SCHEMA_VERSION in swift/Sources/Schema.swift
// whenever the DB schema (table columns, FTS structure, etc.) changes —
// a mismatch forces background-library-sync to rebuild so users on fresh code
// aren't stuck reading an old schema.
export const EXPECTED_SCHEMA_VERSION = 21;

/**
 * Check whether the cached DB was built by a Swift binary that wrote the
 * schema version this TS code expects. Returns true on first run (no cache),
 * since the upcoming first build will write the current version.
 */
export async function isSchemaCurrent(): Promise<boolean> {
  if (!cacheExists()) return true;
  try {
    const rows = await executeSQL<{ value: string }>(
      getLibraryDbPath(),
      "SELECT value FROM metadata WHERE key = 'schemaVersion'",
    );
    const stored = rows[0]?.value ? parseInt(rows[0].value, 10) : 0;
    return stored === EXPECTED_SCHEMA_VERSION;
  } catch {
    // Metadata table or column missing means the DB predates schema versioning
    // and is by definition outdated.
    return false;
  }
}

/** Weekly reconciler clock — the outer drift bound behind the gate and
 * delta path (full syncs also run on guard failure, schema bumps, and
 * manual rebuilds). `lastUpdated` is written only by FULL syncs
 * (deltas never touch it), so its age is precisely "time since the last
 * ground-truth reconcile". Missing/unparseable reads as due. */
const RECONCILE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

export async function isReconcilerDue(): Promise<boolean> {
  try {
    const rows = await executeSQL<{ value: string }>(
      getLibraryDbPath(),
      "SELECT value FROM metadata WHERE key = 'lastUpdated'",
    );
    const iso = rows?.[0]?.value;
    if (!iso) return true;
    const age = Date.now() - Date.parse(iso);
    return Number.isFinite(age) ? age > RECONCILE_INTERVAL_MS : true;
  } catch {
    // Unreadable db → the schema/rebuild machinery handles it; don't
    // double-trigger from here.
    return false;
  }
}
