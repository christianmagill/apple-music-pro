// Shared JXA reader for the library-change gate and the full-resync
// engine. One osascript process, batched collection-level pulls only —
// never batched+whose (Music re-evaluates the whose filter per element
// at collection scale, which is pathologically slow; whose is fine
// per-item, batching is fine per-column, never both).
//
// Invocation surface (the playlist sweep MUST stay byte-identical
// across callers — the gate diffs capture-time output against gate-time
// output, so same-provenance is what makes the comparison exact):
//   - By assets/library-gate.mjs as a `serve`-mode coprocess: one
//     osascript session per gate run answers newline-JSON commands over
//     stdin — `full` (all track columns + playlist fingerprints),
//     `kinds`, `trackinfo`, `resolve` (kind + full record in one pass),
//     `members`, `parents`.
//   - By library-gate.mjs one-shot in `ratings` mode ONLY — deliberately
//     a fresh process: an independent AE session is the second opinion
//     the stale-rating defer logic requires. Keep it one-shot.
//   - By the full-resync engine (FullPullIngest.swift) in `fullpull`
//     mode; the master farms the playlist pass to `fullpull-worker`
//     NSTask processes (parallel AE lanes need separate processes). The
//     fingerprint blob rides the snapshot, giving the rebuilt db a
//     baseline with the same provenance as the gate's sweep.
//
// Runs under `osascript -l JavaScript`; one-shot modes print the return
// value to stdout, serve mode streams one JSON reply per command.

// Mirror of INTERNAL_PLAYLIST_NAMES in swift/Sources/FetchLibrary.swift —
// keep in sync. The Raycast Queue playlist churns on every queue
// operation and must never dirty the gate.
var INTERNAL_PLAYLIST_NAMES = { "Raycast Queue": true };

// Transient worker staging playlists (shadow swaps, export builds) —
// excluded from fingerprints AND ingestion so a worker fill can't dirty
// the gate or leak plumbing rows into the db. Prefix-matched; keep in
// sync with the worker's naming in assets/runner.mjs.
var INTERNAL_PLAYLIST_PREFIXES = ["Raycast Duplicate #", "Raycast Export"];

function isInternalPlaylistName(name) {
  if (INTERNAL_PLAYLIST_NAMES[name]) return true;
  for (var i = 0; i < INTERNAL_PLAYLIST_PREFIXES.length; i++) {
    if (name.indexOf(INTERNAL_PLAYLIST_PREFIXES[i]) === 0) return true;
  }
  return false;
}

function epochOrNull(d) {
  return d ? Math.floor(d.getTime() / 1000) : null;
}

// Fingerprint every playlist the library exposes, minus the master
// Library/Music containers and internal playlists — and harvest the
// subscription-playlist ids from the SAME class pull (genuinely zero
// extra AppleEvents; the old readSubscriptionIds re-pulled ids+classes
// on every gate run). Uses the full `playlists` collection: JXA's
// `userPlaylists` omits folder AND subscription playlists (measured
// 2026-07-28), both of which the db carries — folders for hierarchy,
// subscription playlists as regular rows. Smart playlists are
// pre-evaluated by Music, so rule drift shows up in duration/size for
// free. Apple swaps curated-playlist members for identical recordings
// under new catalog pids — same duration AND size, so fingerprints
// provably cannot see it; the gate pid-sweeps the subscription ids on
// cold-start runs.
function readPlaylistSweep(music, timings) {
  var s = Date.now();
  var pls = music.playlists;
  var ids = pls.persistentID();
  var names = pls.name();
  var classes = pls.class();
  var specials = pls.specialKind();
  var durations = pls.duration();
  var sizes = pls.size();
  var out = {};
  var subscriptionIds = [];
  // Internal (Raycast-owned) playlists are EXCLUDED from the blob — but
  // their fingerprints are collected separately (zero extra AEs; the
  // collection pulls above already carried them). The gate diffs these
  // against a sidecar to ATTRIBUTE clean verdicts to extension activity
  // (queue drains, export/replace staging) — the v17 suspicion trigger's
  // veto. Never merged into `out`: blob provenance is unchanged.
  var internalOut = {};
  for (var i = 0; i < ids.length; i++) {
    var cls = String(classes[i]);
    var sp = String(specials[i]);
    if (cls === "subscriptionPlaylist") subscriptionIds.push(ids[i]);
    if (cls === "libraryPlaylist") continue;
    if (sp === "Library" || sp === "Music") continue;
    if (isInternalPlaylistName(names[i])) {
      internalOut[ids[i]] = [names[i], durations[i], sizes[i]];
      continue;
    }
    if (cls === "folderPlaylist") {
      // Folders aggregate their children's duration/size, so an excluded
      // child (Raycast Queue) would leak every queue operation through
      // its parent's numbers (observed live 2026-07-29: extension queueing
      // dirtied playlistsChanged=[Raycast] → pointless rebuild). Child
      // playlists are fingerprinted individually, so the folder itself
      // only needs identity + rename coverage.
      out[ids[i]] = [names[i]];
    } else {
      out[ids[i]] = [names[i], durations[i], sizes[i]];
    }
  }
  timings.playlists = Date.now() - s;
  return { fingerprints: out, subscriptionIds: subscriptionIds, internalFingerprints: internalOut };
}

