import Foundation
import RaycastSwiftMacros
import SQLite3

// Production library-change listener. One long-lived Swift subprocess
// owns a subscription to `com.apple.AMPLibraryAgent.libraryChanged` on
// NSDistributedNotificationCenter (with .deliverImmediately so we
// bypass the per-process suspended-delivery queue, which a Raycast
// bridge subprocess never drains).
//
// On each bitmask=1 notification (drops logged) the listener bumps a
// monotonic counter, rewrites the beacon at
// `<libraryDb>.listener-beacon`, and hands off to its internal supervisor,
// which runs the change gate (library-gate.mjs) and then — only on a
// non-clean verdict — spawns an applyLibraryDeltas or fetchLibrary child.
// Reactive ~100ms end-to-end from user-driven Music.app change to gate
// start. The Background Library Sync background tick reads the beacon
// for health-check only — it never drives rebuilds itself.
//
// Lifecycle controls — the listener exits cleanly if ANY of:
//   1. A newer subprocess has taken over (session beacon overwritten)
//   2. Music.app is no longer running (nothing to observe)
//   3. Max lifetime exceeded (default 8h — JS respawns from next tick)
//
// Spawned fire-and-forget by JS — we don't await the returned promise.
// The subprocess survives JS context teardown by the same mechanism
// the post-flush wait already relied on.

/// Behavioral version of the listener daemon. Bumped whenever ANY
/// observable property of the daemon changes — beacon JSON shape,
/// bitmask filter, heartbeat cadence, eviction protocol, anything a
/// TS-side caller might rely on. Paired with EXPECTED_LISTENER_VERSION
/// in src/sync/listener.ts — a mismatch causes TS to SIGTERM
/// the running daemon and spawn a fresh one from the current binary.
let LISTENER_VERSION = 18

/// Read metadata.lastUpdated (stamped ONLY by full syncs) from the live
/// db, read-only. nil on any failure — callers treat that as "no full
/// sync observed", which for the suspicion cancel check safely means
/// "don't cancel" (worst case one redundant ~20s rebuild).
private func readMetadataLastUpdated(dbPath: String) -> Date? {
    var db: OpaquePointer?
    guard sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let handle = db else {
        if db != nil { sqlite3_close(db) }
        return nil
    }
    defer { sqlite3_close(handle) }
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(handle, "SELECT value FROM metadata WHERE key='lastUpdated'", -1, &stmt, nil) == SQLITE_OK,
          let s = stmt else { return nil }
    defer { sqlite3_finalize(s) }
    guard sqlite3_step(s) == SQLITE_ROW, let cstr = sqlite3_column_text(s, 0) else { return nil }
    let raw = String(cString: cstr)
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = iso.date(from: raw) { return d }
    iso.formatOptions = [.withInternetDateTime]
    return iso.date(from: raw)
}

/// Install a line-buffered forwarder on a child's stderr pipe:
/// accumulates partial chunks and writes one sync.log line per '\n'
/// under `tag`. The caller must clear `readabilityHandler` once the
/// child has exited. `dropProfileNoise` filters coverage-instrumented
/// dev-build noise: an instrumented binary tries to write
/// `default.profraw` to its read-only spawn dir on exit and logs an
/// LLVM profile error — harmless and dev-build-only, so drop it.
private func forwardStderrLines(from pipe: Pipe, outputPath: String, tag: String, dropProfileNoise: Bool = false) {
    var buf = Data()
    pipe.fileHandleForReading.readabilityHandler = { handle in
        let chunk = handle.availableData
        guard !chunk.isEmpty else { return }
        buf.append(chunk)
        while let nl = buf.firstIndex(of: 0x0A) {
            let lineData = buf.prefix(upTo: nl)
            buf.removeSubrange(buf.startIndex...nl)
            guard let line = String(data: lineData, encoding: .utf8), !line.isEmpty else { continue }
            if dropProfileNoise, line.contains("LLVM Profile Error") || line.contains("default.profraw") {
                continue
            }
            logSyncFromSwift(outputPath: outputPath, "\(tag) \(line)")
        }
    }
}

private final class LibraryListenerObserver: NSObject {
    let libraryDbPath: String
    let beaconPath: String
    let sessionId: String
    let startedAt: Date
    let pid: Int32
    let stateLock = NSLock()
    var notificationCount: Int = 0
    var lastNotificationAt: Date?
    var lastBitmask: Int = 0

    // Supervisor state — coordinates the per-notification fetchLibrary
    // child process spawns. pendingRebuild coalesces bursts so a flurry
    // of notifications during one rebuild collapses to at most one
    // follow-up rebuild.
    let supervisorLock = NSLock()
    var isRebuilding: Bool = false
    var pendingRebuild: Bool = false
    let supervisorQueue = DispatchQueue(label: "LibraryListener.supervisor")

