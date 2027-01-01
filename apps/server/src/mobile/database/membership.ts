import { createHmac } from "node:crypto";
import {
  applyView,
  currentLocale,
  PEOPLE_TYPES,
  type DatabaseProperty,
  type DatabaseRow,
  mobileDatabaseMembershipTag,
  mobileViewMembershipBasis,
  type DatabaseViewInfo,
  type MobileDatabaseMembership,
  type MobileDatabaseViewMembership,
  type ViewOwner,
} from "@nibloft/shared";
import { canReadAs, collectPeople, enrichRows, listProperties, listRowPages, listViews, ordersByFormulas, toRow } from "../../databases.js";
import { loadPart, readPart } from "../../database-part.js";
import { formulasWithheld } from "../../formula-turns.js";
import type { DbLike } from "../../db/index.js";
import type { PartAccess } from "../../permissions.js";
import type { MobilePrincipal } from "../sessions/store.js";
import { MAX_DATABASES, MAX_MEMBERSHIP_ROWS, MAX_PROPERTIES, MAX_RELATION_VALUES, MAX_ROWS, MAX_VIEWS, tooLarge } from "./limits.js";
import { selectionAccess } from "./projection.js";

export interface MembershipSelection {
  databaseId: string;
  owner?: ViewOwner;
}

/**
 * Which rows each named saved view shows this account, in the browser's order (archive issue 246). The rows are
 * exactly those the browser's database read gives the same account (`loadDatabase`: live rows of a database it can
 * read, row templates and trashed rows left out), filtered and sorted by the browser's own `applyView` on the values
 * the server computes for it: plugin formulas, relations and rollups cut down to the databases it can read, "me" as
 * this account. Run inside the transaction that rechecked the device's access.
 */
export function databaseMembership(
  tx: DbLike,
  { user, sessionId }: MobilePrincipal,
  selection: MembershipSelection,
  viewIds: readonly string[],
  secret: string,
  evaluatedAt: number,
): { membership: MobileDatabaseMembership; tag: string } {
  const { databaseId, owner } = selection;
  // The same database (and, for a placement, host page) read check as the projection: an unreadable one is a 404.
  const access = selectionAccess(tx, user.id, selection);
  const part = access.part && contextOfPart(tx, user.id, access.part, owner);
  // A placement shows its own views; one whose views were never saved shows the first source view, as in the projection.
  let views = part ? part.views : listViews(tx, databaseId, owner ?? null, MAX_VIEWS + 1);
  if (owner && views.length === 0) views = listViews(tx, databaseId, null, 1);
  if (views.length > MAX_VIEWS) tooLarge();
  const saved = new Map(views.map((view) => [view.id, view]));
  const requested = viewIds.map((id) => ({ id, view: saved.get(id) }));

  let applied: ((view: DatabaseViewInfo) => string[] | undefined) | undefined;
  if (requested.some(({ view }) => view)) {
    try {
      const context = part ? part.context() : evaluationContext(tx, user.id, databaseId, evaluatedAt);
      // An answer without its formulas can't say which rows they let through: as over a bound.
      const withheld = (view: DatabaseViewInfo) => formulasWithheld() && ordersByFormulas(context.properties, context.rollupTargets, view.config);
      applied = (view) =>
        withheld(view) ? undefined : applyView({ ...context, page: owner?.pageId }, view.config, new Date(evaluatedAt)).map((row) => row.id);
    } catch (error) {
      if (!(error instanceof OverBound)) throw error;
      // Over a bound the projection also refuses: every requested view is too_large, with no ids and no count.
      applied = () => undefined;
    }
  }

  const answer = requested.map(({ id, view }): MobileDatabaseViewMembership => {
    const sign = (...parts: unknown[]) =>
      createHmac("sha256", secret)
        .update(JSON.stringify(["database-membership", sessionId, user.id, user.role, access.role, databaseId, owner ?? null, id, ...parts]))
        .digest("base64url")
        .slice(0, 22);
    if (!view) return { id, revision: sign("unknown"), state: "unknown" };
    const basis = mobileViewMembershipBasis(view.config);
    const rows = applied!(view);
    if (!rows) return { id, revision: sign("too_large", basis), state: "too_large", basis };
    return { id, revision: sign("listed", basis, rows), state: "listed", basis, rows };
  });
  return { membership: { evaluatedAt, views: answer }, tag: mobileDatabaseMembershipTag(answer.map(({ revision }) => revision)) };
}

