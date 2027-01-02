import { roleOfRow, type DatabaseData, type DatabaseRow } from "./databases.js";
import { atLeast } from "./pages.js";
import { filterText, type NewRowValues } from "./views.js";

/*
 * What somebody may do with the rows of a database, as the server tells it with them (`role`, `createIn`, `accessPropertyId`): for the
 * browser and the iPad. The server has its own rules and checks each change.
 */

/**
 * Whether somebody may change this row. Not the same for all rows of a database: of one they may only read, or have a part of,
 * they can be an editor of some rows.
 */
export const mayChange = (data: Pick<DatabaseData, "role">, row: Pick<DatabaseRow, "role">): boolean => atLeast(roleOfRow(data, row), "editor");

export type Making = Pick<DatabaseData, "role" | "createIn" | "accessPropertyId">;

/** Whether somebody may add rows, and put them in order by hand: anywhere in the database, or in some projects only (`createIn`). */
export const mayMakeRows = ({ role, createIn }: Making): boolean => atLeast(role, "editor") || !!createIn?.length;

/** A new row in this project. */
export const inProject = <T extends Partial<NewRowValues>>(column: string, project: string, row: T): T => {
  const { [column]: _named, ...links } = row.links ?? {};
  return { ...row, values: { ...row.values, [column]: [project] }, links };
};

/**
 * A new row as somebody may make it who can in some projects only: with the project that the view or the group names, or the one
 * they have. "ask": none is named, and they have several. Null: it would go where they may make none.
 */
export function placed<T extends Partial<NewRowValues>>(data: Making & { related: Record<string, { title: string }> }, row: T): T | "ask" | null {
  const { role, createIn = [], accessPropertyId: column, related } = data;
  if (atLeast(role, "editor") || !column) return row;
  const cell = row.values?.[column];
  const named = Array.isArray(cell) ? (cell as string[]) : (row.links?.[column] ?? []);
  if (!named.length) return createIn.length === 1 ? inProject(column, createIn[0]!, row) : "ask";
  // A view can name it by its title.
  const ids = named.map((name) => createIn.find((id) => id === name || (!!related[id] && filterText(related[id].title) === filterText(name))));
  return ids.length === 1 && ids[0] ? inProject(column, ids[0], row) : null;
}

/** The project of a row, if they can add others to it. */
export const projectOf = (
  { createIn, accessPropertyId: column }: Pick<Making, "createIn" | "accessPropertyId">,
  row: Pick<DatabaseRow, "values">,
): string | null => {
  const cell = column && row.values[column];
  return Array.isArray(cell) && cell.length === 1 && createIn?.includes(cell[0] as string) ? (cell[0] as string) : null;
};
/** Whether somebody may add a row that goes with this one: a copy, a sub-item. */
export const mayAddTo = (data: Making, row: Pick<DatabaseRow, "values">): boolean => atLeast(data.role, "editor") || projectOf(data, row) !== null;

/** The templates they may start a row from: each makes one of its own project. */
export const templatesFor = (data: Making & Pick<DatabaseData, "templates">) =>
  atLeast(data.role, "editor") ? data.templates : data.templates.filter(({ project }) => !!project && !!data.createIn?.includes(project));

/** Whether these rows would be out of their reach in the trash: said before they go there. */
export const cantRestore = (data: Pick<DatabaseData, "limits">, rows: readonly Pick<DatabaseRow, "role">[]) => !!data.limits && rows.some((row) => row.role !== "full");
