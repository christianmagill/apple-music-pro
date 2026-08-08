// Shared "action window" used to gate periodic debug logs to the period
// around a user action. Steady-state polling stays silent; mark an action
// and we get the before/after picture: a buffered flush of the last few
// polls (so you can see the pre-action state) plus the next ~15s of live
// logs (so you can see the post-action settling).
//
// Raycast V2 holds the View Queue component mounted for the full Pop to
// Root Search timeout (default 180s) after dismissal, so polling continues
// firing even when the user has navigated away. Without gating, that's
// 30+ identical poll log lines per dismissal — most of them noise.
//
// Logging sites that want to participate call `bufferedLog(...)` instead
// of `console.log(...)`. Lifecycle / one-shot logs (mount, cleanup, action
// kick-off, error paths) should keep using `console.log` directly so they
// always print.

const POST_ACTION_MS = 15000; // print live logs for 15s after an action
const PRE_ACTION_MS = 12000; // keep ~2-3 polls' worth of pre-action history

type Entry = { ts: number; args: unknown[] };
const buffer: Entry[] = [];
let actionWindowUntil = 0;

function evictOld(now: number): void {
  const cutoff = now - PRE_ACTION_MS;
  while (buffer.length > 0 && buffer[0].ts < cutoff) buffer.shift();
}

export function bufferedLog(...args: unknown[]): void {
  const now = Date.now();
  if (now < actionWindowUntil) {
    console.log(...args);
    return;
  }
  buffer.push({ ts: now, args });
  evictOld(now);
}

/**
 * Open the post-action logging window AND flush the pre-action buffer.
 * Call this at the start of any user-initiated action (move, shuffle,
 * manual refresh) so the surrounding poll logs become visible.
 */
export function markAction(): void {
  const now = Date.now();
  evictOld(now);
  if (buffer.length > 0) {
    for (const entry of buffer) {
      const ageMs = now - entry.ts;
      console.log(`[pre-action -${ageMs}ms]`, ...entry.args);
    }
    buffer.length = 0;
  }
  actionWindowUntil = now + POST_ACTION_MS;
}

export function inActionWindow(): boolean {
  return Date.now() < actionWindowUntil;
}
