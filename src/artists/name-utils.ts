// Dedupe a list of names by case-insensitive trimmed key, preserving
// first-occurrence order. Skips entries that trim to empty. Used by
// AI roster suggestions and the collab-credit splitter — both ingest
// noisy upstream lists where "Blu", "blu", and "blu " should collapse
// into a single entry.
export function dedupeNames(names: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = raw.trim();
    const key = name.toLowerCase();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}
