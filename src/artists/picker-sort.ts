// Comparator for relationship-management pickers (Manage Aliases,
// Manage Member Roster). Tie-break order:
//   1. Exact case-insensitive match to the query wins outright —
//      typing "Blu" puts the standalone "Blu" first even when collab
//      variants like "Blu & Exile" also match.
//   2. Shortest name first.
//   3. Alphabetical (base-sensitivity) as final tiebreak.
//
// Pass the post-trim/lowercase query once; the returned comparator
// captures it so callers don't re-normalize per pair.
export function pickerSortComparator<T>(query: string, getName: (item: T) => string): (a: T, b: T) => number {
  const q = query.toLowerCase().trim();
  return (a, b) => {
    const aName = getName(a);
    const bName = getName(b);
    const aExact = aName.toLowerCase() === q;
    const bExact = bName.toLowerCase() === q;
    if (aExact !== bExact) return aExact ? -1 : 1;
    return aName.length - bName.length || aName.localeCompare(bName, undefined, { sensitivity: "base" });
  };
}
