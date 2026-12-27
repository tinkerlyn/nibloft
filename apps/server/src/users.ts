import { randomUUID } from "node:crypto";
import path from "node:path";
import { atLeast, isLocale, isSidebarItem, t, type Locale, type PublicUser, type UserRole } from "@nibloft/shared";
import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, DbLike } from "./db/index.js";
import { emailChanges, passwordResets, users } from "./db/schema.js";
import { hashPassword } from "./auth/password.js";
import { HttpError } from "./http.js";
import { accountSpace, createStarterSpace } from "./own-space.js";
import { getPageChains, pageGrantsOf, pageRolesFromChains, type ChainEntry } from "./permissions.js";

export type UserRow = typeof users.$inferSelect;

export const avatarsDir = (dataDir: string) => path.join(dataDir, "avatars");

/** The file name changes with every upload, so it doubles as a cache buster. */
export const avatarUrl = (u: Pick<UserRow, "id" | "avatar">) => (u.avatar ? `/api/users/${u.id}/avatar?v=${u.avatar}` : null);

export function toPublicUser(u: UserRow): PublicUser {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    emailVerified: u.emailVerified,
    avatarUrl: avatarUrl(u),
    role: u.role,
    disabled: u.disabled,
    locale: isLocale(u.locale) ? u.locale : "en",
    dateOrder: u.dateOrder ?? null,
    sidebarHidden: u.sidebarHidden.filter(isSidebarItem),
    twoFactor: !!u.totpSecret,
    createdAt: u.createdAt.toISOString(),
  };
}

type NewUser = { name: string; email: string; role: UserRole; locale: Locale; emailVerified?: boolean };

export async function createUser(db: Db, input: NewUser & { password: string }): Promise<UserRow> {
  const passwordHash = await hashPassword(input.password);
  return db.transaction((tx) => insertUser(tx, { ...input, passwordHash }));
}

/** Call inside a transaction so the user and their starter space commit together. */
export function insertUser(db: DbLike, input: NewUser & { passwordHash: string; staged?: true }): UserRow {
  const { name, email, emailVerified, passwordHash, role, locale, staged } = input;
  const user = db
    .insert(users)
    .values({ id: randomUUID(), name, email, emailVerified, passwordHash, role, locale, ...(staged && { disabled: true, provisioningState: "staged" }) })
    .returning()
    .get();
  // Keep the first-run latch even if a future users migration rebuilds the table and drops its trigger.
  db.run(sql`INSERT OR IGNORE INTO mobile_first_run (id) VALUES (1)`);
  if (role !== "guest") {
    accountSpace(db, user.id);
    createStarterSpace(db, user.id, locale);
  }
  return user;
}

/** Ordinary administrative enablement may not bypass provisioning. A disable also cancels a pending activation. */
export function administrativeProvisioningState(
  user: Pick<UserRow, "provisioningState">,
  disabled: boolean | undefined,
  identityChanged = false,
): UserRow["provisioningState"] {
  const state = user.provisioningState;
  if (disabled === false && (state === "staged" || state === "revoked")) {
    throw new HttpError(409, "account_activation_unavailable", t("error.accountDisabled"));
  }
  if (disabled || identityChanged) {
    if (state === "staged") return "revoked";
    if (state === "activated") return null;
  }
  return state;
}

export const userLookupInput = z.object({ email: z.string().trim().toLowerCase().max(254).default("") });

/** Exact matches for the browser person chooser and its space-scoped device equivalent. */
export function findUserByEmail(db: DbLike, email: string, { includeUnverified = false } = {}) {
  if (!email) return undefined;
  return db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      avatar: users.avatar,
      disabled: users.disabled,
      role: users.role,
      emailVerified: users.emailVerified,
    })
    .from(users)
    .where(and(sql`lower(${users.email}) = ${email}`, includeUnverified ? undefined : eq(users.emailVerified, true)))
    .get();
}

/** An address or password change supersedes links issued for the old account details. */
export function revokeAccountLinks(db: DbLike, userId: string): void {
  db.delete(emailChanges).where(eq(emailChanges.userId, userId)).run();
  db.delete(passwordResets).where(eq(passwordResets.userId, userId)).run();
}

