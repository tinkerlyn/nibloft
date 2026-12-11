import { and, eq, sql } from "drizzle-orm";
import { t, type MobileSavedSearchCommand, type MobileSavedSearch } from "@nibloft/shared";
import type { Db, DbLike } from "../../db/index.js";
import { savedSearches, users } from "../../db/schema.js";
import { HttpError } from "../../http.js";
import { getPageRole, getWorkspaceRole } from "../../permissions.js";
import { getPageMeta } from "../../pages.js";
import { MAX_SAVED_SEARCHES, toSavedSearch } from "../../saved-searches.js";
import { knownUserIds } from "../../users.js";
import type { CommandContext } from "../commands/handlers.js";
import { CommandConflict, createRevisions, invalidCommand, type Actor } from "../commands/revisions.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import type { MobilePrincipal } from "../sessions/store.js";

function orderedRows(tx: DbLike, userId: string) {
  return tx
    .select({ row: savedSearches })
    .from(savedSearches)
    .leftJoin(sql`mobile_saved_search_order AS ordering`, sql`ordering.search_id = ${savedSearches.id}`)
    .where(eq(savedSearches.userId, userId))
    .orderBy(sql`ordering.position IS NULL, ordering.position, ${savedSearches.name} COLLATE NOCASE, ${savedSearches.id}`)
    .all()
    .map(({ row }) => row);
}

const accountRevisions = (actor: Actor, secret: string) => createRevisions({ ...actor, sessionId: "saved-searches" }, secret);

function version(tx: DbLike, tableName: "mobile_saved_search_versions" | "mobile_saved_search_order_versions", id: string) {
  return tx.get<{ version: number }>(sql`SELECT version FROM ${sql.identifier(tableName)} WHERE id = ${id}`)?.version ?? 0;
}

function revisionTarget(actor: Actor, secret: string, id: string, field: "search" | "order", stamp: number, created = 0) {
  const cells = new Map([[field, { value: null, clock: stamp, hash: canonicalPayloadHash([field, stamp]) }]]);
  return accountRevisions(actor, secret).project(id, created, stamp, cells).snapshot();
}

function searchTarget(tx: DbLike, actor: Actor, secret: string, row: typeof savedSearches.$inferSelect) {
  return revisionTarget(actor, secret, row.id, "search", version(tx, "mobile_saved_search_versions", row.id), row.createdAt.getTime());
}

function orderTarget(tx: DbLike, actor: Actor, secret: string) {
  return revisionTarget(actor, secret, "savedSearches", "order", version(tx, "mobile_saved_search_order_versions", actor.userId));
}

export function deviceSavedSearches(db: Db, principal: MobilePrincipal, incarnation: string, secret: string) {
  const { user, sessionId } = principal;
  const actor = { userId: user.id, sessionId, incarnation };
  const searches = savedSearchValues(db, user, actor, secret);
  return { searches, orderRevision: orderTarget(db, actor, secret).fields.order!.revision };
}

function savedSearchValues(db: Db, user: MobilePrincipal["user"], actor: Actor, secret: string): MobileSavedSearch[] {
  const rows = orderedRows(db, user.id);
  if (!rows.length) return [];
  const known = knownUserIds(db, user);
  return rows.map((row, order) => {
    const search = toSavedSearch(row);
    const { workspaceId, databaseId, authorId } = search.filters;
    if (workspaceId && !getWorkspaceRole(db, user.id, workspaceId)) delete search.filters.workspaceId;
    if (databaseId && (getPageMeta(db, databaseId)?.kind !== "database" || !getPageRole(db, user.id, databaseId))) {
      delete search.filters.databaseId;
    }
    if (
      authorId &&
      ((known && !known.has(authorId)) ||
        !db
          .select({ id: users.id })
          .from(users)
          .where(and(eq(users.id, authorId), eq(users.disabled, false)))
          .get())
    ) {
      delete search.filters.authorId;
    }
    return { ...search, order, revision: searchTarget(db, actor, secret, row).fields.search!.revision };
  });
}

export function applySavedSearch({ tx, actor, revisions, dependency }: CommandContext, command: MobileSavedSearchCommand, secret: string) {
  const base = revisions.bases(command, dependency);
  const check = (field: "search" | "order", target: ReturnType<typeof searchTarget>) => {
    if (Object.keys(base).length !== 1 || !base[field]) throw invalidCommand();
    if (base[field] !== target.fields[field]!.revision) throw new CommandConflict(target);
  };
  const { userId } = actor;
  const { id } = command.payload;
  const mine = and(eq(savedSearches.id, id), eq(savedSearches.userId, userId));
  const existing = () => tx.select().from(savedSearches).where(mine).get();
  const sameName = (name: string) =>
    tx
      .select({ id: savedSearches.id })
      .from(savedSearches)
      .where(and(eq(savedSearches.userId, userId), sql`${savedSearches.name} = ${name} COLLATE NOCASE`))
      .get();
  const missing = () => new HttpError(404, "target_deleted", t("error.notFound"));

  switch (command.type) {
    case "savedSearch.create": {
      if (Object.keys(base).length) throw invalidCommand();
      const { name, query, filters } = command.payload;
      if (sameName(name) || tx.select({ id: savedSearches.id }).from(savedSearches).where(eq(savedSearches.id, id)).get()) throw invalidCommand();
      if (orderedRows(tx, userId).length >= MAX_SAVED_SEARCHES) {
        throw invalidCommand(t("search.tooManySaved", { count: MAX_SAVED_SEARCHES }));
      }
      tx.insert(savedSearches).values({ id, userId, name, query, filters }).run();
      return searchTarget(tx, actor, secret, existing()!);
    }
    case "savedSearch.rename": {
      const row = existing();
      if (!row) throw missing();
      check("search", searchTarget(tx, actor, secret, row));
      const { name } = command.payload;
      const duplicate = sameName(name);
      if (duplicate && duplicate.id !== id) throw invalidCommand();
      tx.update(savedSearches).set({ name }).where(mine).run();
      return searchTarget(tx, actor, secret, existing()!);
    }
    case "savedSearch.delete": {
      const row = existing();
      if (!row) throw missing();
      check("search", searchTarget(tx, actor, secret, row));
      tx.delete(savedSearches).where(mine).run();
      return accountRevisions(actor, secret).project(id, 0, 0, new Map()).snapshot();
    }
    case "savedSearch.reorder": {
      check("order", orderTarget(tx, actor, secret));
      const rows = orderedRows(tx, userId);
      const mine = new Set(rows.map((row) => row.id));
      const ordered = [...new Set(command.payload.ids)].filter((id) => mine.has(id));
      const included = new Set(ordered);
      ordered.push(...rows.filter((row) => !included.has(row.id)).map((row) => row.id));
      ordered.forEach((id, position) =>
        tx.run(sql`
        INSERT INTO mobile_saved_search_order(search_id, position) VALUES (${id}, ${position})
        ON CONFLICT(search_id) DO UPDATE SET position = excluded.position WHERE position IS NOT excluded.position
      `),
      );
      return orderTarget(tx, actor, secret);
    }
  }
}
