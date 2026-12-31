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
import { getPageChains, memberWorkspaceIds, pageReader, pageRolesFromChains, pagesOutsideSpaces, partsOf, sharedSpaces, type ChainEntry } from "../permissions.js";
import { readablePageLabels } from "../item-links.js";
import { currentTokenScope, scopeAllows } from "../api-tokens.js";
import { pages, savedSearches } from "../db/schema.js";
import { MAX_SAVED_SEARCHES, toSavedSearch } from "../saved-searches.js";
import type { Db } from "../db/index.js";
import { cellsTexts, refreshCellsText } from "../search-index.js";
import { relevance, type SearchSource } from "../search-relevance.js";
import { cleanWaiting } from "../page-links.js";
import { libraryLinkIndexer } from "../mobile/library/link-index.js";
import { pluginRequestAllowsWorkspace } from "../plugin-policy.js";
import { guestBarrier } from "../sharing-policy.js";
import { canReadAs, listProperties } from "../databases.js";
import { limitedKeys, narrowedToRow } from "../narrowing.js";
import { findByKey } from "../key-lookup.js";
import { parseItemKey } from "@nibloft/shared/row-keys";
import { contentSearchText, prosemirrorToText, type ProseMirrorNode } from "../collab.js";

// The query and the extract follow the rule shared with the iPad's offline search (packages/shared/src/search.ts).
export { ftsQuery };

/**
 * Up to so many matches of a kind that somebody may read are put in the order of how well they match. When there are more,
 * the words say little: those with all of them in the title or name come first, then the newest.
 */
const MATCHES = 300;
/** Up to this many pages in reach, full-text matches are checked against their list first (see reach). */
const FEW_PAGES = 5000;
/** How long a search works on the texts that wait to be made again after an upgrade (page-links.ts), in milliseconds. */
const WAITING_MS = 100;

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
  /** Which full-text index the row was found in, and its line there: the extract is read from it once the row is kept. */
  fts?: SearchSource;
  ftsRowid?: number;
  /** All the words are in its title, or in the name of the file. 2: its title is what was typed and nothing more. */
  named?: 0 | 1 | 2;
  /** Not all the words are in its own text: some have to come from the titles of pages it links to. */
  linked?: 0 | 1;
  /** Found in a synced block: the row is the page holding it. */
  inBlock?: boolean;
  /** Found by its key: what it shows as its key today. */
  key?: string;
  body?: string;
  cells?: string;
  titleSnippet?: string;
  snippet?: string;
  updatedAt: number;
  /** Of a file or a note: when it was added or changed itself. */
  changedAt?: number;
  fileId?: string;
  fileName?: string;
  annotationId?: string;
  annotationPage?: number;
  annotationKind?: string;
  annotationColor?: string;
};

/** The pages of these spaces that are in the trash, themselves or with a page above them, and have pages below them. */
const parentsInTrash = (db: Db, spaces: string[]) =>
  db.$client
    .prepare(
      `WITH RECURSIVE gone(id) AS (
         SELECT id FROM pages WHERE deleted_at IS NOT NULL AND kind <> 'block' AND workspace_id IN (SELECT value FROM json_each(?))
         UNION
         SELECT c.id FROM gone CROSS JOIN pages c ON c.parent_id = gone.id WHERE c.kind <> 'block'
       ) SELECT json_group_array(id) FROM gone WHERE EXISTS (SELECT 1 FROM pages c WHERE c.parent_id = gone.id)`,
    )
    .pluck()
    .get(JSON.stringify(spaces)) as string;

/**
 * What a search checks its matches against, by connection. A search answers in one go, so there is one at a time.
 *
 * It is worked out once, before the words are looked up, and the matches are checked by functions: the statements for the
 * words hold no lists of their own.
 */
interface Checked {
  reaches: (id: string, workspaceId: string, parentId: string | null) => boolean;
  /** All the pages in reach, when they are few. */
  pages: ReadonlySet<string>;
  /** Lines of the index of pages that a statement is about. */
  lines: ReadonlySet<number>;
  /** Lines of the index of pages whose text is still that of an older version (readWaiting). */
  waiting: ReadonlySet<number>;
}
const checked = new WeakMap<Db, Checked>();
function addChecks(db: Db) {
  const sql = db.$client;
  sql.function("search_reaches", (id: string, workspaceId: string, parentId: string | null) => Number(checked.get(db)!.reaches(id, workspaceId, parentId)));
  sql.function("search_page", (id: string) => Number(checked.get(db)!.pages.has(id)));
  sql.function("search_line", (line: number) => Number(checked.get(db)!.lines.has(line)));
  sql.function("search_waits", (line: number) => Number(checked.get(db)!.waiting.has(line)));
}