// Fingerprints alone — the fullpull surface. Same pulls, same
// construction as the gate's sweep (the wrapper exists so the gate's
// full mode gets subscription ids without re-pulling).
function readPlaylistFingerprints(music, timings) {
  return readPlaylistSweep(music, timings).fingerprints;
}

function readTracks(music, timings) {
  var lib = music.libraryPlaylists[0];
  var tracks = lib.tracks;

  // Consistency guard: each batched pull is atomic, but
  // the pulls together are not. If the track count moved while we read,
  // the arrays may be misaligned — report it so the gate can retry or
  // fail open into a rebuild.
  var s = Date.now();
  var countBefore = tracks.length;
  timings.countBefore = Date.now() - s;

  function pull(name, fn) {
    var t0 = Date.now();
    var r = fn();
    timings[name] = Date.now() - t0;
    return r;
  }
  var pids = pull("pids", function () {
    return tracks.persistentID();
  });
  // Raw ratings — deliberately NO batched ratingKind() pull (~270ms
  // saved every run). Computed ratings are stored as 0 in the
  // db, so a raw value that AGREES with the db needs no kind check; the
  // gate resolves ratingKind per-pid only for the (normally empty)
  // mismatch set.
  var ratings = pull("ratings", function () {
    return tracks.rating();
  });
  var favs = pull("favorited", function () {
    return tracks.favorited();
  });
  var albumFavs = pull("albumFavorited", function () {
    return tracks.albumFavorited();
  });
  var playCounts = pull("playedCounts", function () {
    return tracks.playedCount();
  });
  var playDates = pull("playedDates", function () {
    return tracks.playedDate();
  });
  var modDates = pull("modDates", function () {
    return tracks.modificationDate();
  });

  s = Date.now();
  var countAfter = tracks.length;
  timings.countAfter = Date.now() - s;

  var n = pids.length;
  var guardOk =
    countBefore === n &&
    countAfter === n &&
    ratings.length === n &&
    favs.length === n &&
    albumFavs.length === n &&
    playCounts.length === n &&
    playDates.length === n &&
    modDates.length === n;

  return {
    guardOk: guardOk,
    countBefore: countBefore,
    countAfter: countAfter,
    pids: pids,
    // RAW ratings — computed→0 mapping happens gate-side via per-pid
    // ratingKind resolution of the raw-vs-db mismatch set only.
    ratings: ratings,
    favs: favs.map(function (f) {
      return f ? 1 : 0;
    }),
    // Per-track "album favorited" flag — the db derives albums.isLoved
    // from these at rebuild (readFavoritedTrackIdsViaAppleScript). The
    // gate diffs them as ALBUM sets; without this axis an album
    // favorited in Music.app was invisible (no column, no fingerprint).
    albumFavs: albumFavs.map(function (f) {
      return f ? 1 : 0;
    }),
    playCounts: playCounts,
    playDates: playDates.map(epochOrNull),
    modDates: modDates.map(epochOrNull),
  };
}

// Resolve mediaKind for specific pids (per-pid whose + single property —
// the allowed shape). Used by the gate to tell real track adds from
// non-song items (music videos live in playlist "Library" but not in the
// db, which only carries songs). A missing pid throws on the [0] access
// → "missing", which the gate treats as a potential song add (fail-open
// via trackinfo). There is deliberately NO separate "error" state: the
// gate memoizes non-song kinds, so reporting a transient resolve error
// as a kind would cache it permanently and silently eat a real add.
function resolveKinds(music, pids) {
  var lib = music.libraryPlaylists[0];
  var out = {};
  for (var i = 0; i < pids.length; i++) {
    var id = pids[i];
    try {
      out[id] = String(lib.tracks.whose({ persistentID: id })[0].mediaKind());
    } catch (e) {
      out[id] = "missing";
    }
  }
  return out;
}

// Per-track rating re-reads for specific pids. Music's scripting layer
// serves post-change rating values stale for up to ~90s — and the
// controlled probe (2026-07-29) showed this hits BOTH batched and
// explicit reads, so this re-read is a cheap second opinion, NOT a
// freshness guarantee. It still catches mid-transition batched values,
// and a delta written stale self-heals one cycle later (the diff
// reappears once the scripting snapshot refreshes). Same computed→0
// mapping as the column path. Missing pid → the [0] access throws →
// null, no separate count AppleEvent.
function resolveRatings(music, pids) {
  var lib = music.libraryPlaylists[0];
  var out = {};
  for (var i = 0; i < pids.length; i++) {
    var id = pids[i];
    try {
      var t = lib.tracks.whose({ persistentID: id })[0];
      var kind = String(t.ratingKind());
      out[id] = kind === "computed" ? 0 : t.rating();
    } catch (e) {
      out[id] = null;
    }
  }
  return out;
}

