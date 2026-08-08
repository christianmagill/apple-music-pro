import http from "http";
import { spawn, execSync } from "child_process";
import { getPreferenceValues } from "@raycast/api";
import { parseDaap, findTag } from "./parser";
import type { DaapEntry, DacpSession, NowPlaying, QueueTrack, QueueState } from "./types";
import type { Preferences } from "../../lib/types";
import { bufferedLog } from "../../lib/log-window";

const debug = () => getPreferenceValues<Preferences>().debugMode;

// Headers required for all DACP requests
const DACP_HEADERS = {
  "Viewer-Only-Client": "1",
  "Client-DAAP-Version": "3.13",
  "Client-ATV-Sharing-Version": "1.2",
  "Client-iTunes-Sharing-Version": "3.15",
  "User-Agent": "Remote/1060",
  Accept: "*/*",
};

let cachedSession: DacpSession | null = null;
let loginInFlight: Promise<DacpSession | null> | null = null;

// We don't proactively expire cached sessions on a TTL. Music.app's ~1s idle
// TTL kills the session server-side, but every request path (getQueue,
// moveTrack, clearSection, …) handles 403/503 by wiping the cache, re-logging
// in via `getSession`'s dedup, and retrying — so the worst case is one ~50ms
// recovery round-trip on the first request after a long idle period.

// --- Discovery ---

/**
 * Discover Music.app's DACP port via mDNS using the native dns-sd CLI.
 * Browses for _hscp._tcp (Home Sharing Control Protocol) which Music.app
 * advertises on the same port as its DACP server.
 * Uses `script -q /dev/null` to force line-buffered output from dns-sd.
 */
export function discoverMusicApp(): Promise<{ host: string; port: number } | null> {
  return new Promise((resolve) => {
    const proc = spawn("script", ["-q", "/dev/null", "dns-sd", "-Z", "_hscp._tcp", "local."], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let output = "";
    const timeout = setTimeout(() => {
      proc.kill();
      console.error("[DACP] dns-sd discovery timed out");
      resolve(null);
    }, 3000);

    proc.stdout.on("data", (data: Buffer) => {
      output += data.toString();
      // Look for SRV record line: <name> SRV 0 0 <port> <host>
      const match = output.match(/SRV\s+\d+\s+\d+\s+(\d+)\s+(\S+)/);
      if (match) {
        clearTimeout(timeout);
        proc.kill();
        resolve({ host: "127.0.0.1", port: parseInt(match[1]) });
      }
    });

    proc.on("error", (err) => {
      clearTimeout(timeout);
      console.error("[DACP] dns-sd failed:", err);
      resolve(null);
    });

    proc.on("close", () => {
      clearTimeout(timeout);
      // If we haven't resolved yet, no service was found
      resolve(null);
    });
  });
}

// --- HSGID ---

/** Get the Home Sharing Group ID from system preferences. */
export function getHSGID(): string | null {
  try {
    return execSync('defaults read com.apple.amp.mediasharingd "home-sharing-group-id"', {
      encoding: "utf8",
    }).trim();
  } catch {
    return null;
  }
}

// --- HTTP ---

// Fixed 10s timeout. (The abort-signal / custom-timeout options this used to
// take existed only for the long-poll player-state subscriber, removed once the
// 2s poll became the sole event source.)
function dacpGet(host: string, port: number, path: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: host, port, path, headers: DACP_HEADERS, timeout: 10000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("DACP request timed out"));
    });
  });
}

// --- Session ---