    // ---- Suspicion trigger -------------------------------------------
    // Detects gate-INVISIBLE changes (reorders, extended engagement,
    // cloud-metadata edits) via their measured signature: one action in
    // Music announces TWICE, ~5-11s apart, and both gates come back
    // clean. Two back-to-back (counter-adjacent) unattributed clean
    // bm=1 gates <20s apart arm a suspicion; after 2min of quiet (or
    // 5min from arming at the latest) ONE full rebuild fires
    // (reason=suspect-reconcile) — it heals every invisible class and
    // its pre-swap drift line records exactly what escaped. Vetoes at
    // arming: gate said clean-internal (Raycast queue/staging churn),
    // extension write-through within 90s (<db>.last-local-write marker
    // — echo pairs trail up to ~45s), or a dirty verdict within 30s
    // (post-dirty echo). All state supervisorLock-guarded.
    //
    // The quiet clock is anchored at arming and reset by every
    // completed notification-traffic cycle EXCEPT play-driven deltas
    // (plays present; ratings/favorites/adds/removals/extended/
    // album-favorites/playlist-removals all empty; playlist upserts and
    // blob allowed — a play in a play-keyed smart playlist ripples its
    // fingerprints in the same gate). Background listening is the one
    // traffic class that shouldn't postpone the heal toward the cap:
    // the exemption can only move the fire EARLIER, never later, and
    // the play cycles themselves still apply in full either way.
    var suspPrevClean: (count: Int, at: Date)?
    var suspArmedAt: Date?
    var suspLastDirtyAt: Date = .distantPast
    /// Quiet-clock anchor. Meaningful only while armed; set at arming,
    /// advanced by non-exempt cycle completions.
    var suspQuietAnchorAt: Date = .distantPast

    private static let SUSP_PAIR_MAX_GAP_SEC: TimeInterval = 20
    private static let SUSP_QUIET_SEC: TimeInterval = 120
    private static let SUSP_CAP_SEC: TimeInterval = 300
    private static let SUSP_LOCAL_WRITE_VETO_SEC: TimeInterval = 90
    private static let SUSP_DIRTY_VETO_SEC: TimeInterval = 30

    /// Feed one notification-reason gate outcome into the suspicion
    /// state machine. `notifCount` is the observer's notification
    /// counter snapshotted when the cycle started — counter adjacency
    /// (N, N+1) is the "back to back" requirement.
    private func updateSuspicion(outcome: GateOutcome, notifCount: Int) {
        let now = Date()
        supervisorLock.lock()
        defer { supervisorLock.unlock() }
        switch outcome {
        case .clean:
            let localWriteAge = now.timeIntervalSince(lastLocalWriteMtime())
            let dirtyAge = now.timeIntervalSince(suspLastDirtyAt)
            if let prev = suspPrevClean,
               notifCount == prev.count + 1,
               now.timeIntervalSince(prev.at) < Self.SUSP_PAIR_MAX_GAP_SEC,
               localWriteAge > Self.SUSP_LOCAL_WRITE_VETO_SEC,
               dirtyAge > Self.SUSP_DIRTY_VETO_SEC,
               suspArmedAt == nil {
                suspArmedAt = now
                suspQuietAnchorAt = now
                logSyncFromSwift(outputPath: libraryDbPath,
                                 "[suspect] armed — clean pair counts=\(prev.count),\(notifCount) gap=\(Int(now.timeIntervalSince(prev.at)))s")
                appendSyncEvent(outputPath: libraryDbPath,
                                ["type": "suspect", "event": "armed", "counts": [prev.count, notifCount]])
            }
            suspPrevClean = (count: notifCount, at: now)
        case .cleanInternal:
            // Attributed to extension queue/staging churn — breaks any
            // pair, never arms.
            suspPrevClean = nil
        case .dirty, .delta, .unavailable:
            suspLastDirtyAt = now
            suspPrevClean = nil
        }
    }

    private func lastLocalWriteMtime() -> Date {
        let attrs = try? FileManager.default.attributesOfItem(atPath: libraryDbPath + ".last-local-write")
        return (attrs?[.modificationDate] as? Date) ?? .distantPast
    }