// One resolved track specifier → the full upsert record (the payload
// for add/edit deltas). Two AppleEvents: one properties() call for the
// whole record + one chained ratingKind() read (the one needed field
// the record omits — probed 2026-07-29; per-property reads cost
// ~300ms/pid because every property call re-evaluates the whose filter,
// vs ~35ms/pid this way). Null-valued dates arrive as ABSENT keys, so
// they read as null (epochOrNull maps undefined → null). Dates go out
// as epoch seconds; the gate converts to ISO.
function readTrackRecord(t) {
  var p = t.properties();
  var ratingKind = String(t.ratingKind());
  return {
    title: p.name,
    artist: p.artist,
    album: p.album,
    albumArtist: p.albumArtist || "",
    trackNumber: p.trackNumber,
    discNumber: p.discNumber,
    duration: p.duration,
    rating: ratingKind === "computed" ? 0 : p.rating,
    isLoved: p.favorited ? 1 : 0,
    albumFavorited: p.albumFavorited ? 1 : 0,
    playCount: p.playedCount,
    playedDate: epochOrNull(p.playedDate),
    dateAdded: epochOrNull(p.dateAdded),
    modifiedDate: epochOrNull(p.modificationDate),
    releaseDate: epochOrNull(p.releaseDate),
    year: p.year,
    reportedTrackCount: p.trackCount,
  };
}

function resolveTrackInfo(music, pids) {
  var lib = music.libraryPlaylists[0];
  var out = {};
  // Same-playlist extended pids share one resolved container (one whose
  // evaluation per playlist instead of per pid).
  var containers = {};
  for (var i = 0; i < pids.length; i++) {
    // Plain pid → resolve in playlist Library. "pid@playlistPid" →
    // resolve inside that playlist (extended members don't exist in
    // Library; their containing playlist is the one guaranteed home).
    var parts = pids[i].split("@");
    var id = parts[0];
    try {
      var container = lib.tracks;
      if (parts.length === 2) {
        if (!(parts[1] in containers)) {
          var pl = music.playlists.whose({ persistentID: parts[1] });
          containers[parts[1]] = pl.length > 0 ? pl[0].tracks : null;
        }
        container = containers[parts[1]];
        if (!container) {
          out[id] = null;
          continue;
        }
      }
      // A missing pid makes the [0] access throw → null, same outcome
      // as the old explicit length check without its extra AppleEvent.
      out[id] = readTrackRecord(container.whose({ persistentID: id })[0]);
    } catch (e) {
      out[id] = null;
    }
  }
  return out;
}

// Combined kind + info resolution for unknown pids (the gate's add
// path). One whose resolution serves both questions — resolving kind
// and record separately would evaluate the same filter twice and pay
// an extra session round-trip. Non-song pids report kind only; a
// missing pid reports kind "missing" with a null record (the gate
// fails open into rebuild via its trackinfo-missing path).
function resolveUnknowns(music, pids) {
  var lib = music.libraryPlaylists[0];
  var kinds = {};
  var tracks = {};
  for (var i = 0; i < pids.length; i++) {
    var id = pids[i];
    try {
      var t = lib.tracks.whose({ persistentID: id })[0];
      var kind = String(t.mediaKind());
      kinds[id] = kind;
      if (kind === "song") {
        try {
          tracks[id] = readTrackRecord(t);
        } catch (e2) {
          tracks[id] = null;
        }
      }
    } catch (e) {
      kinds[id] = "missing";
      tracks[id] = null;
    }
  }
  return { kinds: kinds, tracks: tracks };
}

// Per-playlist ordered member pids for specific playlist pids — the
// Stage-4 membership payload. Also returns name/kind metadata so new
// playlists can be ingested without a second call. Resolution: a
// per-playlist whose for 1-2 playlists; for more (cold-start
// subscription sweeps, bursts) one batched inventory pull + index map
// beats repeated whose evaluations.
function resolveMembers(music, playlistPids) {
  var out = {};
  var byPid = null;
  if (playlistPids.length >= 3) {
    var allPls = music.playlists();
    var allIds = music.playlists.persistentID();
    byPid = {};
    for (var bi = 0; bi < allIds.length; bi++) byPid[allIds[bi]] = allPls[bi];
  }
  for (var i = 0; i < playlistPids.length; i++) {
    var pid = playlistPids[i];
    try {
      var p;
      if (byPid) {
        p = byPid[pid];
        if (!p) {
          out[pid] = null;
          continue;
        }
      } else {
        // Missing playlist → [0] access throws → null (no count AE).
        p = music.playlists.whose({ persistentID: pid })[0];
      }
      var kind = classifyPlaylistKind(p, String(p.class()));
      var parentId = null;
      try {
        parentId = p.parent().persistentID();
      } catch (e) {
        parentId = null;
      }
      var trackIds = [];
      var trackKinds = [];
      if (kind !== "folder") {
        try {
          trackIds = p.tracks.persistentID();
          // Kinds resolved HERE, per-playlist, because extended member
          // tracks don't exist in playlist "Library" — the kinds mode's
          // Library lookup misclassifies them as "missing". Same
          // batched call, same order.
          trackKinds = p.tracks.mediaKind().map(String);
        } catch (e) {
          // -1728 on empty playlists — empty membership is valid.
          trackIds = [];
          trackKinds = [];
        }
      }
      if (trackKinds.length !== trackIds.length) {
        out[pid] = null; // torn read — gate falls back to rebuild
        continue;
      }
      out[pid] = { name: p.name(), kind: kind, parentId: parentId, trackIds: trackIds, trackKinds: trackKinds };
    } catch (e) {
      out[pid] = null;
    }
  }
  return out;
}

