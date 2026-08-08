import { Toast, showToast } from "@raycast/api";
import { usePromise } from "@raycast/utils";
import { useEffect, useMemo, useRef, useState } from "react";
import { fetchSuggestedMembers } from "./ai-roster";
import { resolveArtistNames, type ResolvedName } from "./artist-name-resolution";

// AI-driven roster suggestion lifecycle for ManageMembershipsView's roster
// direction. Owns:
//   • the request counter (trigger() bumps it; usePromise re-runs only on
//     bump, not on every roster mutation)
//   • the toast — fires once per request with one of three terminal
//     scenarios (no suggestions / all already on roster / N actionable)
//   • the post-filter aiMatches / aiMissing lists, kept fresh against the
//     latest rosterRows so newly-added members drop from the AI sections
//     immediately
//
// Disabled (no-op trigger, empty lists) when `enabled` is false. Callers
// pass `enabled = direction === "roster" && environment.canAccess(AI)`.
export function useAiRosterSuggestions(params: {
  artistName: string;
  rosterRows: ReadonlyArray<{ artistId: string; artist: string }>;
  enabled: boolean;
}): {
  trigger: () => void;
  aiMatches: ResolvedName[];
  aiMissing: ResolvedName[];
} {
  const { artistName, rosterRows, enabled } = params;
  const [requestCounter, setRequestCounter] = useState(0);

  // Refs so usePromise's dep array only includes the counter — without
  // these, every roster mutation (Add, Remove) would change artistName
  // or existing-members and trigger a fresh AI call.
  const artistNameRef = useRef(artistName);
  artistNameRef.current = artistName;
  const existingNamesRef = useRef<string[]>([]);
  existingNamesRef.current = rosterRows.map((r) => r.artist);

  const {
    data: aiData,
    isLoading: aiLoading,
    error: aiError,
  } = usePromise(
    async (counter: number) => {
      if (counter === 0) return null;
      const name = artistNameRef.current;
      const existing = existingNamesRef.current;
      const names = await fetchSuggestedMembers(name, existing);
      if (names.length === 0) return { resolved: [] as ResolvedName[] };
      const others = names.filter((n) => n.toLowerCase().trim() !== name.toLowerCase().trim());
      const resolved = await resolveArtistNames(others);
      return { resolved };
    },
    [requestCounter],
    { execute: enabled && requestCounter > 0 },
  );

  // Roster-id + name lookup sets — declared here so the toast effect
  // can snapshot them at terminal time to determine scenario 2 (AI
  // returned names but all already on roster) and the live filters
  // below can drop newly-added rows immediately.
  const rosterIds = useMemo(() => new Set(rosterRows.map((r) => r.artistId)), [rosterRows]);
  const rosterNamesLower = useMemo(() => new Set(rosterRows.map((r) => r.artist.toLowerCase().trim())), [rosterRows]);

  // Toast — fires once per counter bump. Three terminal scenarios:
  //   1. AI returned 0 names                   → "No Suggestions Found"
  //   2. AI returned names but all already in
  //      roster                                → "No New Suggestions"
  //   3. AI returned >=1 actionable suggestion → success summary
  const lastToastedCounter = useMemo(() => ({ current: 0 }), []);
  useEffect(() => {
    if (requestCounter === 0) return;
    if (aiLoading) {
      showToast({
        style: Toast.Style.Animated,
        title: "Researching Band…",
        message: `Asking AI for members of ${artistName}.`,
      });
      return;
    }
    if (lastToastedCounter.current === requestCounter) return;
    lastToastedCounter.current = requestCounter;

    if (aiError) {
      const isPro = aiError.message?.includes("Pro");
      showToast({
        style: Toast.Style.Failure,
        title: isPro ? "Raycast Pro Required" : "AI Suggestion Failed",
        message: isPro
          ? "AI suggestions use Raycast AI, which needs a Raycast Pro subscription."
          : (aiError.message ?? "Unknown error."),
      });
      return;
    }
    if (!aiData) return;
    const total = aiData.resolved.length;
    if (total === 0) {
      showToast({
        style: Toast.Style.Failure,
        title: "No Suggestions Found",
        message: `The AI couldn't identify any group members for ${artistName}.`,
      });
      return;
    }
    const matchesCount = aiData.resolved.filter((r) => r.artistId !== null && !rosterIds.has(r.artistId)).length;
    const missingCount = aiData.resolved.filter(
      (r) => r.artistId === null && !rosterNamesLower.has(r.name.toLowerCase().trim()),
    ).length;
    if (matchesCount + missingCount === 0) {
      showToast({
        style: Toast.Style.Failure,
        title: "No New Suggestions",
        message: "All members suggested by the AI are already on this roster.",
      });
      return;
    }
    showToast({
      style: Toast.Style.Success,
      title: `${matchesCount + missingCount} suggestion${matchesCount + missingCount === 1 ? "" : "s"} returned`,
    });
  }, [requestCounter, aiLoading, aiData, aiError, artistName, rosterIds, rosterNamesLower, lastToastedCounter]);

  // Live filter for AI sections — when the user adds an AI Match, that
  // artistId lands in rosterRows after revalidate, and the next render
  // drops the row.
  const aiResolved = aiData?.resolved ?? [];
  const aiMatches = useMemo(
    () => aiResolved.filter((r) => r.artistId !== null && !rosterIds.has(r.artistId)),
    [aiResolved, rosterIds],
  );
  const aiMissing = useMemo(
    () => aiResolved.filter((r) => r.artistId === null && !rosterNamesLower.has(r.name.toLowerCase().trim())),
    [aiResolved, rosterNamesLower],
  );

  return {
    trigger: () => setRequestCounter((c) => c + 1),
    aiMatches: enabled ? aiMatches : [],
    aiMissing: enabled ? aiMissing : [],
  };
}