/** Login to Music.app's DACP server. Returns session info or null. */
export async function login(): Promise<DacpSession | null> {
  const hsgid = getHSGID();
  if (!hsgid) {
    console.error("[DACP] No hsgid found");
    return null;
  }

  if (debug()) bufferedLog("[DACP] Discovering Music.app...");
  const discovery = await discoverMusicApp();
  if (!discovery) {
    console.error("[DACP] Discovery failed — Music.app not found");
    return null;
  }
  if (debug()) bufferedLog(`[DACP] Found Music.app at ${discovery.host}:${discovery.port}`);

  const { host, port } = discovery;
  const res = await dacpGet(host, port, `/login?hasFP=1&hsgid=${hsgid}`);
  if (debug()) bufferedLog(`[DACP] Login response: HTTP ${res.status} (${res.body.length} bytes)`);
  if (res.status !== 200 || res.body.length < 8) {
    console.error(`[DACP] Login failed: HTTP ${res.status}`);
    return null;
  }

  const entries = parseDaap(res.body);
  const sessionId = findTag(entries, "mlid");
  if (typeof sessionId !== "number") {
    console.error(
      `[DACP] No session ID in login response (mlid=${JSON.stringify(sessionId)}, hex=${res.body.toString("hex")})`,
    );
    return null;
  }

  if (debug()) bufferedLog(`[DACP] Login OK, session: ${sessionId}`);
  cachedSession = { sessionId, host, port, hsgid };
  return cachedSession;
}

/** Get an active session, reusing cached or creating new. Deduplicates concurrent
 * calls via `loginInFlight`. Cache is invalidated reactively by recovery branches
 * (403/503/ECONNREFUSED → `cachedSession = null` → next call re-logs in), not
 * proactively — see the rationale block above. */
export async function getSession(): Promise<DacpSession | null> {
  if (cachedSession) return cachedSession;
  if (loginInFlight) return loginInFlight;
  loginInFlight = login().finally(() => {
    loginInFlight = null;
  });
  return loginInFlight;
}

/** Check if DACP is available (HSGID exists = Home Sharing enabled). */
export function isDacpAvailable(): boolean {
  return !!getHSGID();
}

// --- Now Playing ---

/** Extract a NowPlaying record from a parsed playstatusupdate DAAP tree.
 * Returns null if the response has no track info (idle / nothing loaded). */
function parseNowPlayingFromEntries(entries: DaapEntry[]): NowPlaying | null {
  const title = findTag(entries, "cann");
  if (typeof title !== "string" || !title) return null;
  return {
    title,
    artist: (findTag(entries, "cana") as string) || "",
    album: (findTag(entries, "canl") as string) || "",
    // DACP's asai is Apple's internal album pid — since schema v21 our
    // album ids are name-synthesized, so asai matches nothing and a
    // pre-set id would BLOCK enrichAlbumIds' name-based resolution
    // (post-migration bug: View Queue lost all artwork). Leave empty;
    // the enrichment pass resolves library tracks and catalog tracks
    // correctly fall through to the cloud-artwork path.
    albumId: "",
  };
}

/** Result of a getNowPlaying call. `ok: true` means the request succeeded;
 * `nowPlaying` is null when Music.app reported no usable track strings — which
 * happens when stopped/idle AND for Apple Music *catalog* (URL) tracks even
 * while playing: DACP omits cann/cana/canl for those, sending only caps +
 * canp (track IDs) + timing. Music.app doesn't expose those strings over DACP
 * for catalog tracks, so View Queue resolves them via an AppleScript `current
 * track` fallback in useQueueState, which works for URL tracks.
 *
 * `ok: false` means the request itself failed (403, network error, parse
 * error) — the caller treats it as "unknown, keep previous value". The
 * playstatusupdate endpoint can be rate-limited independently from
 * playqueue-contents; without this, a transient 403 would flip nowPlaying
 * to null and churn the UI on every retry. */
type NowPlayingResult = { ok: true; nowPlaying: NowPlaying | null } | { ok: false };

async function getNowPlaying(session: DacpSession): Promise<NowPlayingResult> {
  const { host, port, sessionId, hsgid } = session;
  try {
    const res = await dacpGet(
      host,
      port,
      `/ctrl-int/1/playstatusupdate?revision-number=1&session-id=${sessionId}&hsgid=${hsgid}`,
    );
    if (res.status !== 200 || res.body.length < 8) return { ok: false };
    return { ok: true, nowPlaying: parseNowPlayingFromEntries(parseDaap(res.body)) };
  } catch {
    return { ok: false };
  }
}