// Per-item parent read for ALL playlists (~5.2s for 116 — batched forms
// throw when any playlist lacks a parent, so this can't ride the every-
// run sweep; the gate calls it on the cold-start cadence only). parentId
// is NOT in the fingerprint — a pure folder move changes nothing the
// fingerprint sees (found live 2026-07-29).
function resolveParents(music) {
  var out = {};
  var pls = music.playlists();
  // ids batched (1 AppleEvent), parents per item (the only shape that
  // works — batched/chained/whose forms all throw, probed 2026-07-29).
  var ids = music.playlists.persistentID();
  for (var i = 0; i < pls.length; i++) {
    try {
      // Chained specifier = ONE nested AppleEvent per item (maintainer's
      // insight, raced 2026-07-29: 2.1s vs 3.5s for the resolve-then-ask
      // two-event form).
      out[ids[i]] = pls[i].parent.persistentID();
    } catch (e) {
      out[ids[i]] = null;
    }
  }
  return out;
}


// ============================================================================
// Full pull: the complete library snapshot via AppleScript — the
// reconciler/rebuild reader. Writes JSON to the given path (too large
// for stdout). Shape mirrors what the Swift
// aggregation needs: full column sets for library tracks, per-playlist
// memberships (pids + kinds), per-playlist metadata (name/kind/parent),
// full column sets for EXTENDED tracks (batched per containing playlist —
// per-item fetches for ~6k extended tracks would take minutes), playlist
// fingerprints, and consistency guards.
// ============================================================================

// Parallel playlist-pass workers.
// Measured 2026-07-29: Music serves bulk AE reads from concurrent
// PROCESSES in parallel (2.3x wall at 4, ~3 effective lanes) — so the
// master keeps the library-column + parents work for itself and farms
// the playlist pass (member pids + kinds + extended harvest, the
// dominant fullpull cost) out to 3 worker osascripts. Master + 3
// workers = 4 AE-active processes.
var FULLPULL_WORKERS = 3;
/** Below this many non-folder playlists the worker spawns cost more
 * than they hide — run the pass serially in the master. */
var FULLPULL_PARALLEL_MIN_JOBS = 8;

function ownScriptPath() {
  var args = $.NSProcessInfo.processInfo.arguments;
  var n = args.count;
  for (var i = 0; i < n; i++) {
    var a = String(ObjC.unwrap(args.objectAtIndex(i)));
    if (a.indexOf("gate-reads.jxa.js") >= 0) return a;
  }
  return null;
}

// Clear inherited background throttling before the parallel pass. The
// rebuild context (a Raycast bridge child) spawns osascript throttled;
// serial pulls barely notice (they wait on one AE at a time), but four
// concurrent processes' reply-bridging CPU lands on efficiency cores
// and the whole pass degrades ~2.3x (full darwinbg: >25x, measured).
// Self-promotion via setpriority is permitted and a no-op when the
// process is already normal. Best-effort — failure just means the old
// throttled speed. Called by the master (pre-worker-launch, so workers
// inherit the promoted state) and by each worker (belt and braces).
function promoteFromBackground() {
  try {
    ObjC.bindFunction("setpriority", ["int", ["int", "unsigned int", "int"]]);
    $.setpriority(4 /* PRIO_DARWIN_PROCESS */, 0, 0 /* clear darwinbg */);
  } catch (e) {
    // bridge unavailable — stay at inherited priority
  }
  try {
    ObjC.bindFunction("pthread_set_qos_class_self_np", ["int", ["int", "int"]]);
    $.pthread_set_qos_class_self_np(0x19 /* QOS_CLASS_USER_INITIATED */, 0);
  } catch (e) {
    // ditto
  }
}

function classifyPlaylistKind(p, cls) {
  if (cls === "folderPlaylist") return "folder";
  // Followed Apple Music playlists — stored as regular rows. genius/
  // smart THROW on this class (measured), so classify by class alone.
  if (cls === "subscriptionPlaylist") return "regular";
  var g = false;
  var sm = false;
  try {
    g = p.genius();
  } catch (e) {
    g = false;
  }
  try {
    sm = p.smart();
  } catch (e) {
    sm = false;
  }
  return g ? "genius" : sm ? "smart" : "regular";
}

