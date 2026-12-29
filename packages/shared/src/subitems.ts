import type { DatabaseProperty, DatabaseRow } from "./databases.js";
import { statusGroupOf, type LinkRole } from "./property-meanings.js";

/**
 * Sub-items, dependencies and the other kinds of links are relations of a database to itself with a role
 * (`LINK_ROLES`). Filters, rollups, formulas and the API see ordinary relations.
 */

/** How far moving a row's dates carries along the rows it blocks, and how deep a tree is followed. */
export const MAX_CHAIN_DEPTH = 50;

/** The relation column of a database with a role, if any. */
export function roleProperty(properties: DatabaseProperty[], role: LinkRole): DatabaseProperty | undefined {
  return properties.find((p) => p.type === "relation" && p.config.role === role);
}

/** The two columns of sub-items, when they are turned on. */
export function subItemProps(properties: DatabaseProperty[]): { parent: DatabaseProperty; children: DatabaseProperty } | null {
  const parent = roleProperty(properties, "parent");
  const children = roleProperty(properties, "children");
  return parent && children ? { parent, children } : null;
}

/** The two columns of dependencies, when they are turned on. */
export function dependencyProps(properties: DatabaseProperty[]): { blocks: DatabaseProperty; blockedBy: DatabaseProperty } | null {
  const blocks = roleProperty(properties, "blocks");
  const blockedBy = roleProperty(properties, "blockedBy");
  return blocks && blockedBy ? { blocks, blockedBy } : null;
}

const ids = (row: DatabaseRow | undefined, propId: string): string[] => {
  const v = row?.values[propId];
  return Array.isArray(v) ? (v as string[]) : [];
};

export interface TreeRow {
  row: DatabaseRow;
  depth: number;
  /** Sub-items shown under it (folded or not). */
  childCount: number;
  /** Shown only because one of its sub-items matches the view's filters. */
  context: boolean;
}

/**
 * Rows of a view as a tree: sub-items under their parent, in the view's order. A sub-item matching the filters keeps
 * its parents visible (marked as context); rows inside a folded parent are left out.
 */
export function nestRows(shown: DatabaseRow[], all: DatabaseRow[], parentPropId: string, folded: ReadonlySet<string> = new Set()): TreeRow[] {
  const byId = new Map(all.map((r) => [r.id, r]));
  for (const r of shown) byId.set(r.id, r);
  const parentOf = (r: DatabaseRow): DatabaseRow | undefined => {
    const id = ids(r, parentPropId)[0];
    return id && id !== r.id ? byId.get(id) : undefined;
  };
  // A row comes where the view has it, whatever comes with it: it can be moved past the sub-items of others, and its own.
  // One that is only shown for its sub-items comes where the first of them is.
  const order = new Map(shown.map((r, i) => [r.id, i]));
  const matching = new Set(shown.map((r) => r.id));
  shown.forEach((r, i) => {
    let cur = parentOf(r);
    for (let depth = 1; cur && depth <= MAX_CHAIN_DEPTH; depth++) {
      if (order.has(cur.id)) break;
      order.set(cur.id, i);
      cur = parentOf(cur);
    }
  });
  const children = new Map<string, DatabaseRow[]>();
  const roots: DatabaseRow[] = [];
  for (const id of order.keys()) {
    const r = byId.get(id)!;
    const p = parentOf(r);
    if (p && order.has(p.id)) {
      const list = children.get(p.id) ?? [];
      list.push(r);
      children.set(p.id, list);
    } else roots.push(r);
  }
  const byOrder = (a: DatabaseRow, b: DatabaseRow) => order.get(a.id)! - order.get(b.id)!;
  const out: TreeRow[] = [];
  const placed = new Set<string>();
  const visit = (r: DatabaseRow, depth: number, hidden: boolean) => {
    if (placed.has(r.id)) return;
    placed.add(r.id);
    const kids = (children.get(r.id) ?? []).sort(byOrder);
    if (!hidden) out.push({ row: r, depth, childCount: kids.length, context: !matching.has(r.id) });
    if (depth >= MAX_CHAIN_DEPTH) return;
    for (const k of kids) visit(k, depth + 1, hidden || folded.has(r.id));
  };
  for (const r of roots.sort(byOrder)) visit(r, 0, false);
  // Rows caught in a loop (stored before loops were refused) still show, at the top level.
  for (const id of order.keys()) if (!placed.has(id)) visit(byId.get(id)!, 0, false);
  return out;
}

/**
 * Whether a row counts as done, for the progress of its parent: its first status column is in the "done" category,
 * or else its first checkbox is checked. Null when the database has neither.
 */
export function rowDone(properties: DatabaseProperty[], row: DatabaseRow): boolean | null {
  const column = doneProperty(properties);
  if (!column) return null;
  const v = row.values[column.id];
  return column.type === "checkbox" ? v === true : v != null && statusGroupOf(column.config.options?.find((o) => o.id === v)) === "done";
}

/** The column that says whether a row is done. */
export const doneProperty = (properties: DatabaseProperty[]): DatabaseProperty | undefined =>
  properties.find((p) => p.type === "status") ?? properties.find((p) => p.type === "checkbox");

/** Whether a row holds up the rows it blocks: the one place that says so. Without a column that says "done", none does. */
export const holdsUp = (properties: DatabaseProperty[], row: DatabaseRow): boolean => rowDone(properties, row) === false;

/** The columns that `openBlockers` reads: none when dependencies are off. */
export function blockedInputs(properties: DatabaseProperty[]): string[] {
  const deps = dependencyProps(properties);
  return deps ? [deps.blockedBy.id, doneProperty(properties)?.id ?? []].flat() : [];
}

/**
 * What the rows wait for: by the id of each blocked row, the rows under its "Blocked by" that are not done. `rows` are all
 * the rows this reader may read: one that is hidden from them or in the trash isn't among them, and so blocks nothing.
 */
export function openBlockers(properties: DatabaseProperty[], rows: readonly DatabaseRow[]): Map<string, DatabaseRow[]> {
  const blocked = new Map<string, DatabaseRow[]>();
  const blockedBy = dependencyProps(properties)?.blockedBy.id;
  if (!blockedBy) return blocked;
  let byId: Map<string, DatabaseRow> | undefined;
  for (const row of rows) {
    const named = ids(row, blockedBy);
    if (!named.length) continue;
    byId ??= new Map(rows.map((r) => [r.id, r]));
    const open = named.flatMap((id) => {
      const blocker = id === row.id ? undefined : byId!.get(id);
      return blocker && holdsUp(properties, blocker) ? [blocker] : [];
    });
    if (open.length) blocked.set(row.id, open);
  }
  return blocked;
}

/** Sub-items of a row, in the database's order, with how many are done (null: nothing tells). */
export function subItemsOf(properties: DatabaseProperty[], rows: DatabaseRow[], row: DatabaseRow): { items: DatabaseRow[]; done: number | null } {
  const sub = subItemProps(properties);
  if (!sub) return { items: [], done: null };
  const wanted = new Set(ids(row, sub.children.id));
  const items = rows.filter((r) => wanted.has(r.id) && r.id !== row.id);
  const states = items.map((r) => rowDone(properties, r));
  return { items, done: states.some((s) => s === null) ? null : states.filter(Boolean).length };
}