/**
 * The pages a user may be able to read, as SQL on pages `p`: the condition, the CTE it needs and their named
 * parameters. They are the pages of the spaces the user is in, and the pages shared with them (or with one of their
 * groups) with their subpages, within the spaces of the token the request was made with, if any. It is a superset:
 * the permission check of each result stays the final gate.
 *
 * The full-text queries are narrowed with it before they rank and keep their best candidates, so that on an instance
 * shared by many people, the pages of others can't crowd out the user's own.
 */
function reach(db: Db, userId: string) {
  const token = currentTokenScope();
  const allowed = (id: string) => scopeAllows(id) && pluginRequestAllowsWorkspace(db, id);
  const spaces = memberWorkspaceIds(db, userId).filter(allowed);
  const barrier = guestBarrier(db, [userId]);
  const [open, closed]: [string[], string[]] = [[], []];
  for (const id of sharedSpaces(db, userId)) (allowed(id) && !barrier.refused(userId, id) ? open : closed).push(id);
  const params = {
    // Read once: worked out in each of the statements below, it would cost them more than the rest of their preparation.
    reachPages: JSON.stringify(pagesOutsideSpaces(db, userId, spaces)),
    reachSpaces: JSON.stringify(spaces),
  };
  const cte = `WITH RECURSIVE
    reach_shared(id) AS (
      SELECT value FROM json_each(@reachPages)
      UNION
      SELECT c.id FROM pages c JOIN reach_shared r ON c.parent_id = r.id
    )`;
  // Each list in one value: that is read much faster than a line for each page.
  const list = (text: string) => JSON.parse(db.$client.prepare(text).pluck().get(params) as string) as string[];
  const shared = new Set(list(`${cte} SELECT json_group_array(id) FROM reach_shared`));
  const inSpaces = "FROM pages WHERE workspace_id IN (SELECT value FROM json_each(@reachSpaces))";
  const few = (db.$client.prepare(`SELECT count(*) ${inSpaces}`).pluck().get(params) as number) + shared.size <= FEW_PAGES;
  const [mine, shut, trash, tokens] = [new Set(spaces), new Set(closed), new Set(JSON.parse(parentsInTrash(db, [...spaces, ...open])) as string[]), token && new Set(token.workspaceIds)];
  checked.set(db, {
    reaches: (id, workspaceId, parentId) =>
      (mine.has(workspaceId) || (shared.has(id) && !shut.has(workspaceId))) && (!tokens || tokens.has(workspaceId)) && (parentId === null || !trash.has(parentId)),
    pages: few ? new Set([...shared, ...list(`SELECT json_group_array(id) ${inSpaces}`)]) : new Set(),
    lines: new Set(),
    waiting: new Set(),
  });
  return {
    cte,
    /** On live pages `p`. */
    where: "search_reaches(p.id, p.workspace_id, p.parent_id)",
    /**
     * For a full-text query: the pages in reach checked on the page id the full-text table holds, before the page is
     * read, which is most of the work for a common word on a large instance. Only when they are few: when many (one
     * organisation per instance), listing them would cost more than it saves.
     */
    early: (pageIdColumn: string) => (few ? `AND search_page(${pageIdColumn})` : ""),
    params,
    /**
     * Whether they have a part of a database: what they find is then always in the order of too many matches (inOrder). Not
     * for whoever reads all of the database and has a share of a project besides.
     */
    part: partsOf(db, userId).size > 0,
    /** The spaces holding pages in reach (a superset). */
    spaceIds: (): string[] => [...new Set([...spaces, ...open])],
  };
}

type Reach = ReturnType<typeof reach>;

