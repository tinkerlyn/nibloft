import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { and, asc, eq, sql } from "drizzle-orm";
import {
  atLeast,
  documentPageReferenceIds,
  editedSinceTime,
  ftsQuery,
  hasSearchFilters,
  normalizeSearchText,
  savedSearchInput,
  searchFiltersSchema,
  t,
  type SearchDatabase,
  type SearchFilters,
  type SearchResult,
  resolvePageType,
  SEARCH_INPUT_MAX,
  SEARCH_SNIPPET_TOKENS,
  SEARCH_TOKENIZER,
  SEARCH_WEIGHTS,
  searchExtract,
  updateSavedSearchInput,
  type DatabaseProperty,
  type PageRole,
} from "@nibloft/shared";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { getPageChains, memberWorkspaceIds, pageReader, pageRolesFromChains, pagesOutsideSpaces, partsOf, sharedSpaces } from "../permissions.js";
import { readablePageLabels } from "../item-links.js";
import { currentTokenScope, scopeAllows } from "../api-tokens.js";
import { pages, savedSearches } from "../db/schema.js";
import { MAX_SAVED_SEARCHES, toSavedSearch } from "../saved-searches.js";
import type { Db } from "../db/index.js";
import { cellsTexts, refreshCellsText } from "../search-index.js";
import { canReadAs, listProperties } from "../databases.js";
import { limitedColumns, narrowedToRow } from "../narrowing.js";
import { findByKey } from "../key-lookup.js";
import { parseItemKey } from "@nibloft/shared/row-keys";
import { prosemirrorToText, type ProseMirrorNode } from "../collab.js";

// The query and the extract follow the rule shared with the iPad's offline search (packages/shared/src/search.ts).
export { ftsQuery };

const CANDIDATES = 300;
/** Up to this many pages in reach, full-text matches are checked against their list first (see reach). */
const FEW_PAGES = 5000;

/** Reads the filters from the query string; unknown values are refused (400). */
function readFilters(query: Record<string, unknown>): SearchFilters {
  const raw: Record<string, string> = {};
  for (const key of ["workspaceId", "kind", "databaseId", "authorId", "editedSince"] as const) {
    const v = query[key];
    if (typeof v === "string" && v !== "") raw[key] = v;
  }
  return parseBody(searchFiltersSchema, raw);
}

/** SQL conditions for the filters, on pages `p` (and, for files, attachments `a`). */
function conditions(filters: SearchFilters, forFiles: boolean): { where: string; params: unknown[] } {
  const where: string[] = ["p.deleted_at IS NULL"];
  const params: unknown[] = [];
  if (filters.workspaceId) {
    where.push("p.workspace_id = ?");
    params.push(filters.workspaceId);
  }
  if (filters.kind && filters.kind !== "file" && !forFiles) {
    where.push("p.kind = ?");
    params.push(filters.kind);
  }
  if (filters.databaseId) {
    where.push("p.parent_id = ? AND p.kind = 'row'");
    params.push(filters.databaseId);
  }
  if (filters.authorId) {
    where.push(forFiles ? "a.created_by = ?" : "p.created_by = ?");
    params.push(filters.authorId);
  }
  if (filters.editedSince) {
    const since = editedSinceTime(filters.editedSince);
    if (since !== null) {
      where.push(forFiles ? "a.created_at >= ?" : "p.updated_at >= ?");
      params.push(since);
    }
  }
  return { where: where.join(" AND "), params };
}

type Row = {
  id: string;
  title: string;
  icon: string | null;
  kind: "page" | "database" | "row" | "block";
  pageType: string | null;
  parentId?: string | null;
  /** Which full-text table the row was found in, and its row there: the extract is read from it once the row is kept. */
  fts?: "pages" | "files" | "notes";
  ftsRowid?: number;
  /** Found in a synced block: the row is the page holding it. */
  inBlock?: boolean;
  /** Found by its key: what it shows as its key today. */
  key?: string;
  body?: string;
  cells?: string;
  titleSnippet?: string;
  snippet?: string;
  score: number;
  updatedAt: number;
  fileId?: string;
  fileName?: string;
  annotationId?: string;
  annotationPage?: number;
  annotationKind?: string;
  annotationColor?: string;
};