// Member pids + kinds + extended harvest for a list of non-folder
// playlists (jobs = [{id, name, cls}]). Shared verbatim between the
// parallel workers and the master's serial fallback so both paths
// produce identical rows. parentId is NOT set here — the master owns
// the parents map and applies it at assembly. A playlist that vanished
// mid-pull is skipped (same forgiveness as the old inline loop: the
// stale fingerprint surfaces on the next gate run).
function readPlaylistSlice(music, jobs, libraryPidSet, extendedRows) {
  var out = { guardOk: true, playlists: [], extended: extendedRows };
  var allPls = music.playlists();
  var allIds = music.playlists.persistentID();
  var indexByPid = {};
  for (var i = 0; i < allIds.length; i++) indexByPid[allIds[i]] = i;
  for (var ji = 0; ji < jobs.length; ji++) {
    var job = jobs[ji];
    var pi = indexByPid[job.id];
    if (pi === undefined) continue;
    var p = allPls[pi];
    var kind = classifyPlaylistKind(p, job.cls);
    var memberIds = [];
    var memberKinds = [];
    try {
      memberIds = p.tracks.persistentID();
      memberKinds = p.tracks.mediaKind().map(String);
    } catch (e) {
      // -1728 on empty playlists — empty membership is valid.
      memberIds = [];
      memberKinds = [];
    }
    if (memberKinds.length !== memberIds.length) {
      out.guardOk = false;
    }
    var songMembers = [];
    var hasUnknown = false;
    for (var mi = 0; mi < memberIds.length; mi++) {
      if (memberKinds[mi] !== "song") continue;
      songMembers.push(memberIds[mi]);
      if (!libraryPidSet[memberIds[mi]] && !(memberIds[mi] in extendedRows)) hasUnknown = true;
    }
    out.playlists.push({ id: job.id, name: job.name, kind: kind, trackIds: songMembers });

    // Extended members: batch-pull the full column set for THIS playlist
    // once, keep rows for pids we don't already have. Batched-per-playlist
    // beats per-item by orders of magnitude at extended scale.
    if (hasUnknown) {
      try {
        var pt = p.tracks;
        var e = {
          titles: pt.name(), artists: pt.artist(), albums: pt.album(),
          albumArtists: pt.albumArtist(), trackNumbers: pt.trackNumber(),
          discNumbers: pt.discNumber(), durations: pt.duration(),
          ratings: pt.rating(), ratingKinds: pt.ratingKind().map(String),
          favs: pt.favorited(), playCounts: pt.playedCount(),
          playDates: pt.playedDate().map(epochOrNull),
          modDates: pt.modificationDate().map(epochOrNull),
          releaseDates: pt.releaseDate().map(epochOrNull), years: pt.year(),
        };
        for (var ei = 0; ei < memberIds.length; ei++) {
          var epid = memberIds[ei];
          if (memberKinds[ei] !== "song") continue;
          if (libraryPidSet[epid] || epid in extendedRows) continue;
          extendedRows[epid] = {
            title: e.titles[ei], artist: e.artists[ei], album: e.albums[ei],
            albumArtist: e.albumArtists[ei] || "", trackNumber: e.trackNumbers[ei],
            discNumber: e.discNumbers[ei], duration: e.durations[ei],
            rating: e.ratingKinds[ei] === "computed" ? 0 : e.ratings[ei],
            isLoved: e.favs[ei] ? 1 : 0, playCount: e.playCounts[ei],
            playedDate: e.playDates[ei], modifiedDate: e.modDates[ei],
            releaseDate: e.releaseDates[ei], year: e.years[ei],
          };
        }
      } catch (e2) {
        // A playlist whose bulk pull fails: skip its extended rows (they
        // stay out of this snapshot; junk rules apply). Never fatal.
      }
    }
  }
  return out;
}

// Worker entry: read the shared job file, run one slice, write the
// result JSON. Failures exit nonzero / leave no out file — the master
// falls back to the serial pass.
function fullPullWorker(music, jobPath, idx, outPath) {
  promoteFromBackground();
  var ns = $.NSString.stringWithContentsOfFileEncodingError(jobPath, $.NSUTF8StringEncoding, null);
  if (ns.isNil()) throw new Error("worker job file unreadable: " + jobPath);
  // ObjC.unwrap, NOT String(): String() on the proxy yields its
  // description ("[id __NSCFString]"), not the contents.
  var job = JSON.parse(ObjC.unwrap(ns));
  var libSet = {};
  for (var i = 0; i < job.libraryPids.length; i++) libSet[job.libraryPids[i]] = true;
  var t0 = Date.now();
  var res = readPlaylistSlice(music, job.slices[idx], libSet, {});
  var payload = { v: 1, guardOk: res.guardOk, ms: Date.now() - t0, playlists: res.playlists, extended: res.extended };
  var ok = $(JSON.stringify(payload)).writeToFileAtomicallyEncodingError(outPath, true, $.NSUTF8StringEncoding, null);
  if (!ok) throw new Error("worker out write failed: " + outPath);
  return JSON.stringify({ ok: true, worker: idx, playlists: res.playlists.length, ms: Date.now() - t0 });
}

