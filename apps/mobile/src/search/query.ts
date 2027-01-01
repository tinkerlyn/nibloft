import {
  ftsQuery,
  hasSearchFilters,
  normalizeSearchText,
  SEARCH_INPUT_MAX,
  SEARCH_SNIPPET_TOKENS,
  searchExtract,
  searchFiltersSchema,
  type SearchFilters,
  type SearchResult,
} from "../reuse/search";
import { findRowKeys } from "../database/model/keyLookup";
import { keyMatchFits, savedSearchConditions } from "../library/searchFilters";
import { hasDocumentBody, resolvePageType } from "../reuse/sidebar";
import type { ReadTransaction, Replica, Task } from "../storage";
import type { PageFrame } from "../sync/types";
import type { IndexEntry } from "./indexing";
import { relevance } from "./relevance";
import { fold, markedText, type MatchRange } from "./text";

export const maxResults = 50;
/** Of the rows whose key only begins with what was typed, at most so many go before the matches of the words, as on the server. */
const longerKeys = 10;
/** Up to so many matches are put in the order of how well they match, as on the server (MATCHES in its search). */
const scoredMatches = 300;

/** `task`: a to-do without a block ID of its own, by its rank in the page (`Tasks` keys, packages/shared/src/tasks.ts). */
export type SearchLocator = { pageId: string; block?: string; find?: string; task?: number; file?: string; annotation?: string };
/** `databaseId`: of a row found by its key, which opens in its database. */
export type SearchHit = SearchResult & { databaseId?: string; locator: SearchLocator; titleMatches: MatchRange[]; excerpt: string; excerptMatches: MatchRange[] };

type Found = { page_id: string; rowid: number; frame: string; title_snippet?: string; title_marked?: string; body: string; cells: string };

export type SearchResponse = {
  status: "ready" | "updating" | "unavailable";
  hits: SearchHit[];
  /** The index is being rebuilt or caught up (after an update, a grant): some pages may not be found yet. */
  rebuilding: boolean;
  /** A Files search: file names and the text read from files are not on the device, so it finds no files by them. */
  filesNotOnDevice?: true;
};

/** Whether the input holds a word to search: a letter or a digit. */
export const hasSearchWords = (input: string) => ftsQuery(input.slice(0, SEARCH_INPUT_MAX)) !== null;

const unavailable: SearchResponse = { status: "unavailable", hits: [], rebuilding: false };

const documentScope = `
  (e.source <> 'document' OR EXISTS (
    SELECT 1 FROM download_pages d JOIN sync_catalog c ON c.singleton = 1
     AND d.generation = c.watermark ->> 'incarnation'
    WHERE d.page_id = e.page_id AND d.kind = 'document' AND d.body IS NOT NULL AND d.reason IS NOT 'body_unavailable'
      AND coalesce(f.frame ->> 'pageType', 'document') = 'document' AND f.frame ->> 'kind' <> 'database'
  ))`;

// The pages among `json_each(?)` whose indexed body comes from a current Document download: the fence every write of
// search_pages.body keeps (setPageBody), checked again when results are read.
const currentBodies = `SELECT j.value AS page_id FROM json_each(?) j
  JOIN download_pages d ON d.page_id = j.value JOIN sync_catalog c ON c.singleton = 1 AND d.generation = c.watermark ->> 'incarnation'
  JOIN sync_frames f ON f.key = 'page:' || j.value
  WHERE d.kind = 'document' AND d.body IS NOT NULL AND d.reason IS NOT 'body_unavailable'
    AND coalesce(f.frame ->> 'pageType', 'document') = 'document' AND f.frame ->> 'kind' <> 'database'`;

const snippet = (column: number) => `snippet(replica_search, ${column}, char(1), char(2), '…', ${SEARCH_SNIPPET_TOKENS})`;

/**
 * The web's search over what the device holds (src/search/README.md): the server's FTS5 query on one row per page with
 * the server's tokenizer, in the same order (bestMatches), with the same extracts. Without words, the filters list the most
 * recently changed pages.
 */