export function assertEmailAvailable(db: DbLike, userId: string, email: string): void {
  if (db.select({ id: users.id }).from(users).where(and(sql`lower(${users.email}) = ${email}`, ne(users.id, userId))).get()) {
    throw new HttpError(409, "email_taken", t("error.emailUsed"));
  }
}

/**
 * The people of the pages shared with someone: those each page is shared with by name (on the page itself, or on a page
 * above it that they can open too), and those who shared it. Never the members of the space the page is in, nor the
 * people of its other pages. The one answer for guests and ordinary accounts, and for the lists devices read.
 */
export function sharedPagePeople(db: DbLike, userId: string): Set<string> {
  // The shared pages and the pages above them, each with its own ancestors, so that each is judged by itself.
  const chains = new Map<string, ChainEntry[]>();
  const granted = pageGrantsOf(db, userId).map(({ id }) => id);
  for (const chain of getPageChains(db, granted).values()) {
    for (let i = 0; i < chain.length && !chains.has(chain[i]!.id); i++) chains.set(chain[i]!.id, chain.slice(i));
  }
  const role = pageRolesFromChains(db, [userId], chains);
  const readable = [...chains.keys()].filter((id) => atLeast(role(userId, id), "viewer"));
  if (!readable.length) return new Set();
  const people = db.all<{ id: string }>(sql`
    WITH readable(id) AS MATERIALIZED (SELECT value FROM json_each(${JSON.stringify(readable)}))
    SELECT user_id AS id FROM page_permissions WHERE page_id IN (SELECT id FROM readable)
    UNION
    SELECT granted_by FROM page_permissions WHERE page_id IN (SELECT id FROM readable) AND granted_by IS NOT NULL
    UNION
    SELECT pg.granted_by FROM page_group_permissions pg JOIN group_members mine ON mine.group_id = pg.group_id AND mine.user_id = ${userId}
    WHERE pg.page_id IN (SELECT id FROM readable) AND pg.granted_by IS NOT NULL
  `);
  return new Set(people.map(({ id }) => id));
}

/**
 * Who a user sees in the directory: the people they work with, not every account of the server. That is the people of
 * the pages shared with them (sharedPagePeople, all a guest sees), and for the others also the members of the spaces they
 * belong to (groups counted), the people any page of those spaces is shared with, and the people of their groups.
 * Administrators see everyone (null).
 */
export function knownUserIds(db: DbLike, user: Pick<UserRow, "id" | "role">): Set<string> | null {
  if (user.role === "admin") return null;
  const known = sharedPagePeople(db, user.id).add(user.id);
  if (user.role === "guest") return known;
  // Counting groups: a space or a page shared with a group counts for everyone in it.
  for (const { id } of db.all<{ id: string }>(sql`
    WITH mine(id) AS MATERIALIZED (SELECT DISTINCT workspace_id FROM effective_workspace_members WHERE user_id = ${user.id})
    SELECT o.user_id AS id FROM group_members g JOIN group_members o ON o.group_id = g.group_id WHERE g.user_id = ${user.id}
    UNION
    SELECT user_id FROM effective_workspace_members WHERE workspace_id IN (SELECT id FROM mine)
    UNION
    SELECT pp.user_id FROM effective_page_permissions pp JOIN pages p ON p.id = pp.page_id WHERE p.workspace_id IN (SELECT id FROM mine)
  `))
    known.add(id);
  return known;
}

/**
 * The people a user can choose in a person picker (a "person" column, a share, a mention): the active accounts of
 * their directory (knownUserIds), by name. The browser reads it from GET /api/users; devices read the same list.
 */
export function pickablePeople(db: DbLike, user: Pick<UserRow, "id" | "role">) {
  const known = knownUserIds(db, user);
  return db
    .select({ id: users.id, name: users.name, email: users.email, avatar: users.avatar })
    .from(users)
    .where(eq(users.disabled, false))
    .orderBy(users.name, users.id)
    .all()
    .filter((u) => !known || known.has(u.id));
}