function launchFullPullWorkers(jobs, libraryPids, outPath) {
  var selfPath = ownScriptPath();
  if (!selfPath) return null;
  var slices = [];
  for (var k = 0; k < FULLPULL_WORKERS; k++) slices.push([]);
  // Interleaved assignment spreads the harvest-heavy playlists (which
  // cluster in inventory order) roughly evenly across workers.
  for (var i = 0; i < jobs.length; i++) slices[i % FULLPULL_WORKERS].push(jobs[i]);
  var jobPath = outPath + ".workers.job";
  if (!$(JSON.stringify({ libraryPids: libraryPids, slices: slices }))
      .writeToFileAtomicallyEncodingError(jobPath, true, $.NSUTF8StringEncoding, null)) {
    return null;
  }
  var tasks = [];
  var outPaths = [];
  for (var k = 0; k < FULLPULL_WORKERS; k++) {
    var workerOut = outPath + ".worker-" + k + ".json";
    var task = $.NSTask.alloc.init;
    task.executableURL = $.NSURL.fileURLWithPath("/usr/bin/osascript");
    task.arguments = $(["-l", "JavaScript", selfPath, "fullpull-worker", jobPath, String(k), workerOut]);
    // Null devices: inheriting the master's pipes would corrupt its
    // stdout summary; worker failures surface as missing out files.
    task.standardOutput = $.NSFileHandle.fileHandleWithNullDevice;
    task.standardError = $.NSFileHandle.fileHandleWithNullDevice;
    var launched = false;
    try {
      launched = task.launchAndReturnError(null);
    } catch (e) {
      launched = false;
    }
    if (!launched) {
      for (var j = 0; j < tasks.length; j++) {
        try {
          tasks[j].terminate;
        } catch (e2) {
          // already gone
        }
      }
      return null;
    }
    tasks.push(task);
    outPaths.push(workerOut);
  }
  return { tasks: tasks, jobPath: jobPath, outPaths: outPaths, startedAt: Date.now() };
}

// Wait for the workers (bounded well inside Swift's 240s master kill),
// merge their outputs, clean up the temp files. Returns null on ANY
// worker failure — the master then runs the serial fallback, so the
// parallel path can only ever cost extra, never lose data.
function collectFullPullWorkers(parallel) {
  var deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    var running = false;
    for (var k = 0; k < parallel.tasks.length; k++) {
      if (parallel.tasks[k].running) running = true;
    }
    if (!running) break;
    $.NSThread.sleepForTimeInterval(0.05);
  }
  var merged = { guardOk: true, byPid: {}, extended: {}, workerMs: [] };
  var okAll = true;
  for (var k = 0; k < parallel.tasks.length; k++) {
    var task = parallel.tasks[k];
    if (task.running) {
      try {
        task.terminate;
      } catch (e) {
        // already gone
      }
      okAll = false;
      continue;
    }
    if (Number(task.terminationStatus) !== 0) {
      okAll = false;
      continue;
    }
    var ns = $.NSString.stringWithContentsOfFileEncodingError(parallel.outPaths[k], $.NSUTF8StringEncoding, null);
    if (ns.isNil()) {
      okAll = false;
      continue;
    }
    var payload;
    try {
      payload = JSON.parse(ObjC.unwrap(ns));
    } catch (e) {
      okAll = false;
      continue;
    }
    if (!payload || payload.v !== 1) {
      okAll = false;
      continue;
    }
    merged.guardOk = merged.guardOk && !!payload.guardOk;
    merged.workerMs.push(payload.ms);
    for (var pi = 0; pi < payload.playlists.length; pi++) {
      merged.byPid[payload.playlists[pi].id] = payload.playlists[pi];
    }
    for (var pid in payload.extended) {
      if (!(pid in merged.extended)) merged.extended[pid] = payload.extended[pid];
    }
  }
  var fm = $.NSFileManager.defaultManager;
  fm.removeItemAtPathError(parallel.jobPath, null);
  for (var k2 = 0; k2 < parallel.outPaths.length; k2++) {
    fm.removeItemAtPathError(parallel.outPaths[k2], null);
  }
  return okAll ? merged : null;
}