// --- Queue Reading ---

// span=N requests N forward tracks (curr + manu + main), span=-N requests N history tracks.
// We request a generous span to surface deeper queues/history.
const FORWARD_SPAN = 400;
const HISTORY_SPAN = 200;

/** Fetch the current playback queue with section info.
 *
 * Returns null on every failure mode (no session, expired session won't
 * re-login, network errors, non-200 response). Each null-return path logs a
 * tagged reason via console.error so callers don't have to guess what failed
 * when their toast says "Could not fetch queue — Check console".
 *
 * `prevNowPlaying` is used as a fallback if the playstatusupdate request
 * fails (rate-limited, etc) while playqueue-contents still succeeds. Callers
 * should pass their last known nowPlaying value so a transient hiccup on
 * one endpoint doesn't flip the UI's nowPlaying to null and back. */
export async function getQueue(prevNowPlaying?: NowPlaying | null): Promise<QueueState | null> {
  let session = await getSession();
  if (!session) {
    console.error("[DACP] getQueue: no session (Home Sharing off, Music.app not running, or login failed)");
    return null;
  }

  const fetchBoth = async (s: DacpSession) => {
    const forward = `/ctrl-int/1/playqueue-contents?span=${FORWARD_SPAN}&session-id=${s.sessionId}&hsgid=${s.hsgid}`;
    const history = `/ctrl-int/1/playqueue-contents?span=-${HISTORY_SPAN}&session-id=${s.sessionId}&hsgid=${s.hsgid}`;
    return Promise.all([dacpGet(s.host, s.port, forward), dacpGet(s.host, s.port, history)]);
  };

  // ECONNREFUSED = Music.app restarted on a different ephemeral port. Stale
  // cache; re-discover via Bonjour and retry. Both attempts can throw, so each
  // is wrapped — second failure means Music.app is genuinely unreachable.
  let forwardRes: Awaited<ReturnType<typeof dacpGet>>;
  let historyRes: Awaited<ReturnType<typeof dacpGet>>;
  let needsRelogin = false;
  try {
    [forwardRes, historyRes] = await fetchBoth(session);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ECONNREFUSED") {
      console.error("[DACP] getQueue: fetch threw —", err);
      throw err;
    }
    if (debug()) console.log("[DACP] ECONNREFUSED on getQueue — port likely stale, re-logging in");
    needsRelogin = true;
    forwardRes = { status: 0, body: Buffer.alloc(0) };
    historyRes = { status: 0, body: Buffer.alloc(0) };
  }

  if (needsRelogin || forwardRes.status === 403 || forwardRes.status === 503) {
    // Stale port or expired session — wipe cache and re-discover. Route through
    // getSession() (not login() directly) so concurrent recoveries share one
    // loginInFlight promise; otherwise each caller's fresh login invalidates the
    // others' sessions and the retries fail in lockstep.
    cachedSession = null;
    const newSession = await getSession();
    if (!newSession) {
      console.error("[DACP] getQueue: re-login failed after stale-session signal");
      return null;
    }
    session = newSession;
    try {
      [forwardRes, historyRes] = await fetchBoth(session);
    } catch (err) {
      console.error("[DACP] getQueue: retry after re-login threw —", err);
      return null;
    }
  }

  if (forwardRes.status !== 200) {
    console.error(`[DACP] getQueue: forward request returned HTTP ${forwardRes.status}`);
    return null;
  }

  if (debug())
    bufferedLog(
      `[DACP] forward HTTP ${forwardRes.status} (${forwardRes.body.length}b), history HTTP ${historyRes.status} (${historyRes.body.length}b)`,
    );

  const forwardParsed = parseForwardResponse(parseDaap(forwardRes.body));
  const history = historyRes.status === 200 ? parseHistoryResponse(parseDaap(historyRes.body)) : [];

  // Preserve prev nowPlaying on np-fetch failure — see getQueue's docstring.
  // The playstatusupdate endpoint can be rate-limited independently of
  // playqueue-contents on macOS 26 Music.app, so failing here doesn't mean
  // the queue actually changed.
  const npResult = await getNowPlaying(session);
  const nowPlaying = npResult.ok ? npResult.nowPlaying : (prevNowPlaying ?? null);
  if (debug() && !npResult.ok && prevNowPlaying) {
    bufferedLog("[DACP] getNowPlaying failed; preserving previous nowPlaying value");
  }
  return {
    nowPlaying,
    history,
    playingNext: forwardParsed.playingNext,
    continuePlaying: forwardParsed.continuePlaying,
    autoplay: forwardParsed.autoplay,
    playingNextCount: forwardParsed.playingNextCount,
    sectionOffsets: forwardParsed.sectionOffsets,
  };
}

