import Foundation

// Swift-side primitives that manage the rebuild lock file alongside
// library.db. Layout (when something owns the lock):
//
//   <libraryDb>.lock    {"pid": N, "startedAt": ms, "lastBeatAt": ms}
//
// Writes are atomic: tmp file + fsync + rename. So a process kill
// mid-write leaves either the previous valid file or the partial `.tmp`
// (which the next write overwrites). Readers (JS / Swift) never see a
// half-written state.
//
// Why this exists: Raycast terminates background-command JS contexts
// while the Swift subprocess we spawned for fetchLibrary keeps running.
// A LocalStorage-based lock written and heartbeated by JS goes stale
// almost immediately; this file-based lock with a Swift-driven
// heartbeat survives the JS-context teardown.

// MARK: - Atomic file write helper

/// Write `data` to `path` atomically: tmp file + fsync + rename. Returns
/// false on any failure (caller decides whether to surface).
private func atomicWrite(_ data: Data, to path: String) -> Bool {
    let tmpPath = path + ".tmp"
    let tmpURL = URL(fileURLWithPath: tmpPath)
    do {
        // Drop any prior `.tmp` left over from a previous kill.
        try? FileManager.default.removeItem(atPath: tmpPath)
        try data.write(to: tmpURL, options: [.atomic])
        // `.atomic` already does write-temp+rename, but we want explicit
        // fsync semantics so a power loss between rename and disk flush
        // doesn't leave us with zero-length contents. Open + fsync + close.
        if let fh = FileHandle(forWritingAtPath: tmpPath) {
            try? fh.synchronize()
            try? fh.close()
        }
        try? FileManager.default.removeItem(atPath: path)
        try FileManager.default.moveItem(atPath: tmpPath, toPath: path)
        return true
    } catch {
        try? FileManager.default.removeItem(atPath: tmpPath)
        return false
    }
}

// MARK: - Heartbeat task

/// Manages the lock-file heartbeat. While running, refreshes the lock
/// file's `lastBeatAt` field every `intervalMs`. Reads the existing file
/// to preserve `startedAt`; updates `pid` to Swift's own pid so JS-side
/// pid-liveness checks reference a process that's actually doing work.
///
/// Usage:
///   let beat = RebuildHeartbeat(lockPath: ...)
///   beat.start()
///   defer { beat.stop() }
///   // ... do work ...
///
/// On Swift termination (any cause — clean exit, SIGKILL, crash) the
/// heartbeat task vanishes with the process. The lock file is left behind
/// until either `releaseRebuildLockFile` is called or another tick detects
/// it as stale (`lastBeatAt` more than ~15s old) and reclaims it.
final class RebuildHeartbeat {
    private let lockPath: String
    private let intervalMs: Int
    private var task: Task<Void, Never>?

    init(lockPath: String, intervalMs: Int = 5_000) {
        self.lockPath = lockPath
        self.intervalMs = intervalMs
    }

    func start() {
        task = Task { [lockPath, intervalMs] in
            while !Task.isCancelled {
                do {
                    try await Task.sleep(nanoseconds: UInt64(intervalMs) * 1_000_000)
                } catch {
                    return // cancelled mid-sleep
                }
                writeHeartbeat(lockPath: lockPath)
            }
        }
    }

    func stop() {
        task?.cancel()
        task = nil
    }
}

/// Refresh the lock file's `lastBeatAt` (and ensure `pid` reflects this
/// process, since the long-running side of the rebuild is Swift, not JS).
/// Reads existing file to preserve `startedAt`; if file doesn't exist or
/// is unparseable, writes a fresh payload starting from now.
///
/// Exposed (non-private) so call sites that want explicit synchronous
/// heartbeat-driving — without spawning the `RebuildHeartbeat` Task —
/// can call it inline (e.g. the V2 listener supervisor's wait loop).
func writeHeartbeat(lockPath: String) {
    let now = Date().timeIntervalSince1970 * 1000
    let pid = ProcessInfo.processInfo.processIdentifier
    var startedAt = now
    if let existing = try? Data(contentsOf: URL(fileURLWithPath: lockPath)),
       let json = try? JSONSerialization.jsonObject(with: existing) as? [String: Any],
       let prior = json["startedAt"] as? Double {
        startedAt = prior
    }
    let payload: [String: Any] = ["pid": pid, "startedAt": startedAt, "lastBeatAt": now]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    _ = atomicWrite(data, to: lockPath)
}