class OverBound extends Error {}
const over = (): never => {
  throw new OverBound();
};

/** Of somebody's part of the database: the views they are sent, and the same rows and values as in the browser. */
function contextOfPart(tx: DbLike, userId: string, access: PartAccess, owner: ViewOwner | undefined) {
  const part = readPart(tx, userId, access);
  const tooMany = part.rows.length > MAX_MEMBERSHIP_ROWS;
  const { data, undecided } = loadPart(part, owner && { page: owner.pageId, views: listViews(tx, access.page.id, owner) });
  return {
    views: data.views,
    context: () =>
      tooMany ? over() : { ...data, me: userId, undecided, locale: currentLocale(), timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone },
  };
}

/**
 * The browser's view input for this account, read within the projection's bounds: at most `MAX_PROPERTIES` columns,
 * `MAX_DATABASES` related databases, `MAX_RELATION_VALUES` relation and person values and `MAX_MEMBERSHIP_ROWS` rows
 * (the projection's `MAX_ROWS`, so a database the device can hold is never cut short). Related databases are read
 * only for the rows the relations name, together at most `MAX_ROWS`, as the projection reads them; what the
 * browser's full read adds are rows nothing links to, which no value here can reach. Throws `OverBound` past a bound.
 */
function evaluationContext(tx: DbLike, userId: string, databaseId: string, evaluatedAt: number) {
  const properties = listProperties(tx, databaseId, MAX_PROPERTIES + 1);
  if (properties.length > MAX_PROPERTIES) over();
  const relations = properties.filter((p) => p.type === "relation" && p.config.databaseId);
  if (new Set(relations.map((p) => p.config.databaseId)).size > MAX_DATABASES) over();
  const records = listRowPages(tx, databaseId, { limit: MAX_MEMBERSHIP_ROWS + 1 });
  if (records.length > MAX_MEMBERSHIP_ROWS) over();
  const rows = records.map((record) => toRow(record, properties));
  let values = 0;
  const count = (properties: DatabaseProperty[], rows: DatabaseRow[]) => {
    for (const property of properties) {
      if (property.type !== "relation" && !PEOPLE_TYPES.includes(property.type)) continue;
      for (const row of rows) values += (row.values[property.id] as string[] | null)?.length ?? 0;
      if (values > MAX_RELATION_VALUES) over();
    }
  };
  count(properties, rows);
  let relatedRows = 0;
  const { related, rollupTargets, undecided } = enrichRows(tx, properties, rows, canReadAs(tx, userId), {
    now: () => evaluatedAt,
    relatedEvaluation: {
      load: (id, ids) => {
        const properties = listProperties(tx, id, MAX_PROPERTIES + 1);
        if (properties.length > MAX_PROPERTIES) over();
        const records = ids.length ? listRowPages(tx, id, { limit: MAX_ROWS - relatedRows + 1, ids }) : [];
        relatedRows += records.length;
        if (relatedRows > MAX_ROWS) over();
        const rows = records.map((record) => toRow(record, properties));
        count(properties, rows);
        return { properties, rows };
      },
    },
  });
  const people = collectPeople(tx, properties, rows, rollupTargets);
  return {
    properties,
    rows,
    people,
    related,
    rollupTargets,
    me: userId,
    undecided,
    locale: currentLocale(),
    timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}
