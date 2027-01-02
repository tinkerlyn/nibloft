import { holdsOne, type CellValue, type DatabaseProperty, type DatabaseRow, type LinkChange } from "../../reuse/database";
import { newLinkedValues, statusColumn, type LinkGroup, type LinkRole } from "../../reuse/links";
import { projectOf, type Making } from "../../reuse/rowRights";
import { atLeast } from "../../reuse/sharing";
import type { DatabaseModel, DatabaseSelection } from "../model";
import { linkEntries } from "../model/overlay";

/** An item whose links are changed. All of it goes through the account's queue, so it holds without a connection too. */
export type LinkedItem = {
  model: DatabaseModel;
  selection: DatabaseSelection;
  properties: DatabaseProperty[];
  row: Pick<DatabaseRow, "id" | "values">;
  groups: readonly LinkGroup[];
  /** Where they can make items: a new one goes where this one is. */
  making: Making;
};

const columnOf = ({ groups }: LinkedItem, role: LinkRole) => {
  const group = groups.find((group) => group.role === role);
  if (!group) throw new Error("This kind of link is switched off.");
  return group.column;
};

/** Keeps the copy until the edit is queued. */
async function during<T>({ model, selection }: LinkedItem, run: () => Promise<T>): Promise<T> {
  const release = model.protectViewing(selection);
  try {
    return await run();
  } finally {
    release();
  }
}

/**
 * Links another item. A kind with room for several is sent as the link to add; one that takes a single entry as the
 * entry that stands there from now on. `status`: set in the same edit, so that an item is never closed as the duplicate of
 * one that it could not be linked with.
 */
export function linkItem(item: LinkedItem, role: LinkRole, target: string, status?: string): Promise<string> {
  const column = columnOf(item, role);
  const linked = linkEntries(item.row.values[column.id]);
  const values: Record<string, CellValue> = { [column.id]: holdsOne(column) ? [target] : [...linked, target] };
  const closing = status && statusColumn(item.properties);
  if (closing) values[closing.id] = status;
  const links: Record<string, LinkChange> = holdsOne(column) ? {} : { [column.id]: { add: [target] } };
  return during(item, () => item.model.setCells(item.selection, item.row.id, values, { links, checkAdvancedChoices: true }));
}

export function unlinkItem(item: LinkedItem, role: LinkRole, target: string): Promise<string> {
  const column = columnOf(item, role);
  const left = linkEntries(item.row.values[column.id]).filter((id) => id !== target);
  return during(item, () => item.model.setCells(item.selection, item.row.id, { [column.id]: left.length ? left : null }, { links: { [column.id]: { remove: [target] } } }));
}

/** A new item goes where this one is, for somebody who can make some in a few projects only. Undefined: they can't make one there. */
export function projectBeside({ making, row }: Pick<LinkedItem, "making" | "row">): Record<string, CellValue> | undefined {
  if (atLeast(making.role, "editor")) return {};
  const project = projectOf(making, row);
  return project === null ? undefined : { [making.accessPropertyId!]: [project] };
}

/**
 * Makes an item that is linked from the start. The link is a cell of the new row, written from its own side: one command,
 * which the server carries out whole or not at all, so no item is left behind when the link is refused.
 */
export function linkNewItem(item: LinkedItem, role: LinkRole, id: string, title: string, status?: string): Promise<string> {
  const { model, selection, properties, row, groups } = item;
  const linked = newLinkedValues(properties, row, role);
  if (!linked) return Promise.reject(new Error("This kind of link is switched off."));
  const values = { ...linked, ...projectBeside(item) };
  // After the last sub-item; elsewhere last, like a row added to the table.
  const after = role === "children" ? (groups.find((group) => group.role === role)?.rows.at(-1)?.id ?? row.id) : undefined;
  return during(item, async () => {
    const made = await model.createRow(selection, { id, title, values, after, pageType: "document" });
    const closing = status && statusColumn(properties);
    // Its own edit, as it is one of another row. It goes only if the item came into being.
    if (closing) await model.setCells(selection, row.id, { [closing.id]: status }, { dependsOn: [made] });
    return made;
  });
}
