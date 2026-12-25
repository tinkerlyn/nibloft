import { randomUUID } from "node:crypto";
import path from "node:path";
import { isLocale, isSidebarItem, t, type Locale, type PublicUser, type UserRole } from "@nibloft/shared";
import { and, eq, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db, DbLike } from "./db/index.js";
import { emailChanges, passwordResets, users } from "./db/schema.js";
import { hashPassword } from "./auth/password.js";
import { guestKnownUserIds } from "./guests.js";
import { HttpError } from "./http.js";
import { accountSpace, createStarterSpace } from "./own-space.js";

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
 * Who a user sees in the directory: the people they work with, not every account of the server. That is the members
 * of the shared spaces they belong to (groups counted), the people of their groups, the people their pages are shared with, and, for pages shared with them, the
 * people of those pages (their space's members and the others they are shared with). Administrators see everyone (null).
 */
export function knownUserIds(db: DbLike, user: Pick<UserRow, "id" | "role">): Set<string> | null {
  if (user.role === "admin") return null;
  if (user.role === "guest") return guestKnownUserIds(db, user.id);
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
  const known = new Set<string>([user.id]);
  const add = (list: string[]) => list.forEach((id) => known.add(id));
  // Spaces the user belongs to, and those of the pages shared with them.
  // Counting groups: a space or a page shared with a group counts for everyone in it.
  const mine = ids(db.all<{ id: string }>(sql`SELECT DISTINCT workspace_id AS id FROM effective_workspace_members WHERE user_id = ${user.id}`));
  const guestOf = ids(
    db.all<{ id: string }>(
      sql`SELECT DISTINCT p.workspace_id AS id FROM effective_page_permissions pp JOIN pages p ON p.id = pp.page_id WHERE pp.user_id = ${user.id}`,
    ),
  );
  // The people of the user's groups.
  add(
    ids(
      db.all<{ id: string }>(
        sql`SELECT DISTINCT o.user_id AS id FROM group_members g JOIN group_members o ON o.group_id = g.group_id WHERE g.user_id = ${user.id}`,
      ),
    ),
  );
  const spaces = [...new Set([...mine, ...guestOf])];
  if (!spaces.length) return known;
  const list = sql.join(
    spaces.map((id) => sql`${id}`),
    sql`, `,
  );
  add(ids(db.all<{ id: string }>(sql`SELECT DISTINCT user_id AS id FROM effective_workspace_members WHERE workspace_id IN (${list})`)));
  add(
    ids(
      db.all<{ id: string }>(
        sql`SELECT DISTINCT pp.user_id AS id FROM effective_page_permissions pp JOIN pages p ON p.id = pp.page_id WHERE p.workspace_id IN (${list})`,
      ),
    ),
  );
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