/**
 * The pages a user may be able to read, as SQL on pages `p`: the condition, the CTE it needs and their named
 * parameters. They are the pages of the spaces the user is in, and the pages shared with them (or with one of their
 * groups) with their subpages, within the spaces of the token the request was made with, if any. It is a superset (a
 * shared page may be in the trash, for instance): the permission check of each result stays the final gate.
 *
 * The full-text queries are narrowed with it before they rank and keep their best candidates, so that on an instance
 * shared by many people, the pages of others can't crowd out the user's own.
 */
function reach(db: Db, userId: string) {
  const token = currentTokenScope();
  const spaces = memberWorkspaceIds(db, userId).filter((id) => scopeAllows(id));
  const params = {
    // Read once: worked out in each of the statements below, it would cost them more than the rest of their preparation.
    reachPages: JSON.stringify(pagesOutsideSpaces(db, userId, spaces)),
    reachSpaces: JSON.stringify(spaces),
    reachToken: token ? JSON.stringify(token.workspaceIds) : null,
  };
  const cte = `WITH RECURSIVE
    reach_shared(id) AS (
      SELECT value FROM json_each(@reachPages)
      UNION
      SELECT c.id FROM pages c JOIN reach_shared r ON c.parent_id = r.id
    ),
    reach_ids(id) AS (SELECT id FROM pages WHERE workspace_id IN (SELECT value FROM json_each(@reachSpaces)) UNION ALL SELECT id FROM reach_shared)`;
  let few: boolean | undefined;
  return {
    cte,
    where: `(p.workspace_id IN (SELECT value FROM json_each(@reachSpaces)) OR p.id IN reach_shared)
            AND (@reachToken IS NULL OR p.workspace_id IN (SELECT value FROM json_each(@reachToken)))`,
    /**
     * For a full-text query: the pages in reach checked on the page id the full-text table holds, before the page is
     * read, which is most of the work for a common word on a large instance. Only when they are few (counted on the
     * index of spaces): when many (one organisation per instance), listing them would cost more than it saves.
     */
    early(pageIdColumn: string): string {
      few ??=
        (
          db.$client
            .prepare(
              `${cte} SELECT (SELECT count(*) FROM pages WHERE workspace_id IN (SELECT value FROM json_each(@reachSpaces))) + (SELECT count(*) FROM reach_shared) AS n`,
            )
            .get(params) as { n: number }
        ).n <= FEW_PAGES;
      return few ? `AND ${pageIdColumn} IN reach_ids` : "";
    },
    params,
    /**
     * Whether they have a part of a database. How often a word occurs in the whole index would then move their results when a
     * row changes that they can't read: theirs are in an order that depends on what they read alone (see theirOrder). Not
     * for whoever reads all of the database and has a share of a project besides.
     */
    part: partsOf(db, userId).size > 0,
    /** The spaces holding pages in reach (a superset). */
    spaceIds(): string[] {
      return [...new Set([...spaces, ...sharedSpaces(db, userId).filter((id) => scopeAllows(id))])];
    },
  };
}

type Reach = ReturnType<typeof reach>;

/** Whoever has a part of a database finds what has the words in its title or name first, and the newest first within that. */
const theirOrder = (table: string, title: string, updated: string) =>
  `(f.rowid NOT IN (SELECT rowid FROM ${table} WHERE ${table} MATCH '${title} : (' || @words || ')')) * 1e15 - ${updated}`;

