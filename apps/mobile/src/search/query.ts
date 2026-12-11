import { searchFiltersSchema, hasSearchFilters, type SearchFilters } from "../reuse/search";
import { savedSearchConditions } from "../library/searchFilters";
import type { SearchResult } from "../reuse/search";
import { hasDocumentBody, resolvePageType } from "../reuse/sidebar";
import type { Replica, Task } from "../storage";
import type { PageFrame } from "../sync/types";
import type { IndexEntry } from "./indexing";
import { extract, fold, matchRanges, searchMask, type MatchRange } from "./text";

export const maxResults = 50;
// Short terms cannot use the trigram tokenizer. Bound covering-index scans even on a large replica.
const titleScan = 32_000;
const bodyScan = 32_000;
const candidateWindow = 1_024;

export type SearchLocator = { pageId: string; block?: string; find?: string; file?: string; annotation?: string };
export type SearchHit = SearchResult & { locator: SearchLocator; titleMatches: MatchRange[]; excerpt: string; excerptMatches: MatchRange[] };

type HitRow = { page_id: string; id: number; source: string; original: string; locator: string | null; frame: string };

export function searchTerms(input: string): string[] {
  return [
    ...new Set(
      fold(input.slice(0, 200))
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean)
        .slice(0, 12),
    ),
  ];
}

export type SearchResponse = {
  status: "ready" | "updating" | "unavailable";
  hits: SearchHit[];
  shortScanLimited: boolean;
};

const unavailable: SearchResponse = { status: "unavailable", hits: [], shortScanLimited: false };

const activityJoins = `LEFT JOIN sync_frames fav ON fav.key = 'favorite:' || e.page_id
  LEFT JOIN sync_frames recent ON recent.key = 'recent:' || e.page_id
  LEFT JOIN download_visits visit ON visit.page_id = e.page_id`;
const activity = `(fav.key IS NOT NULL) DESC,
  max(coalesce(unixepoch(recent.frame ->> 'visitedAt', 'subsec') * 1000, 0), coalesce(visit.opened_at, 0)) DESC`;
const bodySources = "e.source IN ('document', 'row', 'annotation')";
const documentScope = `
  (e.source <> 'document' OR EXISTS (
    SELECT 1 FROM download_pages d JOIN sync_catalog c ON c.singleton = 1
     AND d.generation = c.watermark ->> 'incarnation'
    WHERE d.page_id = e.page_id AND d.kind = 'document' AND d.body IS NOT NULL AND d.reason IS NOT 'body_unavailable'
      AND coalesce(f.frame ->> 'pageType', 'document') = 'document' AND f.frame ->> 'kind' <> 'database'
  ))`;

