import { LocalStorage } from "@raycast/api";

// Per-album opt-out from duplicate detection. When a user marks an album as
// a "unique version" (e.g., the instrumental copy of an album they also own
// the standard of), we exclude that specific album from being treated as a
// duplicate variant. The exclusion is keyed by the album's persistent ID so
// it survives cache rebuilds and follows the album across renames.
//
// Storage: a single LocalStorage entry holding a JSON array of album IDs.
// Small set (typically <50 entries even for cleanup-heavy users), so a
// linear-scan Set in memory is fine. Stale IDs (album later removed from
// library) are harmless — they just don't match any candidate, no cleanup
// needed.

const KEY = "unique-version-albums";

export async function getUniqueVersions(): Promise<Set<string>> {
  const raw = await LocalStorage.getItem<string>(KEY);
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return new Set(parsed.filter((x): x is string => typeof x === "string"));
    return new Set();
  } catch {
    return new Set();
  }
}

async function writeSet(set: Set<string>): Promise<void> {
  await LocalStorage.setItem(KEY, JSON.stringify([...set]));
}

export async function markAsUnique(albumId: string): Promise<void> {
  const set = await getUniqueVersions();
  set.add(albumId);
  await writeSet(set);
}

export async function restoreToDetection(albumId: string): Promise<void> {
  const set = await getUniqueVersions();
  set.delete(albumId);
  await writeSet(set);
}
