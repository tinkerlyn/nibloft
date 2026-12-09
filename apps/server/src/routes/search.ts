import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { and, asc, eq, sql } from "drizzle-orm";
import {
  atLeast,
  editedSinceTime,
  hasSearchFilters,
  savedSearchInput,
  searchFiltersSchema,
  t,
  type SavedSearch,
  type SearchDatabase,
  type SearchFilters,
  type SearchResult,
  resolvePageType,
  updateSavedSearchInput,
} from "@nibloft/shared";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { getChain, isTrashed, memberWorkspaceIds, roleFromChain } from "../permissions.js";
import { currentTokenScope, scopeAllows } from "../api-tokens.js";
import { pages, savedSearches } from "../db/schema.js";
import type { Db } from "../db/index.js";
import { refreshCellsText } from "../search-index.js";

/** FTS5 query from what the user typed: every word must appear, the last one may be unfinished. */
export function ftsQuery(input: string): string | null {
  const words = input
    .normalize("NFC")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 12);
  if (!words.length) return null;
  return words.map((w, i) => `"${w}"${i === words.length - 1 ? "*" : ""}`).join(" ");
}

const CANDIDATES = 300;
/** Up to this many pages in reach, full-text matches are checked against their list first (see reach). */
const FEW_PAGES = 5000;
const MAX_SAVED = 100;
const MARK = /\u0001/;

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
  const params = { reachUser: userId, reachSpaces: JSON.stringify(spaces), reachToken: token ? JSON.stringify(token.workspaceIds) : null };
  const cte = `WITH RECURSIVE
    reach_shared(id) AS (
      SELECT s.page_id FROM effective_page_permissions s JOIN pages sp ON sp.id = s.page_id
       WHERE s.user_id = @reachUser AND sp.workspace_id NOT IN (SELECT value FROM json_each(@reachSpaces))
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
    /** The spaces holding pages in reach (a superset). */
    spaceIds(): string[] {
      const shared = db.$client
        .prepare(`SELECT DISTINCT p.workspace_id AS id FROM effective_page_permissions s JOIN pages p ON p.id = s.page_id WHERE s.user_id = ?`)
        .all(userId) as { id: string }[];
      return [...new Set([...spaces, ...shared.map((r) => r.id).filter((id) => scopeAllows(id))])];
    },
  };
}

type Reach = ReturnType<typeof reach>;

/** Pages and files matching the words and the filters, among those in reach, best first, before the permission check. */
function findCandidates(db: Db, query: string | null, filters: SearchFilters, scope: Reach): Row[] {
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
      rows = client
        .prepare(
          `${scope.cte}
           SELECT 'pages' AS fts, f.rowid AS ftsRowid, f.page_id AS id, p.title, p.icon, p.kind, p.page_type AS pageType, p.parent_id AS parentId,
                  p.updated_at AS updatedAt, bm25(pages_fts, 0, 8, 1, 2) AS score
             FROM pages_fts f CROSS JOIN pages p ON p.id = f.page_id
            WHERE pages_fts MATCH ? ${scope.early("f.page_id")} AND ${c.where} AND ${scope.where}
            ORDER BY score
            LIMIT ${CANDIDATES}`,
        )
        .all(scope.params, query, ...c.params) as Row[];
    }
    // Matches in attached files (their name, or the text read from them) lead to the page holding the file.
    if (wantFiles) {
      const c = conditions(filters, true);
      files = client
        .prepare(
          `${scope.cte}
           SELECT 'files' AS fts, f.rowid AS ftsRowid, p.id, p.title, p.icon, p.kind, p.page_type AS pageType, p.parent_id AS parentId, p.updated_at AS updatedAt,
                  f.attachment_id AS fileId, a.filename AS fileName, bm25(attachments_fts, 0, 0, 4, 1) AS score
             FROM attachments_fts f CROSS JOIN attachments a ON a.id = f.attachment_id JOIN pages p ON p.id = a.page_id
            WHERE attachments_fts MATCH ? ${scope.early("f.page_id")} AND ${c.where} AND ${scope.where}
            ORDER BY score
            LIMIT ${CANDIDATES}`,
        )
        .all(scope.params, query, ...c.params) as Row[];
      // And in annotations of those files (the passage marked, the comment): the reader opens at the annotation. The
      // author and date filters are then the annotation's.
      const where = c.where.replace("a.created_by", "n.created_by").replace("a.created_at", "n.updated_at");
      notes = client
        .prepare(
          `${scope.cte}
           SELECT 'notes' AS fts, f.rowid AS ftsRowid, p.id, p.title, p.icon, p.kind, p.page_type AS pageType, p.parent_id AS parentId, p.updated_at AS updatedAt,
                  a.id AS fileId, a.filename AS fileName, n.id AS annotationId, n.page AS annotationPage, n.kind AS annotationKind,
                  n.color AS annotationColor, bm25(annotations_fts) AS score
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
         SELECT p.id, p.title, p.icon, p.kind, p.page_type AS pageType, p.updated_at AS updatedAt, -p.updated_at AS score,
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