/** Pages and files matching the words and the filters, among those in reach, best first, before the permission check. */
function findCandidates(db: Db, query: string | null, filters: SearchFilters, scope: Reach, rowTitle?: string): Row[] {
  const client = db.$client;
  const wantPages = filters.kind !== "file";
  const wantFiles = !filters.kind || filters.kind === "file";
  let rows: Row[] = [];
  let files: Row[] = [];
  let notes: Row[] = [];
  // The full-text table stays the outer loop (CROSS JOIN): the words narrow more than the rest. Extracts are read
  // later, for the results kept only (withExtracts).
  if (query) {
    if (wantPages) {
      const c = conditions(filters, false);
      // Even a title-only BM25 score penalizes a long body. Promote exact mentions before the candidate cap.
      const order = rowTitle ? "(mention_title(p.title) = @rowTitle) DESC, score, f.rowid" : "score";
      rows = client
        .prepare(
          `${scope.cte}
           SELECT 'pages' AS fts, f.rowid AS ftsRowid, f.page_id AS id, p.title, p.icon, p.kind, p.page_type AS pageType, p.parent_id AS parentId,
                  p.updated_at AS updatedAt, ${scope.part ? theirOrder("pages_fts", "title", "p.updated_at") : `bm25(pages_fts, 0, ${SEARCH_WEIGHTS.title}, ${SEARCH_WEIGHTS.body}, ${SEARCH_WEIGHTS.cells})`} AS score
             FROM pages_fts f CROSS JOIN pages p ON p.id = f.page_id
            WHERE pages_fts MATCH ? ${scope.early("f.page_id")} AND ${c.where} AND ${scope.where}
            ORDER BY ${order}
            LIMIT ${CANDIDATES}`,
        )
        .all({ ...scope.params, rowTitle, words: query }, query, ...c.params) as Row[];
      if (rowTitle) return rows; // No files to merge for mentions. Keep the exact matches first.
    }
    // Matches in attached files (their name, or the text read from them) lead to the page holding the file.
    if (wantFiles) {
      const c = conditions(filters, true);
      files = client
        .prepare(
          `${scope.cte}
           SELECT 'files' AS fts, f.rowid AS ftsRowid, p.id, p.title, p.icon, p.kind, p.page_type AS pageType, p.parent_id AS parentId, p.updated_at AS updatedAt,
                  f.attachment_id AS fileId, a.filename AS fileName,
                  ${scope.part ? theirOrder("attachments_fts", "filename", "a.created_at") : "bm25(attachments_fts, 0, 0, 4, 1)"} AS score
             FROM attachments_fts f CROSS JOIN attachments a ON a.id = f.attachment_id JOIN pages p ON p.id = a.page_id
            WHERE attachments_fts MATCH ? ${scope.early("f.page_id")} AND ${c.where} AND ${scope.where}
            ORDER BY score
            LIMIT ${CANDIDATES}`,
        )
        .all({ ...scope.params, words: query }, query, ...c.params) as Row[];
      // And in annotations of those files (the passage marked, the comment): the reader opens at the annotation. The
      // author and date filters are then the annotation's.
      const where = c.where.replace("a.created_by", "n.created_by").replace("a.created_at", "n.updated_at");
      notes = client
        .prepare(
          `${scope.cte}
           SELECT 'notes' AS fts, f.rowid AS ftsRowid, p.id, p.title, p.icon, p.kind, p.page_type AS pageType, p.parent_id AS parentId, p.updated_at AS updatedAt,
                  a.id AS fileId, a.filename AS fileName, n.id AS annotationId, n.page AS annotationPage, n.kind AS annotationKind,
                  n.color AS annotationColor, ${scope.part ? "1e15 - n.updated_at" : "bm25(annotations_fts)"} AS score
             FROM annotations_fts f CROSS JOIN file_annotations n ON n.id = f.annotation_id JOIN attachments a ON a.id = n.attachment_id
                  JOIN pages p ON p.id = a.page_id
            WHERE annotations_fts MATCH ? AND n.deleted_at IS NULL AND ${where} AND ${scope.where}
            ORDER BY score
            LIMIT ${CANDIDATES}`,
        )
        .all(scope.params, query, ...c.params) as Row[];
    }
    return [...rows, ...files, ...notes].sort((a, b) => a.score - b.score);
  }

  // No words, only filters: the most recently changed first.
  if (wantPages) {
    const c = conditions(filters, false);
    rows = client
      .prepare(
        `${scope.cte}
         SELECT p.id, p.title, p.icon, p.kind, p.page_type AS pageType, p.parent_id AS parentId, p.updated_at AS updatedAt, -p.updated_at AS score,
                substr(coalesce(p.content_text, ''), 1, 160) AS body, substr(coalesce(p.cells_text, ''), 1, 160) AS cells
           FROM pages p
          WHERE ${c.where} AND p.template = 0 AND p.kind <> 'block' AND ${scope.where}
          ORDER BY p.updated_at DESC
          LIMIT ${CANDIDATES}`,
      )
      .all(scope.params, ...c.params) as Row[];
  }
  if (wantFiles) {
    const c = conditions(filters, true);
    files = client
      .prepare(
        `${scope.cte}
         SELECT p.id, p.title, p.icon, p.kind, p.page_type AS pageType, p.parent_id AS parentId, p.updated_at AS updatedAt, a.id AS fileId, a.filename AS fileName,
                -a.created_at AS score, '' AS snippet
           FROM attachments a JOIN pages p ON p.id = a.page_id
          WHERE ${c.where} AND ${scope.where}
          ORDER BY a.created_at DESC
          LIMIT ${CANDIDATES}`,
      )
      .all(scope.params, ...c.params) as Row[];
  }
  return [...rows, ...files].sort((a, b) => a.score - b.score);
}

