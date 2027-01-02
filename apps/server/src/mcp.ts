import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { parseItemKey, rowKeyText, wishedKeysInput, type KeyMatch } from "@nibloft/shared/row-keys";
import {
  anchorQuote,
  BLOCKED_FILTER_ID,
  jsonPageTypeSchema,
  t,
  SEARCH_KINDS,
  type AnnotationsResponse,
  type PageDetail,
  type PageSummary,
  type DatabaseRow,
  type DatabaseProperty,
  type FileInfo,
  type FilterOperator,
  type ReaderSettings,
  type RelatedRow,
  type ViewFilter,
  type WorkspaceSummary,
} from "@nibloft/shared";
import { findTokenUser, type TokenScope } from "./api-tokens.js";
import { HttpError } from "./http.js";
import { requestLocale, withLocale } from "./i18n.js";
import { commentReadTools, commentWriteTools } from "./mcp-comments.js";
import { databaseReadTools, databaseWriteTools } from "./mcp-databases.js";
import { columnsOf } from "./mcp-columns.js";
import {
  ApiError,
  assertNotRowId,
  cellValues,
  blockedFilter,
  categoryFilter,
  exactFilter,
  filterSchema,
  id,
  json,
  looksLikeId,
  markdown,
  read,
  sameName,
  text,
  write,
  type Call,
  type ToolKit,
} from "./mcp-kit.js";
import type { NewReaders } from "@nibloft/shared/project-sharing";
import { toolCall } from "./rate-limit.js";
import { VIA_MCP_HEADER, VIA_MCP_VALUE } from "./usage-limits.js";

const VERSION = "1.5.0";

const INSTRUCTIONS = `Nibloft is a self-hosted app for notes and databases. Each space holds a tree of pages.
Pages and database rows have a pageType describing their body. Databases describe the columns and views of their rows.
Find things with search or list_pages. Read Documents as Markdown with read_page, and query databases with query_database.
An item with a key (WEB-12) can be named by it in read_page, read_comments, add_comment and update_database_row. In a text, a link to a page with its key, its title or both as the words, such as [WEB-12 Fix login](address of the page), follows the page's key, title and status: keep such links as they are.
Columns and select options are named by their names. Shape a database with add_column, update_options, create_view and create_row_template, and check the result with get_database. Changes show at once to people who have the page open, and each version you write is kept in the page's history, marked with your name.
Prefer append_to_page to add to a page; replace_page_content rewrites all of it.
Pages and database rows have comments: read_comments gives their threads. Say something about a page with add_comment, answer with reply_to_comment, and mark a thread as settled with resolve_comment. Comments are written in your person's name, and those concerned are told of them.`;