/** The words of a full-text query, each a query of its own, for the same columns. */
const termsOf = (query: string) => (query.match(/"[^"]+"\*?/g) ?? []).map((term) => (query.startsWith("title : ") ? `title : ${term}` : term));
const inTitle = (query: string) => `title : (${query})`;

/**
 * Lines of the index of pages whose text is still that of a version which put the titles of linked pages into it: they wait
 * to be made again (page-links.ts). Of these only the title and the cells are searched until then.
 */
const readWaiting = (db: Db) =>
  new Set(db.$client.prepare("SELECT r.fts_rowid FROM page_link_work w JOIN search_page_rowids r ON r.page_id = w.page_id").pluck().all() as number[]);
const isWaiting = (db: Db) => db.$client.prepare("SELECT 1 FROM page_link_work LIMIT 1").get() !== undefined;
/** That the line `f` matches by what is the page's own, for a full-text query in the parameter `name`. */
const ownMatch = (waiting: boolean, name: string) =>
  waiting ? `AND (NOT search_waits(f.rowid) OR f.rowid IN (SELECT rowid FROM pages_fts WHERE pages_fts MATCH '{title cells} : (' || @${name} || ')'))` : "";

/** How long a search waits for another server that is writing to the database, in milliseconds: this one answers nobody else meanwhile. */
const FREE_MS = 100;

/** Does work on the index that can also be done later: not now if another server is writing to the database all the time. */
function whenFree(db: Db, work: () => void) {
  const wait = db.$client.pragma("busy_timeout", { simple: true }) as number;
  db.$client.pragma(`busy_timeout = ${Math.min(wait, FREE_MS)}`);
  try {
    work();
  } catch (err) {
    if (!(err as { code?: string }).code?.startsWith("SQLITE_BUSY")) throw err;
  } finally {
    db.$client.pragma(`busy_timeout = ${wait}`);
  }
}

/** Makes the texts in reach that still wait, as far as that goes quickly. Returns whether any wait after that. */
function makeWaiting(db: Db, scope: Reach): boolean {
  if (!isWaiting(db)) return false;
  const ids = db.$client
    .prepare(`SELECT p.id FROM page_link_work w CROSS JOIN pages p ON p.id = w.page_id WHERE p.deleted_at IS NULL AND ${scope.where} LIMIT 2000`)
    .pluck()
    .all() as string[];
  whenFree(db, () => cleanWaiting(db, ids, WAITING_MS));
  if (!isWaiting(db)) return false;
  checked.get(db)!.waiting = readWaiting(db);
  return true;
}

const linkIndexers = new WeakMap<Db, ReturnType<typeof libraryLinkIndexer>>();
/** Links written a moment ago are in the index of links at once, without waiting for its own worker: as many as go quickly. */
function readNewLinks(db: Db) {
  if (!db.$client.prepare("SELECT 1 FROM mobile_library_link_work LIMIT 1").get()) return;
  let index = linkIndexers.get(db);
  if (!index) linkIndexers.set(db, (index = libraryLinkIndexer(db)));
  const portion = db.$client.transaction(index);
  // Saved as one: the disk takes longer than the reading.
  whenFree(db, () => portion.immediate(200, 15));
}

/**
 * The pages that link to a page with one of the words in its title: people look for a page by what they read in it, and a
 * link reads as the title of its page. The titles aren't in the index with the text, as not everybody who reads that may
 * see them: `titled` gives the pages this person may read whose title has the word. Every word is in the title of a linked page, or in the page's own text.
 * A word in the titles of more than MATCHES pages is looked for in the text alone: for most of those it would be all the
 * page has, and the titles come before it. By the line of the page in the index: in how many titles of its links each word is.
 */
function linkedMatches(db: Db, terms: string[], titled: (query: string) => string[], waiting: boolean): Map<number, number[]> {
  const found = new Map<number, number[]>();
  const linking = db.$client
    .prepare(
      `SELECT r.fts_rowid, count(*) FROM json_each(?) t CROSS JOIN mobile_library_links l ON l.target_id = t.value AND l.kind = 'body'
         CROSS JOIN pages p ON p.id = l.body_id AND p.deleted_at IS NULL AND search_reaches(p.id, p.workspace_id, p.parent_id)
         CROSS JOIN search_page_rowids r ON r.page_id = p.id GROUP BY r.fts_rowid`,
    )
    .raw();
  for (const [index, term] of terms.entries()) {
    const ids = titled(inTitle(term));
    if (!ids.length || ids.length > MATCHES) continue;
    readNewLinks(db);
    for (const [line, times] of linking.all(JSON.stringify(ids)) as [number, number][]) {
      let counts = found.get(line);
      if (!counts) found.set(line, (counts = terms.map(() => 0)));
      counts[index] = times;
    }
  }
  if (terms.length === 1 || !found.size) return found;
  const own = db.$client
    .prepare(`SELECT f.rowid FROM pages_fts f WHERE pages_fts MATCH @term AND search_line(f.rowid) ${ownMatch(waiting, "term")}`)
    .pluck();
  for (const [index, term] of terms.entries()) {
    const without = [...found].flatMap(([line, counts]) => (counts[index] ? [] : [line]));
    if (!without.length) continue;
    checked.get(db)!.lines = new Set(without);
    const has = new Set(own.all({ term }) as number[]);
    for (const line of without) if (!has.has(line)) found.delete(line);
  }
  return found;
}

/** What a person has on the pages they are asked about, and on those above each. */
function rightsOf(db: Db, userId: string) {
  /** Each page with those above it. */
  const chains = new Map<string, ChainEntry[]>();
  const roles = new Map<string, PageRole | null>();
  return {
    chains,
    roleOf: (id: string) => roles.get(id) ?? null,
    /** The ones of these rows that they may read. */
    readable(rows: Row[]): Row[] {
      const asked = new Map<string, ChainEntry[]>();
      for (const [id, chain] of getPageChains(
        db,
        rows.map(({ id }) => id).filter((id) => !chains.has(id)),
      )) {
        chains.set(id, chain);
        for (const [index, page] of chain.entries()) if (!roles.has(page.id)) asked.set(page.id, chain.slice(index));
      }
      const roleOf = pageRolesFromChains(db, [userId], asked);
      for (const id of asked.keys()) roles.set(id, roleOf(userId, id));
      return rows.filter(({ id }) => atLeast(roles.get(id) ?? null, "viewer"));
    },
  };
}
type Rights = ReturnType<typeof rightsOf>;

/** What somebody may read of the matches of one kind: all of it, or the first of more than MATCHES. */
interface Found {
  rows: Row[];
  /** How well each of them matches, by its line in the index. Not of a part of them, nor without words. */
  scores?: ReadonlyMap<number, number>;
}

/**
 * The pages and files matching the words and the filters that this person may read, best first. Rights are checked before
 * anything is counted, cut off or put in order: what they can't read has no part in any of that.
 */
function findReadable(db: Db, rights: Rights, query: string | null, filters: SearchFilters, scope: Reach, typed: string, rowTitles: boolean): Row[] {
  const wantPages = filters.kind !== "file";
  const wantFiles = !rowTitles && (!filters.kind || filters.kind === "file");
  const c = conditions(filters, false);
  const page = "p.id, p.title, p.icon, p.kind, p.page_type AS pageType, p.parent_id AS parentId, p.updated_at AS updatedAt";
  const file = `${page}, a.id AS fileId, a.filename AS fileName`;

  /** Reads on in the order of the statement until there are more than MATCHES that they may read, or no others. */
  const read = (text: string, params: Record<string, unknown>, positional: unknown[], rows: Row[] = []): Row[] => {
    const statement = db.$client.prepare(text);
    const limit = MATCHES + 1;
    let next = statement.all({ ...params, limit, offset: 0 }, ...positional) as Row[];
    rows.push(...rights.readable(next));
    if (next.length < limit || rows.length >= limit) return rows;
    // The others in one pass: with an offset for each batch, all matches would be read each time.
    next = [];
    for (const row of statement.iterate({ ...params, limit: -1, offset: limit }, ...positional) as Iterable<Row>) {
      if (next.push(row) < limit) continue;
      rows.push(...rights.readable(next));
      if (rows.length >= limit) return rows;
      next = [];
    }
    rows.push(...rights.readable(next));
    return rows;
  };
  const found = (rows: Row[], score?: (lines: number[]) => ReadonlyMap<number, number>): Found =>
    rows.length > MATCHES || !score ? { rows } : { rows, scores: score(rows.map(({ ftsRowid }) => ftsRowid!)) };

  if (!query) {
    // No words, only filters: the most recently changed first.
    const parts: Found[] = [];
    if (wantPages) {
      const text = `SELECT ${page}, substr(coalesce(p.content_text, ''), 1, 160) AS body, substr(coalesce(p.cells_text, ''), 1, 160) AS cells
         FROM pages p
        WHERE ${c.where} AND p.template = 0 AND p.kind <> 'block' AND ${scope.where}
        ORDER BY p.updated_at DESC, p.id LIMIT @limit OFFSET @offset`;
      parts.push(found(read(text, {}, c.params)));
    }
    if (wantFiles) {
      const c = conditions(filters, true);
      const text = `SELECT ${file}, a.created_at AS changedAt, '' AS snippet
         FROM attachments a JOIN pages p ON p.id = a.page_id
        WHERE ${c.where} AND ${scope.where}
        ORDER BY a.created_at DESC, a.id LIMIT @limit OFFSET @offset`;
      parts.push(found(read(text, {}, c.params)));
    }
    return inOrder(parts, scope.part);
  }

  // The full-text table stays the outer loop (CROSS JOIN): the words narrow more than the rest. Extracts are read
  // later, for the results kept only (withExtracts).
  const line = `'pages' AS fts, f.rowid AS ftsRowid, ${page}`;
  const matching = `FROM pages_fts f CROSS JOIN pages p ON p.id = f.page_id WHERE pages_fts MATCH @query ${scope.early("f.page_id")} AND ${c.where} AND ${scope.where}`;
  if (rowTitles) {
    // The exact title first, then the shortest: what was typed is most of it.
    const text = `SELECT ${line} ${matching} ORDER BY (mention_title(p.title) = @typed) DESC, length(p.title), f.rowid LIMIT @limit OFFSET @offset`;
    return read(text, { query, typed }, c.params);
  }
  const parts: Found[] = [];
  if (wantPages) parts.push(findPages());
  // Matches in attached files (their name, or the text read from them) lead to the page holding the file.
  if (wantFiles) {
    const c = conditions(filters, true);
    const files = `SELECT 'files' AS fts, f.rowid AS ftsRowid, ${file}, a.created_at AS changedAt,
              f.rowid IN (SELECT rowid FROM attachments_fts WHERE attachments_fts MATCH @name) AS named
         FROM attachments_fts f CROSS JOIN attachments a ON a.id = f.attachment_id JOIN pages p ON p.id = a.page_id
        WHERE attachments_fts MATCH @query ${scope.early("f.page_id")} AND ${c.where} AND ${scope.where}
        ORDER BY named DESC, a.created_at DESC, f.rowid LIMIT @limit OFFSET @offset`;
    parts.push(
      found(read(files, { query, name: `filename : (${query})` }, c.params), (lines) => relevance(db, "files", [0, 0, 4, 1], termsOf(query), lines)),
    );
    // And in annotations of those files (the passage marked, the comment): the reader opens at the annotation. The
    // author and date filters are then the annotation's.
    const where = c.where.replace("a.created_by", "n.created_by").replace("a.created_at", "n.updated_at");
    const notes = `SELECT 'notes' AS fts, f.rowid AS ftsRowid, ${file}, n.updated_at AS changedAt, n.id AS annotationId,
              n.page AS annotationPage, n.kind AS annotationKind, n.color AS annotationColor
         FROM annotations_fts f CROSS JOIN file_annotations n ON n.id = f.annotation_id JOIN attachments a ON a.id = n.attachment_id
              JOIN pages p ON p.id = a.page_id
        WHERE annotations_fts MATCH @query AND n.deleted_at IS NULL AND ${where} AND ${scope.where}
        ORDER BY n.updated_at DESC, f.rowid LIMIT @limit OFFSET @offset`;
    parts.push(found(read(notes, { query }, c.params), (lines) => relevance(db, "notes", [0, 0, 1], termsOf(query), lines)));
  }
  return inOrder(parts, scope.part);

  function findPages(): Found {
    // Those with all the words in their title come first when there are many: if they are that many themselves, the rest
    // needn't be read.
    // Before them, those whose title is what was typed, the last word maybe unfinished: "meet" for "Meetings", before "Meetings of week 7".
    const whole = "(substr(mention_title(p.title), 1, length(@typed)) = @typed AND instr(substr(mention_title(p.title), length(@typed) + 1), ' ') = 0)";
    const titled = read(
      `SELECT ${line}, 1 + ${whole} AS named ${matching} ORDER BY named DESC, p.updated_at DESC, f.rowid LIMIT @limit OFFSET @offset`,
      { query: inTitle(query!), typed },
      c.params,
    );
    if (titled.length > MATCHES) return { rows: titled };
    const waiting = makeWaiting(db, scope);
    const terms = termsOf(query!);
    const withTitle = `SELECT p.id FROM pages_fts f CROSS JOIN pages p ON p.id = f.page_id
      WHERE pages_fts MATCH @query ${scope.early("f.page_id")} AND p.deleted_at IS NULL AND ${scope.where} LIMIT @limit OFFSET @offset`;
    const links = linkedMatches(db, terms, (title) => read(withTitle, { query: title }, []).map(({ id }) => id), waiting);
    const own = `pages_fts MATCH @query ${ownMatch(waiting, "query")}`;
    const linked = `
      UNION ALL
      SELECT r.fts_rowid AS line, r.page_id, 1 AS linked FROM json_each(@linked) j CROSS JOIN search_page_rowids r ON r.fts_rowid = j.value
       WHERE r.fts_rowid NOT IN (SELECT f.rowid FROM pages_fts f WHERE search_line(f.rowid) AND ${own})`;
    checked.get(db)!.lines = new Set(links.keys());
    const rows = read(
      `SELECT 'pages' AS fts, n.line AS ftsRowid, n.linked, ${page} FROM (
         SELECT m.line, m.linked, p.id, p.updated_at
           FROM (SELECT f.rowid AS line, f.page_id, 0 AS linked FROM pages_fts f WHERE ${own} ${links.size ? linked : ""}) m CROSS JOIN pages p ON p.id = m.page_id
          WHERE m.line NOT IN (SELECT value FROM json_each(@titled)) ${scope.early("m.page_id")} AND ${c.where} AND ${scope.where}
          ORDER BY p.updated_at DESC, m.line LIMIT @limit OFFSET @offset
       ) n CROSS JOIN pages p ON p.id = n.id ORDER BY p.updated_at DESC, n.line`,
      { query, titled: JSON.stringify(titled.map(({ ftsRowid }) => ftsRowid)), ...(links.size ? { linked: JSON.stringify([...links.keys()]) } : {}) },
      c.params,
      titled,
    );
    return found(rows, (lines) => {
      // The length of a text that waits is that of what it held: these come last until it is made.
      const held = waiting ? checked.get(db)!.waiting : null;
      const { title, body, cells } = SEARCH_WEIGHTS;
      return relevance(db, "pages", [0, title, body, cells], terms, held ? lines.filter((line) => !held.has(line)) : lines, links);
    });
  }
}

/** Matches of all kinds: by how well they match, or when there are too many of a kind, those named so first; then the newest. */
function inOrder(parts: Found[], named: boolean): Row[] {
  const few = !named && parts.every(({ scores }) => scores);
  const changed = (row: Row) => row.changedAt ?? row.updatedAt;
  return parts
    .flatMap(({ rows, scores }) => rows.map((row) => ({ row, weight: few ? (scores!.get(row.ftsRowid!) ?? 0) : (row.named ?? 0) })))
    .sort((a, b) => b.weight - a.weight || changed(b.row) - changed(a.row))
    .map(({ row }) => row);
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
      `SELECT p.id, p.title, p.icon, p.kind, p.page_type AS pageType, p.parent_id AS parentId, p.updated_at AS updatedAt
         FROM pages p
        WHERE p.id IN (SELECT value FROM json_each(?)) AND ${c.where} AND ${scope.where}`,
    )
    .all(JSON.stringify(found.map(({ id }) => id)), ...c.params) as Row[];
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
function partCells(db: Db, userId: string, candidates: Row[], roleOf: (pageId: string) => PageRole | null) {
  const rows = candidates.filter((row) => row.kind === "row" && !row.fileId && row.parentId && !roleOf(row.parentId));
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
      columns.set(databaseId, (found = { all, limited: limitedKeys(db, databaseId, all).size > 0 }));
    }
    return found;
  };
  // One reader for all the rows: what they have of a database is read once.
  const canRead = canReadAs(db, userId);
  const narrowed = stored.filter((row) => of(row.databaseId).limited);
  const theirs = narrowed.map((row) => {
    const { all } = of(row.databaseId);
    const part = narrowedToRow(db, userId, row.databaseId, row.id, roleOf(row.id)!, { canRead, properties: all });
    const sent = new Set(part.properties.map(({ id }) => id));
    return { id: row.id, props: JSON.parse(row.props ?? "null") as Record<string, unknown> | null, properties: all.filter(({ id }) => sent.has(id)) };
  });
  const texts = cellsTexts(db, theirs);
  return narrowed.flatMap(({ id, title, body, cells }) => (texts.get(id) === (cells ?? "") ? [] : [{ id, title, body: body ?? "", cells: texts.get(id)! }]));
}

