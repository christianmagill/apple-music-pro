import Foundation

// Whether Music.app is currently running, without AppKit.
//
// NSWorkspace.runningApplications would answer this too, but merely touching it
// boots the entire AppKit + graphics stack (~230 MB of framework caches) — a
// real, persistent cost in the long-lived listener daemon, and needless in the
// rebuild path. libproc scans the process table (a few ms) and matches Music's
// executable path, which is equivalent to the "com.apple.Music" bundle-id check
// and is daemon-safe (AppKit is not).
func musicAppRunning() -> Bool {
    isExecutableRunning(suffix: "/Music.app/Contents/MacOS/Music")
}

// True if any running process's executable path ends with `suffix`.
//
// Race-safe: proc_listallpids' return has historically been documented as both
// "count" and "bytes", so we over-allocate the pid buffer and skip empty slots
// rather than trusting the exact count. Early-exits on the first match.
private func isExecutableRunning(suffix: String) -> Bool {
    let hint = proc_listallpids(nil, 0)
    guard hint > 0 else { return false }
    var pids = [pid_t](repeating: 0, count: Int(hint) + 256) // headroom for processes spawned mid-scan
    let ret = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
    guard ret > 0 else { return false }

    var pathBuf = [CChar](repeating: 0, count: 4096) // PROC_PIDPATHINFO_MAXSIZE
    for pid in pids where pid > 0 {
        guard proc_pidpath(pid, &pathBuf, UInt32(pathBuf.count)) > 0 else { continue }
        if String(cString: pathBuf).hasSuffix(suffix) { return true }
    }
    return false
}
