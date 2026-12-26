import { afterAll, beforeAll, expect, it } from "vitest";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { withTokenScope } from "../src/api-tokens.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { favorites, groupMembers, groups, pageGroupPermissions, pagePermissions, pages, pageVisits, workspaceMembers, workspaces } from "../src/db/schema.js";
import { ensureHomePage, homePageOf, recentPages, recordVisit } from "../src/home.js";
import { getPageMeta, toSummary } from "../src/pages.js";
import { getPageRole } from "../src/permissions.js";
import { insertUser } from "../src/users.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";

/** The lists checked with one permission read, against the same pages checked one at a time. */

let app: FastifyInstance;
const people: Record<string, string> = {};
const spaces = ["team", "clients", "closed"];
const token = { tokenId: "t", name: "t", workspaceIds: ["team"], readOnly: true };
const readers = [
  { who: "owner", scope: null },
  { who: "member", scope: null },
  { who: "group", scope: null },
  { who: "guest", scope: null },
  { who: "nobody", scope: null },
  { who: "owner", scope: token },
  { who: "guest", scope: token },
];
const ids = Array.from({ length: 150 }, (_, i) => `page-${i}`);

let state = 7;
const random = () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;

beforeAll(async () => {
  app = await makeApp();
  await setupAdmin(app);
  const { db } = app;
  for (const id of spaces) db.insert(workspaces).values({ id, name: id, kind: "shared" }).run();
  for (const who of ["owner", "member", "group", "guest", "nobody"])
    people[who] = insertUser(db, {
      name: who,
      email: `${who}@example.test`,
      role: who === "guest" ? "guest" : "member",
      locale: "en",
      passwordHash: "fixture",
    }).id;
  for (const workspaceId of spaces) db.insert(workspaceMembers).values({ workspaceId, userId: people.owner!, role: "owner" }).run();
  db.insert(workspaceMembers).values({ workspaceId: "team", userId: people.member!, role: "viewer" }).run();
  db.insert(groups).values({ id: "g", name: "Group" }).run();
  db.insert(groupMembers).values({ groupId: "g", userId: people.group! }).run();

  for (const [i, id] of ids.entries()) {
    const parent = i && random() < 0.7 ? pick(ids.slice(0, i)) : null;
    db.insert(pages)
      .values({
        id,
        parentId: parent,
        // A page can be below one of another space.
        workspaceId: (parent && random() < 0.95 && getPageMeta(db, parent)?.workspaceId) || pick(spaces),
        kind: pick(["page", "database", "database", "row", "block"] as const),
        title: pick(["Alpha", "alpha", "Beta", "Gamma", "delta"]),
        deletedAt: random() < 0.05 ? new Date() : null,
        template: random() < 0.05,
      })
      .run();
  }
  for (let i = 0; i < 8; i++) {
    for (const who of ["guest", "member"])
      db.insert(pagePermissions)
        .values({ pageId: pick(ids), userId: people[who]!, role: "viewer" })
        .onConflictDoNothing()
        .run();
    db.insert(pageGroupPermissions)
      .values({ pageId: pick(ids), groupId: "g", role: "viewer" })
      .onConflictDoNothing()
      .run();
  }
  const at = Date.now() - 1_000_000;
  for (const [who, userId] of Object.entries(people)) {
    // Everyone starred and visited pages they can't read, or can't any more.
    for (const [i, pageId] of ids.entries()) {
      if (random() < 0.7)
        db.insert(favorites)
          .values({ userId, pageId, position: Math.floor(random() * 40) })
          .run();
      db.insert(pageVisits)
        .values({ userId, pageId, visitedAt: new Date(at + ((i * 77) % ids.length) * 10) })
        .run();
    }
    // Guests have no home page.
    if (who !== "guest")
      db.insert(pageVisits)
        .values({ userId, pageId: ensureHomePage(db, userId), visitedAt: new Date(at + 5000) })
        .run();
  }
});
afterAll(() => app.close());