export async function querySearch(
  replica: Replica,
  input: string,
  { signal, limit = 20, filters: inputFilters }: { signal?: AbortSignal; limit?: number; filters?: SearchFilters } = {},
): Promise<SearchResponse> {
  const match = ftsQuery(input.slice(0, SEARCH_INPUT_MAX));
  const searchFilters = searchFiltersSchema.parse(inputFilters ?? {});
  const filtered = hasSearchFilters(searchFilters);
  const rules = savedSearchConditions(searchFilters);
  const count = Number.isFinite(limit) ? Math.min(maxResults, Math.max(0, Math.trunc(limit))) : maxResults;
  if ((!match && !filtered) || !count || signal?.aborted || replica.restoredFromBackup) return unavailable;

  const response = await replica
    .readSnapshot(
      function* (tx): Task<SearchResponse> {
        if (signal?.aborted) return unavailable;
        const [scope] = yield* tx.all<{ reset: string | null; rebuilding: number }>(
          `SELECT reset, EXISTS (SELECT 1 FROM search_backfill) AS rebuilding FROM sync_catalog WHERE NOT EXISTS (SELECT 1 FROM sync_recovery)`,
        );
        if (!scope || signal?.aborted) return unavailable;
        if (scope.reset !== null) return { status: "updating", hits: [], rebuilding: false };
        const rebuilding = scope.rebuilding > 0;
        // The web finds files by their name, the text read from them and their annotations (attachments_fts and
        // annotations_fts). None of these is on the device: a Files search with words finds nothing here, and says why.
        const files = searchFilters.kind === "file";
        const keyed = files ? [] : yield* keyHits(tx, input, searchFilters);
        if (signal?.aborted) return unavailable;
        const ready = (hits: SearchHit[]): SearchResponse => ({
          status: "ready",
          hits: keyed.length ? [...keyed, ...hits.filter(({ id }) => !keyed.some((hit) => hit.id === id))].slice(0, count) : hits,
          rebuilding,
          ...(files && { filesNotOnDevice: true as const }),
        });
        if (files && match) return ready([]);

        let found: Found[];
        if (!match) {
          // No words, only filters: the most recently changed first, with the start of their content.
          found = yield* tx.all<Found>(
            `SELECT e.page_id, e.id AS rowid, f.frame, substr(s.body, 1, 160) AS body, substr(s.cells, 1, 160) AS cells
             FROM replica_search_entries e JOIN sync_frames f ON f.key = 'page:' || e.page_id
             LEFT JOIN replica_search s ON s.rowid = e.id
             WHERE ${searchFilters.kind === "file" ? "e.source = 'annotation'" : "e.source = 'catalog'"} AND ${rules.sql}
             GROUP BY e.page_id ORDER BY f.frame ->> '$.library.updatedAt' DESC, e.page_id LIMIT ?`,
            [...rules.args, count],
          );
        } else {
          const best = yield* bestMatches(tx, match, input, filtered ? rules : undefined, count, signal);
          if (signal?.aborted) return unavailable;
          const frames = new Map(
            (best.length
              ? yield* tx.all<{ page_id: string; frame: string }>(
                  `SELECT j.value AS page_id, f.frame FROM json_each(?) j JOIN sync_frames f ON f.key = 'page:' || j.value`,
                  [JSON.stringify(best.map(({ page_id }) => page_id))],
                )
              : []
            ).map((row) => [row.page_id, row.frame]),
          );
          // A body counts only while its download is current. Every path that makes a download stale clears the body
          // in the same write; should one not, a page whose stale body matched is kept only if its title or cells match.
          if (signal?.aborted) return unavailable;
          const ids = JSON.stringify(best.map(({ page_id }) => page_id));
          const current = new Set(best.length ? (yield* tx.all<{ page_id: string }>(currentBodies, [ids])).map(({ page_id }) => page_id) : []);
          if (signal?.aborted) return unavailable;
          const stale = best.length
            ? new Set(
                (yield* tx.all<{ id: number }>(
                  "SELECT p.id FROM json_each(?) j JOIN search_pages p ON p.page_id = j.value WHERE p.body <> ''",
                  [ids],
                )).map(({ id }) => id),
              )
            : new Set<number>();
          for (const row of best) if (current.has(row.page_id)) stale.delete(row.rowid);
          if (signal?.aborted) return unavailable;
          const withoutBody = stale.size
            ? new Set(
                (yield* tx.all<{ rowid: number }>("SELECT rowid FROM replica_search WHERE replica_search MATCH ? AND +rowid IN (SELECT value FROM json_each(?))", [
                  `{title cells} : (${match})`,
                  JSON.stringify([...stale]),
                ])).map(({ rowid }) => rowid),
              )
            : new Set<number>();
          const ranked = best.flatMap((row) => {
            const frame = frames.get(row.page_id);
            if (!frame || (stale.has(row.rowid) && !withoutBody.has(row.rowid))) return [];
            return [{ ...row, frame, stale: stale.has(row.rowid) }];
          });
          if (signal?.aborted) return unavailable;
          // Extracts of the results kept, read in one pass over the matches ("+rowid": see EXTRACTS in the server's search).
          const extracts = new Map(
            (ranked.length
              ? yield* tx.all<{ rowid: number; title_snippet: string; title_marked: string; body: string; cells: string }>(
                  `SELECT rowid, ${snippet(0)} AS title_snippet, highlight(replica_search, 0, char(1), char(2)) AS title_marked,
                     ${snippet(1)} AS body, ${snippet(2)} AS cells
                   FROM replica_search WHERE replica_search MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`,
                  [match, JSON.stringify(ranked.map(({ rowid }) => rowid))],
                )
              : []
            ).map((row) => [row.rowid, row]),
          );
          found = ranked.map(({ stale: staleBody, ...row }) => ({ body: "", cells: "", ...row, ...extracts.get(row.rowid), ...(staleBody && { body: "" }) }));
        }
        if (signal?.aborted) return unavailable;
        if (!found.length) return ready([]);

        const paths = yield* pathsAbove(tx, Object.fromEntries(found.map(({ page_id, frame }) => [page_id, (JSON.parse(frame) as PageFrame).parentId])));

        const hits: SearchHit[] = [];
        for (const { frame, title_snippet, title_marked, body, cells } of found) {
          if (signal?.aborted) return unavailable;
          const { id, title, icon, kind, pageType } = JSON.parse(frame) as PageFrame;
          const { snippet: marked, match: where } = searchExtract({ kind, titleSnippet: title_snippet, body, cells });
          const excerpt = markedText(marked);
          // The web opens a Document at the first matched word of the extract (findHash) and its first block holding it.
          const find =
            where === "content" && hasDocumentBody({ kind, pageType }) ? /\u0001([^\u0002]+)\u0002/.exec(marked)?.[1]?.trim() || undefined : undefined;
          const location = find ? yield* passageOf(tx, id, find) : undefined;
          if (signal?.aborted) return unavailable;
          hits.push({
            id,
            title,
            icon,
            kind,
            pageType: resolvePageType(kind, pageType),
            path: paths.get(id) ?? [],
            ...(where && { match: where }),
            titleMatches: title_marked ? markedText(title_marked).matches : [],
            snippet: marked,
            excerpt: excerpt.text,
            excerptMatches: excerpt.matches,
            locator: { pageId: id, ...location, ...(find && { find }) },
          });
        }
        return ready(hits);
      },
      { signal },
    )
    .catch((error: unknown) => {
      if (!signal?.aborted) throw error;
      return unavailable;
    });
  return signal?.aborted || replica.restoredFromBackup ? unavailable : response;
}

