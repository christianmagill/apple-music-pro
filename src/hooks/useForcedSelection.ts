import { Dispatch, SetStateAction, useEffect, useState } from "react";

/** Transient forced list selection for `<List selectedItemId={...}>`.
 *
 * Set the returned id to snap Raycast's cursor to a specific row — a new
 * search's first result, or the boundary row after a chunk swap. An effect then
 * releases it on the next tick, so arrow navigation runs uncontrolled and
 * Raycast doesn't re-center the row on every render (the "stuck cursor in the
 * middle" jank that a permanently-controlled `selectedItemId` produces).
 *
 * NEVER echo user selection back into the setter — that reintroduces the jank.
 * Only set it on the deliberate snap points above. */
export function useForcedSelection(): [string | undefined, Dispatch<SetStateAction<string | undefined>>] {
  const [forcedSelectionId, setForcedSelectionId] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (forcedSelectionId === undefined) return;
    const t = setTimeout(() => setForcedSelectionId(undefined), 0);
    return () => clearTimeout(t);
  }, [forcedSelectionId]);
  return [forcedSelectionId, setForcedSelectionId];
}
