import {
  applyView,
  relatedGroupsOf,
  t,
  type DatabaseProperty,
  type DatabaseViewInfo,
  type FoundRow,
  type GroupAxis,
  type RelatedGroups,
  type RelatedGroupsPage,
} from "@nibloft/shared";
import { sql } from "drizzle-orm";
import {
  canReadAs,
  collectPeople,
  columnsToCompute,
  enrichRows,
  findView,
  listProperties,
  listRowPages,
  liveRowOf,
  liveRowsNamed,
  orderingColumns,
  ordersByFormulas,
  rowKeysFor,
  toRow,
  type CanRead,
} from "./databases.js";
import { readPart, viewInSection, viewOfPart, type ReadPart } from "./database-part.js";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { requireFormulas, turnNow } from "./formula-turns.js";
import { HttpError, notFound } from "./http.js";
import type { ShownView } from "./presentations.js";
import { databaseAccess, type DatabaseAccess } from "./permissions.js";
import { findProperty } from "./row-creation.js";
import { linkRules } from "./row-rights.js";

/** Rows of a related database offered as groups at once. */
export const GROUPS_PAGE = 100;

/** The columns this person gets of the database. */
function columnsFor(db: DbLike, userId: string, databaseId: string, access: DatabaseAccess, canRead: CanRead) {
  return access.kind === "whole" ? listProperties(db, databaseId) : readPart(db, userId, access, canRead).properties;
}

/** Which of its two groupings a view gives to this column, if any. */
const axisOf = ({ config }: DatabaseViewInfo, prop: DatabaseProperty): GroupAxis | undefined =>
  config.groupBy === prop.id ? "groupBy" : config.subGroupBy === prop.id ? "subGroupBy" : undefined;

/** The rows of a related database that a row of this one links to, or one of `rows`: ids, whoever may read them. */
const linkedFrom = (db: DbLike, databaseId: string, propertyId: string, rows?: Iterable<string>) =>
  db
    .all<{ id: string }>(
      sql`SELECT DISTINCT link.value AS id FROM ${pages}, json_each(${pages.props}, ${`$."${propertyId}"`}) link WHERE ${rows ? liveRowsNamed(databaseId, rows) : liveRowOf(databaseId)}`,
    )
    .map(({ id }) => id);

/**
 * The rows a relation can be grouped by ("Sprint 13", with no card yet), in the order of their database: those this person
 * may read, and with a view that shows only some of them, the ones it asks for. A related database that is gone, in the
 * trash or hidden from them has none, all the same. For a view that has a column for each row with a card, the first answer
 * also names those that come later: their columns are there from the start, and stand where they stay.
 */
export function relationGroups(
  db: DbLike,
  userId: string,
  databaseId: string,
  access: DatabaseAccess,
  input: { property: string; viewId?: string; cursor: number },
  /** On the page of a row: the section that shows the view. */
  shown?: ShownView,
  /** What somebody with a part of the database gets of it. Without, a view is unknown to them. */
  part?: ReadPart,
): RelatedGroupsPage {
  const canRead = canReadAs(db, userId);
  const prop = findProperty(part?.properties ?? columnsFor(db, userId, databaseId, access, canRead), input.property);
  if (!prop) throw new HttpError(400, "unknown_property", t("error.unknownColumnName", { name: input.property }));
  if (prop.type !== "relation") throw new HttpError(400, "not_a_relation", t("error.notARelation", { name: prop.name }));
  const viewNamed = (viewId: string) => {
    if (part) return shown ? { view: viewInSection(part, viewId, shown) } : viewOfPart(part, viewId);
    if (access.kind === "part") return undefined;
    return shown ? shown.view?.id === viewId && { view: shown.view } : findView(db, userId, databaseId, viewId);
  };
  const found = input.viewId ? viewNamed(input.viewId) : undefined;
  if (input.viewId && !found) throw notFound();
  const axis = found && axisOf(found.view, prop);
  const target = prop.config.databaseId;
  const targetAccess = target ? databaseAccess(db, userId, target) : null;
  if (!target || !targetAccess) return { rows: [], nextCursor: null, writable: false };

  const readable = targetAccess.kind === "whole" ? undefined : [...targetAccess.rows.keys()];
  const chosen = found && axis ? relatedGroupsOf(found.view, axis) : "all";
  // What the filters ask for is said of the whole related database, as in the settings such a reader gets (`readableGroups`).
  const page =
    typeof chosen === "object" && !readable
      ? matching(db, userId, target, chosen, canRead).slice(input.cursor, input.cursor + GROUPS_PAGE + 1)
      : db
          .select({ id: pages.id, title: pages.title, icon: pages.icon, pageType: pages.pageType })
          .from(pages)
          .where(readable ? liveRowsNamed(target, readable) : liveRowOf(target))
          .orderBy(pages.position, pages.createdAt)
          .limit(GROUPS_PAGE + 1)
          .offset(input.cursor)
          .all();
  const rows = page.slice(0, GROUPS_PAGE);
  const more = page.length > GROUPS_PAGE;
  const listed = new Set(rows.map(({ id }) => id));
  const mayRead = readable && new Set(readable);
  // Which rows have a card is only said of the cards they read.
  const later =
    more && found && !input.cursor && typeof chosen !== "object"
      ? db
          .select({ id: pages.id })
          .from(pages)
          .where(liveRowsNamed(target, linkedFrom(db, databaseId, prop.id, access.kind === "part" ? access.rows.keys() : undefined).filter((id) => !listed.has(id) && (!mayRead || mayRead.has(id)))))
          .orderBy(pages.position, pages.createdAt)
          .all()
          .map(({ id }) => id)
      : [];
  const rule = linkRules(db, userId, databaseId, null)(prop);
  const writable = rule.all || rows.some(({ id }) => rule.links(id));
  const readOnly = writable && !rule.all ? [...(rule.keeps?.side === "item" ? [""] : []), ...rows.flatMap(({ id }) => (rule.links(id) ? [] : [id]))] : [];
  const keysOf = rowKeysFor(
    db,
    target,
    canRead,
    rows.map(({ id }) => id),
  );
  return {
    rows: rows.map(({ id, title, icon, pageType }): FoundRow => {
      const { key } = keysOf(id);
      return { id, title, icon, pageType: pageType ?? "document", ...(key && { key }) };
    }),
    nextCursor: more ? String(input.cursor + GROUPS_PAGE) : null,
    ...(later.length && { later }),
    writable,
    ...(readOnly.length && { readOnly }),
  };
}

/** The rows of a database that match these filters, in its order. */
function matching(db: DbLike, userId: string, databaseId: string, config: Exclude<RelatedGroups, string>, canRead: CanRead) {
  const properties = listProperties(db, databaseId);
  const rows = listRowPages(db, databaseId).map((row) => toRow(row, properties));
  const { related, rollupTargets, undecided } = enrichRows(db, properties, rows, canRead, { columns: columnsToCompute(properties, orderingColumns(config)) });
  if (ordersByFormulas(properties, rollupTargets, config)) requireFormulas();
  const people = collectPeople(db, properties, rows, rollupTargets);
  return applyView({ properties, rows, people, related, rollupTargets, me: userId, undecided }, config, new Date(turnNow()));
}
