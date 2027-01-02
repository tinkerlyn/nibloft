import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  hasConditions,
  linkedRow,
  withStartingStatus,
  type CellValue,
  type DatabaseProperty,
  type KnownPageType,
  type PageRole,
  type RowPlace,
} from "@nibloft/shared";
import { holdsOne } from "@nibloft/shared/property-meanings";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { columnsAsSent, listProperties, listRowPages, optionValueById, syncTwin, validateValues } from "./databases.js";
import { HttpError, notFound } from "./http.js";
import { settleKeys } from "./item-keys.js";
import { linkWrites } from "./link-writes.js";
import { assertUnlocked } from "./locks.js";
import { columnsForNewRow, columnsToWrite } from "./narrowing.js";
import { assertChoosablePeople } from "./person-cells.js";
import { nextPosition } from "./pages.js";
import { kept, requirePageRole } from "./permissions.js";
import { requirePluginRequestPage } from "./plugin-policy.js";
import { placeRow, unknownPlace } from "./row-order.js";
import { assertProjectKeys, checkLinks, idsSent, linkRules, movableRows, needsProject, projectIn, requireRowMaker, type RowMaker } from "./row-rights.js";
import { checkRoleLinks, shiftDependents } from "./subitems.js";
import { requireKeyWishes, wishKeys } from "./wished-keys.js";

export function requireDatabase(db: DbLike, userId: string, id: string, min: PageRole, opts: { structure?: boolean; includeTrashed?: boolean } = {}) {
  const access = requirePageRole(db, userId, id, min, opts);
  if (access.page.kind !== "database") throw notFound();
  // Columns, views and row templates of a locked database stay as they are (its rows can still be filled in).
  if (opts.structure) assertUnlocked(access.page);
  return access;
}

/** A column named by its id or, for API users, by its name (any case). */
export function findProperty(properties: DatabaseProperty[], key: string): DatabaseProperty | undefined {
  return properties.find((p) => p.id === key) ?? properties.find((p) => p.name.toLowerCase() === key.toLowerCase());
}

/**
 * Cell values keyed by column names and with option names, as scripts write them, turned into ids. `inRow`: the cells of the row
 * with these values. Several options may have the same name: the one offered for the row is meant.
 */
export function valuesByIds(
  properties: DatabaseProperty[],
  values: Record<string, unknown>,
  idsOnly = false,
  inRow: (values: Record<string, unknown>) => Record<string, unknown> = (values) => values,
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  const later: [DatabaseProperty, unknown][] = [];
  for (const [key, value] of Object.entries(values)) {
    const prop = idsOnly ? properties.find((p) => p.id === key) : findProperty(properties, key);
    out[prop?.id ?? key] = prop ? optionValueById(prop, value) : value;
    if (prop && hasConditions(prop)) later.push([prop, value]);
  }
  for (const [prop, value] of later) out[prop.id] = optionValueById(prop, value, { properties, values: inRow(out) });
  return out;
}

/**
 * Relation cells of a new row added from a view filtered on them ("Course contains Biological psychology"): the rows
 * of the related database that the filters name, by id or by a text matching the title. Columns already given, texts that match no row or several,
 * databases the user can't link to, and two rows for a column that takes one are left out, so the row is still created.
 */
const linkedByView = (
  db: DbLike,
  { userId, id, databaseId }: Pick<NewRow, "userId" | "id" | "databaseId">,
  properties: DatabaseProperty[],
  values: Record<string, unknown>,
  links: Record<string, string[]>,
) => {
  const out: Record<string, string[]> = {};
  const rules = linkRules(db, userId, databaseId, id);
  for (const [key, texts] of Object.entries(links)) {
    const prop = findProperty(properties, key);
    if (prop?.type !== "relation" || !prop.config.databaseId || prop.id in values || !texts.length) continue;
    const rule = rules(prop);
    if (rule.closed) continue;
    // Only among the rows they may link: the new row would else tell that there is one of that title.
    const candidates = listRowPages(db, prop.config.databaseId).filter((row) => row.id !== id && (rule.all || rule.links(row.id)));
    const ids = [...new Set(texts.map((text) => linkedRow(text, candidates)).filter((id): id is string => !!id))];
    if (ids.length && !(ids.length > 1 && holdsOne(prop))) out[prop.id] = ids;
  }
  return out;
};

/**
 * Where to put a row that somebody moves by hand: beside a row they can read, if they may make rows in this database. The order
 * is one for everybody, so a row goes first of all only for a reader of the whole, and else before the first one they have. Null:
 * they have no other, and it stays where it is.
 */
