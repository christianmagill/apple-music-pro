import { AI, getPreferenceValues } from "@raycast/api";
import { Preferences } from "../lib/types";
import { dedupeNames } from "./name-utils";

// AI-driven roster member suggestion. Extracted so the Manage Member
// Roster view can pull it inline (rather than via a pushed sub-view)
// and route the resulting rows through the same add() / remove()
// path the picker already uses — no separate revalidate plumbing,
// no parent/child state sync.

const debug = () => getPreferenceValues<Preferences>().debugMode;

const AI_PROMPT = (artistName: string, existingMembers: string[]): string => {
  const existingBlock =
    existingMembers.length > 0
      ? `The user has already added these members to their roster, so DO NOT include them in your response:\n${existingMembers
          .map((n) => `- ${n}`)
          .join("\n")}\n\n`
      : "";
  return `List the official members of the music group "${artistName}", including both current and past members.

${existingBlock}Respond with ONLY a JSON array of names — no commentary, no markdown fences, no explanation. The response must be parseable by JSON.parse.

Use the exact name each member would be catalogued as on Apple Music — typically their stage name or mononym as it appears in artist credits on their releases (write "Questlove" not "Ahmir Thompson"; write "Black Thought" not "Tariq Trotter"; write "MF DOOM" not "Daniel Dumile"). Do NOT embed nicknames or aliases in quotes inside the name string — embedded quotes break the JSON parser.

Example response: ["Questlove", "Black Thought", "Kamal Gray"]

If you don't recognize the group, or if it's a solo artist (not a band), respond with: []`;
};

// Permissive fallback for when the AI returns a JSON array shape
// with unescaped inner double quotes (e.g., 'Tariq "Black Thought"
// Trotter'). Strips wrapping brackets, splits on the `","` item
// boundary, then removes any stray quote characters from inside
// each name. Loses parenthetical nickname info but recovers the
// bare given name so the resolver can still match against library.
function looseParseStringArray(input: string): string[] | null {
  const inner = input.trim().replace(/^\[/, "").replace(/\]$/, "").trim();
  if (inner.length === 0) return [];
  const parts = inner.split(/"\s*,\s*"/);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    let s = parts[i];
    if (i === 0) s = s.replace(/^"/, "");
    if (i === parts.length - 1) s = s.replace(/"$/, "");
    s = s.replace(/"/g, "").trim();
    if (s.length > 0) out.push(s);
  }
  return out.length > 0 ? out : null;
}

export async function fetchSuggestedMembers(artistName: string, existingMembers: string[]): Promise<string[]> {
  const prompt = AI_PROMPT(artistName, existingMembers);
  if (debug()) {
    console.log(`[AISuggest] Prompt for "${artistName}" (${existingMembers.length} existing members):`);
    console.log(prompt);
  }
  const response = await AI.ask(prompt, { creativity: "none" });
  if (debug()) {
    console.log(`[AISuggest] Raw AI response:`);
    console.log(response);
  }
  const trimmed = response
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/i, "")
    .trim();

  let names: string[] | null = null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      names = parsed.filter((n): n is string => typeof n === "string" && n.trim().length > 0);
    } else if (debug()) {
      console.log(`[AISuggest] Parsed value is not an array`);
    }
  } catch (e) {
    if (debug()) console.log(`[AISuggest] JSON.parse threw — trying loose parser:`, e);
    names = looseParseStringArray(trimmed);
    if (debug() && names) console.log(`[AISuggest] Loose parser recovered ${names.length} name(s):`, names);
  }

  if (!names) return [];

  const out = dedupeNames(names);
  if (debug()) console.log(`[AISuggest] Final ${out.length} unique name(s):`, out);
  return out;
}