/** Asks as that person, within the token's spaces if there is one: the hooks of a session's request leave them alone. */
async function ask(userId: string, scope: typeof token | null, url: string) {
  const client = new Client(app);
  client.cookie = `${SESSION_COOKIE}=${createSession(app.db, userId).token}`;
  const res = await withTokenScope(scope, () => client.get(url));
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

it.each(readers)("lists the same favorites, visits and databases as page by page: $who, $scope.workspaceIds", async ({ who, scope }) => {
  const { db } = app;
  const userId = people[who]!;
  const canRead = (id: string) => withTokenScope(scope, () => getPageRole(db, userId, id)) !== null;
  const starred = db
    .select()
    .from(favorites)
    .where(eq(favorites.userId, userId))
    .orderBy(asc(favorites.position), asc(favorites.createdAt), asc(favorites.pageId))
    .all()
    .filter((f) => canRead(f.pageId))
    .map((f) => getPageMeta(db, f.pageId)!)
    .filter((p) => p.kind !== "block");
  expect((await ask(userId, scope, "/api/favorites")).pages).toEqual(starred.map((p) => toSummary(p)));

  const home = homePageOf(db, userId);
  const visited = db
    .select()
    .from(pageVisits)
    .where(eq(pageVisits.userId, userId))
    .orderBy(desc(pageVisits.visitedAt))
    .limit(100)
    .all()
    .filter((v) => v.pageId !== home && canRead(v.pageId))
    .map((v) => {
      const page = getPageMeta(db, v.pageId)!;
      return { ...toSummary(page), cover: page.cover, coverPosition: page.coverPosition, visitedAt: v.visitedAt.toISOString() };
    });
  for (const limit of [1, 12, 50]) expect((await ask(userId, scope, `/api/recent?limit=${limit}`)).pages).toEqual(visited.slice(0, limit));

  const databases = db
    .select({ id: pages.id, title: pages.title, icon: pages.icon, workspaceId: pages.workspaceId })
    .from(pages)
    .where(and(eq(pages.kind, "database"), isNull(pages.deletedAt), eq(pages.template, false)))
    .orderBy(sql`${pages.title} COLLATE NOCASE, ${pages.workspaceId}, rowid`)
    .all()
    .filter((d) => canRead(d.id));
  expect((await ask(userId, scope, "/api/search/databases")).databases).toEqual(databases);

  const listed = [starred, visited, databases].map((list) => list.length);
  if (who === "nobody") expect(listed).toEqual([0, 0, 0]);
  else expect(Math.min(...listed.slice(0, 2)), String(listed)).toBeGreaterThan(0);
});

it("records a visit unless the page is already the latest one, opened less than a minute ago", () => {
  const { db } = app;
  const userId = people.nobody!;
  db.delete(pageVisits).where(eq(pageVisits.userId, userId)).run();
  const visits = () => db.select().from(pageVisits).where(eq(pageVisits.userId, userId)).orderBy(desc(pageVisits.visitedAt)).all();
  const age = (pageId: string, seconds: number) =>
    db
      .update(pageVisits)
      .set({ visitedAt: new Date(Date.now() - seconds * 1000) })
      .where(and(eq(pageVisits.userId, userId), eq(pageVisits.pageId, pageId)))
      .run();
  const open = (pageId: string) => {
    const before = db.$client.prepare("SELECT total_changes()").pluck().get() as number;
    recordVisit(db, userId, pageId);
    return (db.$client.prepare("SELECT total_changes()").pluck().get() as number) > before;
  };
  expect(open("page-1")).toBe(true);
  expect(open("page-1")).toBe(false);
  age("page-1", 30);
  const kept = visits();
  expect(open("page-1")).toBe(false);
  expect(visits()).toEqual(kept);
  // Another page in between: going back puts the first one on top again, however recent its last visit is.
  expect(open("page-2")).toBe(true);
  age("page-2", 10);
  expect(open("page-1")).toBe(true);
  expect(visits().map((v) => v.pageId)).toEqual(["page-1", "page-2"]);
  age("page-1", 9);
  // Someone else's visits don't count.
  recordVisit(db, people.owner!, "page-3");
  expect(open("page-1")).toBe(false);
  age("page-1", 61);
  age("page-2", 70);
  expect(open("page-1")).toBe(true);
  expect(Date.now() - visits()[0]!.visitedAt.getTime()).toBeLessThan(5000);
  expect(recentPages(db, userId, 12)).toEqual([]);
});