/** Walk a DAAP tree and pull out every mlit that represents a track. */
/** Interpret a DAAP uint32 as signed int32. `ceQI` is positive for forward
 * queue positions but NEGATIVE for history tracks (e.g. -1 = most recent
 * played), and parseDaap reads it unsigned. removeTrack's `items=ceQI-1`
 * formula needs the signed value — verified that e.g. ceQI=0 → items=-1
 * removes the most-recent history track, ceQI=-9 → items=-10 removes that one. */
function toSignedInt32(v: number): number {
  return v > 0x7fffffff ? v - 0x100000000 : v;
}

function extractTracksFromTree(tree: DaapEntry[]): QueueTrack[] {
  const allTracks: QueueTrack[] = [];

  function walk(entries: DaapEntry[]) {
    for (const entry of entries) {
      // Skip section-metadata mlits (children of ceQS) — they have ceQk/ceQm, not ceQn
      if (entry.tag === "ceQS") continue;

      if (entry.tag === "mlit" && entry.children) {
        const title = entry.children.find((c) => c.tag === "ceQn");
        if (title) {
          allTracks.push(extractTrack(entry.children));
        } else {
          const ceQPs = entry.children.filter((c) => c.tag === "ceQP" && typeof c.value === "string");
          const ceQI = entry.children.find((c) => c.tag === "ceQI");
          if (ceQPs.length > 0) {
            const trackTitle = ceQPs[0]?.value as string;
            let artist = "";
            let album = "";
            if (ceQPs[1]) {
              const parts = (ceQPs[1].value as string).split(" — ");
              artist = parts[0] || "";
              album = parts[1] || "";
            }
            allTracks.push({
              title: trackTitle,
              artist,
              album,
              genre: "",
              ceQI: typeof ceQI?.value === "number" ? toSignedInt32(ceQI.value) : 0,
              albumId: "",
              duration: 0,
            });
          }
        }
      }

      if (entry.children) walk(entry.children);
    }
  }

  walk(tree);
  return allTracks;
}

/** Extract section descriptors from the response. Useful for both response types. */
function extractSections(tree: DaapEntry[]): { key: string; start: number; count: number }[] {
  const sections: { key: string; start: number; count: number }[] = [];

  function walk(entries: DaapEntry[]) {
    for (const entry of entries) {
      if (entry.tag === "ceQS" && entry.children) {
        for (const mlit of entry.children) {
          if (mlit.tag === "mlit" && mlit.children) {
            const ceQk = mlit.children.find((c) => c.tag === "ceQk");
            const ceQm = mlit.children.find((c) => c.tag === "ceQm");
            const ceQi = mlit.children.find((c) => c.tag === "ceQi");
            const ceQkStr =
              typeof ceQk?.value === "number"
                ? Buffer.from([
                    (ceQk.value >> 24) & 0xff,
                    (ceQk.value >> 16) & 0xff,
                    (ceQk.value >> 8) & 0xff,
                    ceQk.value & 0xff,
                  ]).toString("ascii")
                : "";
            if (ceQkStr && typeof ceQm?.value === "number" && typeof ceQi?.value === "number") {
              // ceQi is int32 — values like 4294967235 are negative offsets (history sits before current)
              sections.push({ key: ceQkStr, start: toSignedInt32(ceQi.value), count: ceQm.value });
            }
          }
        }
      }
      if (entry.children) walk(entry.children);
    }
  }

  walk(tree);
  return sections;
}

