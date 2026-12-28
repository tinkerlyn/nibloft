import type { PageRole } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { groupMembers, groups, pageGroupPermissions, pagePermissions } from "../src/db/schema.js";
import { getPageRole } from "../src/permissions.js";
import { insertUser } from "../src/users.js";
import { makeApp, setupAdmin, usePartialDatabases, type Client } from "./helpers.js";
import { accounts, aside, closed, matrix, type Account } from "./project-leaks-matrix.js";

const registered = vi.hoisted(() => new Set<string>());
vi.mock("fastify", async (importOriginal) => {
  const fastify = await importOriginal<typeof import("fastify")>();
  return {
    ...fastify,
    default: (options: Parameters<typeof fastify.default>[0]) => {
      const app = fastify.default(options);
      app.addHook("onRoute", ({ method, url }) => {
        for (const one of [method].flat()) if (one !== "HEAD" && one !== "OPTIONS") registered.add(`${one} ${url.replace(/(?<=.)\/$/, "")}`);
      });
      return app;
    },
  };
});

let app: FastifyInstance;
let owner: Client;
const ids = {} as Record<Account, string>;
const tracker = {} as Record<"projects" | "items" | "a" | "b" | "inA" | "alone" | "below" | "inB" | "none" | "two" | "template", string>;

/** The tracker of the matrix: what its lines read and write, and the seven accounts. */
beforeAll(async () => {
  usePartialDatabases();
  app = await makeApp();
  owner = await setupAdmin(app);
  ids.O = await owner.id();
  const make = async (url: string, body: unknown) => {
    const answer = await owner.post(url, body);
    if (answer.statusCode !== 200) throw new Error(`${url}: ${answer.body}`);
    return answer.json();
  };
  const workspaceId = (await make("/api/workspaces", { name: "Development" })).workspace.id;
  const database = async (title: string) => (await make("/api/databases", { workspaceId, title })).database.id as string;
  const row = async (databaseId: string, title: string, values = {}) => (await make(`/api/databases/${databaseId}/rows`, { title, values })).row.id as string;
  tracker.projects = await database("Projects");
  tracker.items = await database("Items");
  const column = { name: "Project", type: "relation", config: { databaseId: tracker.projects }, twoWay: true };
  const link = (await make(`/api/databases/${tracker.items}/properties`, column)).property.id as string;
  const single = await owner.put(`/api/databases/${tracker.items}/properties/${link}/meaning`, { single: true });
  expect(single.statusCode, single.body).toBe(200);
  tracker.a = await row(tracker.projects, "A");
  tracker.b = await row(tracker.projects, "B");
  const item = (title: string, ...projects: string[]) => row(tracker.items, title, projects.length ? { [link]: projects } : {});
  tracker.inA = await item("In A", tracker.a);
  tracker.alone = await item("In A, and shared alone", tracker.a);
  tracker.inB = await item("In B", tracker.b);
  tracker.none = await item("In no project");
  tracker.two = await item("In two");
  tracker.below = await owner.createPage(workspaceId, "Below", tracker.inA);
  tracker.template = (await make(`/api/databases/${tracker.items}/templates`, {})).template.id;
  // As an older version may have left it.
  const write = app.db.$client.prepare("UPDATE pages SET props = json_set(props, '$.\"' || ? || '\"', json(?)) WHERE id = ?");
  write.run(link, JSON.stringify([tracker.a, tracker.b]), tracker.two);
  write.run(link, JSON.stringify([tracker.a]), tracker.template);

  const share = (account: Account, pageId: string, role: PageRole) => app.db.insert(pagePermissions).values({ pageId, userId: ids[account], role }).run();
  for (const account of ["G", "E", "V", "S", "T", "H"] as const)
    ids[account] = app.db.transaction((tx) =>
      insertUser(tx, {
        name: `Account ${account}`,
        email: `${account}@example.test`,
        role: account === "G" ? "guest" : "member",
        locale: "en",
        passwordHash: "fixture",
      }),
    ).id;
  share("G", tracker.a, "commenter");
  share("E", tracker.a, "editor");
  share("V", tracker.a, "viewer");
  share("S", tracker.alone, "editor");
  for (const id of [tracker.projects, tracker.items]) share("T", id, "viewer");
  share("T", tracker.a, "editor");
  app.db.insert(groups).values({ id: "of-a", name: "Of A" }).run();
  app.db.insert(groupMembers).values({ groupId: "of-a", userId: ids.H }).run();
  app.db.insert(pageGroupPermissions).values({ pageId: tracker.a, groupId: "of-a", role: "editor" }).run();
  app.db.transaction((tx) => setAccessColumn(tx, ids.O, tracker.items, link));
});
afterAll(() => app.close());

describe("the accounts", () => {
  // The rights every line starts from: on the project, an item in it with a subpage, one shared alone, one elsewhere.
  const expected: Record<Account, (PageRole | null)[]> = {
    G: [null, "commenter", "commenter", "commenter", "commenter", null, null, null, "viewer"],
    E: [null, "editor", "editor", "editor", "editor", null, null, null, "viewer"],
    V: [null, "viewer", "viewer", "viewer", "viewer", null, null, null, "viewer"],
    S: [null, null, null, null, "editor", null, null, null, null],
    T: ["viewer", "editor", "editor", "editor", "editor", "viewer", "viewer", "viewer", "viewer"],
    H: [null, "editor", "editor", "editor", "editor", null, null, null, "viewer"],
    O: ["full", "full", "full", "full", "full", "full", "full", "full", "full"],
  };
  it.each(Object.entries(accounts))("%s: %s", (account) => {
    const roles = (["items", "a", "inA", "below", "alone", "inB", "none", "two", "template"] as const).map((name) =>
      getPageRole(app.db, ids[account as Account], tracker[name]),
    );
    expect(roles).toEqual(expected[account as Account]);
  });
});

describe("the matrix", () => {
  for (const { place, pending } of matrix) it.todo(`${place} (pending ${pending})`);
});

describe("the list of routes", () => {
  it("says of every route what somebody with a part of a database gets from it", () => {
    expect(registered.size).toBeGreaterThan(400);
    const inMatrix = matrix.flatMap(({ routes = [] }) => routes);
    const patterns = [...Object.values(closed), ...Object.values(aside)];
    const places = (route: string) =>
      inMatrix.filter((one) => one === route).length + (inMatrix.includes(route) ? 0 : patterns.filter((pattern) => pattern.test(route)).length);
    // Of a new route: does it say anything of a row, or let one be written? Then it belongs to a line of the matrix.
    // Otherwise to `closed` or `aside`.
    expect([...registered].filter((route) => places(route) === 0).sort(), "in no list").toEqual([]);
    expect([...registered].filter((route) => places(route) > 1).sort(), "in two lists").toEqual([]);
    expect(
      inMatrix.filter((route) => !registered.has(route)),
      "no longer a route",
    ).toEqual([]);
    for (const [name, pattern] of Object.entries({ ...closed, ...aside }))
      expect(
        [...registered].some((route) => pattern.test(route)),
        name,
      ).toBe(true);
  });
});
