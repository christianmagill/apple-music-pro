import { checkFilterSyntax } from "swift:../../swift";

// A filter-shaped token the Swift classifier judged definitively wrong. Incomplete
// (mid-typing) tokens are never returned. See classifyFilterIssues in Swift.
export type FilterIssue = { token: string; kind: "unknown" | "badValue"; key: string | null };

/** Ask Swift to classify the `--filter` tokens in a query. Skips the bridge call
 * entirely when there's no `--` (the common case), so normal searches pay nothing. */
export async function filterIssues(query: string): Promise<FilterIssue[]> {
  if (!query.includes("--")) return [];
  try {
    return JSON.parse(await checkFilterSyntax(query)) as FilterIssue[];
  } catch {
    return [];
  }
}

/** Drop the token you're *currently typing* (the last one, with no trailing
 * space) — we only surface committed tokens, so the bar doesn't nag mid-keystroke.
 * Once a space follows the token (or another token comes after it), it's fair game. */
export function committedIssues(query: string, issues: FilterIssue[]): FilterIssue[] {
  if (issues.length === 0 || /\s$/.test(query)) return issues;
  const tokens = query.split(/\s+/).filter(Boolean);
  const last = tokens[tokens.length - 1];
  return issues.filter((i) => i.token !== last);
}

/** Toast copy for a set of committed issues (assumed non-empty). */
export function issueToast(issues: FilterIssue[]): { title: string; message: string } {
  if (issues.length === 1) {
    const i = issues[0];
    return i.kind === "badValue"
      ? { title: `Invalid value: ${i.token}`, message: `--${i.key} doesn't accept that value` }
      : { title: `Unknown filter: ${i.token}`, message: "Not a recognized --filter" };
  }
  return { title: `${issues.length} unrecognized filters`, message: issues.map((i) => i.token).join(", ") };
}
