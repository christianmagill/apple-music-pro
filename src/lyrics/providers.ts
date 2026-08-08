import type { LyricsProvider } from "./provider";
import { lrclibProvider } from "./lrclib";

// The registered lyrics providers. Array order does NOT matter — getChainOrder sorts by each
// provider's `priority` score. Adding a source = drop in its file (with its own priority) and list it
// here; nothing central to reorder.
//
// This is the one lyrics file that differs between builds: the public build ships a subset of the
// providers.
export const PROVIDERS: LyricsProvider[] = [lrclibProvider];

export function getProvider(id: string): LyricsProvider | undefined {
  return PROVIDERS.find((p) => p.id === id);
}