/** Forward-body section keys, i.e. the ones whose mlits actually ride along in a
 * positive-span response. `hist` and `curr` appear in the section table but
 * contribute no tracks to the forward body. */
const FORWARD_SECTION_KEYS = ["manu", "main", "auto"] as const;
type ForwardSectionKey = (typeof FORWARD_SECTION_KEYS)[number];

/**
 * Parse the FORWARD playqueue response (span=FORWARD_SPAN).
 * Body carries the manu (Playing Next), main (Continue Playing) and auto
 * (Autoplay) tracks. Section metadata describes the whole queue including hist,
 * but hist mlits are NOT in the body.
 */
function parseForwardResponse(tree: DaapEntry[]): {
  playingNext: QueueTrack[];
  continuePlaying: QueueTrack[];
  autoplay: QueueTrack[];
  playingNextCount: number;
  sectionOffsets: QueueState["sectionOffsets"];
} {
  const sections = extractSections(tree);
  const allTracks = extractTracksFromTree(tree);

  // Slice by ascending `ceQi` (the section's queue start index) rather than a
  // hardcoded manu→main→auto body order. The section table is authoritative
  // about where each run sits, so this stays correct whatever order Music.app
  // emits them in — and it's how we avoid re-guessing when a new section type
  // shows up the way `auto` did.
  const ordered = sections
    .filter((s): s is { key: ForwardSectionKey; start: number; count: number } =>
      (FORWARD_SECTION_KEYS as readonly string[]).includes(s.key),
    )
    .sort((a, b) => a.start - b.start);

  // Bound each section to its own `ceQm` rather than letting one run absorb the
  // rest of the body: when nothing at all is queued ahead, the forward body
  // falls back to returning just the curr (now-playing) track, and an unbounded
  // slice would surface it as a phantom row duplicating Now Playing. With no
  // forward sections, every list here comes out empty — which is correct.
  const byKey: Record<ForwardSectionKey, QueueTrack[]> = { manu: [], main: [], auto: [] };
  const offsets: Record<ForwardSectionKey, number> = { manu: 0, main: 0, auto: 0 };
  let offset = 0;
  for (const s of ordered) {
    byKey[s.key] = allTracks.slice(offset, offset + s.count);
    offsets[s.key] = offset;
    offset += s.count;
  }

  if (debug()) {
    const summary = sections.map((s) => `${s.key}@${s.start}x${s.count}`).join(" ");
    bufferedLog(
      `[DACP] forward parseQueue: ${allTracks.length} mlits, sections: ${summary}, ` +
        `manu=${byKey.manu.length} main=${byKey.main.length} auto=${byKey.auto.length}`,
    );
  }

  return {
    playingNext: byKey.manu,
    continuePlaying: byKey.main,
    autoplay: byKey.auto,
    playingNextCount: byKey.manu.length,
    sectionOffsets: { playingNext: offsets.manu, continuePlaying: offsets.main, autoplay: offsets.auto },
  };
}

/**
 * Parse the HISTORY playqueue response (span=-N).
 * Body contains the most recent N history tracks (oldest-to-newest).
 */
