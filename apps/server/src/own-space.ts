import { randomUUID } from "node:crypto";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { isLocale, tIn } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";
import { pages, users, workspaceMembers, workspaces } from "./db/schema.js";
import { moveSubtreeToSpace, subtreeIds } from "./spaces-move.js";

/**
 * A new space owned by the user, called "Personal space" in their language and placed first in their sidebar. Every
 * account but a guest's starts with one. It is an ordinary space: its owner can rename, share, leave, delete or move
 * it like any other.
 */
export function createStarterSpace(db: DbLike, userId: string, locale: string): string {
  const id = randomUUID();
  const name = tIn(isLocale(locale) ? locale : "en", "workspace.personal");
  db.insert(workspaces).values({ id, name, kind: "shared", createdBy: userId }).run();
  db.insert(workspaceMembers).values({ workspaceId: id, userId, role: "owner" }).run();
  const order = db.select({ spaceOrder: users.spaceOrder }).from(users).where(eq(users.id, userId)).get()?.spaceOrder ?? [];
  db.update(users)
    .set({ spaceOrder: [id, ...order] })
    .where(eq(users.id, userId))
    .run();
  return id;
}

/** The oldest space the user owns by themselves, if any. */
export function oldestOwnedSpace(db: DbLike, userId: string): string | undefined {
  return db
    .select({ id: workspaces.id })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.role, "owner"), ne(workspaces.kind, "account")))
    .orderBy(asc(workspaces.createdAt), asc(workspaces.id))
    .get()?.id;
}

/**
 * Where the demo page goes: the oldest space the user owns, or a new starter space when they own none, for instance
 * after deleting all of theirs.
 */
export function ownSpace(db: DbLike, userId: string): string {
  const existing = oldestOwnedSpace(db, userId);
  if (existing) return existing;
  const user = db.select({ locale: users.locale, role: users.role }).from(users).where(eq(users.id, userId)).get();
  // A guest is never in a space: pages are shared with them one by one.
  if (!user || user.role === "guest") throw new Error("Only members have spaces of their own");
  return createStarterSpace(db, userId, user.locale);
}

const memberOnly = (db: DbLike, userId: string) => {
  const user = db.select({ locale: users.locale, role: users.role }).from(users).where(eq(users.id, userId)).get();
  if (!user || user.role === "guest") throw new Error("Only members have a home page and an inbox");
  return user;
};

/** The id of the user's account space, if it was made. */
export function accountSpaceOf(db: DbLike, userId: string): string | undefined {
  return db
    .select({ id: workspaces.id })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaces.kind, "account")))
    .get()?.id;
}

/**
 * The account space: where the pages that belong to the account rather than to a space live, the home page and the
 * inbox with the notes still in it. Only its user is ever in it; it is never listed, shared, renamed or deleted (it
 * goes with the account), so nobody else can reach what is in it. Made on first use.
 */
export function accountSpace(db: DbLike, userId: string): string {
  const existing = accountSpaceOf(db, userId);
  if (existing) return existing;
  const { locale } = memberOnly(db, userId);
  const id = randomUUID();
  db.insert(workspaces)
    .values({ id, name: tIn(isLocale(locale) ? locale : "en", "workspace.account"), kind: "account", createdBy: userId })
    .run();
  db.insert(workspaceMembers).values({ workspaceId: id, userId, role: "owner" }).run();
  return id;
}

export const isAccountSpace = (db: DbLike, workspaceId: string) =>
  db.select({ kind: workspaces.kind }).from(workspaces).where(eq(workspaces.id, workspaceId)).get()?.kind === "account";

/** Brings an account page (with its subpages) back to the account space, from wherever it was made before. */
export function keepInAccountSpace(db: DbLike, userId: string, pageId: string) {
  const page = db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).get();
  if (!page) return;
  db.transaction((tx) => {
    const to = accountSpace(tx, userId);
    if (page.workspaceId === to) return;
    tx.update(pages).set({ parentId: null }).where(eq(pages.id, pageId)).run();
    moveSubtreeToSpace(tx, subtreeIds(tx, pageId), page.workspaceId, to);
  });
}

/**
 * At start-up: every member has an account space, and the home pages and inboxes made in a space before account
 * spaces existed move to their account's.
 */
export function moveAccountPages(db: DbLike) {
  const without = db.all<{ id: string }>(sql`
    SELECT id FROM users u WHERE role <> 'guest' AND NOT EXISTS (
      SELECT 1 FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = u.id AND w.kind = 'account'
    )
  `);
  for (const { id } of without) db.transaction((tx) => accountSpace(tx, id));
  const misplaced = db.all<{ userId: string; pageId: string }>(sql`
    SELECT u.id AS userId, p.id AS pageId FROM users u JOIN pages p ON p.id IN (u.home_page_id, u.inbox_page_id)
    JOIN workspaces w ON w.id = p.workspace_id
    WHERE u.role <> 'guest' AND w.kind <> 'account'
  `);
  for (const { userId, pageId } of misplaced) keepInAccountSpace(db, userId, pageId);
}
