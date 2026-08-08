import crypto from "node:crypto";
import fs from "fs";
import { environment, getPreferenceValues } from "@raycast/api";
import { getLibraryDbPath } from "../lib/db";
import { logSync, setLogSyncEnabled } from "./log";
import type { Preferences } from "../lib/types";
import { runLibraryListener } from "swift:../../swift";

// Production change-detection listener integration. The Swift side
// (LibraryChangeListener.swift) is a long-lived subprocess that owns
// the AMPLibraryAgent notification subscription AND spawns fetchLibrary
// child processes per notification (reactive ~100ms end-to-end). This
// file is the JS glue used by the Background Library Sync tick to:
//
//   - read the listener's beacon (counter + freshness)
//   - decide whether to (re)spawn the listener
//   - write the prefs file the listener reads at child-spawn time
//
// All state files live next to library.db following the existing
// `.lock` convention.

const LISTENER_MAX_LIFETIME_SEC = 8 * 60 * 60; // 8 hours
/** Heartbeat staleness threshold — listener writes every 10s, so 30s
 * of silence means it's dead (or the OS has put us deep in App Nap). */
const LISTENER_BEACON_STALE_MS = 30 * 1000;
/** Behavioral version of the listener daemon that this TS bundle was
 * built against. Must match the `LISTENER_VERSION` constant in
 * swift/Sources/LibraryChangeListener.swift. Mismatch → SIGTERM the
 * running daemon so the freshly built Swift binary takes over. Bump
 * both sides together whenever ANY observable listener property
 * changes (JSON shape, bitmask filter, heartbeat cadence, etc.). */
export const EXPECTED_LISTENER_VERSION = 18;

export interface ListenerBeacon {
  listenerVersion: number;
  pid: number;
  sessionId: string;
  startedAtMs: number;
  lastBeatAtMs: number;
  notificationCount: number;
  lastNotificationAtMs: number;
  lastBitmask: number;
}

function beaconPath(): string {
  return getLibraryDbPath() + ".listener-beacon";
}

function listenerPrefsPath(): string {
  return getLibraryDbPath() + ".listener-prefs.json";
}

/** Prefs file the V2 listener reads at child-spawn time to pass through
 * to fetchLibrary, and also at startup + every heartbeat to refresh its
 * own logging gate. Written by the background-library-sync tick every invocation
 * so the listener always sees fresh values within ~10s of any pref change.
 *
 * `debugMode` is the master gate for sync.log writes on both TS and
 * Swift sides — when false, neither logSync nor logSyncFromSwift produces
 * any output. */
export interface ListenerPrefsFile {
  skipAllArtwork: boolean;
  compressArtwork: boolean;
  debugMode: boolean;
  /** Node binary for the Stage-1 library-change gate (assets/library-gate.mjs).
   * Read fresh every tick because Raycast's bundled-node path churns across
   * Raycast updates (same rationale as worker spawn.ts). */
  nodePath: string;
  /** Extension assets dir holding library-gate.mjs + gate-reads.jxa.js. */
  assetsDir: string;
}

/** Atomic write via tmp + rename. Cheap and idempotent — fine to call
 * every sync tick. */
export function writeListenerPrefs(prefs: ListenerPrefsFile): void {
  const target = listenerPrefsPath();
  const tmp = target + ".jstmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(prefs));
    fs.renameSync(tmp, target);
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}

/** Apply the global debugMode logging gate AND refresh the listener prefs
 * file from the current user preferences. Every entry point that ends up
 * calling fetchLibrary (background-library-sync, rebuild-cache, rebuild-artwork,
 * search-music first-run, profile-rebuild) needs both — the gate so this
 * process's logSync calls respect the user's choice, and the prefs file
 * so the Swift child process picks up the same values at its own startup.
 * Idempotent and cheap (single atomic write); safe to call repeatedly. */
export function applyLoggingAndListenerPrefs(): void {
  const { debugMode, displayAlbumArtwork } = getPreferenceValues<Preferences>();
  setLogSyncEnabled(debugMode === true);
  writeListenerPrefs({
    skipAllArtwork: !displayAlbumArtwork,
    compressArtwork: true,
    debugMode: debugMode === true,
    nodePath: process.execPath,
    assetsDir: environment.assetsPath,
  });
}

