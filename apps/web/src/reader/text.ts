import { ANNOTATION_LIMITS } from "@nibloft/shared";

/** Text of the pages, for quotes and "Find". Pure functions, tested in test/reader.test.ts. */

/** Spaces of all kinds as one, and no space at the ends. */
export const cleanQuote = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, ANNOTATION_LIMITS.quote);

/** Words before and after a quote, to find it again if the file changes. */
export const CONTEXT_CHARS = 40;
export function quoteContext(before: string, after: string): { prefix?: string; suffix?: string } {
  const prefix = before.replace(/\s+/g, " ").trimStart().slice(-CONTEXT_CHARS);
  const suffix = after.replace(/\s+/g, " ").trimEnd().slice(0, CONTEXT_CHARS);
  return { ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) };
}

/**
 * The text of a page as found by "Find": its pieces of text (the text layer's spans) one after the other, with a space
 * where a line ends without one. `starts[i]` is where piece i begins.
 */
export interface PageText {
  text: string;
  starts: number[];
}

export function pageText(items: { str: string; hasEOL?: boolean }[]): PageText {
  let text = "";
  const starts: number[] = [];
  for (const item of items) {
    starts.push(text.length);
    text += item.str;
    if (item.hasEOL && !/\s$/.test(item.str)) text += " ";
  }
  return { text, starts };
}

/** Letters compared without case or accents ("é" finds "e"), and each character of `text` where it came from. */
function folded(text: string): { folded: string; from: number[] } {
  let out = "";
  const from: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const space = /\s/.test(c);
    // A run of spaces is one.
    if (space && out.endsWith(" ")) continue;
    const f = space ? " " : c.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    for (let k = 0; k < f.length; k++) {
      out += f[k];
      from.push(i);
    }
  }
  return { folded: out, from };
}

const foldQuery = (q: string) => q.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

/** Where `query` is in `text`, as [start, end) of `text`; spaces match any run of spaces. */
export function findAll(text: string, query: string, limit = 1000): [number, number][] {
  const q = foldQuery(query);
  if (!q) return [];
  const { folded: hay, from } = folded(text);
  const out: [number, number][] = [];
  let at = hay.indexOf(q);
  while (at !== -1 && out.length < limit) {
    out.push([from[at]!, from[at + q.length - 1]! + 1]);
    at = hay.indexOf(q, at + Math.max(1, q.length));
  }
  return out;
}

/** The piece of text a position of `pageText` falls in, and where in it. */
export function pieceAt(page: PageText, offset: number): { piece: number; at: number } {
  const { starts } = page;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { piece: lo, at: offset - (starts[lo] ?? 0) };
}