// The extracts of the results kept, read in one pass over the matches of each table: "+rowid" keeps SQLite from looking
// up the rows one by one, each lookup going through all the matches of a word's prefix again.
const EXTRACTS = {
  pages: `SELECT rowid AS ftsRowid, snippet(pages_fts, 1, char(1), char(2), '…', 14) AS titleSnippet,
                 snippet(pages_fts, 2, char(1), char(2), '…', 14) AS body, snippet(pages_fts, 3, char(1), char(2), '…', 14) AS cells
            FROM pages_fts WHERE pages_fts MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`,
  files: `SELECT rowid AS ftsRowid, snippet(attachments_fts, 3, char(1), char(2), '…', 14) AS snippet
            FROM attachments_fts WHERE attachments_fts MATCH ? AND +rowid IN (SELECT value FROM json_each(?))`,
  notes: `SELECT rowid AS ftsRowid, snippet(annotations_fts, 2, char(1), char(2), '…', 14) AS snippet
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

/** The extract shown under a result, and where the words were found. */
function describe(r: Row): Pick<SearchResult, "snippet" | "match"> {
  if (r.fileId) return { snippet: r.snippet ?? "" };
  const body = r.body ?? "";
  const cells = r.cells ?? "";
  if (MARK.test(body)) return { snippet: body, match: "content" };
  if (MARK.test(cells)) return { snippet: cells, match: "cells" };
  // Found in the title (or no words): a row shows its values, a page the start of its content.
  return { snippet: r.kind === "row" ? cells || body : body || cells, ...(r.titleSnippet && MARK.test(r.titleSnippet) ? { match: "title" as const } : {}) };
}

export const searchRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  // Full-text search over titles, content, values of database rows and attached files, limited to pages the user
  // can read. Filters: workspaceId, kind (page, database, row, file), databaseId, authorId, editedSince.
  // Without words, the filters alone list the most recently changed pages.
  app.get<{ Querystring: Record<string, string | undefined> }>("/", async (req) => {
    const user = requireUser(req);
    const query = ftsQuery(String(req.query.q ?? "").slice(0, 200));
    const filters = readFilters(req.query);
    if (!query && !hasSearchFilters(filters)) return { results: [] };
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const scope = reach(db, user.id);
    // Rows changed a moment ago are found at once, without waiting for the background indexer: those in reach.
    refreshCellsText(db, 2000, scope.spaceIds());
    const merged = findCandidates(db, query, filters, scope);

    const kept: Row[] = [];
    const paths: string[][] = [];
    const seen = new Set<string>();
    for (const found of merged) {
      // Words found in a synced block lead to the page where it lives.
      const host =
        found.kind === "block" && found.parentId
          ? db
              .select({ id: pages.id, title: pages.title, icon: pages.icon, kind: pages.kind, pageType: pages.pageType })
              .from(pages)
              .where(eq(pages.id, found.parentId))
              .get()
          : null;
      if (found.kind === "block" && (!host || host.kind === "block")) continue;
      const r: Row = host ? { ...found, id: host.id, title: host.title, icon: host.icon, kind: host.kind, pageType: host.pageType, inBlock: true } : found;
      const key = r.annotationId ? `a:${r.annotationId}` : (r.fileId ?? r.id);
      if (seen.has(key)) continue;
      seen.add(key);
      const chain = getChain(db, r.id);
      if (isTrashed(chain) || !atLeast(roleFromChain(db, user.id, chain), "viewer")) continue;
      // Where the page sits, as far as the user can see.
      const parents = chain.slice(1).filter((c) => atLeast(roleFromChain(db, user.id, chain.slice(chain.indexOf(c))), "viewer"));
      kept.push(r);
      paths.push(parents.map((c) => c.title || t("common.untitled")).reverse());
      if (kept.length >= limit) break;
    }
    const results: SearchResult[] = (query ? withExtracts(db, query, kept) : kept).map((r, i) => ({
      id: r.id,
      title: r.title,
      icon: r.icon,
      kind: r.kind as SearchResult["kind"],
      pageType: resolvePageType(r.kind as SearchResult["kind"], r.pageType),
      path: paths[i]!,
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
    const rows = db.$client
      .prepare(
        `${scope.cte}
         SELECT p.id, p.title, p.icon, p.workspace_id AS workspaceId FROM pages p
          WHERE p.kind = 'database' AND p.deleted_at IS NULL AND p.template = 0 AND ${scope.where}
          ORDER BY p.title COLLATE NOCASE LIMIT 2000`,
      )
      .all(scope.params) as SearchDatabase[];
    const databases = rows.filter((d) => {
      const chain = getChain(db, d.id);
      return !isTrashed(chain) && atLeast(roleFromChain(db, user.id, chain), "viewer");
    });
    return { databases: databases.slice(0, 500) };
  });

  // Saved searches: the user's own, by name.
  const toSaved = (r: typeof savedSearches.$inferSelect): SavedSearch => ({
    id: r.id,
    name: r.name,
    query: r.query,
    filters: searchFiltersSchema.catch({}).parse(r.filters),
    createdAt: r.createdAt.toISOString(),
  });

  app.get("/saved", async (req) => {
    const user = requireUser(req);
    const rows = db.select().from(savedSearches).where(eq(savedSearches.userId, user.id)).orderBy(asc(sql`${savedSearches.name} COLLATE NOCASE`)).all();
    return { searches: rows.map(toSaved) };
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
      return toSaved(db.select().from(savedSearches).where(eq(savedSearches.id, existing.id)).get()!);
    }
    if (count.n >= MAX_SAVED) throw new HttpError(400, "too_many_saved_searches", t("search.tooManySaved", { count: MAX_SAVED }));
    const id = randomUUID();
    db.insert(savedSearches).values({ id, userId: user.id, name: input.name, query: input.query, filters: input.filters }).run();
    reply.code(201);
    return toSaved(db.select().from(savedSearches).where(eq(savedSearches.id, id)).get()!);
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
      .set({ ...(input.name !== undefined ? { name: input.name } : {}), ...(input.query !== undefined ? { query: input.query } : {}), ...(input.filters !== undefined ? { filters: input.filters } : {}) })
      .where(eq(savedSearches.id, row.id))
      .run();
    return toSaved(db.select().from(savedSearches).where(eq(savedSearches.id, row.id)).get()!);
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
