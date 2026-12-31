import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { openDb, type Db } from "../src/db/index.js";
import { attachments, pages, reminders, workspaces } from "../src/db/schema.js";
import { listWorkspacePages, pageMeta, sortPages, treePages, withoutTrashed } from "../src/pages.js";
import { getPageRole } from "../src/permissions.js";
import { withTokenScope } from "../src/api-tokens.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

afterEach(() => vi.restoreAllMocks());

type Kind = "page" | "database" | "row" | "block";
const at = new Date("2026-01-01T00:00:00Z");

/** The tree as it was made before it had an index: from every page, row and synced block of the space. */
const treeFromEverything = (db: Db, workspaceId: string) =>
  treePages(sortPages(withoutTrashed(db.select(pageMeta).from(pages).where(eq(pages.workspaceId, workspaceId)).all())));

function dbWithSpaces(...ids: string[]) {
  const db = openDb(":memory:");
  for (const id of ids) db.insert(workspaces).values({ id, name: id, kind: "shared" }).run();
  return db;
}

describe("the page tree of a space", () => {
  it("hides what is below rows, synced blocks and trashed pages, at every level", () => {
    const db = dbWithSpaces("w");
    // page > database > row > page > database > row > page, and a synced block with a page below it.
    const chain: [string, Kind][] = [
      ["page-1", "page"],
      ["database-1", "database"],
      ["row-1", "row"],
      ["page-2", "page"],
      ["database-2", "database"],
      ["row-2", "row"],
      ["page-3", "page"],
    ];
    const add = (id: string, kind: Kind, parentId: string | null) =>
      db.insert(pages).values({ id, workspaceId: "w", kind, parentId, title: id, createdAt: at }).run();
    chain.forEach(([id, kind], i) => add(id, kind, chain[i - 1]?.[0] ?? null));
    add("below-page-1", "page", "page-1");
    add("block", "block", "page-1");
    add("below-block", "page", "block");
    add("subrow", "row", "row-1");
    add("below-subrow", "page", "subrow");
    add("other", "page", null);

    const tree = () => listWorkspacePages(db, "w").map((p) => p.id);
    expect(tree()).toEqual(["page-1", "database-1", "below-page-1", "other"]);
    const live = tree();
    for (const { id } of db.select({ id: pages.id }).from(pages).all()) {
      db.update(pages).set({ deletedAt: at }).where(eq(pages.id, id)).run();
      expect(listWorkspacePages(db, "w"), `${id} in the trash`).toEqual(treeFromEverything(db, "w"));
      const gone = id === "page-1" ? ["page-1", "database-1", "below-page-1"] : [id];
      expect(tree(), `${id} in the trash`).toEqual(live.filter((p) => !gone.includes(p)));
      db.update(pages).set({ deletedAt: null }).where(eq(pages.id, id)).run();
    }
    db.$client.close();
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("is the same as from every page of the space, in the same order, on generated corpus %i", (seed) => {
    let s = seed;
    const random = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    const spaces = ["w0", "w1", "w2"];
    const db = dbWithSpaces(...spaces);
    const made: { id: string; workspaceId: string }[] = [];
    for (let i = 0; i < 400; i++) {
      const parent = made.length && random() < 0.8 ? pick(made) : null;
      const page = { id: randomUUID(), workspaceId: parent && random() < 0.95 ? parent.workspaceId : pick(spaces) };
      db.insert(pages)
        .values({
          ...page,
          parentId: random() < 0.02 ? "missing" : (parent?.id ?? null),
          kind: pick(["page", "page", "page", "database", "row", "row", "block"] as const),
          title: `Page ${i}`,
          // Many equal positions and times: the order they were made in decides.
          position: Math.floor(random() * 3),
          createdAt: new Date(at.getTime() + Math.floor(random() * 2)),
          deletedAt: random() < 0.06 ? at : null,
        })
        .run();
      made.push(page);
    }
    // Loops of parents, as damaged data might have: of pages, and through a row.
    for (const [loop, kind] of [
      ["a", "page"],
      ["b", "row"],
    ] as const) {
      db.insert(pages)
        .values({ id: `${loop}1`, workspaceId: "w0", parentId: `${loop}2`, title: loop })
        .run();
      db.insert(pages)
        .values({ id: `${loop}2`, workspaceId: "w0", parentId: `${loop}1`, kind, title: loop })
        .run();
    }
    for (const w of spaces) {
      const tree = listWorkspacePages(db, w);
      expect(tree.length).toBeGreaterThan(5);
      expect(tree).toEqual(treeFromEverything(db, w));
    }
    db.$client.close();
  });
});

it("lists the databases each person can read, and those of a token's spaces only", async () => {
  const app = await makeApp();
  const { db } = app;
  const boris = await setupAdmin(app);
  const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  const aliceId = await alice.id();
  const space = async (name: string) => (await boris.post("/api/workspaces", { name })).json().workspace.id as string;
  const [team, clients, closed] = [await space("Team"), await space("Clients"), await space("Closed")];
  await boris.put(`/api/workspaces/${team}/members`, { userId: aliceId, role: "viewer" });
  const project = await boris.createPage(clients, "Project");
  const url = (await boris.post(`/api/pages/${project}/guests`, { email: "gina@example.com", role: "viewer" })).json().url;
  const gina = new Client(app);
  const accepted = await gina.post(`/api/invitations/${url.split("/invite/")[1]}/accept`, {
    name: "Gina",
    email: "gina@example.com",
    password: "gina-password",
    locale: "en",
  });
  expect(accepted.statusCode, accepted.body).toBe(200);

  const add = (title: string, workspaceId: string, parentId: string | null = null, kind: Kind = "database", more: Partial<typeof pages.$inferInsert> = {}) => {
    db.insert(pages)
      .values({ id: title, title, workspaceId, parentId, kind, ...more })
      .run();
    return title;
  };
  // Titles out of order, so that each list shows its own.
  add("z-team", team);
  add("a-personal", await alice.personalWorkspace());
  add("m-client", clients, project);
  add("b-client-hidden", clients);
  add("c-closed", closed);
  add("nested", team, add("row", team, "z-team", "row"));
  add("trashed", team, null, "database", { deletedAt: at });
  add("below-trashed", team, add("trashed-page", team, null, "page", { deletedAt: at }));
  add("template", team, null, "database", { template: true });

  const token = (await alice.post("/api/tokens", { name: "Agent", workspaceIds: [team], readOnly: true, expiresInDays: null })).json().token as string;
  const bearer = { authorization: `Bearer ${token}` };
  const readers = [
    { who: "member", client: alice, scope: null, databases: ["z-team", "a-personal", "nested", "template"], search: ["a-personal", "nested", "z-team"] },
    { who: "guest", client: gina, scope: null, databases: ["m-client"], search: ["m-client"] },
    { who: "token", client: new Client(app), user: aliceId, headers: bearer, scope: [team], databases: ["z-team", "nested", "template"], search: null },
  ];
  for (const { who, client, user, headers, scope, databases, search } of readers) {
    const list = async (path: string) => {
      const res = await client.request("GET", path, undefined, headers);
      expect(res.statusCode, res.body).toBe(200);
      return res.json().databases.map((d: { id: string }) => d.id);
    };
    expect(await list("/api/databases"), who).toEqual(databases);
    if (search) expect(await list("/api/search/databases"), who).toEqual(search);
    else expect((await client.request("GET", "/api/search/databases", undefined, headers)).statusCode, who).toBe(403);
    // The same as asking for each database on its own.
    const userId = user ?? (await client.id());
    const all = db
      .select({ id: pages.id })
      .from(pages)
      .where(eq(pages.kind, "database"))
      .orderBy(sql`rowid`)
      .all();
    const one = withTokenScope(scope && { tokenId: "t", name: "t", workspaceIds: scope, readOnly: true }, () =>
      all.filter((d) => getPageRole(db, userId, d.id)),
    );
    expect(databases, who).toEqual(one.map((d) => d.id));
  }
  await app.close();
});

it("reads the tree, the lists of databases and the background queues from their indexes", async () => {
  const app = await makeApp();
  const { db } = app;
  const boris = await setupAdmin(app);
  const ws = await boris.personalWorkspace();
  db.insert(pages).values({ id: "row", workspaceId: ws, kind: "row" }).run();
  db.insert(pages).values({ id: "below-row", workspaceId: ws, parentId: "row" }).run();
  const prepare = vi.spyOn(db.$client, "prepare");
  await boris.get(`/api/workspaces/${ws}/pages`);
  const parents = prepare.mock.calls.map(([source]) => source).filter((source) => source.includes('+"pages"."workspace_id"'));
  await boris.get("/api/databases");
  await boris.get("/api/search/databases");
  const statements = [...new Set(prepare.mock.calls.map(([source]) => source))].filter((source) => /kind"? IN \('page', 'database'\)/.test(source));
  prepare.mockRestore();
  expect(statements).toHaveLength(3);
  const plan = (source: string, params: unknown[] | Record<string, unknown>) =>
    (db.$client.prepare(`EXPLAIN QUERY PLAN ${source}`).all(params) as { detail: string }[]).map((r) => r.detail).join("\n");
  for (const source of statements) {
    const params = source.includes("@reachPages")
      ? { reachPages: "[]", reachSpaces: "[]", reachClosed: "[]", reachToken: null }
      : source.match(/\?/g)!.map(() => "x");
    expect(plan(source, params), source).toMatch(/SEARCH (p|pages) USING INDEX pages_tree_idx \(kind=\?/);
  }
  expect(parents).toHaveLength(1);
  expect(plan(parents[0]!, ["[]", ws])).toMatch(/^SEARCH pages USING INDEX sqlite_autoindex_pages_1 \(id=\?\)/);
  const files = db.select().from(attachments).where(eq(attachments.textStatus, "pending")).orderBy(attachments.createdAt).toSQL();
  expect(plan(files.sql, files.params)).toBe("SCAN attachments USING INDEX attachments_pending_text_idx");
  const due = db
    .select()
    .from(reminders)
    .where(sql`${reminders.remindAt} <= 1 AND ${reminders.notifiedAt} IS NULL AND ${reminders.dismissedAt} IS NULL`)
    .toSQL();
  expect(plan(due.sql, due.params)).toBe("SEARCH reminders USING INDEX reminders_unsent_idx (remind_at<?)");
  await app.close();
});