function fullPull(music, outPath) {
  promoteFromBackground();
  var timings = {};
  function timed(name, fn) {
    var t0 = Date.now();
    var r = fn();
    timings[name] = Date.now() - t0;
    return r;
  }

  var lib = music.libraryPlaylists[0];
  var tracks = lib.tracks;
  var countBefore = tracks.length;

  // Library track columns — everything the db stores. Batched per
  // column, the fastest measured shape (a collection-level properties()
  // pull is ~2x slower at library scale — payload dominates). pids come
  // FIRST so the
  // playlist workers (which need the known-pid set) can launch and run
  // concurrently with the remaining ~19 column pulls + parents below.
  var t = {};
  t.pids = timed("pids", function () { return tracks.persistentID(); });

  // Playlist inventory: fingerprints (shared code — byte-identical blob
  // provenance with the gate's sweep) + one batched ids/classes pull for
  // slicing, folder detection, and subscription ids (no per-item class
  // AppleEvents, which the old inline loop paid).
  var fingerprints = readPlaylistFingerprints(music, timings);
  var invIds = music.playlists.persistentID();
  var invClasses = music.playlists.class().map(String);
  var subscriptionIds = [];
  for (var si = 0; si < invIds.length; si++) {
    if (invClasses[si] === "subscriptionPlaylist") subscriptionIds.push(invIds[si]);
  }
  // Distinguished playlists (walk: distinguishedKind != none) have no
  // AppleScript discriminator — excluded BY NAME (English-first, per
  // project policy). They stay in the fingerprint blob (blob-only, the
  // gate's design) but never become db rows, and their members don't
  // feed extended ingestion — preserving the walk's exact behavior,
  // including the favorites-only-track drop (open product question).
  var DISTINGUISHED_NAMES = { "Favorite Songs": true, "Music Videos": true };
  var folderSet = {};
  var jobs = [];
  for (var ii = 0; ii < invIds.length; ii++) {
    var invPid = invIds[ii];
    if (!(invPid in fingerprints)) continue; // master/internal/excluded
    if (DISTINGUISHED_NAMES[fingerprints[invPid][0]]) continue;
    if (invClasses[ii] === "folderPlaylist") {
      folderSet[invPid] = true;
    } else {
      jobs.push({ id: invPid, name: fingerprints[invPid][0], cls: invClasses[ii] });
    }
  }

  var parallel = jobs.length >= FULLPULL_PARALLEL_MIN_JOBS
    ? launchFullPullWorkers(jobs, t.pids, outPath)
    : null;
  var workerInfo = { workers: parallel ? FULLPULL_WORKERS : 0, fallback: false, workerMs: [] };

  t.titles = timed("titles", function () { return tracks.name(); });
  t.artists = timed("artists", function () { return tracks.artist(); });
  t.albums = timed("albums", function () { return tracks.album(); });
  t.albumArtists = timed("albumArtists", function () { return tracks.albumArtist(); });
  t.trackNumbers = timed("trackNumbers", function () { return tracks.trackNumber(); });
  t.discNumbers = timed("discNumbers", function () { return tracks.discNumber(); });
  t.durations = timed("durations", function () { return tracks.duration(); });
  t.ratings = timed("ratings", function () { return tracks.rating(); });
  t.ratingKinds = timed("ratingKinds", function () { return tracks.ratingKind().map(String); });
  t.favs = timed("favorited", function () { return tracks.favorited(); });
  t.albumFavs = timed("albumFavorited", function () { return tracks.albumFavorited(); });
  t.playCounts = timed("playedCounts", function () { return tracks.playedCount(); });
  t.playDates = timed("playedDates", function () { return tracks.playedDate().map(epochOrNull); });
  t.dateAddeds = timed("dateAddeds", function () { return tracks.dateAdded().map(epochOrNull); });
  t.modDates = timed("modDates", function () { return tracks.modificationDate().map(epochOrNull); });
  t.releaseDates = timed("releaseDates", function () { return tracks.releaseDate().map(epochOrNull); });
  t.years = timed("years", function () { return tracks.year(); });
  t.reportedCounts = timed("reportedCounts", function () { return tracks.trackCount(); });
  t.mediaKinds = timed("mediaKinds", function () { return tracks.mediaKind().map(String); });

  var n = t.pids.length;
  var countAfter = tracks.length;
  var guardOk = countBefore === n && countAfter === n;
  for (var key in t) {
    if (t[key].length !== n) guardOk = false;
  }

  var libraryPidSet = {};
  for (var i = 0; i < n; i++) libraryPidSet[t.pids[i]] = true;

  var parents = timed("parents", function () { return resolveParents(music); });

  // Collect the parallel workers (or run the serial fallback), then
  // assemble the playlists array in inventory order — the same order
  // the old inline loop produced.
  var tPl = Date.now();
  var extendedRows = {};
  var slicePlaylists = null;
  if (parallel) {
    var mergedW = collectFullPullWorkers(parallel);
    if (mergedW) {
      guardOk = guardOk && mergedW.guardOk;
      slicePlaylists = mergedW.byPid;
      extendedRows = mergedW.extended;
      workerInfo.workerMs = mergedW.workerMs;
    } else {
      workerInfo.fallback = true;
    }
  }
  if (!slicePlaylists) {
    var serialRes = readPlaylistSlice(music, jobs, libraryPidSet, extendedRows);
    guardOk = guardOk && serialRes.guardOk;
    slicePlaylists = {};
    for (var spi = 0; spi < serialRes.playlists.length; spi++) {
      slicePlaylists[serialRes.playlists[spi].id] = serialRes.playlists[spi];
    }
  }
  // Belt-and-suspenders: a harvested row for a pid the library already
  // carries would shadow the real row downstream — drop any.
  for (var xpid in extendedRows) {
    if (libraryPidSet[xpid]) delete extendedRows[xpid];
  }

  var playlists = [];
  for (var ai = 0; ai < invIds.length; ai++) {
    var aPid = invIds[ai];
    if (!(aPid in fingerprints)) continue; // master/internal/excluded
    if (DISTINGUISHED_NAMES[fingerprints[aPid][0]]) continue;
    if (folderSet[aPid]) {
      playlists.push({ id: aPid, name: fingerprints[aPid][0], kind: "folder", parentId: parents[aPid] || null, trackIds: [] });
    } else if (slicePlaylists[aPid]) {
      var sl = slicePlaylists[aPid];
      playlists.push({ id: aPid, name: sl.name, kind: sl.kind, parentId: parents[aPid] || null, trackIds: sl.trackIds });
    }
    // else: vanished mid-pull — skipped, same forgiveness as before.
  }
  // playlistPass = the tail this section actually waited (workers ran
  // concurrently with the column pulls above); playlistPassTotal = wall
  // from worker launch, comparable to the old serial playlistPass.
  timings.playlistPass = Date.now() - tPl;
  timings.playlistPassTotal = parallel ? Date.now() - parallel.startedAt : timings.playlistPass;

  var result = {
    v: 1,
    guardOk: guardOk,
    timings: timings,
    parallel: workerInfo,
    tracks: t,
    playlists: playlists,
    extended: extendedRows,
    fingerprints: { v: 1, playlists: fingerprints },
    // Pre-serialized blob for Swift to store VERBATIM. Swift's
    // Dictionary+JSONEncoder randomizes key order, and the gate's order
    // tripwire reads blob KEY ORDER as the collection-order baseline —
    // a re-encoded blob planted one guaranteed-spurious
    // playlistOrder=moved delta (+ pointless parents sweep) on the
    // first gate after EVERY rebuild (found 2026-08-02 via the
    // alphabetical-live vs random-blob comparison).
    fingerprintsJson: JSON.stringify({ v: 1, playlists: fingerprints }),
    subscriptionIds: subscriptionIds,
  };
  $(JSON.stringify(result)).writeToFileAtomicallyEncodingError(outPath, true, $.NSUTF8StringEncoding, null);
  return JSON.stringify({
    ok: true,
    tracks: n,
    playlists: playlists.length,
    extended: Object.keys(extendedRows).length,
    workers: workerInfo,
    timings: timings,
  });
}