/// Delete the lock file. Called by Swift at the end of fetchLibrary.
/// No-op if the file doesn't exist.
func releaseRebuildLockFile(outputPath: String) {
    let lockPath = outputPath + ".lock"
    try? FileManager.default.removeItem(atPath: lockPath)
}

/// Swift counterpart of TS `acquireRebuildLock` (src/lib/rebuild-lock.ts).
/// Atomic O_EXCL create. If the file exists, inspect the holder: a holder
/// is "stale" iff its heartbeat is older than 15s OR its pid is dead OR
/// the lock was opened more than 10 minutes ago. Stale holder → unlink
/// and retry the exclusive create once. Returns true if this process
/// now owns the lock.
///
/// Used by the V2 listener supervisor to acquire the lock before spawning
/// a rebuild child. JS-driven rebuilds continue to acquire via the TS
/// helper — both paths use the same file format and staleness thresholds,
/// so they arbitrate cleanly.
func acquireRebuildLockAtomically(outputPath: String) -> Bool {
    let lockPath = outputPath + ".lock"
    let now = Date().timeIntervalSince1970 * 1000
    let pid = ProcessInfo.processInfo.processIdentifier
    let payload: [String: Any] = ["pid": pid, "startedAt": now, "lastBeatAt": now]
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return false }

    func tryExclusiveCreate() -> Bool {
        let fd = lockPath.withCString { open($0, O_WRONLY | O_CREAT | O_EXCL, 0o644) }
        guard fd >= 0 else { return false }
        defer { close(fd) }
        let written = data.withUnsafeBytes { buf -> Int in
            guard let base = buf.baseAddress else { return -1 }
            return write(fd, base, data.count)
        }
        if written != data.count { return false }
        fsync(fd)
        return true
    }

    if tryExclusiveCreate() { return true }
    if errno != EEXIST { return false }

    // File exists — inspect holder and decide if stale.
    let stale: Bool = {
        guard let existing = try? Data(contentsOf: URL(fileURLWithPath: lockPath)),
              let json = try? JSONSerialization.jsonObject(with: existing) as? [String: Any],
              let holderPid = (json["pid"] as? NSNumber)?.int32Value,
              let startedAt = json["startedAt"] as? Double,
              let lastBeatAt = json["lastBeatAt"] as? Double
        else { return true } // unparseable → treat as stale
        let ageMs = now - startedAt
        let beatAgeMs = now - lastBeatAt
        let pidAlive = holderPid > 0 && (kill(holderPid, 0) == 0 || errno == EPERM)
        return beatAgeMs >= 15_000 || ageMs >= 600_000 || !pidAlive
    }()
    guard stale else { return false }
    try? FileManager.default.removeItem(atPath: lockPath)
    return tryExclusiveCreate()
}

// MARK: - Listener prefs file
//
// TS writes this every sync tick (cheap, idempotent); the V2 listener
// reads it at child-spawn time to pass through to fetchLibrary. Layout:
//
//   <libraryDb>.listener-prefs.json   {"skipAllArtwork": bool,
//                                       "compressArtwork": bool}
//
// The listener's stop signal is "Background Refresh tick file went stale,"
// handled in the polling loop in runLibraryListener. (Unknown keys in older
// prefs files — e.g. a leftover "disabled" — are ignored on decode.)

struct ListenerPrefs: Codable {
    let skipAllArtwork: Bool
    let compressArtwork: Bool
    /// Optional in JSON for backwards-compat with older prefs files
    /// (pre-debug-gating). Decoded as `nil` → effectively `false`.
    let debugMode: Bool?
    /// Node binary + extension assets dir for the Stage-1 library-change
    /// gate (assets/library-gate.mjs + gate-reads.jxa.js). TS refreshes
    /// both every sync tick because Raycast's bundled-node path churns
    /// across updates. Absent (older prefs file) → gate disabled, every
    /// notification rebuilds, i.e. pre-gate behavior.
    let nodePath: String?
    let assetsDir: String?

