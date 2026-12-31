import { AUTOMATIC_WATCHING, t, type AddableWatcher, type WatchInfo, type WatchPrefs } from "@nibloft/shared";
import { taskColumns } from "@nibloft/shared/task-columns";
import { and, asc, eq } from "drizzle-orm";
import { withoutTokenScope } from "./api-tokens.js";
import { listProperties } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { pages, pageWatches, users } from "./db/schema.js";
import { HttpError } from "./http.js";
import { knownTo } from "./narrowing.js";
import { kept, pageRolesForReaders, requirePageRole } from "./permissions.js";
import { avatarUrl, pickablePeople } from "./users.js";

/**
 * Who watches which page or row. A line says nothing about access: somebody can be assigned to an item they can't read yet, and
 * somebody who lost access keeps their line for when they get it back. So whoever tells a watcher something, or shows who
 * watches, asks for their role at that moment.
 */

const watchQuery = `
  INSERT INTO page_watches (page_id, user_id, watching, reason, at)
  SELECT p.id, u.id, 1, ?, ? FROM pages p JOIN users u ON u.id = ?
   WHERE p.id = ? AND p.kind = 'row' AND p.template = 0 AND coalesce(json_extract(u.watch_prefs, '$.' || ?), 1) <> 0
  ON CONFLICT DO NOTHING`;

/**
 * Has these people watch a row because of something they did, or that was done with them. Whoever watches already, or stopped,
 * stays as they are, and so does everybody who doesn't want this reason. Plain pages are only watched by hand.
 */
export function watchByItself(db: DbLike, pageId: string, userIds: Iterable<string>, reason: keyof WatchPrefs, at = Date.now()) {
  const insert = kept<[string, number, string, string, string], never>(db, watchQuery);
  for (const userId of userIds) insert.run(reason, at, userId, pageId, reason);
}

/** Which reasons have somebody watch by themselves. All of them unless turned off. */
export function watchPrefs(db: DbLike, userId: string): WatchPrefs {
  const stored = db.select({ prefs: users.watchPrefs }).from(users).where(eq(users.id, userId)).get()?.prefs ?? {};
  return Object.fromEntries(AUTOMATIC_WATCHING.map((reason) => [reason, stored[reason] !== false])) as WatchPrefs;
}

/** For what happens from now on: what they watch already stays as it is. */
export function setWatchPrefs(db: DbLike, userId: string, input: Partial<WatchPrefs>) {
  db.update(users)
    .set({ watchPrefs: { ...watchPrefs(db, userId), ...input } })
    .where(eq(users.id, userId))
    .run();
}

const watchersQuery = "SELECT user_id FROM page_watches WHERE page_id = ? AND watching = 1 ORDER BY user_id";
/** The ids of those who watch, whoever may read the page. */
export const watcherIds = (db: DbLike, pageId: string) => kept<[string], string>(db, watchersQuery).pluck().all(pageId) as string[];

const watchesQuery = "SELECT 1 FROM page_watches WHERE page_id = ? AND user_id = ? AND watching = 1";
export const isWatching = (db: DbLike, userId: string, pageId: string) => !!kept<[string, string], unknown>(db, watchesQuery).get(pageId, userId);

/** Whoever can read a page or a row can watch it. Of a database, its views are watched. */
export function requireWatchable(db: DbLike, userId: string, pageId: string, role: "viewer" | "commenter" = "viewer") {
  const { page } = requirePageRole(db, userId, pageId, role);
  if (page.kind !== "page" && page.kind !== "row") throw new HttpError(400, "not_a_page", t("error.notAPage"));
}

export function setWatching(db: DbLike, userId: string, pageId: string, watching: boolean, at = new Date()) {
  const values = { watching, reason: "manual" as const, at };
  db.insert(pageWatches)
    .values({ pageId, userId, ...values })
    .onConflictDoUpdate({ target: [pageWatches.pageId, pageWatches.userId], set: values })
    .run();
}

/**
 * What somebody chose on a device at that time, which arrives now. What they chose later, or somebody who added them
 * after that, stays. Watching that began by itself meanwhile gives way: they had decided. Returns what counts now.
 */
export function setWatchingFrom(db: DbLike, userId: string, pageId: string, watching: boolean, at: Date): boolean {
  const own = db
    .select()
    .from(pageWatches)
    .where(and(eq(pageWatches.pageId, pageId), eq(pageWatches.userId, userId)))
    .get();
  if (own && (own.reason === "manual" || own.reason === "added") && own.at > at) return own.watching;
  setWatching(db, userId, pageId, watching, at);
  return watching;
}

/**
 * The people this person can add to those who watch a page: whom they know (`pickablePeople`) and who can read the page now.
 * Themselves and those who watch already are not among them. Somebody who stopped is, like anybody else: that they did is
 * nobody's business.
 */
export function addableWatchers(db: DbLike, user: Parameters<typeof pickablePeople>[1], pageId: string): AddableWatcher[] {
  const watching = new Set(watcherIds(db, pageId));
  const others = pickablePeople(db, user).filter(({ id }) => id !== user.id && !watching.has(id));
  return withoutTokenScope(() => {
    const role = pageRolesForReaders(
      db,
      others.map(({ id }) => id),
      [pageId],
    );
    return others.filter(({ id }) => role(id, pageId)).map(({ id, name, avatar }) => ({ id, name, avatarUrl: avatarUrl({ id, avatar }) }));
  });
}

/** Has somebody watch because another person asked for it: also who had stopped. Whoever watches already is left as they are. */
export function addWatcher(db: DbLike, pageId: string, userId: string, at = new Date()) {
  const values = { watching: true, reason: "added" as const, at };
  db.insert(pageWatches)
    .values({ pageId, userId, ...values })
    .onConflictDoUpdate({ target: [pageWatches.pageId, pageWatches.userId], set: values, setWhere: eq(pageWatches.watching, false) })
    .run();
}

/** What the bell of a page shows somebody who may read it. */
export function watchInfo(db: DbLike, userId: string, pageId: string): WatchInfo {
  const own = db
    .select({ watching: pageWatches.watching, reason: pageWatches.reason })
    .from(pageWatches)
    .where(and(eq(pageWatches.pageId, pageId), eq(pageWatches.userId, userId)))
    .get();
  const watchers = db
    .select({ id: users.id, name: users.name, avatar: users.avatar })
    .from(pageWatches)
    .innerJoin(users, eq(users.id, pageWatches.userId))
    .where(and(eq(pageWatches.pageId, pageId), eq(pageWatches.watching, true), eq(users.disabled, false)))
    .orderBy(asc(users.name), asc(users.id))
    .all();
  const known = watchers.length ? knownTo(db, userId) : null;
  const familiar = watchers.filter(({ id }) => !known || known.has(id));
  // Theirs, not those of the token or plugin that asks.
  const role = withoutTokenScope(() =>
    pageRolesForReaders(
      db,
      familiar.map(({ id }) => id),
      [pageId],
    ),
  );
  const people = familiar.filter(({ id }) => role(id, pageId)).map(({ id, name, avatar }) => ({ id, name, avatarUrl: avatarUrl({ id, avatar }) }));
  const row = db
    .select({ databaseId: pages.parentId })
    .from(pages)
    .where(and(eq(pages.id, pageId), eq(pages.kind, "row")))
    .get();
  const changes = !!row?.databaseId && !!taskColumns({ properties: listProperties(db, row.databaseId) });
  return { watching: own?.watching ?? false, reason: own?.reason ?? null, people, changes };
}