export async function querySearch(
  replica: Replica,
  input: string,
  { signal, limit = 20, filters: inputFilters }: { signal?: AbortSignal; limit?: number; filters?: SearchFilters } = {},
): Promise<SearchResponse> {
  const terms = searchTerms(input);
  const searchFilters = searchFiltersSchema.parse(inputFilters ?? {});
  const filtered = hasSearchFilters(searchFilters);
  const rules = savedSearchConditions(searchFilters);
  const grant = filtered ? "JOIN sync_frames f ON f.key = 'page:' || e.page_id" : "";
  const count = Number.isFinite(limit) ? Math.min(maxResults, Math.max(0, Math.trunc(limit))) : maxResults;
  if ((!terms.length && !filtered) || !count || signal?.aborted || replica.restoredFromBackup) return unavailable;
  const long = terms.filter((word) => [...word].length >= 3);
  const short = terms.filter((word) => !long.includes(word));
  const needle = fold(input.slice(0, 200)).trim();
  // searchTerms yields only lowercase letters and digits. FTS operators are uppercase.
  const match = long.join(" AND ");
  const shortMask = searchMask(short.join(""));
  const titleMask = searchMask(terms.join(""));
  const filters = short.map(() => "instr(e.text, ?) > 0").join(" AND ") || "1";

  const response = await replica
    .readSnapshot(
      function* (tx): Task<SearchResponse> {
        if (signal?.aborted) return unavailable;
        const [scope] = yield* tx.all<{ reset: string | null; large_catalog: number; large_body: number }>(
          `SELECT reset, CASE WHEN ? THEN EXISTS (
         SELECT 1 FROM replica_search_entries WHERE source = 'catalog' LIMIT 1 OFFSET ${titleScan}
       ) ELSE 0 END AS large_catalog, CASE WHEN ? THEN EXISTS (
         SELECT 1 FROM replica_search_entries WHERE source IN ('document', 'row', 'annotation') LIMIT 1 OFFSET ${bodyScan}
       ) ELSE 0 END AS large_body
       FROM sync_catalog WHERE NOT EXISTS (SELECT 1 FROM sync_recovery)`,
          [short.length > 0 ? 1 : 0, short.length > 0 ? 1 : 0],
        );
        if (!scope || signal?.aborted) return unavailable;
        if (scope.reset !== null) return { status: "updating", hits: [], shortScanLimited: false };
        let shortScanLimited = long.length === 0 && (scope.large_catalog > 0 || scope.large_body > 0);

        const picked = new Map<string, HitRow>();
        if (!terms.length) {
          const recent = yield* tx.all<HitRow>(
            `SELECT e.page_id, e.id, e.original, e.source, e.locator, f.frame
             FROM replica_search_entries e ${grant}
             WHERE ${searchFilters.kind === "file" ? "e.source = 'annotation'" : "e.source = 'catalog'"} AND ${rules.sql}
             GROUP BY e.page_id ORDER BY f.frame ->> '$.library.updatedAt' DESC, e.page_id LIMIT ?`,
            [...rules.args, count],
          );
          for (const row of recent) picked.set(row.page_id, row);
        }
        for (const section of ["title", "body"] as const) {
          if (!terms.length || picked.size >= count || signal?.aborted) break;
          const isTitle = section === "title";
          const sources = isTitle ? "e.source = 'catalog'" : bodySources;
          const preferredMatch = terms.map(() => "instr(e.text, ?) > 0").join(" AND ");
          const useTrigrams = long.length > 0;
          const mask = isTitle ? titleMask : shortMask;
          const ordinary = useTrigrams
            ? `SELECT e.id FROM replica_search s CROSS JOIN replica_search_entries e ON e.id = s.rowid ${grant}
           WHERE ${sources} AND ${rules.sql} AND ${isTitle ? "s.title_text" : "s.passage_text"} MATCH ? AND ${filters} ORDER BY s.rowid LIMIT ${candidateWindow}`
            : `SELECT scan.id FROM (
             SELECT e.id, e.search_mask FROM replica_search_entries e INDEXED BY search_entries_source
             WHERE ${sources} ORDER BY e.source, e.page_id, e.search_mask LIMIT ${isTitle ? titleScan : bodyScan}
           ) scan WHERE scan.search_mask & ? = ?
             AND EXISTS (SELECT 1 FROM replica_search_entries e ${grant} WHERE e.id = scan.id AND ${rules.sql} AND ${isTitle ? preferredMatch : filters})
           LIMIT ${candidateWindow}`;
          // Common substrings can have tens of thousands of hits. The ordinary candidate window
          // follows the index order. Exact matches have their own bounded window, and activity
          // is looked up only for the pages in those two windows.
          const candidates = yield* tx.all<HitRow>(
            `WITH ordinary AS MATERIALIZED (${ordinary}
         ), exact AS MATERIALIZED (
           SELECT e.id FROM replica_search_entries e ${grant} WHERE e.text = ? AND ${sources} AND ${rules.sql} LIMIT ${candidateWindow}
         ), eligible AS (
           SELECT id FROM ordinary UNION SELECT id FROM exact
         ), per_page AS MATERIALIZED (
           SELECT e.page_id, e.id, min(e.id | CASE WHEN e.text = ? THEN 0 ELSE 4611686018427387904 END) AS score
           FROM eligible h CROSS JOIN replica_search_entries e ON e.id = h.id
           WHERE e.page_id NOT IN (SELECT value FROM json_each(?))
           GROUP BY e.page_id
         )
         SELECT e.page_id, e.id, e.original, e.source, e.locator, f.frame
         FROM per_page h CROSS JOIN replica_search_entries e ON e.id = h.id
         JOIN sync_frames f ON f.key = 'page:' || e.page_id
         ${activityJoins}
         WHERE ${isTitle ? "1" : documentScope}
         ORDER BY h.score < 4611686018427387904 DESC, ${activity}, e.id
         LIMIT ?`,
            [
              ...(useTrigrams ? [...rules.args, match, ...short] : [mask, mask, ...rules.args, ...(isTitle ? terms : short)]),
              needle,
              ...rules.args,
              needle,
              JSON.stringify([...picked.keys()]),
              count - picked.size,
            ],
          );
          for (const row of candidates) picked.set(row.page_id, row);
        }
        if (terms.length > 1 && picked.size < count && !signal?.aborted) {
          // The web also finds words split between blocks or between a title and body.
          const allLong = long.length === terms.length;
          const anyTerm = terms.map(() => "instr(e.text, ?) > 0");
          if (!allLong && (scope.large_catalog > 0 || scope.large_body > 0)) shortScanLimited = true;
          if (signal?.aborted) return unavailable;
          const across = yield* tx.all<HitRow>(
            `WITH possible AS MATERIALIZED (
           SELECT e.id FROM ${
             allLong
               ? "replica_search s CROSS JOIN replica_search_entries e ON e.id = s.rowid"
               : `(
                   SELECT * FROM (SELECT e.id, e.text FROM replica_search_entries e
                     WHERE e.source = 'catalog' ORDER BY e.source, e.page_id, e.search_mask LIMIT ${titleScan})
                   UNION ALL
                   SELECT * FROM (SELECT e.id, e.text FROM replica_search_entries e
                     WHERE ${bodySources} ORDER BY e.source, e.page_id, e.search_mask LIMIT ${bodyScan})
                 ) e`
           }
           WHERE ${allLong ? "replica_search MATCH ?" : anyTerm.join(" OR ")}
           ORDER BY ${allLong ? "s.rowid" : "e.id"} LIMIT ${candidateWindow}
         ), per_page AS MATERIALIZED (
           SELECT e.page_id, min(CASE WHEN e.source <> 'catalog' THEN e.id END) AS id
           FROM possible p CROSS JOIN replica_search_entries e ON e.id = p.id
           JOIN sync_frames f ON f.key = 'page:' || e.page_id
           WHERE e.source IN ('catalog', 'document', 'row', 'annotation') AND ${documentScope} AND ${rules.sql}
             AND e.page_id NOT IN (SELECT value FROM json_each(?))
           GROUP BY e.page_id HAVING ${anyTerm.map((term) => "max(" + term + ")").join(" AND ")}
         )
         SELECT e.page_id, e.id, e.original, e.source, e.locator, f.frame
         FROM per_page h CROSS JOIN replica_search_entries e ON e.id = h.id
         JOIN sync_frames f ON f.key = 'page:' || e.page_id
         ${activityJoins}
         ORDER BY ${activity}, e.id LIMIT ?`,
            [...(allLong ? [long.join(" OR ")] : terms), ...rules.args, JSON.stringify([...picked.keys()]), ...terms, count - picked.size],
          );
          for (const row of across) picked.set(row.page_id, row);
        }
        if (signal?.aborted) return unavailable;
        if (!picked.size) return { status: "ready", hits: [], shortScanLimited };

        // Titles determine order, but a body match determines where the result opens.
        const titles = [...picked.values()].filter(({ source }) => source === "catalog").map(({ page_id }) => page_id);
        if (terms.length && titles.length) {
          const anyTerm = terms.map(() => "instr(e.text, ?) > 0").join(" OR ");
          const allTerms = terms.map(() => "instr(e.text, ?) > 0").join(" AND ");
          const passages = yield* tx.all<HitRow>(
            `SELECT e.page_id, e.id, e.original, e.source, e.locator, f.frame
         FROM json_each(?) j JOIN sync_frames f ON f.key = 'page:' || j.value
         JOIN replica_search_entries e ON e.id = (
           SELECT e.id FROM replica_search_entries e WHERE e.page_id = j.value AND ${bodySources}
             AND ${documentScope} AND ${rules.sql} AND (${anyTerm})
           ORDER BY (${allTerms}) DESC, e.id LIMIT 1
         )`,
            [JSON.stringify(titles), ...rules.args, ...terms, ...terms],
          );
          for (const row of passages) picked.set(row.page_id, row);
        }
        if (signal?.aborted) return unavailable;

        const ancestors = yield* tx.all<{ id: string; title: string }>(
          `WITH RECURSIVE lineage(id, depth, frame) AS (
         SELECT j.key, 1, p.frame FROM json_each(?) j
         JOIN sync_frames p ON p.key = 'page:' || j.value
         UNION ALL
         SELECT a.id, a.depth + 1, p.frame FROM lineage a
         JOIN sync_frames p ON p.key = 'page:' || (a.frame ->> 'parentId')
         WHERE a.depth < 64
       ) SELECT id, frame ->> 'title' AS title FROM lineage ORDER BY depth DESC`,
          [JSON.stringify(Object.fromEntries([...picked].map(([id, row]) => [id, (JSON.parse(row.frame) as PageFrame).parentId])))],
        );
        const paths = new Map<string, string[]>();
        for (const { id, title } of ancestors) {
          const path = paths.get(id) ?? [];
          path.push(title);
          paths.set(id, path);
        }
        const hits = [...picked.values()].map(({ frame, source, original, locator }): SearchHit => {
          const { id, title, icon, kind, pageType } = JSON.parse(frame) as PageFrame;
          const titleMatches = matchRanges(title, terms);
          const match = source === "catalog" ? "title" : source === "row" ? "cells" : "content";
          const ranges = source === "catalog" ? [] : matchRanges(original, terms);
          const excerpt = extract(source === "catalog" ? "" : original, ranges);
          const first = ranges[0];
          // The web's #find locator uses the first matched token in the passage.
          const word =
            first && [...original.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].find(({ index, 0: text }) => index <= first.from && index + text.length >= first.to)?.[0];
          const find = match === "content" && hasDocumentBody({ kind, pageType }) && first ? (word ?? original.slice(first.from, first.to)) : undefined;
          const location = locator ? (JSON.parse(locator) as NonNullable<IndexEntry["locator"]>) : undefined;
          return {
            id,
            title,
            icon,
            kind,
            pageType: resolvePageType(kind, pageType),
            path: paths.get(id) ?? [],
            match,
            titleMatches,
            snippet: excerpt.marked,
            excerpt: excerpt.text,
            excerptMatches: excerpt.matches,
            locator: { pageId: id, ...location, ...(find && { find }) },
          };
        });
        return { status: "ready", hits, shortScanLimited };
      },
      { signal },
    )
    .catch((error: unknown) => {
      if (!signal?.aborted) throw error;
      return unavailable;
    });
  return signal?.aborted || replica.restoredFromBackup ? unavailable : response;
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
     ORDER BY (instr(e.text, ?) > 0) DESC, e.id LIMIT 1`,
    [pageId, block, find ? fold(find) : ""],
  );
  if (!replica.restoredFromBackup) return entry?.original;
}