/** Of the items whose key only begins with what was typed, at most so many go before the matches of the words. */
const LONGER_KEYS = 10;

/**
 * The items that what was typed names by their key, among those the filters keep, the key itself first. They come before
 * the matches of the words. Only a text that has the form of a key is looked up: an ordinary search does none of this.
 */
function keyCandidates(db: Db, userId: string, input: string, filters: SearchFilters, scope: Reach): Row[] {
  if (filters.kind === "file" || !parseItemKey(input)) return [];
  const found = findByKey(db, userId, input, { longer: LONGER_KEYS, outside: scope.params.reachPages });
  if (!found.length) return [];
  const c = conditions(filters, false);
  // No extract: none of the words of a text were matched. What an item is found by here is its key, which the result shows.
  const kept = db.$client
    .prepare(
      `${scope.cte}
       SELECT p.id, p.title, p.icon, p.kind, p.page_type AS pageType, p.parent_id AS parentId, p.updated_at AS updatedAt, 0 AS score
         FROM pages p
        WHERE p.id IN (SELECT value FROM json_each(?)) AND ${c.where} AND ${scope.where}`,
    )
    .all(scope.params, JSON.stringify(found.map(({ id }) => id)), ...c.params) as Row[];
  const byId = new Map(kept.map((row) => [row.id, row]));
  return found.flatMap(({ id, shown }) => (byId.has(id) ? [{ ...byId.get(id)!, key: shown }] : []));
}

// The extracts of the results kept, read in one pass over the matches of each table: "+rowid" keeps SQLite from looking
// up the rows one by one, each lookup going through all the matches of a word's prefix again.
const EXTRACTS = {
  pages: `SELECT rowid AS ftsRowid, snippet(pages_fts, 1, char(1), char(2), '…', ${SEARCH_SNIPPET_TOKENS}) AS titleSnippet,
                 snippet(pages_fts, 2, char(1), char(2), '…', ${SEARCH_SNIPPET_TOKENS}) AS body, snippet(pages_fts, 3, char(1), char(2), '…', ${SEARCH_SNIPPET_TOKENS}) AS cells
            FROM pages_fts WHERE pages_fts MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`,
  files: `SELECT rowid AS ftsRowid, snippet(attachments_fts, 3, char(1), char(2), '…', ${SEARCH_SNIPPET_TOKENS}) AS snippet
            FROM attachments_fts WHERE attachments_fts MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`,
  notes: `SELECT rowid AS ftsRowid, snippet(annotations_fts, 2, char(1), char(2), '…', ${SEARCH_SNIPPET_TOKENS}) AS snippet
            FROM annotations_fts WHERE annotations_fts MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`,
};