// Shared mode dispatch — same payloads whether invoked one-shot (argv)
// or over the serve-mode command loop. `fullpull` and `serve` itself are
// handled in run() (they need ObjC/Foundation and control the process).
function dispatch(music, mode, args) {
  var timings = {};
  if (mode === "trackinfo") {
    return JSON.stringify({ v: 1, tracks: resolveTrackInfo(music, args) });
  }
  if (mode === "members") {
    return JSON.stringify({ v: 1, members: resolveMembers(music, args) });
  }
  if (mode === "parents") {
    return JSON.stringify({ v: 1, parents: resolveParents(music) });
  }
  if (mode === "kinds") {
    return JSON.stringify({ v: 1, kinds: resolveKinds(music, args) });
  }
  if (mode === "resolve") {
    var resolved = resolveUnknowns(music, args);
    return JSON.stringify({ v: 1, kinds: resolved.kinds, tracks: resolved.tracks });
  }
  if (mode === "ratings") {
    return JSON.stringify({ v: 1, ratings: resolveRatings(music, args) });
  }
  var tracks = readTracks(music, timings);
  var sweep = readPlaylistSweep(music, timings);
  return JSON.stringify({
    v: 1,
    timings: timings,
    tracks: tracks,
    playlists: sweep.fingerprints,
    subscriptionIds: sweep.subscriptionIds,
    internalFingerprints: sweep.internalFingerprints,
  });
}

// Serve mode: newline-delimited JSON command loop over stdin/stdout, so
// one gate run pays ONE osascript spawn + AE session for all its stages
// instead of up to four. Commands look like
// {"mode":"kinds","pids":[...]}; each answer is one JSON line (the same
// payload the one-shot mode prints). Exits on EOF (parent closed) or
// {"mode":"exit"}. Errors inside a stage answer {"error": ...} — the
// gate treats that like a one-shot failure. NOTE: the gate deliberately
// keeps the `ratings` re-verify OUT of this session (fresh process =
// independent AE session = a genuine second opinion for the
// defer-on-disagreement logic; same-session reads share one snapshot).
function serveLoop(music) {
  var stdin = $.NSFileHandle.fileHandleWithStandardInput;
  var stdout = $.NSFileHandle.fileHandleWithStandardOutput;
  function writeLine(s) {
    stdout.writeData($(s + "\n").dataUsingEncoding($.NSUTF8StringEncoding));
  }
  var buf = "";
  while (true) {
    var nl = buf.indexOf("\n");
    while (nl < 0) {
      var data = stdin.availableData;
      if (!data || data.length == 0) return; // EOF
      buf += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
      nl = buf.indexOf("\n");
    }
    var line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    var cmd;
    try {
      cmd = JSON.parse(line);
    } catch (e) {
      writeLine(JSON.stringify({ error: "bad-command" }));
      continue;
    }
    if (cmd.mode === "exit") return;
    try {
      writeLine(dispatch(music, cmd.mode, cmd.pids || []));
    } catch (e) {
      writeLine(JSON.stringify({ error: String(e) }));
    }
  }
}

function run(argv) {
  var mode = argv[0] || "full";
  var music = Application("Music");

  if (mode === "fullpull") {
    ObjC.import("Foundation");
    return fullPull(music, argv[1]);
  }
  if (mode === "fullpull-worker") {
    ObjC.import("Foundation");
    return fullPullWorker(music, argv[1], parseInt(argv[2], 10), argv[3]);
  }
  if (mode === "serve") {
    ObjC.import("Foundation");
    serveLoop(music);
    return; // no final stdout — every answer already went out via writeLine
  }
  return dispatch(music, mode, argv.slice(1));
}
