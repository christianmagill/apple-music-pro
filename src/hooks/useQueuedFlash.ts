import { useCallback, useEffect, useRef, useState } from "react";

/** "✓ Queued" confirmation flash. `flashQueued()` shows the tag (via `isQueued`)
 * for 2 seconds; each call resets the timer, and the timer is cleared on
 * unmount. Shared by the song/album list items and the queue track rows. */
export function useQueuedFlash(): { isQueued: boolean; flashQueued: () => void } {
  const [isQueued, setIsQueued] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const flashQueued = useCallback(() => {
    setIsQueued(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setIsQueued(false), 2000);
  }, []);
  return { isQueued, flashQueued };
}
