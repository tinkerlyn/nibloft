import { z } from "zod";
import type { DatabaseData, UserDirectoryEntry } from "@nibloft/shared";
import { ApiError, databasePath, id, json, read, write, type Call, type ToolKit } from "./mcp-kit.js";
import { addColumn, columnSpec, columnTools, columnsOf, describeColumns, type ColumnSpec } from "./mcp-columns.js";
import { databaseOf, describeView, viewTools } from "./mcp-views.js";
import { describeTemplates, templateTools } from "./mcp-templates.js";

/** The tools that read and shape databases: columns, views and row templates. Rows have theirs in mcp.ts. */

export function databaseReadTools(kit: ToolKit) {
  const { tool, call } = kit;

  tool(
    "get_database",
    {
      title: "Get a database",
      description:
        "A database's columns with their settings and options, its views with their filters, sorts and groups, its row templates with their preset values, and how many rows it has. A relation names its otherSide, the column that shows the same links from the other rows; a Related column is its own.",
      inputSchema: { databaseId: id("database") },
      annotations: read,
    },
    async ({ databaseId }) => {
      const database = await databaseOf(call, databaseId);
      return json({
        id: database.id,
        title: database.title,
        role: database.role,
        locked: database.locked || undefined,
        columns: await describeColumns(call, database.properties, database.related),
        views: await Promise.all(database.views.map((view) => describeView(call, database, view))),
        templates: await describeTemplates(kit, database),
        rowCount: database.rows.length,
      });
    },
  );

  tool(
    "list_people",
    {
      title: "List people",
      description: "The people a person column can name, with their ids. The one marked me is you.",
      inputSchema: {},
      annotations: read,
    },
    async () => {
      const [{ users }, { user }] = await Promise.all([
        call<{ users: UserDirectoryEntry[] }>("GET", "/users"),
        call<{ user: { id: string } }>("GET", "/auth/me"),
      ]);
      return json(users.map((u) => ({ id: u.id, name: u.name, me: u.id === user.id || undefined })));
    },
  );
}

/**
 * Takes a database that couldn't be made whole back, with the other sides its relations added to other databases, and
 * says what became of it. Trashing takes full access, which an editor of the parent page may not have: then both stay.
 */
async function discard(call: Call, databaseId: string): Promise<string> {
  const made = await columnsOf(call, databaseId).catch(() => []);
  const gone = await call("DELETE", `/pages/${databaseId}`).then(
    () => true,
    () => false,
  );
  if (!gone) return `The database ${databaseId} was made without all columns: add them with add_column.`;
  const left: string[] = [];
  for (const { type, config } of made) {
    if (type !== "relation" || !config.twinPropertyId || config.databaseId === databaseId) continue;
    await call("DELETE", `${databasePath(config.databaseId!)}/properties/${config.twinPropertyId}`).catch(() => left.push(config.databaseId!));
  }
  const rest = left.length ? ` The other side of a relation is still a column of ${left.join(", ")}: delete it with delete_column.` : "";
  return `The database wasn't created.${rest}`;
}

/** The last call of each database that is being changed. */
const turns = new Map<string, Promise<unknown>>();

/** Runs after the calls on the same database that came before. */
function inTurn<T>(databaseId: string, run: () => Promise<T>): Promise<T> {
  const result = (turns.get(databaseId) ?? Promise.resolve()).then(run);
  const settled: Promise<unknown> = result
    .catch(() => {})
    .finally(() => {
      if (turns.get(databaseId) === settled) turns.delete(databaseId);
    });
  turns.set(databaseId, settled);
  return result;
}

/**
 * The tools read the options of a column or a view, change them and write them back whole: two calls at once would undo
 * each other, so those on one database take turns.
 */
const takingTurns = (kit: ToolKit): ToolKit => ({
  ...kit,
  tool: (name, config, run) =>
    kit.tool(name, config, (args) => {
      const { databaseId } = args as { databaseId?: string };
      return databaseId ? inTurn(databaseId, () => run(args)) : run(args);
    }),
});

export function databaseWriteTools(kit: ToolKit) {
  const { tool, call } = kit;

  tool(
    "create_database",
    {
      title: "Create a database",
      description:
        "Creates a database (a table): a title column, then the columns given, in their order. Relations, rollups and formulas may use the columns listed before them.",
      inputSchema: {
        spaceId: id("space"),
        parentId: z.string().nullable().optional().describe("The parent page's id; none for the root of the space."),
        title: z.string().max(500),
        titleColumn: columnSpec.name.optional().describe('The name of the title column, such as "Task".'),
        columns: z.array(z.object(columnSpec)).max(50).optional(),
      },
      annotations: write,
    },
    async ({ spaceId, parentId, title, titleColumn, columns }) => {
      const { database } = await call<{ database: DatabaseData }>("POST", "/databases", { workspaceId: spaceId, parentId: parentId ?? null, title });
      const at = databasePath(database.id);
      try {
        // The columns a new database starts with, besides its title, give way to the ones asked for.
        if (columns?.length) for (const p of database.properties) if (p.type !== "title") await call("DELETE", `${at}/properties/${p.id}`);
        if (titleColumn) await call("PATCH", `${at}/properties/${database.properties.find((p) => p.type === "title")!.id}`, { name: titleColumn });
        for (const spec of columns ?? []) await addColumn(call, database.id, spec as ColumnSpec);
      } catch (err) {
        const outcome = await discard(call, database.id);
        if (!(err instanceof ApiError)) throw err;
        throw new ApiError(`${err.message} ${outcome}`);
      }
      const properties = await columnsOf(call, database.id);
      return json({ id: database.id, columns: await describeColumns(call, properties) });
    },
  );

  const changing = takingTurns(kit);
  columnTools(changing);
  viewTools(changing);
  templateTools(changing);
}