/**
 * Makes snippets from the reader's text, where it reads otherwise than in the index: links, which the index has without
 * their titles, and columns of a row that they aren't sent. A match that doesn't come from the page's own text as it is
 * now is checked with it: one through the titles of links, and one in cells that they may not be sent.
 */
function readerExtracts(db: Db, userId: string, query: string | null, candidates: Row[], roleOf: (pageId: string) => PageRole | null) {
  const client = db.$client;
  const ids = candidates.filter((row) => !row.fileId).map((row) => row.id);
  const linked = new Set(candidates.flatMap((row) => (row.linked ? [row.id] : [])));
  /** Those that this person finds only if the words are in what they read. */
  const mustMatch = new Set(linked);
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
      .filter(({ id, body, indexed }) => body !== indexed || linked.has(id))
      .map(({ id, title, body, cells }) => [id, { id, title, body, cells }]),
  );
  // The text in the index is that of an older version, with the titles of its links.
  for (const { id, body, indexed } of documents) if (affected.has(id) && contentSearchText(body) !== indexed) mustMatch.add(id);
  for (const row of partCells(db, userId, candidates, roleOf)) {
    affected.set(row.id, { ...row, body: affected.get(row.id)?.body ?? row.body });
    mustMatch.add(row.id);
  }
  const redacted = [...affected.values()];
  const extracts = new Map<string, Partial<Row>>();

  if (query && redacted.length) {
    // One scratch index per batch, with the tokenizer and snippet settings of pages_fts.
    client.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS temp.reader_extract_fts USING fts5(id UNINDEXED, title, body, cells, tokenize = '${SEARCH_TOKENIZER}')`);
    // In one transaction, taken back: the index is written nowhere and has nothing to be cleared.
    client.exec("SAVEPOINT reader_extracts");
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
      client.exec("ROLLBACK TO reader_extracts; RELEASE reader_extracts");
    }
  }

  return (row: Row): Row | null => {
    const own = !row.fileId ? affected.get(row.id) : undefined;
    if (!own) return linked.has(row.id) ? null : row;
    const start = (text: string) => [...text.replace(/\s+/g, " ")].slice(0, 160).join("");
    if (!query) return { ...row, body: start(own.body), cells: start(own.cells) };
    const extract = extracts.get(row.id);
    // A title right beside a word can make another word of it: the page has the one that was searched all the same.
    return extract ? { ...row, ...extract, fts: undefined } : mustMatch.has(row.id) ? null : row;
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
  addChecks(db);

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
    if (!rowTitles) whenFree(db, () => refreshCellsText(db, 2000, scope.spaceIds()));
    const named = keyCandidates(db, user.id, input, filters, scope);
    const rights = rightsOf(db, user.id);
    const { chains, roleOf } = rights;
    const merged = [
      ...rights.readable(named),
      ...findReadable(db, rights, query, filters, scope, normalizeSearchText(input.trim()), rowTitles),
    ];

    const kept: Row[] = [];
    const paths: string[][] = [];
    const seen = new Set<string>();
    for (let offset = 0; offset < merged.length && kept.length < limit; ) {
      const batch = merged.slice(offset, offset + Math.max(10, limit - kept.length));
      offset += batch.length;
      // Row suggestions never read content, references or cells and never return an extract.
      const readerExtract = rowTitles ? (row: Row) => row : readerExtracts(db, user.id, query, batch, roleOf);
      for (const found of batch) {
        const source = chains.get(found.id)!;
        // Words found in a synced block lead to the page where it lives.
        const host = found.kind === "block" && found.parentId && roleOf(found.parentId)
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
        const parents = source.slice(host ? 2 : 1).filter((page) => atLeast(roleOf(page.id), "viewer"));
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