    /// Classify a pending delta file as play-driven: plays present, and
    /// nothing a play can't explain. Playlist upserts and the blob are
    /// permitted because a play in a play-keyed smart playlist moves
    /// those fingerprints in the same gate; everything else (ratings,
    /// favorites, adds, removals, extended ingestions, album favorites,
    /// playlist deletions) means deliberate user activity. Any read or
    /// parse failure returns false — misclassifying toward "resets the
    /// clock" just preserves today's timing.
    private func deltaIsPlayDriven(deltaPath: String) -> Bool {
        guard let data = FileManager.default.contents(atPath: deltaPath),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return false
        }
        func count(_ key: String) -> Int { (obj[key] as? [Any])?.count ?? 0 }
        guard count("plays") > 0 else { return false }
        return count("ratings") == 0 && count("favorites") == 0
            && count("adds") == 0 && count("removals") == 0
            && count("extendedAdds") == 0 && count("playlistRemovals") == 0
            && count("albumFavAdds") == 0 && count("albumFavRemovals") == 0
    }

    /// Advance (or deliberately hold) the armed suspicion's quiet-clock
    /// anchor for one completed notification-traffic cycle. No-op when
    /// nothing is armed.
    private func noteCycleForQuietClock(playDriven: Bool) {
        supervisorLock.lock()
        guard suspArmedAt != nil else {
            supervisorLock.unlock()
            return
        }
        if playDriven {
            supervisorLock.unlock()
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[suspect] play-driven delta — quiet clock unchanged")
            appendSyncEvent(outputPath: libraryDbPath, ["type": "suspect", "event": "play-exempt"])
        } else {
            suspQuietAnchorAt = Date()
            supervisorLock.unlock()
        }
    }

    /// Called from the main 1s poll loop. Fires the suspicion rebuild
    /// when quiet (2min since the last non-exempt cycle — play-driven
    /// deltas hold the anchor) or at the 5min cap, deferring only while
    /// a cycle is in flight. A completed FULL sync from any source
    /// (mass-cap, manual, reconciler) cancels — detected via
    /// metadata.lastUpdated, which only full syncs stamp.
    func suspicionPoll() {
        supervisorLock.lock()
        guard let armedAt = suspArmedAt else {
            supervisorLock.unlock()
            return
        }
        let busy = isRebuilding
        let anchor = suspQuietAnchorAt
        supervisorLock.unlock()

        if let stamped = readMetadataLastUpdated(dbPath: libraryDbPath), stamped > armedAt {
            supervisorLock.lock()
            suspArmedAt = nil
            supervisorLock.unlock()
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[suspect] cancelled — full sync completed while armed")
            appendSyncEvent(outputPath: libraryDbPath, ["type": "suspect", "event": "cancelled"])
            return
        }

        let now = Date()
        let quiet = now.timeIntervalSince(anchor) >= Self.SUSP_QUIET_SEC
        let capped = now.timeIntervalSince(armedAt) >= Self.SUSP_CAP_SEC
        guard quiet || capped else { return }
        guard !busy else { return } // in-flight cycle — retry next poll

        supervisorLock.lock()
        suspArmedAt = nil
        supervisorLock.unlock()
        logSyncFromSwift(outputPath: libraryDbPath,
                         "[suspect] firing reconcile — \(quiet ? "quiet" : "cap") after \(Int(now.timeIntervalSince(armedAt)))s armed")
        appendSyncEvent(outputPath: libraryDbPath,
                        ["type": "suspect", "event": "fired", "trigger": quiet ? "quiet" : "cap"])
        triggerRebuildIfIdle(reason: "suspect-reconcile")
    }

    init(libraryDbPath: String, sessionId: String) {
        self.libraryDbPath = libraryDbPath
        self.beaconPath = LibraryListenerBeacon.beaconPath(libraryDbPath: libraryDbPath)
        self.sessionId = sessionId
        self.startedAt = Date()
        self.pid = ProcessInfo.processInfo.processIdentifier
    }

    @objc func handleNotification(_ notification: Notification) {
        stateLock.lock()

        // Extract media-domains bitmask; treat missing/unreadable as 0.
        var bitmask = 0
        if let ui = notification.userInfo,
           let raw = ui["media-domains"] as? NSNumber {
            bitmask = raw.intValue
        }

        // Only bitmask=1 (Music-only) notifications trigger a gate run.
        // CAUTION before touching this filter: the bitmask emission
        // vocabulary is NOT stable — during one unstable Music/AMP era
        // (2026-07) real deletions announced promptly on bitmask=15
        // while their bitmask=1 lagged minutes, so any value filter
        // bets on a moving target. Under current behavior every real
        // change announces on bitmask=1 within seconds and non-1 masks
        // gate clean, so the filter saves gate runs — and drops are
        // LOGGED to sync-events, so a recurrence of the deferred-bm=1
        // state shows up in the dataset (drop → silence → late bm=1)
        // instead of silently eating changes. Backstops if it recurs:
        // cold-start catch-up, dirt persisting onto any later gate,
        // weekly reconciler.
        guard bitmask == 1 else {
            stateLock.unlock()
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[listener] notification dropped (bitmask=\(bitmask))")
            appendSyncEvent(outputPath: libraryDbPath,
                            ["type": "notification-dropped", "bitmask": bitmask])
            return
        }
        notificationCount += 1
        lastNotificationAt = Date()
        lastBitmask = bitmask
        // Rewrite beacon immediately so the next sync tick sees the
        // updated counter — don't wait for the next heartbeat (10s
        // away could be 10s of detection latency).
        writeBeacon()
        let countSnapshot = notificationCount
        stateLock.unlock()

        // Hand off to the supervisor outside stateLock. The supervisor
        // has its own lock for isRebuilding/pendingRebuild and dispatches
        // the actual rebuild work asynchronously, so this call returns
        // quickly even mid-rebuild.
        logSyncFromSwift(outputPath: libraryDbPath,
                         "[listener] notification accepted (count=\(countSnapshot), bitmask=\(bitmask))")
        appendSyncEvent(outputPath: libraryDbPath,
                        ["type": "notification", "bitmask": bitmask, "count": countSnapshot])
        triggerRebuildIfIdle(reason: "notification")
    }

    /// Rewrite the beacon with current state. Safe to call from any
    /// thread that holds stateLock (or from the same thread used by
    /// heartbeat). Caller is responsible for locking if needed.
    func writeBeacon() {
        let beacon = LibraryListenerBeacon(
            listenerVersion: LISTENER_VERSION,
            pid: pid,
            sessionId: sessionId,
            startedAtMs: startedAt.timeIntervalSince1970 * 1000,
            lastBeatAtMs: Date().timeIntervalSince1970 * 1000,
            notificationCount: notificationCount,
            lastNotificationAtMs: (lastNotificationAt ?? startedAt).timeIntervalSince1970 * 1000,
            lastBitmask: lastBitmask
        )
        _ = beacon.writeAtomic(to: beaconPath)
    }

    func heartbeat() {
        stateLock.lock()
        defer { stateLock.unlock() }
        writeBeacon()
        // Re-read prefs each heartbeat so a debugMode toggle propagates
        // to this listener within ~10s without requiring a respawn.
        let prefs = ListenerPrefs.read(from: ListenerPrefs.filePath(libraryDbPath: libraryDbPath))
        setSwiftLoggingEnabled(prefs.debugModeOrFalse)
    }

    // MARK: - Supervisor

    /// Entry point for "we should consider rebuilding now." Coalesces if
    /// a rebuild is already in flight; otherwise hands off to the
    /// supervisor queue to spawn a child process running fetchLibrary.
    func triggerRebuildIfIdle(reason: String) {
        supervisorLock.lock()
        if isRebuilding {
            pendingRebuild = true
            supervisorLock.unlock()
            logSyncFromSwift(
                outputPath: libraryDbPath,
                "[supervisor] coalesce — in flight; pending=true (reason=\(reason))"
            )
            return
        }
        isRebuilding = true
        supervisorLock.unlock()
        supervisorQueue.async { [weak self] in
            self?.runRebuildCycle(reason: reason)
        }
    }

    /// Runs in supervisorQueue. Drives one rebuild and drains the
    /// pending flag (so any coalesced notification triggers a follow-up
    /// rebuild) before going idle.
    private func runRebuildCycle(reason: String) {
        var currentReason = reason
        while true {
            let started = Date()
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[supervisor] starting rebuild (reason=\(currentReason))")
            let success = runOneChildRebuild(reason: currentReason)
            let elapsed = Int(Date().timeIntervalSince(started) * 1000)
            logSyncFromSwift(
                outputPath: libraryDbPath,
                "[supervisor] child finished success=\(success) elapsedMs=\(elapsed)"
            )
            appendSyncEvent(outputPath: libraryDbPath,
                            ["type": "cycle", "reason": currentReason, "success": success, "elapsedMs": elapsed])

            supervisorLock.lock()
            if pendingRebuild {
                pendingRebuild = false
                supervisorLock.unlock()
                currentReason = "pending-drain"
                continue
            }
            isRebuilding = false
            supervisorLock.unlock()
            return
        }
    }

    /// Gate verdicts (assets/library-gate.mjs exit codes). Only `.clean`
    /// skips work; `.delta` routes to the targeted applyLibraryDeltas
    /// child; everything else means a full rebuild.
    enum GateOutcome {
        case clean         // exit 0 — skip
        case dirty         // exit 10 — full rebuild
        case delta         // exit 11 — self-hydrating delta written to file
        case cleanInternal // exit 12 — clean, attributed to Raycast-internal playlist churn
        case unavailable   // any failure — fail open into full rebuild
    }

    /// Run the library-change gate (assets/library-gate.mjs). Any
    /// failure mode (gate missing, node missing, timeout,
    /// crash, unknown exit) reads as `.unavailable` → normal rebuild, so
    /// gate breakage can never cause a stale db. Read-only: the gate
    /// takes no locks and diffs live Music.app state against library.db
    /// (the db is the baseline — no watermark state).
    private func runGate(prefs: ListenerPrefs, reason: String) -> GateOutcome {
        guard let nodePath = prefs.nodePath, let assetsDir = prefs.assetsDir,
              !nodePath.isEmpty, !assetsDir.isEmpty else {
            return .unavailable
        }
        let gatePath = (assetsDir as NSString).appendingPathComponent("library-gate.mjs")
        guard FileManager.default.isExecutableFile(atPath: nodePath),
              FileManager.default.fileExists(atPath: gatePath) else {
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[gate] node or gate script missing — skipping gate (node=\(nodePath))")
            return .unavailable
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodePath)
        proc.arguments = [gatePath, libraryDbPath, assetsDir,
                          prefs.debugModeOrFalse ? "1" : "0", reason]
        // node:sqlite is experimental in current Node — suppress the
        // warning line so it doesn't land in sync.log on every gate run.
        var env = ProcessInfo.processInfo.environment
        env["NODE_NO_WARNINGS"] = "1"
        proc.environment = env

        let stderrPipe = Pipe()
        proc.standardError = stderrPipe
        // Null device, not an undrained Pipe: the gate writes nothing to
        // stdout by contract, but a filled pipe buffer would wedge it.
        proc.standardOutput = FileHandle.nullDevice

        // The gate's verdict line is the diagnostic currency of every
        // cycle — it must reach sync.log whenever logging is on.
        forwardStderrLines(from: stderrPipe, outputPath: libraryDbPath, tag: "[gate]")
        defer { stderrPipe.fileHandleForReading.readabilityHandler = nil }

        do {
            try proc.run()
        } catch {
            logSyncFromSwift(outputPath: libraryDbPath, "[gate] spawn failed: \(error)")
            return .unavailable
        }

        // Bounded wait. The gate is ~1.3-6s in practice (one JXA sweep +
        // db diff); 90s means something is genuinely wedged — kill it and
        // rebuild normally.
        let deadline = Date().addingTimeInterval(90.0)
        while proc.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.1)
        }
        if proc.isRunning {
            logSyncFromSwift(outputPath: libraryDbPath, "[gate] exceeded 90s — SIGTERM; rebuilding")
            proc.terminate()
            Thread.sleep(forTimeInterval: 1.0)
            if proc.isRunning { kill(proc.processIdentifier, SIGKILL) }
            proc.waitUntilExit()
            return .unavailable
        }
        proc.waitUntilExit()
        switch proc.terminationStatus {
        case 0: return .clean
        case 10: return .dirty
        case 11: return .delta
        case 12: return .cleanInternal
        default: return .unavailable
        }
    }

    /// Spawn a child process running fetchLibrary via the Raycast bridge
    /// argv protocol. Acquires the rebuild lock atomically (skips if held
    /// by another rebuilder), holds a listener-side heartbeat on the lock
    /// so a listener crash mid-spawn doesn't falsely look stale, captures
    /// child stderr → sync.log, and releases the lock on exit regardless
    /// of success. Returns true iff the child exited 0.
    private func runOneChildRebuild(reason: String) -> Bool {
        // Read prefs from disk every rebuild. Slightly redundant with the
        // heartbeat (which also refreshes the logging gate every 10s) but
        // covers the cold-start window — the first rebuild may fire before
        // the first heartbeat tick, especially for the 2s-grace cold-start
        // catch-up. Cheap (single ~80-byte file) and idempotent.
        let prefs = ListenerPrefs.read(from: ListenerPrefs.filePath(libraryDbPath: libraryDbPath))
        setSwiftLoggingEnabled(prefs.debugModeOrFalse)

        // Counter snapshot for the suspicion pair check ("back to back"
        // = adjacent accepted-notification counts).
        stateLock.lock()
        let notifCountSnapshot = notificationCount
        stateLock.unlock()

        // Suspicion fire: the gate ALREADY said clean twice — running it
        // a third time would just say clean again and skip. Go straight
        // to the full rebuild; its drift line is the whole point.
        let outcome: GateOutcome
        if reason == "suspect-reconcile" {
            outcome = .dirty
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[supervisor] suspect-reconcile — gate bypassed by design")
        } else {
            outcome = runGate(prefs: prefs, reason: reason)
        }
        // Play-driven classification must peek the delta file BEFORE the
        // apply child consumes (deletes) it. Only peeked while a
        // suspicion is armed — zero cost on the steady state. Coalesced
        // notifications surface as pending-drain cycles, so those count
        // as notification traffic here too.
        let isNotificationTraffic = reason == "notification" || reason == "pending-drain"
        var playDrivenDelta = false
        if case .delta = outcome, isNotificationTraffic {
            supervisorLock.lock()
            let armed = suspArmedAt != nil
            supervisorLock.unlock()
            if armed {
                playDrivenDelta = deltaIsPlayDriven(deltaPath: libraryDbPath + ".gate-delta.json")
            }
        }

        if reason == "notification" {
            updateSuspicion(outcome: outcome, notifCount: notifCountSnapshot)
        }
        if isNotificationTraffic {
            noteCycleForQuietClock(playDriven: playDrivenDelta)
        }

        // Gate: skip the rebuild entirely when nothing relevant changed.
        // Runs before the lock (read-only). A clean verdict counts as a
        // successful cycle. clean-internal is the same skip — the only
        // difference is suspicion attribution, handled above.
        if case .clean = outcome {
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[supervisor] gate verdict=clean — rebuild skipped (reason=\(reason))")
            return true
        }
        if case .cleanInternal = outcome {
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[supervisor] gate verdict=clean-internal — rebuild skipped (reason=\(reason))")
            return true
        }

        guard acquireRebuildLockAtomically(outputPath: libraryDbPath) else {
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[supervisor] lock held by another rebuilder; skip")
            return false
        }

        // Single owner of release — fires on every exit path
        // (success, child crash, spawn failure, timeout). Driven by
        // defer so it always runs regardless of where the function exits.
        // The listener-side heartbeat (in the child wait loop) is inlined
        // rather than an async Task, so there's no shutdown race where a
        // stopped-but-still-in-flight Task could recreate the lock file
        // after we deleted it.
        defer {
            releaseRebuildLockFile(outputPath: libraryDbPath)
        }

        // Delta path: the gate diffed live Music against the db and wrote
        // the exact changes to the delta file; the targeted child applies
        // them. A successful apply ENDS the cycle — there is deliberately
        // NO post-delta re-verify. Correctness rides the design: the db
        // IS the baseline, so a bad write surfaces as dirt on ANY later
        // gate — the echo notification usually supplies one within
        // seconds, cold-start catch-up re-checks on every spawn, and the
        // weekly reconciler stays the outer drift bound. (Two successive
        // verify mechanisms were retired on evidence: 115+62 live
        // verifies, zero real failures, and the only confirmed staleness
        // class — fingerprint-invisible pid swaps — is undetectable by
        // any gate re-run and covered by the subscription sweep
        // instead.) A FAILED apply still falls through to the full
        // rebuild under this same lock.
        if case .delta = outcome {
            do {
                let deltaArgs = [
                    "applyLibraryDeltas",
                    try encodeBridgeArg(libraryDbPath),
                    try encodeBridgeArg(libraryDbPath + ".gate-delta.json"),
                ]
                if runBridgeChild(arguments: deltaArgs, label: "delta", timeoutSec: 60.0) {
                    logSyncFromSwift(outputPath: libraryDbPath,
                                     "[supervisor] delta applied — cycle complete (reason=\(reason))")
                    return true
                }
                logSyncFromSwift(outputPath: libraryDbPath,
                                 "[supervisor] delta child failed — falling back to full rebuild")
            } catch {
                logSyncFromSwift(outputPath: libraryDbPath,
                                 "[supervisor] delta arg encode failed: \(error) — falling back to full rebuild")
            }
        }

        // Artwork dir is a sibling of library.db under environment.supportPath.
        // Mirrors ARTWORK_DIR in src/lib/db/paths.ts.
        let dir = (libraryDbPath as NSString).deletingLastPathComponent
        let artworkDir = (dir as NSString).appendingPathComponent("artwork")

        do {
            let rebuildArgs = [
                "fetchLibrary",
                try encodeBridgeArg(libraryDbPath),
                try encodeBridgeArg(artworkDir),
                try encodeBridgeArg(true),                   // skipExistingArtwork
                try encodeBridgeArg(prefs.skipAllArtwork),
            ]
            return runBridgeChild(arguments: rebuildArgs, label: "rebuild", timeoutSec: 120.0)
        } catch {
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[supervisor] arg encode failed: \(error)")
            return false
        }
    }

    /// Spawn our own binary as a child via the Raycast bridge argv
    /// protocol (argv[0] = @raycast function name, then JSON-encoded
    /// args) and wait, bounded. Holds a listener-side heartbeat on the
    /// rebuild lock throughout (the caller owns the lock). Captures
    /// child stderr → sync.log. Returns true iff the child exited 0.
    private func runBridgeChild(arguments: [String], label: String, timeoutSec: Double) -> Bool {
        // Re-invoke our own binary. argv[0] from the OS works for
        // re-spawning. Bundle.main.executablePath is the documented
        // fallback if argv[0] is somehow empty.
        let exePath = ProcessInfo.processInfo.arguments.first
            ?? Bundle.main.executablePath ?? ""
        guard !exePath.isEmpty else {
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[supervisor] cannot locate own binary")
            return false
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: exePath)
        proc.arguments = arguments

        let stderrPipe = Pipe()
        let stdoutPipe = Pipe()
        proc.standardError = stderrPipe
        proc.standardOutput = stdoutPipe

        forwardStderrLines(from: stderrPipe, outputPath: libraryDbPath,
                           tag: "[supervisor.child.stderr]", dropProfileNoise: true)

        do {
            try proc.run()
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[supervisor] spawned \(label) child pid=\(proc.processIdentifier)")
        } catch {
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[supervisor] proc.run failed (\(label)): \(error)")
            stderrPipe.fileHandleForReading.readabilityHandler = nil
            return false
        }

        // Bounded wait. 120s covers the rebuild child (warm ~5.4s, cold
        // ~45s); the delta child is ms-scale with a 60s bound. Past the
        // deadline the child is genuinely stuck.
        //
        // Listener-side heartbeat is inlined here (no async Task =
        // deterministic shutdown). Closes the ~5s window between
        // listener-acquire and the child's first RebuildHeartbeat: a
        // listener crash mid-rebuild would otherwise leave the lock
        // with a dead pid + freshish lastBeatAt, which a competing
        // acquirer could read as stale and start a parallel rebuild.
        // Once the child's own heartbeat takes over (~5s in), both
        // processes oscillate the pid field harmlessly — staleness
        // check passes regardless of which one wrote last.
        let deadline = Date().addingTimeInterval(timeoutSec)
        var lastHeartbeatAt = Date()
        while proc.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.25)
            if Date().timeIntervalSince(lastHeartbeatAt) >= 5.0 {
                writeHeartbeat(lockPath: libraryDbPath + ".lock")
                lastHeartbeatAt = Date()
            }
        }
        if proc.isRunning {
            logSyncFromSwift(outputPath: libraryDbPath,
                             "[supervisor] \(label) child exceeded \(Int(timeoutSec))s — SIGTERM")
            proc.terminate()
            Thread.sleep(forTimeInterval: 2.0)
            if proc.isRunning {
                logSyncFromSwift(outputPath: libraryDbPath,
                                 "[supervisor] \(label) child unresponsive — SIGKILL")
                kill(proc.processIdentifier, SIGKILL)
            }
            proc.waitUntilExit()
        }

        stderrPipe.fileHandleForReading.readabilityHandler = nil
        let code = proc.terminationStatus
        logSyncFromSwift(outputPath: libraryDbPath,
                         "[supervisor] \(label) child exit code=\(code)")
        return code == 0
    }
}