/**
 * The pages matching the words and the filters, best first, in the server's order (findReadable and inOrder in its
 * search). Up to `scoredMatches` of them: by how well each one matches, then the newest. When there are more, the words
 * say little: a page whose title is what was typed first (the last word maybe unfinished), then those with all the words
 * in their title, then the others, the newest first in each. Equal ones come in the order they were created.
 */
function* bestMatches(
  tx: ReadTransaction,
  match: string,
  input: string,
  filters: { sql: string; args: (string | number)[] } | undefined,
  count: number,
  signal?: AbortSignal,
): Task<{ page_id: string; rowid: number }[]> {
  type Match = { page_id: string; rowid: number };
  // The index stays the outer loop: the words narrow more than the filters.
  const from = `FROM replica_search s CROSS JOIN search_pages p ON p.id = s.rowid CROSS JOIN sync_frames f ON f.key = 'page:' || p.page_id
    ${filters ? "JOIN replica_search_entries e ON e.id = p.id AND e.source = 'catalog'" : ""}
    WHERE replica_search MATCH ?${filters ? ` AND ${filters.sql}` : ""}`;
  const args = filters?.args ?? [];
  const newest = "f.frame ->> '$.library.updatedAt' DESC, p.created, p.space_row, p.page_id";
  // When each page was changed is in its frame, and takes longer to read than the match: only once it is known to count.
  const some = yield* tx.all<{ rowid: number }>(`SELECT s.rowid ${from} LIMIT ?`, [match, ...args, scoredMatches + 1]);
  if (signal?.aborted || !some.length) return [];
  if (some.length <= scoredMatches) {
    const rows = some.map(({ rowid }) => rowid);
    const matches = yield* tx.all<Match>(
      `SELECT p.page_id, p.id AS rowid FROM json_each(?) j CROSS JOIN search_pages p ON p.id = j.value
       CROSS JOIN sync_frames f ON f.key = 'page:' || p.page_id ORDER BY ${newest}`,
      [JSON.stringify(rows)],
    );
    if (signal?.aborted) return [];
    const scores = yield* relevance(tx, match, rows, signal);
    return matches.sort((a, b) => scores.get(b.rowid)! - scores.get(a.rowid)!).slice(0, count);
  }
  // SQLite can't fold a title as the server's mention_title does. With all the words in it and as many spaces as were
  // typed, few titles are left to compare here.
  const typed = normalizeSearchText(input.slice(0, SEARCH_INPUT_MAX).trim());
  const named = `title : (${match})`;
  const whole = (yield* tx.all<{ rowid: number; title: string }>(
    `SELECT s.rowid, p.title ${from} AND length(trim(p.title)) - length(replace(trim(p.title), ' ', '')) = ?`,
    [named, ...args, typed.split(" ").length - 1],
  )).filter(({ title }) => normalizeSearchText(title.trim()).startsWith(typed));
  if (signal?.aborted) return [];
  return yield* tx.all<Match>(
    `SELECT p.page_id, s.rowid ${from}
     ORDER BY s.rowid IN (SELECT value FROM json_each(?)) DESC, s.rowid IN (SELECT rowid FROM replica_search WHERE replica_search MATCH ?) DESC,
       ${newest} LIMIT ?`,
    [match, ...args, JSON.stringify(whole.map(({ rowid }) => rowid)), named, count],
  );
}