    var debugModeOrFalse: Bool { return debugMode ?? false }

    static func filePath(libraryDbPath: String) -> String {
        return libraryDbPath + ".listener-prefs.json"
    }

    /// Read prefs; on any error (missing, unparseable) returns sensible
    /// defaults that match the user-facing prefs defaults.
    static func read(from path: String) -> ListenerPrefs {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
              let parsed = try? JSONDecoder().decode(ListenerPrefs.self, from: data)
        else {
            return ListenerPrefs(skipAllArtwork: false, compressArtwork: true,
                                 debugMode: false, nodePath: nil, assetsDir: nil)
        }
        return parsed
    }
}

/// Encode an `Encodable` value into the JSON string the Raycast Swift
/// bridge expects in argv. Used by the V2 supervisor when re-invoking
/// the binary as a child process — each fetchLibrary parameter is one
/// argv element, JSON-encoded (see bridge's `_argsDecoder.decode(...)`
/// in extensions-swift-tools/SwiftMacros/RaycastMacro.swift).
func encodeBridgeArg<T: Encodable>(_ value: T) throws -> String {
    let data = try JSONEncoder().encode(value)
    guard let s = String(data: data, encoding: .utf8) else {
        throw NSError(domain: "encodeBridgeArg", code: 1,
                      userInfo: [NSLocalizedDescriptionKey: "non-UTF8 JSON output"])
    }
    return s
}

// MARK: - Production library-listener beacon
//
// The production change-detection listener (LibraryChangeListener.swift)
// writes its state to a single beacon file. The Background Library Sync background
// tick reads it to decide whether to rebuild. One file, fixed schema,
// rewritten atomically on each heartbeat and on each notification — so
// readers never see a half-written state and the file never grows.
//
// Layout next to the library cache:
//   <libraryDb>.listener-beacon     ← state JSON (this file)
//   <libraryDb>.listener-session    ← latest-session UUID, evicts older listeners

struct LibraryListenerBeacon: Codable {
    let listenerVersion: Int
    let pid: Int32
    let sessionId: String
    let startedAtMs: Double
    let lastBeatAtMs: Double
    let notificationCount: Int
    let lastNotificationAtMs: Double
    let lastBitmask: Int

    static func beaconPath(libraryDbPath: String) -> String {
        return libraryDbPath + ".listener-beacon"
    }

    static func sessionPath(libraryDbPath: String) -> String {
        return libraryDbPath + ".listener-session"
    }

    func writeAtomic(to path: String) -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = []
        guard let data = try? encoder.encode(self) else { return false }
        return atomicWriteData(data, to: path)
    }

    static func read(from path: String) -> LibraryListenerBeacon? {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)) else { return nil }
        return try? JSONDecoder().decode(LibraryListenerBeacon.self, from: data)
    }
}

// Public re-export so other files in the module can use the same atomic
// write semantics. `atomicWrite` itself is private to this file.
func atomicWriteData(_ data: Data, to path: String) -> Bool {
    return atomicWrite(data, to: path)
}

// MARK: - sync.log appender
//
// Mirrors the format `src/lib/sync-log.ts` writes from JS — same file,
// same ISO timestamp prefix — so completion lines surface from either
// side. Synchronous append (no fsync) matches Node's `appendFileSync`
// behavior: data hits the kernel page cache immediately, which survives
// process death; only kernel panic / power loss would lose unflushed
// writes, and a diagnostic log isn't worth fsync's ~2ms-per-write cost.
//
// All writes are gated behind `swiftLoggingEnabled` (default false). Each
// Swift entry point — fetchLibrary, runLibraryListener, supervisor —
// reads ListenerPrefs at startup and calls setSwiftLoggingEnabled with
// the current debugMode value, so the log file stays silent in production
// unless the user has flipped the Raycast pref on.

/// Per-file size cap before rotation kicks in. Mirrors the TS-side
/// constant in src/lib/sync-log.ts.
private let SYNC_LOG_MAX_SIZE_BYTES: Int64 = 10 * 1024 * 1024 // 10 MB
private let SYNC_LOG_MAX_BACKUPS = 2