/** The candidates kept, with their extracts where the words are marked. */
function withExtracts(db: Db, query: string, kept: Row[]): Row[] {
  const found = new Map<string, Partial<Row>>();
  for (const fts of ["pages", "files", "notes"] as const) {
    const rowids = kept.filter((r) => r.fts === fts).map((r) => r.ftsRowid);
    if (!rowids.length) continue;
    for (const e of db.$client.prepare(EXTRACTS[fts]).all(query, JSON.stringify(rowids)) as (Partial<Row> & { ftsRowid: number })[]) {
      found.set(`${fts}:${e.ftsRowid}`, e);
    }
  }
  return kept.map((r) => ({ ...r, ...found.get(`${r.fts}:${r.ftsRowid}`) }));
}

/**
 * cells_text is one text for everybody who may read a row, with every column. Somebody without a role on the database
 * isn't sent all of them: the rows among the candidates where what they are sent reads otherwise, with that text.
 */
function partCells(db: Db, userId: string, candidates: Row[], roleOf: (userId: string, pageId: string) => PageRole | null) {
  const rows = candidates.filter((row) => row.kind === "row" && !row.fileId && row.parentId && !roleOf(userId, row.parentId));
  if (!rows.length) return [];
  const stored = db.$client
    .prepare<[string], { id: string; databaseId: string; title: string; props: string | null; body: string | null; cells: string | null }>(
      `SELECT id, parent_id AS databaseId, title, props, content_text AS body, cells_text AS cells
         FROM pages WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(rows.map(({ id }) => id)));
  // Only where the layout limits a column that is in the text can anybody be sent less of it.
  const columns = new Map<string, { all: DatabaseProperty[]; limited: boolean }>();
  const of = (databaseId: string) => {
    let found = columns.get(databaseId);
    if (!found) {
      const all = listProperties(db, databaseId);
      columns.set(databaseId, (found = { all, limited: limitedColumns(db, databaseId, all.filter(({ type }) => type === "unique_id")).size > 0 }));
    }
    return found;
  };
  // One reader for all the rows: what they have of a database is read once.
  const canRead = canReadAs(db, userId);
  const narrowed = stored.filter((row) => of(row.databaseId).limited);
  const theirs = narrowed.map((row) => {
    const { all } = of(row.databaseId);
    const part = narrowedToRow(db, userId, row.databaseId, row.id, roleOf(userId, row.id)!, { canRead, properties: all });
    const sent = new Set(part.properties.map(({ id }) => id));
    return { id: row.id, props: JSON.parse(row.props ?? "null") as Record<string, unknown> | null, properties: all.filter(({ id }) => sent.has(id)) };
  });
  const texts = cellsTexts(db, theirs);
  return narrowed.flatMap(({ id, title, body, cells }) => (texts.get(id) === (cells ?? "") ? [] : [{ id, title, body: body ?? "", cells: texts.get(id)! }]));
}

/**
 * Recheck matches and make snippets from the reader's text, where it reads otherwise than in the index: links to a page
 * this person may not see, one renamed since the text was saved or an item with a key, and columns of a row that they
 * aren't sent.
 */
function readerExtracts(db: Db, userId: string, query: string | null, candidates: Row[], roleOf: (userId: string, pageId: string) => PageRole | null) {
  const client = db.$client;
  const ids = candidates.filter((row) => !row.fileId).map((row) => row.id);
  const documents = client.prepare<[string], { id: string; title: string; json: string; indexed: string | null; cells: string | null }>(`
    SELECT id, title, content_json AS json, content_text AS indexed, cells_text AS cells FROM pages
    WHERE id IN (SELECT value FROM json_each(?))
      AND (instr(content_json, '"pageLink"') > 0 OR instr(content_json, '"pageMention"') > 0)
  `,
    )
    .all(JSON.stringify(ids))
    .map(({ json, ...r }) => {
      const body = JSON.parse(json) as ProseMirrorNode;
      return { ...r, body, references: documentPageReferenceIds(body) };
    });
  const labels = readablePageLabels(
    db,
    userId,
    documents.flatMap(({ references }) => [...references]),
  );
  const affected = new Map(
    documents
      .map(({ id, title, body, indexed, cells }) => ({
        id,
        title,
        indexed,
        body: prosemirrorToText(body, (page) => labels.get(page)).trim(),
        cells: cells ?? "",
      }))
      .filter(({ body, indexed }) => body !== indexed)
      .map(({ id, title, body, cells }) => [id, { id, title, body, cells }]),
  );
  for (const row of partCells(db, userId, candidates, roleOf)) affected.set(row.id, { ...row, body: affected.get(row.id)?.body ?? row.body });
  const redacted = [...affected.values()];
  const extracts = new Map<string, Partial<Row>>();

  if (query && redacted.length) {
    // One scratch index per batch, with the tokenizer and snippet settings of pages_fts.
    client.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS temp.reader_extract_fts USING fts5(id UNINDEXED, title, body, cells, tokenize = '${SEARCH_TOKENIZER}')`);
    try {
      const placeholders = redacted.map(() => "(?, ?, ?, ?)").join(", ");
      client.prepare(`INSERT INTO temp.reader_extract_fts (id, title, body, cells) VALUES ${placeholders}`)
        .run(...redacted.flatMap(({ id, title, body, cells }) => [id, title, body, cells]));
      for (const { id, ...extract } of client.prepare<[string], Partial<Row> & { id: string }>(`
        SELECT id, snippet(reader_extract_fts, 1, char(1), char(2), '…', ${SEARCH_SNIPPET_TOKENS}) AS titleSnippet,
               snippet(reader_extract_fts, 2, char(1), char(2), '…', ${SEARCH_SNIPPET_TOKENS}) AS body,
               snippet(reader_extract_fts, 3, char(1), char(2), '…', ${SEARCH_SNIPPET_TOKENS}) AS cells
        FROM temp.reader_extract_fts WHERE reader_extract_fts MATCH ?
      `).all(query)) extracts.set(id, extract);
    } finally {
      client.exec("DELETE FROM temp.reader_extract_fts");
    }
  }

  return (row: Row): Row | null => {
    const own = !row.fileId ? affected.get(row.id) : undefined;
    if (!own) return row;
    const start = (text: string) => [...text.replace(/\s+/g, " ")].slice(0, 160).join("");
    if (!query) return { ...row, body: start(own.body), cells: start(own.cells) };
    const extract = extracts.get(row.id);
    return extract ? { ...row, ...extract, fts: undefined } : null;
  };
}