/** Calls the API as the token's user: the same checks, limits and logs as any request made with the token. */
function apiCaller(app: FastifyInstance, req: FastifyRequest): Call {
  return async (method, url, body) => {
    const res = await app.inject({
      method,
      url: `/api${url}`,
      headers: {
        authorization: req.headers.authorization!,
        // Counted as one MCP call already: the API doesn't count it again as a call of the token.
        [VIA_MCP_HEADER]: VIA_MCP_VALUE,
        ...(req.headers["accept-language"] ? { "accept-language": req.headers["accept-language"] } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    const json = res.body ? JSON.parse(res.body) : {};
    if (res.statusCode >= 400) throw new ApiError(json.message ?? json.error ?? `HTTP ${res.statusCode}`);
    return json;
  };
}

/** Cell values keyed by column name, with option, people and row names instead of ids. */
function readable(properties: DatabaseProperty[], { values, keys }: Pick<DatabaseRow, "values" | "keys">, people: Record<string, string>, related: Record<string, RelatedRow>) {
  const out: Record<string, unknown> = {};
  for (const p of properties) {
    const v = values[p.id];
    if (v === null || v === undefined || (Array.isArray(v) && !v.length)) continue;
    const option = (id: string) => p.config.options?.find((o) => o.id === id)?.name ?? id;
    switch (p.type) {
      case "select":
      case "status":
        out[p.name] = option(String(v));
        break;
      case "multi_select":
        out[p.name] = (v as string[]).map(option);
        break;
      case "unique_id":
        out[p.name] = rowKeyText(p.config, v, keys?.[p.id]);
        break;
      case "person":
      case "created_by":
      case "last_edited_by":
        out[p.name] = (Array.isArray(v) ? (v as string[]) : [v as string]).map((id) => people[id] ?? id);
        break;
      case "relation":
        out[p.name] = (v as string[]).map((id) => {
          const [key] = Object.values(related[id]?.keys ?? {});
          return { id, title: related[id]?.title ?? null, ...(key && { key }) };
        });
        break;
      case "file":
        out[p.name] = (v as { name: string }[]).map((f) => f.name);
        break;
      default:
        out[p.name] = v;
    }
  }
  return out;
}

interface QueryAnswer {
  properties: DatabaseProperty[];
  rows: DatabaseRow[];
  total: number;
  nextCursor: string | null;
  people: Record<string, string>;
  related: Record<string, RelatedRow>;
}

/**
 * The id of the item a key names (WEB-12), among those the token can read, in one database if it is said. What isn't a
 * key, or names nothing, stays as it is: the API then answers as for a page that doesn't exist.
 */
async function itemId(call: Call, value: string, databaseId?: string): Promise<string> {
  if (!parseItemKey(value)) return value;
  const matches = await call<{ matches: KeyMatch[] }>("GET", `/items/by-key/${encodeURIComponent(value)}`).then(
    (answer) => answer.matches,
    (err: unknown) => {
      if (err instanceof ApiError) return [];
      throw err;
    },
  );
  const here = databaseId ? matches.filter((match) => match.databaseId === databaseId) : matches;
  const current = here.filter((match) => match.current);
  const one = here.length === 1 ? here[0] : current.length === 1 ? current[0] : undefined;
  if (one) return one.id;
  if (!here.length) return value;
  // Nothing of the items is listed: the database is named by the caller.
  const several = here.every((match) => match.databaseId === here[0]!.databaseId);
  throw new ApiError(
    several
      ? `The key "${value}" names more than one item of this database: give the item's id (search finds them).`
      : `The key "${value}" names an item in more than one database: say which with databaseId (see list_databases), or give the item's id.`,
  );
}

/** The tools a token gets: reading always, writing unless it is read-only. */
function buildServer(call: Call, scope: TokenScope, baseUrl: string): McpServer {
  const server = new McpServer({ name: "nibloft", version: VERSION }, { instructions: INSTRUCTIONS });
  const tool = <A extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; inputSchema: A; annotations: ToolAnnotations },
    run: (args: z.infer<z.ZodObject<A>>) => Promise<CallToolResult>,
  ) =>
    server.registerTool(name, config, (async (args: z.infer<z.ZodObject<A>>) => {
      try {
        return await toolCall.run({ admitted: false }, () => run(args));
      } catch (err) {
        if (err instanceof ApiError) return { isError: true, content: [{ type: "text", text: err.message }] };
        throw err;
      }
    }) as never);
  const kit: ToolKit = { call, tool, cells: (properties, row, people, related) => readable(properties, row, people, related) };
  const comments = { ...kit, baseUrl, pageOf: (page: string, databaseId?: string) => itemId(call, page, databaseId) };

  tool(
    "search",
    {
      title: "Search",
      description:
        "Searches page titles, page content, the values of database rows (\"Customer: Dupont\") and attached files (PDFs, scans) in the spaces this connection can reach. " +
        "Filters narrow the results; with filters and no query, lists the most recently changed pages that match them.",
      inputSchema: {
        query: z.string().max(200).optional().describe("Words to find; every word must appear, the last one may be unfinished."),
        space_id: z.string().optional().describe("Only in this space (see list_spaces)."),
        kind: z.enum(SEARCH_KINDS).optional().describe("Only pages, databases, database rows or attached files."),
        database_id: z.string().optional().describe("Only rows of this database."),
        author_id: z.string().optional().describe("Only pages created (files: added) by this person."),
        edited_since: z
          .string()
          .regex(/^(\d{1,4}d|\d{4}-\d{2}-\d{2})$/)
          .optional()
          .describe('Only pages changed since a number of days ("7d") or a date ("2026-01-31").'),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: read,
    },
    async ({ query, space_id, kind, database_id, author_id, edited_since, limit }) => {
      const params = new URLSearchParams({ q: query ?? "", limit: String(limit ?? 20) });
      const filters = { workspaceId: space_id, kind, databaseId: database_id, authorId: author_id, editedSince: edited_since };
      for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
      return json((await call<{ results: unknown[] }>("GET", `/search?${params}`)).results);
    },
  );

  tool(
    "list_spaces",
    { title: "List spaces", description: "The spaces this connection can reach, with your role in each.", inputSchema: {}, annotations: read },
    async () => {
      const { workspaces } = await call<{ workspaces: WorkspaceSummary[] }>("GET", "/workspaces");
      return json(workspaces.map((w) => ({ id: w.id, name: w.name, kind: w.kind, role: w.role })));
    },
  );

  tool(
    "list_pages",
    {
      title: "List pages",
      description: "Every page and database of a space, as a tree (parentId null at the root). Database rows are not listed: use query_database.",
      inputSchema: { spaceId: id("space") },
      annotations: read,
    },
    async ({ spaceId }) => {
      const { pages } = await call<{ pages: PageSummary[] }>("GET", `/workspaces/${encodeURIComponent(spaceId)}/pages`);
      return json(
        pages.map((p) => ({ id: p.id, parentId: p.parentId, kind: p.kind, pageType: p.pageType, title: p.title, ...(p.icon ? { icon: p.icon } : {}) })),
      );
    },
  );

  tool(
    "read_page",
    {
      title: "Read a page",
      description:
        "A page's title, place and type. Documents include Markdown, and rows include permitted cell values. For a database, use get_database and query_database.",
      inputSchema: {
        pageId: z.string().min(1).describe("The page's id, or an item's key such as WEB-12."),
        databaseId: z.string().min(1).optional().describe("With a key that two databases use: the database of the item."),
      },
      annotations: read,
    },
    async ({ pageId, databaseId }) => {
      const pid = encodeURIComponent(await itemId(call, pageId, databaseId));
      const { page } = await call<{
        page: PageDetail;
      }>("GET", `/pages/${pid}`);
      if (page.kind === "database") return text(`"${page.title}" is a database: use get_database and query_database with id ${page.id}.`);

      const head: Record<string, unknown> = {
        id: page.id,
        title: page.title,
        kind: page.kind,
        pageType: page.pageType,
        path: page.breadcrumb.map((b) => b.title).join(" / "),
        updatedAt: page.updatedAt,
      };
      if (page.kind === "row" && page.parentId) {
        const { properties, row, people, related } = await call<Pick<QueryAnswer, "properties" | "people" | "related"> & { row: DatabaseRow }>(
          "GET",
          `/databases/${encodeURIComponent(page.parentId)}/rows/${pid}`,
        );
        head.databaseId = page.parentId;
        head.values = readable(properties, row, people, related);
      }
      if (page.pageType !== null && page.pageType !== "document") {
        return json({ ...head, url: `${baseUrl}/page/${pid}`, explanation: t("mcp.typedPage", { type: page.pageType }) });
      }
      const content = await call<{ markdown: string }>("GET", `/pages/${pid}/content`);
      return text(`${JSON.stringify(head, null, 1)}\n\n${content.markdown}`);
    },
  );

  tool("list_databases", { title: "List databases", description: "The databases this connection can read.", inputSchema: {}, annotations: read }, async () =>
    json((await call<{ databases: unknown[] }>("GET", "/databases?partial=1")).databases),
  );

  databaseReadTools(kit);

  tool(
    "query_database",
    {
      title: "Query a database",
      description: "Rows of a database, filtered and sorted, with their cell values by column name. Returns nextCursor while more rows remain.",
      inputSchema: {
        databaseId: id("database"),
        filters: z.array(filterSchema).max(20).optional(),
        filterMode: z.enum(["and", "or"]).optional(),
        sorts: z
          .array(z.object({ column: z.string(), direction: z.enum(["asc", "desc"]) }))
          .max(5)
          .optional(),
        viewId: z.string().optional().describe("Use a view's filters and sorts instead."),
        limit: z.number().int().min(1).max(200).optional(),
        cursor: z.string().optional(),
      },
      annotations: read,
    },
    async ({ databaseId, filters, filterMode, sorts, viewId, limit, cursor }) => {
      const properties = filters?.some((f) => f.rows || f.categories || looksLikeId(f.value)) ? await columnsOf(call, databaseId) : [];
      const asked: ViewFilter[] = [];
      for (const filter of filters ?? []) {
        const { column: key, operator, value } = filter;
        const prop = properties.find((p) => p.id === key || sameName(p.name, key));
        const where = `The filter on "${prop?.name ?? key}"`;
        if (key === BLOCKED_FILTER_ID) asked.push(blockedFilter(filter));
        else if (filter.categories) asked.push(categoryFilter(where, prop, filter));
        else if (filter.rows) asked.push(exactFilter(where, prop, filter));
        else {
          if (prop?.type === "relation" && looksLikeId(value)) await assertNotRowId(call, where, value);
          asked.push({ propertyId: key, operator: operator as FilterOperator, value: (value ?? null) as ViewFilter["value"] });
        }
      }
      const res = await call<QueryAnswer>("POST", `/databases/${encodeURIComponent(databaseId)}/query`, {
        ...(filters ? { filters: asked } : {}),
        ...(filterMode ? { filterMode } : {}),
        ...(sorts ? { sorts: sorts.map((s) => ({ propertyId: s.column, direction: s.direction })) } : {}),
        ...(viewId ? { viewId } : {}),
        limit: limit ?? 50,
        ...(cursor ? { cursor } : {}),
      });
      return json({
        total: res.total,
        nextCursor: res.nextCursor,
        rows: res.rows.map((r) => ({
          id: r.id,
          title: r.title,
          pageType: r.pageType,
          values: readable(res.properties, r, res.people, res.related),
          updatedAt: r.updatedAt,
        })),
      });
    },
  );

  tool(
    "list_file_annotations",
    {
      title: "List the annotations of a file",
      description:
        "The annotations people made on an attached file (a PDF) in the reader: highlights, underlines, strikes, notes, regions and ink, " +
        "page by page, with their color and what it means to you, the passage quoted and the comment. The file's id is in the page's " +
        "content (/api/attachments/<id>) or in search results (file.id).",
      inputSchema: { fileId: id("attached file") },
      annotations: read,
    },
    async ({ fileId }) => {
      const fid = encodeURIComponent(fileId);
      const [{ annotations }, { settings }, info] = await Promise.all([
        call<AnnotationsResponse>("GET", `/attachments/${fid}/annotations`),
        call<{ settings: ReaderSettings }>("GET", "/me/reader-settings"),
        call<FileInfo>("GET", `/attachments/${fid}/info`),
      ]);
      return json({
        file: { id: info.file.id, name: info.file.filename, pages: info.file.pageCount, page: { id: info.page.id, title: info.page.title } },
        annotations: annotations.map((a) => {
          const quote = anchorQuote(a.anchor);
          return {
            id: a.id,
            page: a.page + 1,
            kind: a.kind,
            color: a.color,
            ...(settings.colorLabels[a.color] ? { label: settings.colorLabels[a.color] } : {}),
            ...(quote ? { quote } : {}),
            ...(a.comment ? { comment: a.comment } : {}),
            author: a.createdByName,
            updatedAt: a.updatedAt,
          };
        }),
      });
    },
  );

  commentReadTools(comments);

  if (scope.readOnly) return server;

  commentWriteTools(comments);

  tool(
    "create_page",
    {
      title: "Create a page",
      description:
        "Creates a page at the root of a space or inside another page, with its Document content in Markdown. Use REST POST /api/file-pages for PDF File pages.",
      inputSchema: {
        spaceId: id("space"),
        parentId: z.string().nullable().optional().describe("The parent page's id; none for the root of the space."),
        title: z.string().max(500),
        icon: z.string().max(16).optional().describe("An emoji."),
        pageType: jsonPageTypeSchema.optional(),
        markdown: markdown.optional(),
      },
      annotations: write,
    },
    async ({ spaceId, parentId, title, icon, pageType, markdown: md }) => {
      const { page } = await call<{ page: { id: string } }>("POST", "/pages", {
        workspaceId: spaceId,
        parentId: parentId ?? null,
        title,
        ...(icon ? { icon } : {}),
        pageType,
        ...(md ? { markdown: md } : {}),
      });
      return json({ id: page.id, created: true });
    },
  );

  for (const name of ["quick_capture", "capture_to_inbox"]) tool(
    name,
    {
      title: "Quick capture",
      description:
        "Saves a note as a subpage of a Document or a row in a database. Choose a destination in My account › Quick capture or pass destinationId. The first line becomes the title unless one is given.",
      inputSchema: {
        text: markdown.describe("The note, in Markdown."),
        destinationId: id("page or database").optional(),
        title: z.string().max(500).optional(),
        url: z.string().max(4000).optional().describe("A link the note is about."),
      },
      annotations: write,
    },
    async ({ text: note, title, url, destinationId }) => {
      const { page } = await call<{ page: { id: string; title: string } }>("POST", "/capture", { text: note, title, url, destinationId });
      return json({ id: page.id, title: page.title, created: true });
    },
  );

  tool(
    "update_page",
    {
      title: "Rename a page",
      description: "Changes a page's title or icon.",
      inputSchema: { pageId: id("page"), title: z.string().max(500).optional(), icon: z.string().max(16).nullable().optional() },
      annotations: { ...write, idempotentHint: true },
    },
    async ({ pageId, title, icon }) => {
      await call("PATCH", `/pages/${encodeURIComponent(pageId)}`, { ...(title !== undefined ? { title } : {}), ...(icon !== undefined ? { icon } : {}) });
      return json({ ok: true });
    },
  );

  tool(
    "append_to_page",
    {
      title: "Add to a page",
      description: "Adds Markdown at the end of a page or database row.",
      inputSchema: { pageId: id("page"), markdown },
      annotations: write,
    },
    async ({ pageId, markdown: md }) => {
      await call("POST", `/pages/${encodeURIComponent(pageId)}/content`, { markdown: md });
      return json({ ok: true });
    },
  );

  tool(
    "replace_page_content",
    {
      title: "Rewrite a page",
      description: "Replaces all of a page's content with this Markdown. The previous content stays in the page's history. Read the page first.",
      inputSchema: { pageId: id("page"), markdown },
      annotations: { ...write, destructiveHint: true, idempotentHint: true },
    },
    async ({ pageId, markdown: md }) => {
      await call("PUT", `/pages/${encodeURIComponent(pageId)}/content`, { markdown: md });
      return json({ ok: true });
    },
  );

  tool(
    "move_page",
    {
      title: "Move a page",
      description: "Moves a page under another page of the same space, or to its root.",
      inputSchema: { pageId: id("page"), parentId: z.string().nullable().describe("The new parent's id, or null for the root.") },
      annotations: { ...write, idempotentHint: true },
    },
    async ({ pageId, parentId }) => {
      const { readers } = (await call("POST", `/pages/${encodeURIComponent(pageId)}/move`, { parentId })) as { readers?: NewReaders };
      // Below an item of a shared project: said, as a person is told in the app.
      return json({ ok: true, ...(readers && { newReaders: { project: readers.project, people: readers.people } }) });
    },
  );

  tool(
    "trash_page",
    {
      title: "Move to the trash",
      description: "Moves a page, a database or a database row to the trash, with its subpages. People can restore it from the trash.",
      inputSchema: { pageId: id("page") },
      annotations: { ...write, destructiveHint: true, idempotentHint: true },
    },
    async ({ pageId }) => {
      await call("DELETE", `/pages/${encodeURIComponent(pageId)}`);
      return json({ ok: true });
    },
  );

  databaseWriteTools(kit);

  tool(
    "add_database_row",
    {
      title: "Add a row",
      description:
        "Adds a row to a database, with its cell values by column name and, optionally, Document content in Markdown. Use REST POST /api/file-pages for PDF File rows.",
      inputSchema: {
        databaseId: id("database"),
        values: cellValues,
        keys: wishedKeysInput
          .optional()
          .describe(
            'Only to keep the number an item had elsewhere: the key it is to have, by the name of the ID column, e.g. {"ID": "WEB-7"}. ' +
              "Its prefix is the key of the project set in values. A key that was ever used is refused. Needs full access; without it, the row gets the next number.",
          ),
        pageType: jsonPageTypeSchema.optional(),
        markdown: markdown.optional(),
      },
      annotations: write,
    },
    async ({ databaseId, values, keys, pageType, markdown: md }) => {
      const { row } = await call<{ row: { id: string } }>("POST", `/databases/${encodeURIComponent(databaseId)}/rows`, {
        values,
        keys,
        pageType,
        ...(md ? { markdown: md } : {}),
      });
      return json({ id: row.id, created: true });
    },
  );

  tool(
    "update_database_row",
    {
      title: "Change a row",
      description:
        "Changes cells of a database row, its place in the order by hand, or both at once; cells not named stay as they are. " +
        "There is one order by hand per database, which all its views without a sort show.",
      inputSchema: {
        databaseId: id("database"),
        rowId: z.string().min(1).describe("The row's id, or its key such as WEB-12."),
        values: cellValues.optional(),
        after: z.string().min(1).nullable().optional().describe("Puts the row right after this one (id or key); null: before all rows."),
        before: z.string().min(1).optional().describe("Puts the row right before this one (id or key). Not together with after."),
      },
      annotations: { ...write, idempotentHint: true },
    },
    async ({ databaseId, rowId, values, after, before }) => {
      const row = await itemId(call, rowId, databaseId);
      const place = {
        ...(after !== undefined && { after: after && (await itemId(call, after, databaseId)) }),
        ...(before !== undefined && { before: await itemId(call, before, databaseId) }),
      };
      await call("PATCH", `/databases/${encodeURIComponent(databaseId)}/rows/${encodeURIComponent(row)}`, { values, ...place });
      return json({ ok: true });
    },
  );

  return server;
}

/** The requests a JSON-RPC body holds (one or a batch) that expect an answer: what an MCP call is counted by. */
export function rpcRequests(body: unknown): number {
  const messages = Array.isArray(body) ? body : [body];
  return messages.filter((m) => m && typeof m === "object" && typeof (m as { method?: unknown }).method === "string" && "id" in m).length;
}

/**
 * The MCP server (Streamable HTTP, without sessions), for AI agents such as Claude: each request is answered on its
 * own, with the tools of the token it carries. Tokens are personal API tokens, or tokens given to an app with OAuth.
 */
export const mcpRoutes: FastifyPluginAsync = async (app) => {
  const metadata = `${app.config.appUrl}/.well-known/oauth-protected-resource/mcp`;
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id",
    "access-control-expose-headers": "www-authenticate, mcp-session-id, retry-after",
  };
  const rpcError = (code: number, message: string, data?: Record<string, unknown>) => ({ jsonrpc: "2.0", error: { code, message, ...(data ? { data } : {}) }, id: null });

  app.options("/mcp", async (_req, reply) =>
    reply
      .headers({ ...cors, "access-control-allow-methods": "GET, POST, DELETE, OPTIONS" })
      .status(204)
      .send(),
  );

  app.post("/mcp", async (req, reply) => {
    reply.headers(cors);
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const found = bearer ? findTokenUser(app.db, bearer) : null;
    if (!found) {
      // Tells the app where to sign in (OAuth discovery).
      return reply
        .status(401)
        .header("www-authenticate", `Bearer resource_metadata="${metadata}"${bearer ? ', error="invalid_token"' : ""}`)
        .send(rpcError(-32001, "Unauthorized"));
    }
    // The MCP switch and limit of the owners the token reaches, when the server counts usage. A batch counts for each
    // of its requests; the answers to the server and notifications are free.
    req.user = found.user;
    try {
      withLocale(requestLocale(req), () => app.usageLimits?.meterToken("mcp", found.user, found.scope, { cost: rpcRequests(req.body) }));
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      const retry = typeof error.data?.retryAfterSeconds === "number" ? { "retry-after": String(error.data.retryAfterSeconds) } : {};
      return reply
        .headers(retry)
        .status(error.statusCode)
        .send(rpcError(error.statusCode === 429 ? -32003 : -32002, error.message, { code: error.code, ...error.data }));
    }
    const server = buildServer(apiCaller(app, req), found.scope, app.config.appUrl);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    reply.hijack();
    for (const [k, v] of Object.entries(cors)) reply.raw.setHeader(k, v);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  // Without sessions, there is no stream to open or session to end.
  for (const method of ["GET", "DELETE"] as const) {
    app.route({
      method,
      url: "/mcp",
      handler: async (_req, reply) =>
        reply
          .headers({ ...cors, allow: "POST" })
          .status(405)
          .send(rpcError(-32000, "Method not allowed.")),
    });
  }
};