/** The rows that have or had exactly this key, in the copies on this iPad. */
export async function findItemsByKey(replica: Replica, key: string): Promise<SearchHit[]> {
  if (replica.restoredFromBackup) return [];
  return replica.readSnapshot(function* (tx) {
    const [scope] = yield* tx.all("SELECT 1 FROM sync_catalog WHERE reset IS NULL AND NOT EXISTS (SELECT 1 FROM sync_recovery)");
    return scope ? yield* keyHits(tx, key, {}, 0) : [];
  });
}

/** The titles of the pages above each page, from the top down, starting at the parent given for it. */
function* pathsAbove(tx: ReadTransaction, parents: Record<string, string | null | undefined>): Task<Map<string, string[]>> {
  const ancestors = yield* tx.all<{ id: string; title: string }>(
    `WITH RECURSIVE lineage(id, depth, frame) AS (
         SELECT j.key, 1, p.frame FROM json_each(?) j
         JOIN sync_frames p ON p.key = 'page:' || j.value
         UNION ALL
         SELECT a.id, a.depth + 1, p.frame FROM lineage a
         JOIN sync_frames p ON p.key = 'page:' || (a.frame ->> 'parentId')
         WHERE a.depth < 64
       ) SELECT id, frame ->> 'title' AS title FROM lineage ORDER BY depth DESC`,
    [JSON.stringify(parents)],
  );
  const paths = new Map<string, string[]>();
  for (const { id, title } of ancestors) {
    const path = paths.get(id) ?? [];
    path.push(title);
    paths.set(id, path);
  }
  return paths;
}