export function checkPlace(db: DbLike, userId: string, databaseId: string, rowId: string, place: RowPlace): RowPlace | null {
  const { within } = requireRowMaker(db, userId, databaseId);
  const target = "before" in place ? place.before : place.after;
  if (target === null) {
    if (within?.access.kind !== "part") return place;
    const first = listRowPages(db, databaseId, { ids: within.access.rows.keys() }).find(({ id }) => id !== rowId);
    return first ? { before: first.id } : null;
  }
  try {
    requireRow(db, userId, databaseId, target, "viewer");
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) throw unknownPlace();
    throw err;
  }
  return place;
}

export interface NewRow {
  id: string;
  databaseId: string;
  userId: string;
  title?: string;
  icon?: string | null;
  values: Record<string, unknown>;
  links?: Record<string, string[]>;
  after?: string | null;
  pageType?: KnownPageType;
  /** Keys it is to have, by the id or name of the ID column: see wished-keys.ts. */
  keys?: Record<string, string | number>;
  /** The project of the template it is made from, for somebody who may make rows in some projects only. */
  templateProject?: string;
}

/** Shared validation for blank, typed and template-based rows. */
export function prepareRow(db: DbLike, input: NewRow) {
  const maker = requireRowMaker(db, input.userId, input.databaseId);
  const { page: database, within } = maker;
  if (input.keys) requireKeyWishes(db, input.userId, database.id);
  const properties = listProperties(db, database.id);
  const idsOnly = input.pageType === "file";
  const cellsIn = (columns: DatabaseProperty[]) => {
    const links = input.links && linkedByView(db, input, columns, valuesByIds(columns, input.values, idsOnly), input.links);
    const cells = Object.assign(
      valuesByIds(columns, input.values, idsOnly, (values) => ({ ...links, ...values })),
      links,
    );
    // Someone who named a template of a project has named the project.
    if (within && input.templateProject && !(within.column.id in cells)) cells[within.column.id] = [input.templateProject];
    return cells;
  };
  // Names are looked up among the options this person is sent: no other is told from one that doesn't exist.
  const sent =
    within?.access.kind === "part"
      ? columnsForNewRow(db, input.userId, database.id, properties, cellsIn(properties))
      : columnsAsSent(db, input.userId, database.id);
  // Whoever has a part can't name a column they aren't sent.
  const known = within?.access.kind === "part" ? sent : properties;
  const valuesById = cellsIn(sent);
  checkLinks(db, linkRules(db, input.userId, database.id, input.id), known, valuesById, (id) => ({
    added: idsSent(valuesById[id]),
    removed: [],
    filled: true,
  }));
  const project = within && projectIn(within.column, valuesById);
  if (within && project === null && idsSent(valuesById[within.column.id]).length < 2) throw needsProject(within.column);
  if (input.templateProject && project !== input.templateProject) throw notFound();
  // Before validateValues: an unknown account is refused exactly like one without access (no way to tell them apart).
  assertChoosablePeople(db, input.userId, database.id, known, valuesById, null, { values: valuesById });
  const { values, title } = validateValues(db, known, null, valuesById);
  checkRoleLinks(db, database.id, properties, input.id, values);
  return { database, properties, sent, values, title };
}

/**
 * The project that a new row is to belong to, before anything of it is checked: for the default template, which is another one's
 * more often than not. Undefined: none is named.
 */
export function projectWanted(db: DbLike, input: NewRow, { column }: NonNullable<RowMaker["within"]>): string | null | undefined {
  const cells = valuesByIds([column], input.values, input.pageType === "file");
  if (column.id in cells) return projectIn(column, cells);
  const linked = input.links && linkedByView(db, input, [column], {}, input.links);
  return linked && column.id in linked ? projectIn(column, linked) : undefined;
}

/** The row and all its effects belong to the caller's transaction. */
export function insertRow(tx: DbLike, input: NewRow, prepared = prepareRow(tx, input)) {
  const { database, properties, title } = prepared;
  // One of those they are sent: a row would tell them of any other.
  const values = withStartingStatus(prepared.sent, prepared.values);
  const page = tx
    .insert(pages)
    .values({
      id: input.id,
      kind: "row",
      workspaceId: database.workspaceId,
      parentId: database.id,
      title: title ?? input.title ?? "",
      icon: input.icon,
      props: values,
      position: nextPosition(tx, database.workspaceId, database.id),
      createdBy: input.userId,
      pageType: input.pageType === "document" ? null : input.pageType,
    })
    .returning()
    .get();
  finishRow(tx, input, properties, values);
  return page;
}

export function finishRow(tx: DbLike, input: NewRow, properties: DatabaseProperty[], values: Record<string, CellValue>) {
  // First of all: linking the row to its project can make the project number its rows.
  if (input.keys) wishKeys(tx, input.databaseId, properties, input.id, values, input.keys);
  for (const p of properties) {
    const targets = values[p.id];
    if (p.type === "relation" && Array.isArray(targets)) syncTwin(tx, p, input.id, [], targets as string[]);
  }
  if (input.after !== undefined) {
    const place = checkPlace(tx, input.userId, input.databaseId, input.id, { after: input.after });
    if (place) placeRow(tx, input.databaseId, input.id, place);
  }
  settleKeys(tx, input.databaseId, [input.id]);
}