function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readListenerBeacon(): ListenerBeacon | null {
  try {
    const raw = fs.readFileSync(beaconPath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<ListenerBeacon>;
    if (
      typeof parsed.listenerVersion === "number" &&
      typeof parsed.pid === "number" &&
      typeof parsed.sessionId === "string" &&
      typeof parsed.lastBeatAtMs === "number" &&
      typeof parsed.notificationCount === "number"
    ) {
      return {
        listenerVersion: parsed.listenerVersion,
        pid: parsed.pid,
        sessionId: parsed.sessionId,
        startedAtMs: parsed.startedAtMs ?? 0,
        lastBeatAtMs: parsed.lastBeatAtMs,
        notificationCount: parsed.notificationCount,
        lastNotificationAtMs: parsed.lastNotificationAtMs ?? 0,
        lastBitmask: parsed.lastBitmask ?? 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Returns true if the beacon shows a fresh heartbeat, the recorded
 * PID is still alive, AND the daemon's reported listenerVersion matches
 * what this bundle expects. Any mismatch reads as unhealthy — the
 * caller is expected to kill the stale PID (via `killStaleListener`)
 * and spawn a fresh one. */
export function isListenerHealthy(beacon: ListenerBeacon | null): boolean {
  if (!beacon) return false;
  if (beacon.listenerVersion !== EXPECTED_LISTENER_VERSION) return false;
  const now = Date.now();
  const beatAgeMs = now - beacon.lastBeatAtMs;
  if (beatAgeMs >= LISTENER_BEACON_STALE_MS) return false;
  if (!isProcessAlive(beacon.pid)) return false;
  return true;
}

/** SIGTERM the daemon recorded in this beacon. Use this when
 * isListenerHealthy fails because of a listenerVersion mismatch —
 * cooperative session-eviction (~1s) also works, but explicit kill is
 * deterministic and the version mismatch already proves the daemon is
 * wrong. No-op if the beacon is null or the PID isn't running. */
export function killStaleListener(beacon: ListenerBeacon | null): void {
  if (!beacon) return;
  if (!isProcessAlive(beacon.pid)) return;
  try {
    process.kill(beacon.pid, "SIGTERM");
    logSync(
      `[listener] killed stale daemon pid=${beacon.pid} listenerVersion=${beacon.listenerVersion} expected=${EXPECTED_LISTENER_VERSION}`,
    );
  } catch (e) {
    logSync(`[listener] failed to kill stale daemon pid=${beacon.pid}: ${String(e)}`);
  }
}

/** Fire-and-forget spawn of a fresh listener subprocess. Generates a
 * new sessionId so any existing listener (stale or otherwise) gets
 * evicted cooperatively. JS does NOT await — the Swift subprocess
 * survives our JS context teardown. */
export function spawnListener(): string {
  const sessionId = crypto.randomUUID();
  // No await. The bridge initiates the subprocess synchronously; after
  // this function returns we don't care about the promise's eventual
  // resolution — Swift runs autonomously.
  void runLibraryListener(getLibraryDbPath(), sessionId, LISTENER_MAX_LIFETIME_SEC);
  logSync(`[listener] spawned sessionId=${sessionId.slice(0, 8)}`);
  return sessionId;
}

/** Recorded by background-library-sync on every invocation. Writes the
 * `<libraryDb>.bg-tick` file the long-lived listener daemon polls — if the
 * file's mtime goes >60s stale the listener self-exits, so toggling
 * Background Refresh off in Raycast settings actually stops rebuilds
 * within ~1 minute instead of letting the listener fire for its full
 * 8-hour lifetime. */
export function recordSyncTick(): void {
  try {
    fs.writeFileSync(getLibraryDbPath() + ".bg-tick", String(Date.now()));
  } catch {
    // Non-fatal: listener falls back to its built-in 8h max-lifetime.
  }
}
