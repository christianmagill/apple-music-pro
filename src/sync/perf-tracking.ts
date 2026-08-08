// Lightweight before/after CPU + memory tracking for long operations.
// Used by the Rebuild Music Cache and Background Library Sync paths to log how
// much the fetchLibrary call actually cost.
//
// IMPORTANT: this only measures the *Node* process. Raycast's
// `swift:../swift` bridge runs as a separate `swift` process that Node
// communicates with via IPC, so `process.resourceUsage()` captures only
// the Node-side glue (typically 5-10% of total CPU on a rebuild) — NOT
// the Swift code's actual catalog walk and SQLite serialization.
// Profile Rebuild (src/profile-rebuild.tsx) samples `ps` system-wide to
// capture the swift + AMPLibraryAgent contribution separately.
//
// Caveats:
//   - `maxRSS` is the *process-wide* peak since startup, not per-call.
//     We log it as context, not as a per-operation delta.
//   - On macOS `maxRSS` is reported in kilobytes per Node's docs.
//   - CPU times are in microseconds; we convert to ms for display.

export interface PerfSnapshot {
  timestamp: number;
  userCPUMicros: number;
  systemCPUMicros: number;
  rssBytes: number;
  heapUsedBytes: number;
  maxRSSKb: number;
}

export function takePerfSnapshot(): PerfSnapshot {
  const usage = process.resourceUsage();
  const mem = process.memoryUsage();
  return {
    timestamp: Date.now(),
    userCPUMicros: usage.userCPUTime,
    systemCPUMicros: usage.systemCPUTime,
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    maxRSSKb: usage.maxRSS,
  };
}

function fmtMb(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  const sign = mb >= 0 ? "+" : "";
  return `${sign}${mb.toFixed(1)}MB`;
}

export function formatPerfDelta(before: PerfSnapshot, after: PerfSnapshot): string {
  const elapsedMs = after.timestamp - before.timestamp;
  const userMs = (after.userCPUMicros - before.userCPUMicros) / 1000;
  const sysMs = (after.systemCPUMicros - before.systemCPUMicros) / 1000;
  const cpuPct = elapsedMs > 0 ? Math.round(((userMs + sysMs) / elapsedMs) * 100) : 0;
  const peakRssMb = (after.maxRSSKb / 1024).toFixed(0);
  return (
    `${elapsedMs}ms wall, ${userMs.toFixed(0)}+${sysMs.toFixed(0)}ms CPU (${cpuPct}%), ` +
    `Δ RSS ${fmtMb(after.rssBytes - before.rssBytes)}, ` +
    `Δ heap ${fmtMb(after.heapUsedBytes - before.heapUsedBytes)}, ` +
    `peak RSS ${peakRssMb}MB`
  );
}