/// Master gate for sync.log writes. logSyncFromSwift becomes a no-op
/// when false. Same model as the TS-side `logSyncEnabled` — explicit
/// opt-in from each entry point keeps behavior predictable.
private var swiftLoggingEnabled = false

func setSwiftLoggingEnabled(_ enabled: Bool) {
    swiftLoggingEnabled = enabled
}

private func syncLogPath(outputPath: String) -> String {
    let dir = (outputPath as NSString).deletingLastPathComponent
    return (dir as NSString).appendingPathComponent("sync.log")
}

/// Rotate sync.log if it exceeds the size cap. Cascade ENOENT-tolerant
/// so concurrent calls from TS, listener, and child processes don't
/// step on each other — whichever process gets to a step first wins,
/// the others silently no-op.
private func rotateSyncLogIfNeeded(at path: String) {
    let fm = FileManager.default
    guard let attrs = try? fm.attributesOfItem(atPath: path),
          let size = (attrs[.size] as? NSNumber)?.int64Value,
          size >= SYNC_LOG_MAX_SIZE_BYTES
    else { return }

    // Drop the oldest.
    try? fm.removeItem(atPath: "\(path).\(SYNC_LOG_MAX_BACKUPS)")
    // Shift each backup one slot older. Iterate oldest→newest so we
    // never overwrite a file we still need.
    for i in stride(from: SYNC_LOG_MAX_BACKUPS - 1, through: 1, by: -1) {
        try? fm.moveItem(atPath: "\(path).\(i)", toPath: "\(path).\(i + 1)")
    }
    // Promote active → .1. A concurrent process may have already
    // rotated; the move silently fails and we proceed.
    try? fm.moveItem(atPath: path, toPath: "\(path).1")
}

func logSyncFromSwift(outputPath: String, _ message: String) {
    guard swiftLoggingEnabled else { return }
    let timestamp = ISO8601DateFormatter().string(from: Date())
    let line = "\(timestamp) \(message)\n"
    guard let data = line.data(using: .utf8) else { return }
    let path = syncLogPath(outputPath: outputPath)
    rotateSyncLogIfNeeded(at: path)
    if let handle = FileHandle(forWritingAtPath: path) {
        handle.seekToEndOfFile()
        handle.write(data)
        // No fsync — page cache survives process death; kernel-panic
        // resilience isn't worth the ~2ms-per-write cost for a log.
        try? handle.close()
    } else {
        try? data.write(to: URL(fileURLWithPath: path), options: [])
    }
}

/// Structured event capture for offline cadence/behavior analysis:
/// one JSONL line per event in
/// `<libraryDb>.sync-events.jsonl`. The listener writes `notification`
/// and `cycle` records; the gate writes `verdict` records to the same
/// file — together they align (by timestamp) every notification with
/// what actually changed. Debug-gated like all diagnostics; capped at
/// 50MB with one rotation generation; best-effort — never affects sync
/// behavior.
func appendSyncEvent(outputPath: String, _ fields: [String: Any]) {
    guard swiftLoggingEnabled else { return }
    var record: [String: Any] = ["ts": ISO8601DateFormatter().string(from: Date())]
    for (k, v) in fields { record[k] = v }
    guard JSONSerialization.isValidJSONObject(record),
          let data = try? JSONSerialization.data(withJSONObject: record),
          var line = String(data: data, encoding: .utf8) else { return }
    line += "\n"
    let path = outputPath + ".sync-events.jsonl"
    let fm = FileManager.default
    if let attrs = try? fm.attributesOfItem(atPath: path),
       let size = attrs[.size] as? Int, size > 50 * 1024 * 1024 {
        try? fm.removeItem(atPath: path + ".old")
        try? fm.moveItem(atPath: path, toPath: path + ".old")
    }
    if let handle = FileHandle(forWritingAtPath: path) {
        handle.seekToEndOfFile()
        handle.write(Data(line.utf8))
        try? handle.close()
    } else {
        try? Data(line.utf8).write(to: URL(fileURLWithPath: path), options: [])
    }
}