export function requireRow(db: DbLike, userId: string, databaseId: string, rowId: string, min: PageRole, opts: { includeTrashed?: boolean } = {}) {
  const access = requirePageRole(db, userId, rowId, min, opts);
  if (access.page.kind !== "row" || access.page.parentId !== databaseId) throw notFound();
  requirePluginRequestPage(db, databaseId);
  return access;
}

export function prepareRowEdit(
  db: DbLike,
  userId: string,
  databaseId: string,
  rowId: string,
  input: { values: Record<string, unknown>; title?: string },
  idsOnly = false,
) {
  const properties = listProperties(db, databaseId);
  // As they stand now: nothing else is written between this and the write, which is in the same turn.
  const current = db.select({ props: pages.props }).from(pages).where(eq(pages.id, rowId)).get();
  const stored = (current?.props ?? null) as Record<string, CellValue> | null;
  const linksOf = (columns: DatabaseProperty[], given: Record<string, unknown>) => linkWrites(db, userId, columns, stored ?? {}, given);
  /** The row as the change leaves it. */
  const inRow = (given: Record<string, unknown>) => ({ ...stored, ...linksOf(properties, given).result() });
  const theirs = columnsToWrite(db, userId, databaseId, rowId, properties, () =>
    linksOf(properties, valuesByIds(properties, input.values, idsOnly, inRow)).result(),
  );
  // Names are looked up among the options this person is sent, also where they may read the whole database.
  const sent = theirs === properties ? columnsAsSent(db, userId, databaseId) : theirs;
  const byId = valuesByIds(sent, input.values, idsOnly, inRow);
  const links = linksOf(theirs, byId);
  checkLinks(db, linkRules(db, userId, databaseId, rowId), theirs, byId, links.edit);
  assertChoosablePeople(db, userId, databaseId, theirs, byId, stored, { rowId, values: { ...stored, ...links.result() } });
  const { values, title } = validateValues(db, theirs, rowId, links.check());
  links.settle(values);
  assertProjectKeys(db, userId, databaseId, properties, stored ?? {}, values);
  checkRoleLinks(db, databaseId, properties, rowId, values);
  return { properties, values, title: title ?? input.title };
}

/** An empty template for the rows of a database. Its values are then written like those of any row. */
export function insertRowTemplate(tx: DbLike, userId: string, databaseId: string, { id = randomUUID() as string, position = 0 } = {}) {
  const { page: database } = requireDatabase(tx, userId, databaseId, "editor", { structure: true });
  tx.insert(pages)
    .values({ id, kind: "row", template: true, workspaceId: database.workspaceId, parentId: database.id, title: "", props: {}, position, createdBy: userId })
    .run();
  return id;
}

/**
 * `together`: a column whose other side the caller writes for many rows at once (`syncTwinsOfNewRows`), not here for each of them.
 * `stays`: rows that don't follow the dates of this one, as the same operation gives them their own.
 */
export function writeRowEdit(
  tx: DbLike,
  userId: string,
  databaseId: string,
  rowId: string,
  edit: ReturnType<typeof prepareRowEdit>,
  { together, stays }: { together?: string; stays?: ReadonlySet<string> } = {},
) {
  const { properties, values, title } = edit;
  const current = tx.select({ props: pages.props }).from(pages).where(eq(pages.id, rowId)).get()!;
  const before = { ...(current.props ?? {}) } as Record<string, CellValue>;
  const props = { ...before };
  for (const [k, v] of Object.entries(values)) {
    if (v === null) delete props[k];
    else props[k] = v;
  }
  // Kept, as all the triggers on `pages` are prepared with it: that takes longer than the change.
  const editQuery = "UPDATE pages SET props = ?, updated_at = ?, updated_by = ?";
  const cells = [JSON.stringify(props), Date.now(), userId] as const;
  if (title === undefined) kept<[string, number, string, string], never>(tx, `${editQuery} WHERE id = ?`).run(...cells, rowId);
  else kept<[string, number, string, string, string], never>(tx, `${editQuery}, title = ? WHERE id = ?`).run(...cells, title, rowId);
  for (const p of properties) {
    if (p.type === "relation" && p.id in values && p.id !== together)
      syncTwin(tx, p, rowId, (before[p.id] as string[] | null) ?? [], (props[p.id] as string[] | null) ?? []);
  }
  // Rows waiting on this one follow its dates, when the database asks for it.
  shiftDependents(tx, databaseId, properties, rowId, before, props, () => {
    const mayMove = movableRows(tx, userId, databaseId);
    return stays ? (id) => !stays.has(id) && (!mayMove || mayMove(id)) : mayMove;
  });
  settleKeys(tx, databaseId, [rowId]);
}