function parseHistoryResponse(tree: DaapEntry[]): QueueTrack[] {
  const sections = extractSections(tree);
  const allTracks = extractTracksFromTree(tree);
  const histCount = sections.find((s) => s.key === "hist")?.count ?? 0;

  if (debug()) {
    const summary = sections.map((s) => `${s.key}@${s.start}x${s.count}`).join(" ");
    bufferedLog(`[DACP] history parseQueue: ${allTracks.length} mlits, sections: ${summary}, histCount=${histCount}`);
  }

  // If section metadata explicitly tells us how many hist tracks the response carries,
  // trust it. The hist tracks come first in the body. Anything trailing is curr/etc.
  // DACP returns oldest-first; reverse so the most recently played track is at the top.
  const tracks = histCount > 0 && histCount <= allTracks.length ? allTracks.slice(0, histCount) : allTracks;
  return tracks.slice().reverse();
}

function extractTrack(children: DaapEntry[]): QueueTrack {
  const get = (tag: string): string => {
    const entry = children.find((c) => c.tag === tag);
    if (!entry) return "";
    if (typeof entry.value === "string") return entry.value;
    if (entry.value && typeof entry.value === "object" && "hex" in entry.value) return entry.value.hex;
    return String(entry.value ?? "");
  };

  const getNum = (tag: string): number => {
    const entry = children.find((c) => c.tag === tag);
    return typeof entry?.value === "number" ? entry.value : 0;
  };

  return {
    title: get("ceQn"),
    artist: get("ceQr"),
    album: get("ceQa"),
    genre: get("ceQg"),
    ceQI: toSignedInt32(getNum("ceQI")),
    // asai (Apple's album pid) no longer matches our v21 synthesized ids
    // — see parseNowPlayingFromEntries. Enrichment resolves by name.
    albumId: "",
    duration: getNum("astm"),
  };
}

// --- Queue Modification ---

/** Serializes outbound move-pair requests. Each moveTrack call chains onto
 * this so the next DACP send only fires after the previous one completes,
 * end-to-end. Without this, holding cmd+shift+up/down fires multiple
 * `http.get`s in parallel — each on its own TCP connection — and Music.app
 * receives them in arrival order rather than send order. The optimistic
 * UI update assumes serial processing, so when DACP confirms with a
 * different order, the post-move refresh reconciles the rows to the
 * server's (out-of-order) state and the moved row visibly snaps back.
 * Optimistic updates still fire at key-repeat speed; only the network-bound
 * send is queued. The `.catch` keeps the chain alive across a failed send
 * so one error doesn't poison every subsequent move. */
let moveSendQueue: Promise<unknown> = Promise.resolve();

/**
 * Move a track within the queue. `from` is 1-based, `to` is 0-based.
 * Serialized — see `moveSendQueue`. Recovers from stale sessions / restarted
 * Music.app the same way getQueue does: on 403/503/ECONNREFUSED, wipe the
 * cached session, re-login (which re-discovers Music.app's port via Bonjour),
 * and retry once. Music.app binds to a new ephemeral DACP port on restart,
 * so the cached host:port goes stale instantly when the app is
 * quit-and-reopened — without recovery, every move call after that point
 * would silently fail.
 */
export function moveTrack(from: number, to: number): Promise<boolean> {
  const next = moveSendQueue.then(() => sendMoveTrack(from, to));
  moveSendQueue = next.catch(() => undefined);
  return next;
}

/** Issue a single DACP control request with session acquisition + one
 * stale-session/stale-port recovery. `buildPath` receives the live session so it
 * can embed session-id + hsgid. On ECONNREFUSED (Music.app moved to a new
 * ephemeral port) or 403/503 (expired session), wipes the cache, re-discovers
 * via getSession (routed through getSession — NOT login() — so concurrent
 * recoveries share one loginInFlight promise), and retries ONCE. Returns the
 * response, or null when there's no session / recovery still failed. */