/** The extract shown under a result, and where the words were found. */
function describe(r: Row): Pick<SearchResult, "snippet" | "match"> {
  if (r.fileId) return { snippet: r.snippet ?? "" };
  return searchExtract(r);
}

export const searchRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;
  db.$client.function("mention_title", { deterministic: true }, (title: string) => normalizeSearchText(title.trim()));

  // Full-text search over titles, content, values of database rows and attached files, limited to pages the user
  // can read. Filters: workspaceId, kind (page, database, row, file), databaseId, authorId, editedSince.
  // Without words, the filters alone list the most recently changed pages.
  app.get<{ Querystring: Record<string, string | undefined> }>("/", async (req) => {
    const user = requireUser(req);
    const filters = readFilters(req.query);
    const rowTitles = filters.kind === "row" && req.query.rowTitles === "1";
    const input = String(req.query.q ?? "").slice(0, SEARCH_INPUT_MAX);
    const query = ftsQuery(input, rowTitles);
    if (!query && (rowTitles || !hasSearchFilters(filters))) return { results: [] };
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const scope = reach(db, user.id);
    // Rows changed a moment ago are found at once, without waiting for the background indexer: those in reach.
    if (!rowTitles) refreshCellsText(db, 2000, scope.spaceIds());
    const merged = [
      ...keyCandidates(db, user.id, input, filters, scope),
      ...findCandidates(db, query, filters, scope, rowTitles ? normalizeSearchText(input.trim()) : undefined),
    ];

    const kept: Row[] = [];
    const paths: string[][] = [];
    const seen = new Set<string>();
    const batchSize = 50;
    for (let offset = 0; offset < merged.length && kept.length < limit; offset += batchSize) {
      const batch = merged.slice(offset, offset + batchSize);
      const chains = getPageChains(db, batch.map(({ id }) => id));
      const allChains = new Map(chains);
      for (const chain of chains.values()) {
        for (const [index, page] of chain.entries()) {
          if (!allChains.has(page.id)) allChains.set(page.id, chain.slice(index));
        }
      }
      const roleOf = pageRolesFromChains(db, [user.id], allChains);
      const readable = batch.filter((row) => atLeast(roleOf(user.id, row.id), "viewer"));
      // Row suggestions never read content, references or cells and never return an extract.
      const readerExtract = rowTitles ? (row: Row) => row : readerExtracts(db, user.id, query, readable, roleOf);
      for (const found of readable) {
        const source = chains.get(found.id)!;
        // Words found in a synced block lead to the page where it lives.
        const host = found.kind === "block" && found.parentId && roleOf(user.id, found.parentId)
          ? db.select({ id: pages.id, title: pages.title, icon: pages.icon, kind: pages.kind, pageType: pages.pageType })
              .from(pages).where(eq(pages.id, found.parentId)).get()
          : undefined;
        if (found.kind === "block" && (!host || host.kind === "block")) continue;
        const id = host?.id ?? found.id;
        const key = found.annotationId ? `a:${found.annotationId}` : (found.fileId ?? id);
        if (seen.has(key)) continue;
        // Found by its key, not by words its text would have to hold for this reader. It has no extract of the text.
        const projected = found.key ? found : readerExtract(found);
        if (!projected) continue;
        seen.add(key);
        const parents = source.slice(host ? 2 : 1).filter((page) => atLeast(roleOf(user.id, page.id), "viewer"));
        kept.push(host ? { ...projected, ...host, inBlock: true } : projected);
        paths.push(parents.map((page) => page.title || t("common.untitled")).reverse());
        if (kept.length >= limit) break;
      }
    }
    const results: SearchResult[] = (query && !rowTitles ? withExtracts(db, query, kept) : kept).map((r, i) => ({
      id: r.id,
      title: r.title,
      icon: r.icon,
      kind: r.kind as SearchResult["kind"],
      pageType: resolvePageType(r.kind as SearchResult["kind"], r.pageType),
      path: paths[i]!,
      ...(r.key ? { key: r.key } : {}),
      // A synced block's title isn't its page's.
      ...describe(r.inBlock ? { ...r, titleSnippet: undefined } : r),
      updatedAt: new Date(r.updatedAt).toISOString(),
      ...(r.fileId ? { file: { id: r.fileId, name: r.fileName! } } : {}),
      ...(r.annotationId ? { annotation: { id: r.annotationId, page: r.annotationPage!, kind: r.annotationKind!, color: r.annotationColor! } } : {}),
    }));
    return { results };
  });

  // The databases the user can read, for the database filter.
  app.get("/databases", async (req) => {
    const user = requireUser(req);
    const scope = reach(db, user.id);
    // Those of the user's spaces, from their index, then those shared with them, by id: never every database there is.
    const columns = "p.id, p.title, p.icon, p.workspace_id AS workspaceId, p.rowid AS made";
    const wanted = `p.kind IN ('page', 'database') AND p.kind = 'database' -- both: the first is the condition of pages_tree_idx
                    AND p.deleted_at IS NULL AND p.template = 0 AND ${scope.where}`;
    const rows = db.$client
      .prepare(
        `${scope.cte}
         SELECT id, title, icon, workspaceId FROM (
           SELECT ${columns} FROM pages p WHERE ${wanted} AND p.workspace_id IN (SELECT value FROM json_each(@reachSpaces))
           UNION
           SELECT ${columns} FROM reach_shared r CROSS JOIN pages p ON p.id = r.id WHERE ${wanted}
         ) ORDER BY title COLLATE NOCASE, workspaceId, made LIMIT 2000`,
      )
      .all(scope.params) as SearchDatabase[];
    const canRead = pageReader(db, user.id, rows.map((d) => d.id));
    return { databases: rows.filter((d) => canRead(d.id)).slice(0, 500) };
  });

  // Saved searches: the user's own, by name.
  app.get("/saved", async (req) => {
    const user = requireUser(req);
    const rows = db
      .select()
      .from(savedSearches)
      .where(eq(savedSearches.userId, user.id))
      .orderBy(asc(sql`${savedSearches.name} COLLATE NOCASE`))
      .all();
    return { searches: rows.map(toSavedSearch) };
  });

  app.post("/saved", async (req, reply) => {
    const user = requireUser(req);
    const input = parseBody(savedSearchInput, req.body);
    const count = db.$client.prepare(`SELECT count(*) AS n FROM saved_searches WHERE user_id = ?`).get(user.id) as { n: number };
    // Saving under an existing name replaces that search.
    const existing = db
      .select()
      .from(savedSearches)
      .where(and(eq(savedSearches.userId, user.id), sql`${savedSearches.name} = ${input.name} COLLATE NOCASE`))
      .get();
    if (existing) {
      db.update(savedSearches).set({ name: input.name, query: input.query, filters: input.filters }).where(eq(savedSearches.id, existing.id)).run();
      return toSavedSearch(db.select().from(savedSearches).where(eq(savedSearches.id, existing.id)).get()!);
    }
    if (count.n >= MAX_SAVED_SEARCHES) throw new HttpError(400, "too_many_saved_searches", t("search.tooManySaved", { count: MAX_SAVED_SEARCHES }));
    const id = randomUUID();
    db.insert(savedSearches).values({ id, userId: user.id, name: input.name, query: input.query, filters: input.filters }).run();
    reply.code(201);
    return toSavedSearch(db.select().from(savedSearches).where(eq(savedSearches.id, id)).get()!);
  });

  app.patch<{ Params: { id: string } }>("/saved/:id", async (req) => {
    const user = requireUser(req);
    const row = db
      .select()
      .from(savedSearches)
      .where(and(eq(savedSearches.id, req.params.id), eq(savedSearches.userId, user.id)))
      .get();
    if (!row) throw notFound();
    const input = parseBody(updateSavedSearchInput, req.body);
    db.update(savedSearches)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.filters !== undefined ? { filters: input.filters } : {}),
      })
      .where(eq(savedSearches.id, row.id))
      .run();
    return toSavedSearch(db.select().from(savedSearches).where(eq(savedSearches.id, row.id)).get()!);
  });

  app.delete<{ Params: { id: string } }>("/saved/:id", async (req, reply) => {
    const user = requireUser(req);
    const res = db
      .delete(savedSearches)
      .where(and(eq(savedSearches.id, req.params.id), eq(savedSearches.userId, user.id)))
      .run();
    if (!res.changes) throw notFound();
    return reply.code(204).send();
  });
};
