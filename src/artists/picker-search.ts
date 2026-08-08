import { usePromise } from "@raycast/utils";
import { useEffect, useState } from "react";
import { swiftSearchArtists } from "../lib/swift-search";
import { type ArtistRow } from "../lib/types";

const PICKER_DEBOUNCE_MS = 150;
const PICKER_RESULT_LIMIT = 50;

/** Names that should never appear as artist-picker candidates (compilation
 * buckets, not real artists). Compared lowercased. */
export const EXCLUDED_ARTIST_NAMES = new Set(["various artists"]);

/** Shared debounced artist-search plumbing for the relationship pickers
 * (Manage Member Roster / Group Affiliations / Manage Aliases). Debounces the
 * search text, runs the Swift fuzzy search (selection-boost off —
 * a picker shouldn't bias by Search Music history), and derives a spinner state.
 * Callers do their own candidate map/filter/sort — those genuinely differ per
 * view (member vs alias shapes, different exclusion rules). */
export function useDebouncedArtistSearch(searchText: string): {
  pickerData: ArtistRow[] | undefined;
  debouncedSearch: string;
  isSearching: boolean;
  revalidate: () => void;
} {
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    const handle = setTimeout(() => setDebouncedSearch(searchText.trim()), PICKER_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [searchText]);
  const {
    data: pickerData,
    isLoading,
    revalidate,
  } = usePromise(swiftSearchArtists, [debouncedSearch, PICKER_RESULT_LIMIT], {
    execute: debouncedSearch.length > 0,
  });
  const isSearching = searchText.trim() !== debouncedSearch || isLoading;
  return { pickerData, debouncedSearch, isSearching, revalidate };
}
