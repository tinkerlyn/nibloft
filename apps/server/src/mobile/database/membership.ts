import { createHmac } from "node:crypto";
import {
  applyView,
  currentLocale,
  mobileDatabaseMembershipTag,
  mobileViewMembershipBasis,
  type DatabaseViewInfo,
  type MobileDatabaseMembership,
  type MobileDatabaseViewMembership,
  type ViewOwner,
} from "@nibloft/shared";
import { canReadAs, collectPeople, enrichRows, listProperties, listRowPages, listViews, toRow } from "../../databases.js";
import type { DbLike } from "../../db/index.js";
import type { MobilePrincipal } from "../sessions/store.js";
import { MAX_MEMBERSHIP_ROWS, MAX_ROWS, MAX_VIEWS, tooLarge } from "./limits.js";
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
  // A placement shows its own views; one whose views were never saved shows the first source view, as in the projection.
  let views = listViews(tx, databaseId, owner ?? null, MAX_VIEWS + 1);
  if (owner && views.length === 0) views = listViews(tx, databaseId, null, 1);
  if (views.length > MAX_VIEWS) tooLarge();
  const saved = new Map(views.map((view) => [view.id, view]));
  const requested = viewIds.map((id) => ({ id, view: saved.get(id) }));

  let applied: ((view: DatabaseViewInfo) => string[] | undefined) | undefined;
  if (requested.some(({ view }) => view)) {
    const properties = listProperties(tx, databaseId);
    const records = listRowPages(tx, databaseId, { limit: MAX_ROWS + 1 });
    if (records.length > MAX_ROWS) applied = () => undefined;
    else {
      const rows = records.map((record) => toRow(record, properties));
      const { related, rollupTargets } = enrichRows(tx, properties, rows, canReadAs(tx, user.id));
      const people = collectPeople(tx, properties, rows, rollupTargets);
      const context = {
        properties,
        rows,
        people,
        related,
        rollupTargets,
        me: user.id,
        locale: currentLocale(),
        timeZone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
      };
      applied = (view) => {
        const ids = applyView(context, view.config, new Date(evaluatedAt)).map((row) => row.id);
        return ids.length > MAX_MEMBERSHIP_ROWS ? undefined : ids;
      };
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
