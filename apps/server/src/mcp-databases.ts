import { z } from "zod";
import type { DatabaseData, UserDirectoryEntry } from "@nibloft/shared";
import { ApiError, databasePath, id, json, read, write, type ToolKit } from "./mcp-kit.js";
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
        "A database's columns with their settings and options, its views with their filters, sorts and groups, its row templates with their preset values, and how many rows it has.",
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
        columns: await describeColumns(call, database.properties),
        views: database.views.map((view) => describeView(database, view)),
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
        // Nothing half-made stays behind. Trashing takes full access, which an editor of the parent page may not have.
        const gone = await call("DELETE", `/pages/${database.id}`).then(
          () => true,
          () => false,
        );
        if (!(err instanceof ApiError)) throw err;
        throw new ApiError(`${err.message} ${gone ? "The database wasn't created." : `The database ${database.id} was made without all columns: add them with add_column.`}`);
      }
      const properties = await columnsOf(call, database.id);
      return json({ id: database.id, columns: await describeColumns(call, properties) });
    },
  );

  columnTools(kit);
  viewTools(kit);
  templateTools(kit);
}