async function dacpRequest(buildPath: (s: DacpSession) => string): Promise<{ status: number; body: Buffer } | null> {
  let session = await getSession();
  if (!session) return null;

  const send = async (s: DacpSession): Promise<{ status: number; body: Buffer; econnrefused: boolean }> => {
    try {
      const res = await dacpGet(s.host, s.port, buildPath(s));
      return { status: res.status, body: res.body, econnrefused: false };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ECONNREFUSED") {
        return { status: 0, body: Buffer.alloc(0), econnrefused: true };
      }
      throw err;
    }
  };

  let res = await send(session);
  if (res.econnrefused || res.status === 403 || res.status === 503) {
    if (debug())
      console.log(
        `[DACP] ${res.econnrefused ? "ECONNREFUSED" : `HTTP ${res.status}`} — refreshing session and retrying`,
      );
    cachedSession = null;
    const refreshed = await getSession();
    if (!refreshed) return null;
    session = refreshed;
    res = await send(session);
  }
  return { status: res.status, body: res.body };
}

async function sendMoveTrack(from: number, to: number): Promise<boolean> {
  if (debug()) console.log(`[DACP] moveTrack: move-pair:${from},${to}`);
  const res = await dacpRequest(
    (s) =>
      `/ctrl-int/1/playqueue-edit?command=move&edit-params='edit-param.move-pair:${from},${to}'&session-id=${s.sessionId}&hsgid=${s.hsgid}`,
  );
  if (!res) return false;
  if (debug()) console.log(`[DACP] moveTrack result: HTTP ${res.status}`);
  if (res.status !== 200 && res.status !== 204) {
    console.error(`[DACP] moveTrack failed: move-pair:${from},${to} → HTTP ${res.status}`);
    return false;
  }
  return true;
}

/** Remove a track from the queue by its ceQI value. */
export async function removeTrack(ceQI: number): Promise<boolean> {
  if (debug()) console.log(`[DACP] removeTrack: ceQI=${ceQI}, sending items=${ceQI - 1}`);
  // Off-by-one: items=N removes the track with ceQI=N+1, so send ceQI-1
  const res = await dacpRequest(
    (s) => `/ctrl-int/1/playqueue-edit?command=remove&items=${ceQI - 1}&session-id=${s.sessionId}&hsgid=${s.hsgid}`,
  );
  if (!res) return false;
  if (debug()) console.log(`[DACP] removeTrack result: HTTP ${res.status}`);
  return res.status === 200 || res.status === 204;
}

/** Queue sections that can be cleared independently. The DACP clear command
 * takes the section's fourcc as a hex `mode` param. */
/** Note there's deliberately no "auto" here, for two reasons.
 *
 * The DACP clear itself doesn't work: `mode=0x6175746F` is accepted (HTTP 204)
 * but is a silent no-op — the Autoplay list comes back unchanged, same tracks
 * in the same order.
 *
 * Emptying it by looping `removeTrack` instead DOES work, and is deliberately
 * not offered. Music.app only regenerates Autoplay once playback is running
 * again; it will not conjure a replacement to keep going. So draining the
 * section while nothing sits in Playing Next or Continue Playing — exactly when
 * Autoplay is the entire upcoming queue, and the likeliest moment to want it
 * gone — leaves playback to stop dead at the end of the current track.
 * Removing individual Autoplay tracks is safe and stays available. */
export type ClearableSection = "manu" | "main" | "hist";

/** Clear a single queue section via playqueue-edit. `mode` is the section
 * fourcc hex-encoded (e.g. manu -> 0x6D616E75); clears only the named
 * section and leaves the now-playing track. Returns true on 200/204.
 *
 * This supersedes the old `/cue?command=clear` (which only ever cleared the
 * Playing Next section as a blunt instrument). */
export async function clearSection(section: ClearableSection): Promise<boolean> {
  const modeHex = "0x" + Buffer.from(section, "ascii").toString("hex").toUpperCase();
  const res = await dacpRequest(
    (s) => `/ctrl-int/1/playqueue-edit?command=clear&mode=${modeHex}&session-id=${s.sessionId}&hsgid=${s.hsgid}`,
  );
  if (!res) return false;
  return res.status === 200 || res.status === 204;
}
