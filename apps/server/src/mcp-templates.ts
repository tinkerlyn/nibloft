import { z } from "zod";
import { atLeast, t, type DatabaseData, type DatabaseProperty, type DatabaseRow, type RelatedRow, type RowTemplate } from "@nibloft/shared";
import { ApiError, about, cellValues, databasePath, id, json, markdown, named, sameName, nameIsFree, write, type Call, type ToolKit } from "./mcp-kit.js";
import { column } from "./mcp-columns.js";
import { databaseOf } from "./mcp-views.js";

/** Row templates and their preset values, for MCP. A template is a row: its cells are written like a row's. */

/** Of more templates than these, get_database names them only. */
const DESCRIBED_TEMPLATES = 50;

const titleOf = (template: RowTemplate) => template.title;
const template = (database: DatabaseData, key: string) => named(database.templates, key, "row template", titleOf);

/**
 * Row templates are part of how a database is set up: they need a role on the database itself, as its columns and views
 * do, and not only on the template's own page. A locked database keeps them.
 */
async function templatesToChange(call: Call, databaseId: string) {
  const database = await databaseOf(call, databaseId);
  if (!atLeast(database.role, "editor")) throw new ApiError(t("error.notFound"));
  if (database.locked) throw new ApiError(t("error.databaseLocked"));
  return database;
}

/** Names what the server would refuse without saying which. */
function assertPresets(properties: DatabaseProperty[], values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) {
    const prop = column(properties, key);
    if (value === null || (prop.type !== "select" && prop.type !== "status" && prop.type !== "multi_select")) continue;
    const options = prop.config.options ?? [];
    // Several with one name: the API takes the one offered in the row.
    for (const option of [value].flat())
      if (!options.some((o) => sameName(o.name, String(option)))) named(options, String(option), `option of "${prop.name}"`, (o) => o.name);
  }
}

/** Cell values keyed as the API takes them: by the column's id, so that "name or id" means the same everywhere. */
const byColumnId = (properties: DatabaseProperty[], values: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [column(properties, key).id, value]));

export async function describeTemplates({ call, cells }: Pick<ToolKit, "call" | "cells">, database: DatabaseData) {
  return Promise.all(
    database.templates.map(async (template, at) => {
      const head = {
        id: template.id,
        title: template.title,
        icon: template.icon ?? undefined,
        default: template.id === database.defaultTemplateId || undefined,
      };
      if (at >= DESCRIBED_TEMPLATES) return head;
      const { row, properties, people, related } = await call<{
        row: DatabaseRow;
        properties: DatabaseProperty[];
        people: Record<string, string>;
        related: Record<string, RelatedRow>;
      }>("GET", `${databasePath(database.id)}/rows/${template.id}`);
      return { ...head, values: cells(properties, row, people, related) };
    }),
  );
}

const fields = {
  icon: z.string().max(16).nullable().optional().describe("An emoji."),
  values: cellValues.optional().describe("The preset values of new rows, by column name; null removes a preset. Written like a row's cells."),
  markdown: markdown.optional().describe("The text new rows start with, in Markdown; replaces the template's text."),
  isDefault: z.boolean().optional().describe("Whether new rows start from this template unless another one is chosen."),
};

export function templateTools(kit: ToolKit) {
  const { tool, call } = kit;
  const title = z.string().trim().min(1).max(500);

  /** Writes what a tool's arguments say into a template. */
  async function fill(
    database: DatabaseData,
    templateId: string,
    given: { title?: string; icon?: string | null; values?: Record<string, unknown>; markdown?: string; isDefault?: boolean },
  ) {
    const at = databasePath(database.id);
    if (given.values || given.title !== undefined) {
      await call("PATCH", `${at}/rows/${templateId}`, {
        values: byColumnId(database.properties, given.values ?? {}),
        ...(given.title !== undefined ? { title: given.title } : {}),
      });
    }
    if (given.icon !== undefined) await call("PATCH", `/pages/${templateId}`, { icon: given.icon });
    if (given.markdown !== undefined) await call("PUT", `/pages/${templateId}/content`, { markdown: given.markdown });
    if (given.isDefault) await call("PUT", `${at}/default-template`, { templateId });
    else if (given.isDefault === false && database.defaultTemplateId === templateId) await call("PUT", `${at}/default-template`, { templateId: null });
  }

  const answer = async (databaseId: string, templateId: string) => {
    const database = await databaseOf(call, databaseId);
    const found = database.templates.filter((template) => template.id === templateId);
    return json((await describeTemplates(kit, { ...database, templates: found }))[0]);
  };

  tool(
    "create_row_template",
    {
      title: "Create a row template",
      description: "Adds a row template to a database: rows made from it start with its title, preset values and text.",
      inputSchema: { databaseId: id("database"), title, ...fields },
      annotations: write,
    },
    async ({ databaseId, ...given }) => {
      const database = await templatesToChange(call, databaseId);
      nameIsFree(database.templates, given.title, "row template", titleOf);
      if (given.values) assertPresets(database.properties, given.values);
      const created = await about(`Template "${given.title}"`, async () => {
        const { template } = await call<{ template: RowTemplate }>("POST", `${databasePath(databaseId)}/templates`);
        try {
          await fill(database, template.id, given);
        } catch (err) {
          // Nothing half-made is left in the database: the empty template goes to the trash.
          await call("POST", `${databasePath(databaseId)}/rows/delete`, { ids: [template.id] });
          throw err;
        }
        return template;
      });
      return answer(databaseId, created.id);
    },
  );

  tool(
    "update_row_template",
    {
      title: "Change a row template",
      description: "Changes a row template's title, preset values or text, or makes it the default; what isn't named stays.",
      inputSchema: {
        databaseId: id("database"),
        template: z.string().describe("The template's title (or id)."),
        title: title.optional().describe("The new title."),
        ...fields,
      },
      annotations: { ...write, idempotentHint: true },
    },
    async ({ databaseId, template: key, ...given }) => {
      const database = await templatesToChange(call, databaseId);
      const found = template(database, key);
      if (Object.values(given).every((value) => value === undefined)) throw new ApiError("Nothing to change.");
      if (given.title) nameIsFree(database.templates, given.title, "row template", titleOf, found.id);
      if (given.values) assertPresets(database.properties, given.values);
      await about(`Template "${found.title}"`, () => fill(database, found.id, given));
      return answer(databaseId, found.id);
    },
  );

  tool(
    "delete_row_template",
    {
      title: "Delete a row template",
      description: "Moves a row template to the trash. Rows made from it stay.",
      inputSchema: { databaseId: id("database"), template: z.string().describe("The template's title (or id).") },
      annotations: { ...write, destructiveHint: true },
    },
    async ({ databaseId, template: key }) => {
      const found = template(await templatesToChange(call, databaseId), key);
      await about(`Template "${found.title}"`, () => call("POST", `${databasePath(databaseId)}/rows/delete`, { ids: [found.id] }));
      return json({ deleted: found.title });
    },
  );
}