/**
 * The rows that the input names by their key (WEB-12), as the server puts them before the matches of the words. Only an
 * input that has the form of a key is looked up: any other search does none of this.
 */
function* keyHits(tx: ReadTransaction, input: string, filters: SearchFilters, longer = longerKeys): Task<SearchHit[]> {
  const found = yield* findRowKeys(tx, input, "", { longer });
  if (!found.length) return [];
  const spaces = new Map(
    (yield* tx.all<{ id: string; space: string }>(
      "SELECT f.frame ->> 'id' AS id, f.frame ->> 'workspaceId' AS space FROM json_each(?) j JOIN sync_frames f ON f.key = 'page:' || j.value",
      [JSON.stringify([...new Set(found.flatMap(({ databaseId, row }) => [databaseId, row.id]))])],
    )).map(({ id, space }) => [id, space]),
  );
  const kept = found.filter(({ databaseId, row }) => keyMatchFits(filters, { databaseId, row, workspaceId: spaces.get(databaseId) ?? spaces.get(row.id) }));
  const paths = yield* pathsAbove(tx, Object.fromEntries(kept.map(({ databaseId, row }) => [row.id, databaseId])));
  // No extract: none of the words were matched. What the row was found by is its key, which the result shows.
  return kept.map(({ databaseId, row, shown }) => ({
    id: row.id,
    databaseId,
    title: row.title,
    icon: row.icon,
    kind: "row" as const,
    pageType: resolvePageType("row", row.pageType),
    path: paths.get(row.id) ?? [],
    key: shown,
    titleMatches: [],
    snippet: "",
    excerpt: "",
    excerptMatches: [],
    locator: { pageId: row.id },
  }));
}

/**
 * The first indexed passage holding the word without case or accents, as the web's findText looks for it in the page's
 * blocks: passages keep their text folded the same way (indexEntries). Called only for a body hit of a current download
 * (currentBodies).
 */
function* passageOf(tx: ReadTransaction, pageId: string, find: string): Task<IndexEntry["locator"] | undefined> {
  const wanted = fold(find);
  if (!wanted) return;
  const [row] = yield* tx.all<{ locator: string | null }>(
    "SELECT locator FROM replica_search_entries WHERE page_id = ? AND source = 'document' AND instr(text, ?) > 0 ORDER BY id LIMIT 1",
    [pageId, wanted],
  );
  return row?.locator ? (JSON.parse(row.locator) as NonNullable<IndexEntry["locator"]>) : undefined;
}

export async function searchReplica(replica: Replica, input: string, options?: Parameters<typeof querySearch>[2]): Promise<SearchHit[]> {
  return (await querySearch(replica, input, options)).hits;
}

/** Read the located passage against the same grant and download scope used for the search hit. */
export async function readSearchPassage(replica: Replica, { pageId, block, find }: SearchLocator): Promise<string | undefined> {
  if (!block || replica.restoredFromBackup) return;
  const [entry] = await replica.read<{ original: string }>(
    `SELECT e.original FROM replica_search_entries e
     JOIN sync_frames f ON f.key = 'page:' || e.page_id
     JOIN sync_catalog c ON c.singleton = 1 AND c.reset IS NULL
     WHERE e.page_id = ? AND e.source = 'document' AND e.locator ->> 'block' = ?
       AND NOT EXISTS (SELECT 1 FROM sync_recovery) AND ${documentScope}
     ORDER BY (instr(e.original, ?) > 0) DESC, e.id LIMIT 1`,
    [pageId, block, find ?? ""],
  );
  if (!replica.restoredFromBackup) return entry?.original;
}