/// Claim ownership of the production-listener session slot. New listeners
/// evict older ones by overwriting this file with their own sessionId.
/// Returns the prior session ID if one was present and different.
private func claimListenerSession(libraryDbPath: String, sessionId: String) -> String? {
    let path = LibraryListenerBeacon.sessionPath(libraryDbPath: libraryDbPath)
    var prior: String? = nil
    if let existing = try? String(contentsOfFile: path, encoding: .utf8) {
        let trimmed = existing.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty && trimmed != sessionId {
            prior = trimmed
        }
    }
    try? sessionId.write(toFile: path, atomically: true, encoding: .utf8)
    return prior
}

private func isStillSessionOwner(libraryDbPath: String, sessionId: String) -> Bool {
    let path = LibraryListenerBeacon.sessionPath(libraryDbPath: libraryDbPath)
    guard let existing = try? String(contentsOfFile: path, encoding: .utf8) else {
        // Beacon missing — assume still ours (someone deleted manually,
        // no newer claim).
        return true
    }
    return existing.trimmingCharacters(in: .whitespacesAndNewlines) == sessionId
}

/// Run the persistent library-change listener. Blocks the calling
/// thread until the runloop exits (via session eviction, Music.app
/// exit, or max lifetime).
///
/// - Parameters:
///   - libraryDbPath: path to the SQLite cache file (everything else
///     is derived from this via `<path>.listener-*` suffixes).
///   - sessionId: caller-generated UUID. New listeners with a fresh
///     UUID evict older listeners cooperatively.
///   - maxLifetimeSec: hard upper bound on runtime. Defaults to 8h.
///     Sync tick will respawn after exit.
@raycast func runLibraryListener(
    libraryDbPath: String,
    sessionId: String,
    maxLifetimeSec: Int
) -> String {
    // Apply debugMode gate before any logging — the prefs file is
    // written by every background-library-sync tick, so by the time TS spawns this
    // listener the file already reflects the current debugMode pref.
    let initialPrefs = ListenerPrefs.read(from: ListenerPrefs.filePath(libraryDbPath: libraryDbPath))
    setSwiftLoggingEnabled(initialPrefs.debugModeOrFalse)

    let observer = LibraryListenerObserver(
        libraryDbPath: libraryDbPath,
        sessionId: sessionId
    )
    let logTag = "[listener \(String(sessionId.prefix(8)))]"

    if let prior = claimListenerSession(libraryDbPath: libraryDbPath, sessionId: sessionId) {
        logSyncFromSwift(outputPath: libraryDbPath, "\(logTag) claimed session, evicting prior=\(prior)")
    } else {
        logSyncFromSwift(outputPath: libraryDbPath, "\(logTag) claimed session (no prior listener)")
    }

    let distCenter = DistributedNotificationCenter.default()
    distCenter.suspended = false
    distCenter.addObserver(
        observer,
        selector: #selector(LibraryListenerObserver.handleNotification(_:)),
        name: Notification.Name("com.apple.AMPLibraryAgent.libraryChanged"),
        object: nil,
        suspensionBehavior: .deliverImmediately
    )

    // Initial beacon write so JS can immediately see "listener alive".
    observer.heartbeat()
    // Era boundary for the sync-events dataset: records carry no
    // version field, so this start marker is what lets analysis scripts
    // segment the data by listener behavior (e.g. which filter policy
    // was active).
    appendSyncEvent(outputPath: libraryDbPath,
                    ["type": "listener-start", "listenerVersion": LISTENER_VERSION])
    logSyncFromSwift(
        outputPath: libraryDbPath,
        "\(logTag) start pid=\(observer.pid) maxLifetimeSec=\(maxLifetimeSec)"
    )

    // Cold-start catch-up: any notifications that arrived while the
    // listener was down (Raycast launch, version eviction, 8h cap,
    // Music.app close/reopen) are lost — DistributedNotificationCenter
    // doesn't buffer for inactive subscribers. Trigger one rebuild after
    // a 2s grace period so we converge to a fresh DB on every spawn.
    // Realistically fires 2–5 times/day. With the Stage-1 gate this is
    // usually a ~1.5s gate check that verdicts clean, not a full rebuild
    // — and it's what catches other-device cloud edits that landed while
    // Music was closed (those only surface once Music launches).
    DispatchQueue.global().asyncAfter(deadline: .now() + 2.0) { [weak observer] in
        guard let obs = observer else { return }
        logSyncFromSwift(outputPath: libraryDbPath,
                         "\(logTag) cold-start catch-up rebuild scheduled")
        obs.triggerRebuildIfIdle(reason: "cold-start-catchup")
    }

    // Heartbeat timer — refreshes lastBeatAtMs so JS can tell a stale
    // beacon from a fresh one.
    let heartbeatTimer = Timer.scheduledTimer(withTimeInterval: 10.0, repeats: true) { _ in
        observer.heartbeat()
    }
    RunLoop.current.add(heartbeatTimer, forMode: .default)

    // Pump the main runloop so DistributedNotificationCenter's
    // CFRunLoopSource can fire. Check lifecycle conditions on each
    // poll cycle (every 1s — cheap, a few small reads).
    let start = Date()
    var exitReason = "max lifetime"
    let endAt = start.addingTimeInterval(Double(maxLifetimeSec))
    let bgTickPath = libraryDbPath + ".bg-tick"
    // Grace window before the bg-tick file is first checked. Listener
    // boots up via TS's bg-tick path, so the file exists by the time we
    // start polling — but allow a few seconds of slack so a slow first
    // tick doesn't trip the exit on cold start.
    let bgTickGraceUntil = start.addingTimeInterval(20.0)
    // Listener self-exits if Background Refresh has been off for this
    // long. TS writes the bg-tick file on every 10s tick, so 60s of
    // staleness = 6 missed ticks = BR was toggled off in Raycast.
    let bgTickStaleSec: TimeInterval = 60.0
    while Date() < endAt {
        let nextStop = min(endAt, Date().addingTimeInterval(1.0))
        autoreleasepool {
            _ = RunLoop.current.run(mode: .default, before: nextStop)
        }
        observer.suspicionPoll()
        if !isStillSessionOwner(libraryDbPath: libraryDbPath, sessionId: sessionId) {
            exitReason = "session evicted"
            break
        }
        if !musicAppRunning() {
            exitReason = "music.app exited"
            break
        }
        if Date() > bgTickGraceUntil {
            let attrs = try? FileManager.default.attributesOfItem(atPath: bgTickPath)
            let mtime = (attrs?[.modificationDate] as? Date) ?? .distantPast
            if Date().timeIntervalSince(mtime) > bgTickStaleSec {
                exitReason = "background refresh stopped"
                break
            }
        }
    }

    heartbeatTimer.invalidate()
    distCenter.removeObserver(observer)

    let totalSec = Int(Date().timeIntervalSince(start))
    logSyncFromSwift(
        outputPath: libraryDbPath,
        "\(logTag) exit reason=\(exitReason) totalSec=\(totalSec) notifications=\(observer.notificationCount)"
    )
    return "Listener exited (\(exitReason)) after \(totalSec)s, \(observer.notificationCount) notification(s)"
}
