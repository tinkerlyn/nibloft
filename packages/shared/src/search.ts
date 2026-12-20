// The rule a full-text search follows, shared by the server's /api/search and the iPad's offline search so that the
// same words find the same pages in the same order. The SQL side of the rule (FTS5 with these settings) is in the
// server's migrations (pages_fts) and the iPad's search migration (replica_search).
import type { SearchResult } from "./pages.js";

/** At most this many characters of what was typed are searched. */
export const SEARCH_INPUT_MAX = 200;
/** At most this many words are searched; the others are ignored. */
export const SEARCH_WORDS_MAX = 12;
/** The FTS5 tokenizer of the indexes: Unicode letters and digits, case and accents folded. */
export const SEARCH_TOKENIZER = "unicode61 remove_diacritics 2";
/** BM25 weight of each column of a page in the index: a word in the title counts 8 times one in the content. */
export const SEARCH_WEIGHTS = { title: 8, body: 1, cells: 2 } as const;
/** Tokens in the extract shown under a result (FTS5 snippet). */
export const SEARCH_SNIPPET_TOKENS = 14;

/** FTS5 query from what the user typed: every word must appear, the last one may be unfinished. */
export function ftsQuery(input: string, rowTitles = false): string | null {
  const words = input
    .normalize("NFC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, SEARCH_WORDS_MAX);
  if (!words.length) return null;
  // For @ suggestions every word may be partial. Rank title matches before applying the candidate limit.
  if (rowTitles) return `title : (${words.map((w) => `"${w}"*`).join(" ")})`;
  return words.map((w, i) => `"${w}"${i === words.length - 1 ? "*" : ""}`).join(" ");
}

const MARK = /\u0001/;

/**
 * The extract shown under a page found by words, and where they were found, from the FTS5 snippets of its title, content
 * and cells (matched words between \u0001 and \u0002). Without a match in the content or cells, a row shows its values
 * and a page the start of its content.
 */
export function searchExtract(found: { kind: string; titleSnippet?: string; body?: string; cells?: string }): Pick<SearchResult, "snippet" | "match"> {
  const body = found.body ?? "";
  const cells = found.cells ?? "";
  if (MARK.test(body)) return { snippet: body, match: "content" };
  if (MARK.test(cells)) return { snippet: cells, match: "cells" };
  return {
    snippet: found.kind === "row" ? cells || body : body || cells,
    ...(found.titleSnippet && MARK.test(found.titleSnippet) ? { match: "title" as const } : {}),
  };
}
