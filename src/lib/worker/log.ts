import { logSync } from "../../sync/log";

// The worker reuses the existing debugMode-gated sync logger (writes to
// `sync.log` alongside library.db). The command entry calls setLogSyncEnabled
// with the current debugMode at startup, so these are silent no-ops unless
// debug logging is on. A `[worker]` prefix keeps them greppable.
export function logWorker(msg: string): void {
  logSync(`[worker] ${msg}`);
}
