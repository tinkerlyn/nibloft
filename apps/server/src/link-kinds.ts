import { randomUUID } from "node:crypto";
import { MAX_LINKED_ROWS, t, type CellValue, type DatabaseProperty } from "@nibloft/shared";
import {
  canAdoptLink,
  columnsOfKind,
  kindOfRole,
  LINK_CONFLICTS_MAX,
  LINK_KINDS,
  type LinkConflicts,
  type LinkKind,
  type LinkProblem,
  type SetStructure,
} from "@nibloft/shared/link-kinds";
import { LINK_ROLES, type LinkRole } from "@nibloft/shared/property-meanings";
import { and, eq, max } from "drizzle-orm";
import { settleControlled } from "./conditional-columns.js";
import { listProperties, listRowPages } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databaseProperties, pages } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { tidying } from "./row-changes.js";
import { checkRoleLinks } from "./subitems.js";

/**
 * The kinds of links between the rows of a database (docs/TRACKER_CONTRACTS.md, "Meanings of columns"): switching them on
 * and off, and making a relation that is there one of them. Which links a kind allows is checked in subitems.ts.
 */

const NAMES = {
  parent: "subItems.parentColumn",
  children: "subItems.childrenColumn",
  blockedBy: "dependencies.blockedByColumn",
  blocks: "dependencies.blocksColumn",
  duplicates: "duplicates.duplicatesColumn",
  duplicatedBy: "duplicates.duplicatedByColumn",
  related: "related.column",
} as const satisfies Record<LinkRole, string>;

/** Carries out `PUT /api/databases/:id/structure`, in the caller's transaction. */
export function setStructure(tx: DbLike, userId: string, databaseId: string, { adopt, ...kinds }: SetStructure) {
  const before = listProperties(tx, databaseId);
  tidying("column", () => {
    for (const kind of Object.keys(LINK_KINDS) as LinkKind[]) {
      const enabled = kinds[kind];
      if (enabled !== undefined) switchKind(tx, databaseId, kind, enabled);
    }
    if (adopt) adoptColumn(tx, databaseId, adopt.propertyId, adopt.role);
  });
  const left = new Set(listProperties(tx, databaseId).map(({ id }) => id));
  const gone = before.flatMap(({ id }) => (left.has(id) ? [] : [id]));
  if (gone.length) settleControlled(tx, userId, databaseId, gone);
}

/** Adds the columns of a kind (nothing when they are there), or removes them with their values. */
function switchKind(tx: DbLike, databaseId: string, kind: LinkKind, enabled: boolean) {
  const properties = listProperties(tx, databaseId);
  const existing = columnsOfKind(properties, kind);
  if (!enabled) return removeColumns(tx, databaseId, existing);
  const roles: readonly LinkRole[] = LINK_KINDS[kind];
  // Half a pair (left by an older version): its other side is made from it.
  if (existing[0] && existing.length < roles.length) return completeLinks(tx, databaseId, properties, existing[0], existing[0].config.role!);
  if (existing.length) return;
  const ids = roles.map(() => randomUUID());
  // The other side of each is the next one. "Related" has one column, which so points to itself.
  roles.forEach((role, i) => addColumn(tx, databaseId, ids[i]!, role, ids[(i + 1) % ids.length]!));
}

