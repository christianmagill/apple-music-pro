import type { DaapEntry } from "./types";
import { TAG_TYPES } from "./content-codes";

/**
 * Parse a DAAP (Digital Audio Access Protocol) binary buffer into a tree of entries.
 *
 * DAAP uses a TLV (Tag-Length-Value) encoding:
 *   - 4-byte ASCII tag (e.g., "minm", "ceQn")
 *   - 4-byte big-endian unsigned integer length
 *   - Variable-length data
 *
 * Known tags are parsed according to the type registry in content-codes.ts.
 * Unknown tags fall back to heuristic detection.
 */
export function parseDaap(buf: Buffer): DaapEntry[] {
  const entries: DaapEntry[] = [];
  let offset = 0;

  while (offset + 8 <= buf.length) {
    const tag = buf.toString("ascii", offset, offset + 4);
    const length = buf.readUInt32BE(offset + 4);
    offset += 8;
    if (offset + length > buf.length) break;

    const data = buf.slice(offset, offset + length);
    const knownType = TAG_TYPES[tag];
    let children: DaapEntry[] | null = null;
    let value: number | string | { hex: string } | null = null;

    if (knownType === "container") {
      children = parseDaap(data);
    } else if (knownType) {
      // Parse using known type from registry
      value = parseByType(knownType, data, length);
    } else {
      // Unknown tag — try container detection, otherwise treat as raw hex
      if (length >= 8 && /^[a-zA-Z]/.test(data.toString("ascii", 0, 1))) {
        const childTag = data.toString("ascii", 0, 4);
        const childLen = data.readUInt32BE(4);
        if (/^[a-zA-Z]\w{3}$/.test(childTag) && childLen <= length - 8) {
          children = parseDaap(data);
        }
      }
      if (!children) {
        value = length > 0 ? { hex: data.toString("hex").toUpperCase() } : null;
      }
    }

    entries.push({ tag, children, value });
    offset += length;
  }

  return entries;
}

/** Parse a value using a known type from the registry. */
function parseByType(type: string, data: Buffer, length: number): number | string | { hex: string } | null {
  switch (type) {
    case "uint8":
      return length >= 1 ? data.readUInt8(0) : 0;
    case "int8":
      return length >= 1 ? data.readInt8(0) : 0;
    case "uint16":
      return length >= 2 ? data.readUInt16BE(0) : 0;
    case "uint32":
    case "date":
      return length >= 4 ? data.readUInt32BE(0) : 0;
    case "uint64":
      return { hex: data.toString("hex").toUpperCase() };
    case "string":
      return data.toString("utf8");
    case "version":
      return length >= 4 ? `${data.readUInt16BE(0)}.${data.readUInt16BE(2)}` : "0.0";
    default:
      return { hex: data.toString("hex").toUpperCase() };
  }
}

/** Find the first occurrence of a tag in the tree (depth-first). */
export function findTag(entries: DaapEntry[], tagName: string): DaapEntry["value"] | DaapEntry[] | undefined {
  for (const entry of entries) {
    if (entry.tag === tagName) return entry.children ?? entry.value;
    if (entry.children) {
      const found = findTag(entry.children, tagName);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}