/** A new column at the end, under a name no other column has. */
function addColumn(tx: DbLike, databaseId: string, id: string, role: LinkRole, twinPropertyId: string) {
  const taken = new Set(listProperties(tx, databaseId).map((p) => p.name.toLowerCase()));
  const base = t(NAMES[role]);
  let name: string = base;
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base} ${i}`;
  const last = tx.select({ max: max(databaseProperties.position) }).from(databaseProperties).where(eq(databaseProperties.databaseId, databaseId)).get();
  tx.insert(databaseProperties)
    .values({ id, databaseId, name, type: "relation", config: { databaseId, twinPropertyId, role }, position: (last?.max ?? -1) + 1 })
    .run();
}

function removeColumns(tx: DbLike, databaseId: string, columns: DatabaseProperty[]) {
  if (!columns.length) return;
  for (const { id, props } of listRowPages(tx, databaseId)) {
    if (!props || !columns.some((column) => column.id in props)) continue;
    const rest = { ...props };
    for (const column of columns) delete rest[column.id];
    tx.update(pages).set({ props: rest }).where(eq(pages.id, id)).run();
  }
  for (const { id } of columns) tx.delete(databaseProperties).where(eq(databaseProperties.id, id)).run();
}

function adoptColumn(tx: DbLike, databaseId: string, propertyId: string, role: LinkRole) {
  const properties = listProperties(tx, databaseId);
  const prop = properties.find((p) => p.id === propertyId);
  if (!prop) throw notFound();
  if (!canAdoptLink(databaseId, properties, prop)) throw new HttpError(400, "link_unfit", t("error.linkUnfit", { name: prop.name }));
  const [taken] = columnsOfKind(properties, kindOfRole(role));
  if (taken) throw new HttpError(409, "link_kind_taken", t("error.linkKindTaken", { name: taken.name }));
  completeLinks(tx, databaseId, properties, prop, role);
}

/**
 * Makes the cells an import wants for a row fit the kinds of links. A related link that is there stays: elsewhere it may
 * stand on one of the two rows only, so its absence says nothing. Other links that are new and that a kind doesn't allow
 * are taken out of `wanted`, one by one, and returned.
 */
export function fitLinks(db: DbLike, databaseId: string, rowId: string, columns: DatabaseProperty[], before: Record<string, CellValue>, wanted: Record<string, CellValue>) {
  const refused: { prop: DatabaseProperty; target: string }[] = [];
  const links = (cells: Record<string, CellValue>, { id }: DatabaseProperty) => (cells[id] as string[] | null | undefined) ?? [];
  const put = ({ id }: DatabaseProperty, targets: string[]) => {
    if (targets.length) wanted[id] = targets;
    else delete wanted[id];
  };
  for (const kind of Object.keys(LINK_KINDS) as LinkKind[]) {
    const own = columnsOfKind(columns, kind);
    const fits = () => {
      try {
        checkRoleLinks(db, databaseId, own, rowId, Object.fromEntries(own.map((p) => [p.id, wanted[p.id] ?? null])));
        return true;
      } catch (error) {
        if (error instanceof HttpError) return false;
        throw error;
      }
    };
    if (kind === "related") for (const p of own) put(p, [...new Set([...links(before, p), ...links(wanted, p)])]);
    if (fits()) continue;
    const there = (p: DatabaseProperty, target: string) => target !== rowId && links(before, p).includes(target);
    const added = own.flatMap((prop) => links(wanted, prop).flatMap((target) => (there(prop, target) ? [] : [{ prop, target }])));
    for (const p of own) put(p, links(wanted, p).filter((target) => there(p, target)));
    for (const link of added) {
      const kept = links(wanted, link.prop);
      put(link.prop, [...kept, link.target]);
      if (fits()) continue;
      put(link.prop, kept);
      refused.push(link);
    }
  }
  return refused;
}

type Links = Map<string, Set<string>>;
const link = (links: Links, from: string, to: string) => {
  const known = links.get(from);
  if (known) known.add(to);
  else links.set(from, new Set([to]));
};
const reversed = (links: Links): Links => {
  const other: Links = new Map();
  for (const [from, targets] of links) for (const to of targets) link(other, to, from);
  return other;
};

/**
 * Gives a column its role and makes its links complete: a link that stands on one side only is written on the other too.
 * Rows in the trash are included, because they can come back. Refused with a list of rows, and nothing changed, when the
 * links there are break a rule of the kind: people decide which of them is wrong.
 *
 * The other side is the column's own, if it has one, or a new column. For "Related", which is one column, a former other
 * side gives its links and stays as an ordinary one-way relation.
 */
function completeLinks(tx: DbLike, databaseId: string, properties: DatabaseProperty[], prop: DatabaseProperty, role: LinkRole) {
  const twinRole = LINK_ROLES[role].twin;
  const alone = twinRole === role;
  const former = properties.find((p) => p.id !== prop.id && p.id === prop.config.twinPropertyId);
  const rows = tx
    .select({ id: pages.id, title: pages.title, template: pages.template, deletedAt: pages.deletedAt, props: pages.props })
    .from(pages)
    .where(and(eq(pages.parentId, databaseId), eq(pages.kind, "row")))
    .orderBy(pages.position, pages.createdAt)
    .all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const cell = (row: (typeof rows)[number], column: DatabaseProperty | undefined) => {
    const value = column && (row.props as Record<string, CellValue> | null)?.[column.id];
    // Rows that were deleted for good aren't shown anywhere.
    return Array.isArray(value) ? (value as string[]).filter((id) => byId.has(id)) : [];
  };

  // The links of the column. A row template is a model for rows to come: no other row links to it, and it keeps its own.
  let links: Links = new Map();
  const ofTemplates: Links = new Map();
  for (const row of rows) {
    const own = row.template ? ofTemplates : links;
    for (const to of cell(row, prop)) if (row.template || !byId.get(to)!.template) link(own, row.id, to);
    for (const from of cell(row, former)) {
      if (alone) link(own, row.id, from);
      else if (!row.template && !byId.get(from)!.template) link(links, from, row.id);
    }
  }
  if (alone) for (const [from, targets] of reversed(links)) for (const to of targets) link(links, from, to);

  const problems = new Map<string, Set<LinkProblem>>();
  const problem = (rowId: string, what: LinkProblem) => problems.set(rowId, (problems.get(rowId) ?? new Set()).add(what));
  for (const all of [links, ofTemplates]) for (const [from, targets] of all) if (targets.has(from)) problem(from, "self");

  // One entry only: a row in the trash gives way to one that is there, without a question.
  const keepOne = (all: Links) => {
    for (const [from, targets] of all) {
      if (targets.size < 2) continue;
      const live = [...targets].filter((id) => !byId.get(id)!.deletedAt);
      if (live.length > 1) problem(from, "several");
      else all.set(from, new Set([live[0] ?? [...targets][0]!]));
    }
  };
  if (LINK_ROLES[role].single) {
    keepOne(links);
    keepOne(ofTemplates);
  } else if (LINK_ROLES[twinRole].single) {
    const other = reversed(links);
    keepOne(other);
    links = reversed(other);
    // A template takes nothing from the rows there are, but the other column of its own cells holds one entry too.
    for (const row of rows) if (row.template && cell(row, former).filter((id) => !byId.get(id)!.deletedAt).length > 1) problem(row.id, "several");
  }
  if (!LINK_ROLES[role].loops) for (const id of inLoops(links)) problem(id, "loop");

  // The cells as they will be: what stands in them keeps its order, and the links that were missing follow.
  const twinId = alone ? prop.id : (former?.id ?? randomUUID());
  const others = alone ? undefined : reversed(links);
  const written: { id: string; props: Record<string, CellValue> }[] = [];
  for (const row of rows) {
    const props = { ...(row.props as Record<string, CellValue> | null) };
    let changed = false;
    const put = (column: string, had: string[], wanted: ReadonlySet<string> = new Set()) => {
      const next = [...new Set([...had.filter((id) => wanted.has(id)), ...wanted])];
      if (next.length > MAX_LINKED_ROWS && next.length > had.length) problem(row.id, "full");
      const before = (props[column] as string[] | undefined) ?? [];
      if (before.length === next.length && before.every((id, i) => id === next[i])) return;
      if (next.length) props[column] = next;
      else delete props[column];
      changed = true;
    };
    put(prop.id, cell(row, prop), (row.template ? ofTemplates : links).get(row.id));
    if (others && !row.template) put(twinId, cell(row, former), others.get(row.id));
    if (changed) written.push({ id: row.id, props });
  }

  const conflicts = rows.flatMap(({ id, title, template, deletedAt }) =>
    [...(problems.get(id) ?? [])].map((problem) => ({ id, title, problem, ...(template && { template }), ...(deletedAt && { trashed: true as const }) })),
  ) as LinkConflicts["rows"];
  if (conflicts.length) {
    const data: LinkConflicts = { total: conflicts.length, rows: conflicts.slice(0, LINK_CONFLICTS_MAX) };
    throw new HttpError(409, "links_conflict", t("error.linksConflict", { name: prop.name }), { ...data });
  }

  // How many entries a cell takes follows from the kind.
  const as = ({ config: { single: _single, ...config } }: DatabaseProperty, role: LinkRole, twinPropertyId: string) => ({ ...config, role, twinPropertyId });
  const settings = (id: string, config: DatabaseProperty["config"]) =>
    tx.update(databaseProperties).set({ config }).where(eq(databaseProperties.id, id)).run();
  settings(prop.id, as(prop, role, twinId));
  if (former) settings(former.id, alone ? { ...former.config, twinPropertyId: null } : as(former, twinRole, prop.id));
  else if (!alone) addColumn(tx, databaseId, twinId, twinRole, prop.id);
  for (const { id, props } of written) tx.update(pages).set({ props }).where(eq(pages.id, id)).run();
}

/** The rows that can be reached from themselves: those of every strongly connected part with more than one row (Tarjan). */
function inLoops(links: Links): string[] {
  const order = new Map<string, number>();
  const low = new Map<string, number>();
  const open: string[] = [];
  const isOpen = new Set<string>();
  const found: string[] = [];
  const enter = (id: string) => {
    order.set(id, order.size);
    low.set(id, order.get(id)!);
    open.push(id);
    isOpen.add(id);
    return { id, next: [...(links.get(id) ?? [])], at: 0 };
  };
  for (const root of links.keys()) {
    if (order.has(root)) continue;
    // Without recursion: a chain can be as long as the database.
    const path = [enter(root)];
    while (path.length) {
      const step = path.at(-1)!;
      const to = step.next[step.at++];
      if (to !== undefined) {
        if (!order.has(to)) path.push(enter(to));
        else if (isOpen.has(to)) low.set(step.id, Math.min(low.get(step.id)!, order.get(to)!));
        continue;
      }
      path.pop();
      const from = path.at(-1);
      if (from) low.set(from.id, Math.min(low.get(from.id)!, low.get(step.id)!));
      if (low.get(step.id) !== order.get(step.id)) continue;
      const part = open.splice(open.lastIndexOf(step.id));
      for (const id of part) isOpen.delete(id);
      if (part.length > 1) found.push(...part);
    }
  }
  return found;
}
