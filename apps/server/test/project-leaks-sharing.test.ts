import { randomUUID } from "node:crypto";
import type { ItemsShared, SharedThrough } from "@nibloft/shared/project-sharing";
import type { PageRole } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { setAccessColumn } from "../src/access-columns.js";
import { insertUser } from "../src/users.js";
import { Client, makeApp, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, searched, withoutTrace, type LeakTracker } from "./project-leaks-data.js";
import { matrix, type Account } from "./project-leaks-matrix.js";

/** Sharing a project, and the setting that gives its items with it: who may, what they are told first, and what nobody learns by it. */
let app: FastifyInstance;
let tracker: LeakTracker;
type Json = Record<string, any>;
const ok = <T = Json>(answer: LightMyRequestResponse): T => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const refused = (answer: LightMyRequestResponse, status: number, error: string) =>
  expect([answer.statusCode, answer.json().error], answer.body).toEqual([status, error]);
const run = (text: string, ...values: unknown[]) => app.db.$client.prepare(text).run(...values);

beforeAll(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
}, 60_000);
afterAll(async () => {
  usePartialDatabases(false);
  await app.close();
});

const tested = new Set<string>();
const line = (place: string) => {
  tested.add(place);
  return place;
};
it("tests every line of the matrix that names this suite", () => {
  expect([...tested].sort()).toEqual(matrix.flatMap(({ place, suite }) => (suite === "sharing" ? [place] : [])).sort());
});

/** An account of its own, with these shares. */
async function person(shares: Record<string, PageRole> = {}, role: "member" | "guest" = "member") {
  const email = `${randomUUID()}@example.test`;
  const { id } = app.db.transaction((tx) =>
    insertUser(tx, { name: `Person ${email.slice(0, 4)}`, email, role, locale: "en", passwordHash: "fixture", emailVerified: true }),
  );
  const client = new Client(app);
  client.cookie = `${SESSION_COOKIE}=${createSession(app.db, id).token}`;
  for (const [pageId, share] of Object.entries(shares)) ok(await tracker.client.O.put(`/api/pages/${pageId}/shares`, { userId: id, role: share }));
  return { id, email, client };
}
type Person = Awaited<ReturnType<typeof person>>;
const shareWith = (by: Client, pageId: string, { id }: { id: string }, role: PageRole) => by.put(`/api/pages/${pageId}/shares`, { userId: id, role });
const sharesOf = async (by: Client, pageId: string) =>
  ok<Json & { itemsShared?: ItemsShared[]; through?: SharedThrough; others?: true }>(await by.get(`/api/pages/${pageId}/shares`));
const project = async (title = "Project C") => ok(await tracker.client.O.post(`/api/databases/${tracker.page.projects}/rows`, { title })).row.id as string;
const item = async (of: string | null, title = "Item of C") =>
  ok(await tracker.client.O.post(`/api/databases/${tracker.page.items}/rows`, { title, values: of ? { [tracker.column.project]: [of] } : {} })).row
    .id as string;
const opens = async (who: Person, pageId: string) => (await who.client.get(`/api/pages/${pageId}`)).statusCode === 200;
const group = (id: string) => run("INSERT INTO groups (id, name, created_at) VALUES (?, ?, ?)", id, `Group ${id}`, Date.now());
/** Each from an address of its own: invitations have a limit. */
let asked = 0;
const inviteGuest = (by: Client, pageId: string, body: { email: string; role: PageRole }) =>
  app.inject({ method: "POST", url: `/api/pages/${pageId}/guests`, headers: { cookie: by.cookie }, payload: body, remoteAddress: `10.9.0.${++asked}` });
const guestToken = (answer: LightMyRequestResponse) => (ok(answer).url as string).split("/invite/")[1]!;
/** The address is the token's, so that accepting needs nothing else. */
const invite = async (by: Client, pageId: string, role: PageRole) => {
  const email = `${randomUUID()}@example.test`;
  const answer = await inviteGuest(by, pageId, { email, role });
  ok(answer);
  const use = (token: string) => new Client(app).post(`/api/invitations/${token}/accept`, { name: "Gina", password: "a-long-password", email, locale: "en" });
  return { answer, email, use };
};

describe(line("Sharing a project gives its items"), () => {
  describe.each([
    ["off", false],
    ["on", true],
  ] as const)("access to a part switched %s", (_, on) => {
    beforeAll(() => {
      // With the switch off nobody can set the column.
      run("DELETE FROM access_columns");
      usePartialDatabases(on);
      if (on) app.db.transaction((tx) => setAccessColumn(tx, tracker.ids.O, tracker.page.items, tracker.column.project));
    });

    it("lets nobody give items they can't open, by any way to share, also not to themselves", async () => {
      const { page } = tracker;
      const planner = await person({ [page.projects]: "full" });
      const friend = await person();
      group(`none-${on}`);
      const before = (await sharesOf(tracker.client.O, page.a)).shares.length;
      const ways = [
        () => shareWith(planner.client, page.b, friend, "viewer"),
        () => shareWith(planner.client, page.b, planner, "editor"),
        () => planner.client.put(`/api/pages/${page.b}/group-shares`, { groupId: `none-${on}`, role: "viewer" }),
        () => inviteGuest(planner.client, page.b, { email: friend.email, role: "viewer" }),
        () => inviteGuest(planner.client, page.b, { email: `new-${on}@example.test`, role: "viewer" }),
      ];
      for (const [i, way] of ways.entries()) {
        const answer = await way();
        if (!on) ok(answer);
        else {
          refused(answer, 403, "share_beyond_own");
          expect(answer.body, `way ${i}`).not.toContain("Items");
        }
      }
      expect(await opens(friend, page.inB)).toBe(false);
      expect(await opens(planner, page.inB)).toBe(false);
      expect((await sharesOf(tracker.client.O, page.a)).shares).toHaveLength(before);
      const { itemsShared } = await sharesOf(planner.client, page.b);
      // Nothing of the database: neither its name nor how many items there are.
      expect(itemsShared).toEqual(on ? [{ follows: true, most: null }] : undefined);
      for (const table of ["page_permissions", "page_group_permissions", "invitations"]) run(`DELETE FROM ${table} WHERE page_id = ?`, page.b);
    });

    it("gives at most what somebody has on the items, and lets them take away what others gave", async () => {
      const { page } = tracker;
      const c = await project();
      const inC = await item(c);
      const reader = await person({ [page.projects]: "full", [page.items]: "commenter" });
      const [friend, editor] = [await person(), await person({ [c]: "editor" })];
      if (!on) {
        ok(await shareWith(reader.client, c, friend, "full"));
        return expect(await opens(friend, inC)).toBe(false);
      }
      for (const role of ["editor", "full"] as const) refused(await shareWith(reader.client, c, friend, role), 403, "share_beyond_own");
      ok(await shareWith(reader.client, c, friend, "commenter"));
      expect(await opens(friend, inC)).toBe(true);
      refused(await shareWith(reader.client, c, friend, "editor"), 403, "share_beyond_own");
      // Somebody else gave it: kept as it is, made less, never more again.
      ok(await shareWith(reader.client, c, editor, "editor"));
      ok(await shareWith(reader.client, c, editor, "viewer"));
      refused(await shareWith(reader.client, c, editor, "editor"), 403, "share_beyond_own");
      ok(await reader.client.delete(`/api/pages/${c}/shares/${editor.id}`));
      expect((await sharesOf(reader.client, c)).itemsShared).toMatchObject([{ follows: true, most: "commenter", items: 1 }]);
      // Nor to an editor the right to share the items on, also not through a group.
      const planner = await person({ [page.projects]: "full" });
      ok(await shareWith(tracker.client.O, c, editor, "editor"));
      group("raised");
      ok(await tracker.client.O.put(`/api/pages/${c}/group-shares`, { groupId: "raised", role: "editor" }));
      refused(await shareWith(planner.client, c, editor, "full"), 403, "share_beyond_own");
      refused(await planner.client.put(`/api/pages/${c}/group-shares`, { groupId: "raised", role: "full" }), 403, "share_beyond_own");
      refused(await inviteGuest(planner.client, c, { email: editor.email, role: "full" }), 400, "invalid_input");
      for (const role of ["editor", "viewer"] as const) ok(await shareWith(planner.client, c, editor, role));
      // Nor by making them more on all projects: full access from elsewhere doesn't make a share of the items one to pass on.
      ok(await shareWith(tracker.client.O, c, editor, "editor"));
      ok(await shareWith(planner.client, page.projects, editor, "full"));
      expect((await sharesOf(editor.client, c)).itemsShared).toEqual([{ follows: true, most: null }]);
      run("INSERT INTO group_members (group_id, user_id) VALUES ('raised', ?)", planner.id);
      expect(await opens(planner, inC)).toBe(true);
      for (const by of [editor, planner]) {
        for (const role of ["viewer", "editor"] as const) refused(await shareWith(by.client, c, await person(), role), 403, "share_beyond_own");
        refused(await shareWith(by.client, c, by, "full"), 403, "share_beyond_own");
        refused(await by.client.put(`/api/pages/${c}/group-shares`, { groupId: "raised", role: "full" }), 403, "share_beyond_own");
        refused(await inviteGuest(by.client, c, { email: `${by.id}@guest.test`, role: "viewer" }), 403, "share_beyond_own");
      }
      // With full access to the project itself they can.
      ok(await shareWith(tracker.client.O, c, editor, "full"));
      ok(await shareWith(editor.client, c, await person(), "editor"));
      // The database in the trash: the share would count once it is back.
      run("UPDATE pages SET deleted_at = ? WHERE id = ?", Date.now(), page.items);
      refused(await shareWith(reader.client, c, friend, "editor"), 403, "share_beyond_own");
      ok(await shareWith(reader.client, c, await person(), "commenter"));
      run("UPDATE pages SET deleted_at = NULL WHERE id = ?", page.items);
    });

    it("lets somebody with full access to one project share that project, and nothing else", async () => {
      const { page, column } = tracker;
      const c = await project();
      const inC = await item(c);
      const lead = await person({ [c]: "full" });
      const friend = await person();
      group(`lead-${on}`);
      for (const role of ["viewer", "editor", "full"] as const) ok(await shareWith(lead.client, c, friend, role));
      expect(await opens(friend, inC)).toBe(on);
      const invited = await invite(lead.client, c, "editor");
      const guest = ok(await invited.use(guestToken(invited.answer)));
      expect(guest.pageId).toBe(on ? c : undefined);
      const told = await sharesOf(lead.client, c);
      if (on) expect(told.itemsShared).toMatchObject([{ follows: true, most: "editor", database: { id: page.items }, items: 1, shown: false }]);
      else expect(told.itemsShared).toBeUndefined();
      // Whoever has them one by one isn't for somebody who can't share all projects.
      expect(JSON.stringify(told)).not.toContain("manyProjects");
      withoutTrace(tracker, JSON.stringify(told), "sharing of one's own project");
      // Not the items, the lists, other projects, the setting or the layout.
      for (const [id, status] of [
        [inC, 404],
        [page.items, 404],
        [page.projects, 404],
        [page.b, 404],
      ] as const)
        expect((await shareWith(lead.client, id, friend, "viewer")).statusCode, id).toBe(status);
      expect((await lead.client.get(`/api/databases/${page.items}/access-column`)).statusCode).toBe(404);
      expect((await lead.client.put(`/api/databases/${page.items}/access-column`, { propertyId: null })).statusCode).toBe(404);
      expect((await lead.client.put(`/api/databases/${page.items}/access-column`, { propertyId: column.project })).statusCode).toBe(404);
      expect((await lead.client.post(`/api/pages/${c}/items-section`, { databaseId: page.items })).statusCode).toBe(404);
    });

    it("lets an editor of a project share nothing", async () => {
      const { page } = tracker;
      const friend = await person();
      for (const account of ["E", "G", "V", "H"] as const) {
        // A guest shares nothing anywhere.
        const status = account === "G" ? 403 : 404;
        for (const id of [page.a, page.inA]) {
          expect((await shareWith(tracker.client[account], id, friend, "viewer")).statusCode, account).toBe(status);
          expect((await inviteGuest(tracker.client[account], id, { email: friend.email, role: "viewer" })).statusCode, account).toBe(status);
        }
        const told = ok(await searched(tracker, account).get(`/api/pages/${page.a}/shares`));
        expect(told).not.toHaveProperty("itemsShared");
      }
    });
  });

  describe("an invitation", () => {
    beforeAll(() => usePartialDatabases());

    it("is judged by what its sender has when it is used, and says nothing before", async () => {
      const { page } = tracker;
      const c = await project();
      const inC = await item(c);
      const sender = await person({ [page.projects]: "full", [page.items]: "editor" });
      const [used, late] = [await invite(sender.client, c, "editor"), await invite(sender.client, c, "editor")];
      const token = guestToken(used.answer);
      const invitation = ok(await new Client(app).get(`/api/invitations/${token}`));
      expect(Object.keys(invitation).sort()).toEqual(["email", "guest", "pageTitle", "sso"]);
      const welcome = new Client(app);
      const answer = ok(await welcome.post(`/api/invitations/${token}/accept`, { name: "Gina", password: "a-long-password", email: used.email, locale: "en" }));
      expect(answer.pageId).toBe(c);
      ok(await welcome.get(`/api/pages/${c}`));
      ok(await welcome.patch(`/api/databases/${page.items}/rows/${inC}`, { title: "Gina was here", values: {} }));

      // The sender keeps the projects, and may only read the items by now.
      ok(await shareWith(tracker.client.O, page.items, sender, "viewer"));
      const lateToken = guestToken(late.answer);
      const unknown = await new Client(app).get(`/api/invitations/${randomUUID()}`);
      const gone = await new Client(app).get(`/api/invitations/${lateToken}`);
      expect([gone.statusCode, gone.body]).toEqual([unknown.statusCode, unknown.body]);
      refused(await late.use(lateToken), 404, "invalid_invitation");
      expect(app.db.$client.prepare("SELECT count(*) FROM users WHERE email = ?").pluck().get(late.email)).toBe(0);
    });
  });

  it("puts the items on the page of a project, once, for whoever may arrange it", async () => {
    usePartialDatabases();
    const { page, client, column } = tracker;
    const c = await project();
    await item(c, "On the page");
    const friend = await person({ [c]: "viewer" });
    expect((await sharesOf(client.O, c)).itemsShared).toMatchObject([{ shown: false, mayShow: true, names: { columns: expect.arrayContaining(["Project"]) } }]);
    const put = (by: Client, databaseId = page.items) => by.post(`/api/pages/${c}/items-section`, { databaseId });
    for (const account of ["G", "E", "S", "T"] as const) expect((await put(client[account])).statusCode, account).not.toBe(200);
    expect((await put(client.O, page.notes)).statusCode).toBe(404);
    ok(await put(client.O));
    ok(await put(client.O));
    const arranged = ok(await client.O.get(`/api/databases/${page.projects}/presentation`));
    const sections = JSON.stringify(arranged).match(new RegExp(`"within":"${column.project}"`, "g"));
    expect(sections).toHaveLength(1);
    expect((await sharesOf(client.O, c)).itemsShared![0]).toMatchObject({ shown: true });
    expect((await sharesOf(client.O, c)).itemsShared![0]).not.toHaveProperty("mayShow");
    const opened = ok(await friend.client.get(`/api/pages/${c}`));
    expect(JSON.stringify(opened)).toContain(page.items);
    usePartialDatabases(false);
    expect((await put(client.O)).statusCode).toBe(404);
  });

  it("advises to share all of them from 20 projects on, and only whoever can", async () => {
    usePartialDatabases();
    const many: string[] = [];
    for (let i = 0; i < 20; i++) many.push(await project(`One of many ${i}`));
    const [collector, lead] = [await person(), await person({ [many[0]!]: "full" })];
    for (const id of many.slice(1))
      tracker.app.db.$client
        .prepare("INSERT INTO page_permissions (page_id, user_id, role, created_at) VALUES (?, ?, 'viewer', ?)")
        .run(id, collector.id, Date.now());
    const mark = async (by: Client) => (await sharesOf(by, many[0]!)).shares.find(({ userId }: Json) => userId === collector.id)?.manyProjects;
    expect((await sharesOf(tracker.client.O, many[1]!)).shares[0]).not.toHaveProperty("manyProjects");
    ok(await shareWith(tracker.client.O, many[0]!, collector, "viewer"));
    expect(await mark(tracker.client.O)).toBe(true);
    expect(await mark(lead.client)).toBeUndefined();
    usePartialDatabases(false);
    expect(await mark(tracker.client.O)).toBeUndefined();
  });
});

describe("through which project somebody has an item", () => {
  it("is told to whoever reads the project, on the item and the pages below it", async () => {
    const { page, client } = tracker;
    usePartialDatabases();
    for (const account of ["O", "E", "T"] as const)
      for (const id of [page.inA, page.below]) {
        const { through, others, shares } = await sharesOf(account === "E" ? searched(tracker, account) : client[account], id);
        expect(others).toBeUndefined();
        expect(through!.project).toEqual({ id: page.a, title: "Project A", mayShare: account === "O" });
        expect(through!.shares.map(({ name, role }) => `${name} ${role}`)).toEqual([
          "Account E editor",
          "Account G commenter",
          "Account T editor",
          "Account V viewer",
        ]);
        expect(through!.groupShares).toMatchObject([{ name: "Of A", role: "editor", memberCount: 1 }]);
        expect(shares.some(({ name }: Json) => name === "Account V")).toBe(false);
      }
    // A guest isn't told of the groups of a team.
    expect((await sharesOf(client.G, page.inA)).through).toMatchObject({ groupShares: [] });
  });

  it("names no group that counts for nothing in the space any more, as on the project itself", async () => {
    const { page, client, ids, workspaceId } = tracker;
    usePartialDatabases();
    app.db.$client.exec("SAVEPOINT of_a_team");
    try {
      run("INSERT INTO teams (id, name, created_at) VALUES ('team', 'Team', 1)");
      run("INSERT INTO team_members (team_id, user_id, role) VALUES ('team', ?, 'owner')", ids.O);
      run("DELETE FROM workspace_ownership WHERE workspace_id = ?", workspaceId);
      run("INSERT INTO workspace_ownership (workspace_id, team_id, team_grants_only) VALUES (?, 'team', 1)", workspaceId);
      expect((await sharesOf(client.O, page.a)).groupShares).toEqual([]);
      expect((await sharesOf(client.O, page.inA)).through?.groupShares ?? []).toEqual([]);
    } finally {
      app.db.$client.exec("ROLLBACK TO of_a_team; RELEASE of_a_team");
    }
  });

  it("is told to nobody else: not with the item alone, nor without the projects, whatever project it is in", async () => {
    const { page, client } = tracker;
    usePartialDatabases();
    const alone = await sharesOf(searched(tracker, "S"), page.alone);
    expect([alone.through, alone.others]).toEqual([undefined, undefined]);
    const keeper = await person({ [page.alone]: "full" });
    const kept = await sharesOf(keeper.client, page.alone);
    expect([kept.through, kept.others]).toEqual([undefined, undefined]);
    const worker = await person({ [page.items]: "full" });
    const unshared = await item(tracker.page.unshared);
    for (const id of [page.inA, page.inB, page.none, page.two, unshared]) {
      const answer = await sharesOf(worker.client, id);
      expect([answer.through, answer.others], id).toEqual([undefined, true]);
    }
    for (const id of [page.inB, page.none]) expect((await client.E.get(`/api/pages/${id}/shares`)).statusCode).toBe(404);
    usePartialDatabases(false);
    for (const [who, id] of [
      [client.O, page.inA],
      [worker.client, page.inB],
    ] as const)
      expect(Object.keys(await sharesOf(who, id)).filter((key) => ["through", "others", "itemsShared"].includes(key))).toEqual([]);
  });
});

describe("an item that comes into a project", () => {
  const moveTo = (by: Client, id: string, to: string[]) =>
    by.patch(`/api/databases/${tracker.page.items}/rows/${id}`, { values: { [tracker.column.project]: to } });

  it("says how many see it from now on, and offers its past, to whoever moved it", async () => {
    usePartialDatabases();
    const { page, client } = tracker;
    const c = await project("Shared C");
    const id = await item(null, "On its way");
    for (const role of ["viewer", "editor"] as const) await person({ [c]: role });
    // Has all items, or this one already: nothing changes for them.
    await person({ [c]: "viewer", [page.items]: "viewer" });
    await person({ [c]: "viewer", [id]: "viewer" });
    expect(ok(await moveTo(client.O, id, [c])).readers).toEqual({ project: "Shared C", people: 2, earlier: true });
    expect(ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { title: "Same place", values: {} }))).not.toHaveProperty("readers");
    expect(ok(await moveTo(client.O, id, []))).not.toHaveProperty("readers");
    expect(ok(await moveTo(client.O, id, [page.unshared]))).not.toHaveProperty("readers");
    // Who can't open the projects isn't told that one has people.
    const worker = await person({ [page.items]: "editor" });
    await moveTo(client.O, id, []);
    expect((await moveTo(worker.client, id, [c])).body).not.toContain("readers");
    usePartialDatabases(false);
    await moveTo(client.O, id, []);
    expect(ok(await moveTo(client.O, id, [c]))).not.toHaveProperty("readers");
  });

  it("is a page moved below one, too", async () => {
    usePartialDatabases();
    const { client, workspaceId } = tracker;
    const c = await project("Shared D");
    const id = await item(c);
    await person({ [c]: "viewer" });
    const note = await client.O.createPage(workspaceId, "Notes of a meeting");
    expect(ok(await client.O.post(`/api/pages/${note}/move`, { parentId: id })).readers).toMatchObject({ project: "Shared D", people: 1 });
    expect(ok(await client.O.post(`/api/pages/${note}/move`, { parentId: null }))).not.toHaveProperty("readers");
    // Whoever can't open the project isn't told of it.
    const worker = await person({ [tracker.page.items]: "full", [note]: "full" });
    const { parentId } = ok(await client.O.get(`/api/pages/${note}`)).page;
    expect(parentId).toBeNull();
    const moved = ok(await worker.client.post(`/api/pages/${note}/move`, { parentId: id }));
    expect(moved.page.parentId).toBe(id);
    expect(moved).not.toHaveProperty("readers");
    // An assistant is told as well.
    ok(await client.O.post(`/api/pages/${note}/move`, { parentId: null }));
    expect((await tracker.assistant("O", "move_page", { pageId: note, parentId: id })).body).toMatch(/newReaders.+Shared D.+people.+1/);
  });
});

/** A tracker in small, whose setting a test may switch. */
async function small() {
  const { client, workspaceId } = tracker;
  const make = async (title: string) => ok(await client.O.post("/api/databases", { workspaceId, title })).database.id as string;
  const [projects, items] = [await make("Plans"), await make("Jobs")];
  const relation = async (name: string, to = projects, single = true) => {
    const { property } = ok(await client.O.post(`/api/databases/${items}/properties`, { name, type: "relation", config: { databaseId: to } }));
    if (single) ok(await client.O.put(`/api/databases/${items}/properties/${property.id}/meaning`, { single: true }));
    return property.id as string;
  };
  const column = await relation("Plan");
  const [red, blue] = [0, 1].map((i) => ({ id: `option-${i}`, name: ["Red", "Blue"][i]!, color: "gray" }));
  const colour = ok(await client.O.post(`/api/databases/${items}/properties`, { name: "Colour", type: "select", config: { options: [red, blue] } })).property
    .id as string;
  const plan = ok(await client.O.post(`/api/databases/${projects}/rows`, { title: "Kiosk" })).row.id as string;
  const job = async (values: Json) => ok(await client.O.post(`/api/databases/${items}/rows`, { title: "Job", values })).row.id as string;
  const jobs = [await job({ [column]: [plan], [colour]: "option-0" }), await job({ [column]: [plan] }), await job({ [colour]: "option-1" })];
  return { projects, items, column, plan, jobs, relation, at: `/api/databases/${items}/access-column` };
}

describe(line("List before the setting is made"), () => {
  it("is for who has full access to both, and nobody else learns that there is a setting", async () => {
    usePartialDatabases();
    const hub = await small();
    const { client } = tracker;
    const setting = (by: Client) => by.get(hub.at);
    const list = (by: Client, propertyId: string | null = hub.column) => by.put(hub.at, { propertyId });
    const unknown = await client.O.get(`/api/databases/${randomUUID()}/access-column`);
    expect(ok(await setting(client.O))).toEqual({ propertyId: null, columns: [{ id: hub.column }] });
    const roles: [Record<string, PageRole>, unknown][] = [
      [{}, undefined],
      [{ [hub.plan]: "full" }, undefined],
      [{ [hub.items]: "viewer", [hub.projects]: "full" }, undefined],
      [{ [hub.items]: "editor", [hub.projects]: "full" }, { propertyId: null }],
      [{ [hub.items]: "full" }, { propertyId: null, columns: [{ id: hub.column, problem: "rights" }] }],
      [
        { [hub.items]: "full", [hub.projects]: "editor" },
        { propertyId: null, columns: [{ id: hub.column, problem: "rights" }] },
      ],
    ];
    for (const [shares, expected] of roles) {
      const who = await person(shares);
      const answer = await setting(who.client);
      if (expected) expect(ok(answer)).toEqual(expected);
      else {
        const none = await who.client.get(`/api/databases/${randomUUID()}/access-column`);
        // A reader of the items knows them, and is refused as with every other setting.
        if (shares[hub.items]) expect(answer.statusCode).toBe((await who.client.put(`/api/databases/${hub.items}/structure`, { subItems: true })).statusCode);
        else expect([answer.statusCode, answer.body]).toEqual([404, none.body]);
      }
      const asked = await list(who.client);
      expect(asked.statusCode, JSON.stringify(shares)).toBeGreaterThanOrEqual(403);
      expect(asked.body).not.toContain("Kiosk");
    }
    for (const account of ["G", "E", "V", "S", "H"] as const) {
      const answer = await searched(tracker, account).get(`/api/databases/${tracker.page.items}/access-column`);
      expect([answer.statusCode, answer.body], account).toEqual([
        404,
        (await tracker.client[account as Account].get(`/api/databases/${randomUUID()}/access-column`)).body,
      ]);
    }
    usePartialDatabases(false);
    for (const answer of [await setting(client.O), await list(client.O), await client.O.put(hub.at, { propertyId: hub.column, confirm: "anything" })])
      expect([answer.statusCode, answer.body]).toEqual([404, unknown.body]);
  });

  it("names everybody who would get access, with what, and changes nothing until that very list is agreed to", async () => {
    usePartialDatabases();
    const hub = await small();
    const { client } = tracker;
    const [reader, member] = [await person({ [hub.plan]: "viewer" }), await person({ [hub.plan]: "editor", [hub.items]: "editor" })];
    group("of-kiosk");
    ok(await client.O.put(`/api/pages/${hub.plan}/group-shares`, { groupId: "of-kiosk", role: "full" }));
    const invited = await invite(client.O, hub.plan, "commenter");
    // Sent by somebody who can't open the items: it could not give them.
    const planner = await person({ [hub.projects]: "full" });
    const empty = await invite(planner.client, hub.plan, "viewer");

    const put = (body: Json) => client.O.put(hub.at, { propertyId: hub.column, ...body });
    const { access, confirm } = ok(await put({}));
    const name = (who: Person) => app.db.$client.prepare("SELECT name FROM users WHERE id = ?").pluck().get(who.id);
    expect(access.projects).toHaveLength(1);
    expect(access.projects[0]).toMatchObject({
      id: hub.plan,
      title: "Kiosk",
      items: 2,
      people: [{ name: name(reader), role: "viewer" }],
      groups: [{ name: "Group of-kiosk", role: "editor" }],
    });
    expect(access.projects[0].invitations).toHaveLength(2);
    expect(access.projects[0].invitations).toEqual(
      expect.arrayContaining([
        { email: invited.email, role: "commenter" },
        { email: empty.email, role: "viewer", ends: true },
      ]),
    );
    expect([access.columns, access.options, access.outside]).toEqual([
      ["Nom", "Étiquettes", "Plan", "Colour"],
      [{ column: "Colour", names: ["Red", "Blue"] }],
      1,
    ]);
    expect(JSON.stringify(access)).not.toContain(name(member));
    expect(ok(await client.O.get(hub.at)).propertyId).toBeNull();
    expect(await opens(reader, hub.jobs[0]!)).toBe(false);

    // Somebody was added since.
    const late = await person({ [hub.plan]: "viewer" });
    const changed = await put({ confirm });
    refused(changed, 409, "access_changed");
    expect(
      changed
        .json()
        .access.projects[0].people.map((one: Json) => one.name)
        .sort(),
    ).toEqual([name(reader), name(late)].sort());
    expect(await opens(reader, hub.jobs[0]!)).toBe(false);
    for (const wrong of ["", "x", `${changed.json().confirm}x`]) expect((await put({ confirm: wrong })).statusCode).toBeGreaterThanOrEqual(400);
    // Agreeing to one change is not agreeing to the other.
    refused(await client.O.put(hub.at, { propertyId: null, confirm: changed.json().confirm }), 409, "access_changed");

    expect(ok(await put({ confirm: changed.json().confirm }))).toEqual({ done: true });
    expect(ok(await client.O.get(hub.at)).propertyId).toBe(hub.column);
    for (const who of [reader, late]) expect([await opens(who, hub.jobs[0]!), await opens(who, hub.jobs[2]!)]).toEqual([true, false]);
    // What the list said of the invitations.
    refused(await empty.use(guestToken(empty.answer)), 404, "invalid_invitation");
    expect(ok(await invited.use(guestToken(invited.answer))).pageId).toBe(hub.plan);

    const off = ok(await client.O.put(hub.at, { propertyId: null }));
    expect(off.access.projects[0].people).toHaveLength(3);
    const left = await person({ [hub.plan]: "viewer" });
    refused(await client.O.put(hub.at, { propertyId: null, confirm: off.confirm }), 409, "access_changed");
    expect(await opens(left, hub.jobs[0]!)).toBe(true);
    ok(await client.O.put(hub.at, { propertyId: null, confirm: ok(await client.O.put(hub.at, { propertyId: null })).confirm }));
    for (const who of [reader, late, left]) expect([await opens(who, hub.jobs[0]!), await opens(who, hub.plan)]).toEqual([false, true]);

    const logged = app.db.$client
      .prepare("SELECT action, target_label AS target, details FROM audit_events WHERE target_id = ? AND action LIKE 'database.access%' ORDER BY rowid")
      .all(hub.items) as Json[];
    expect(logged.map(({ action, target, details }) => [action, target, JSON.parse(details).column])).toEqual([
      ["database.access_set", "Jobs", "Plan"],
      ["database.access_removed", "Jobs", "Plan"],
    ]);
  });

  it("shows the list again when the names on it are others by now: a column or an option more, or another name", async () => {
    usePartialDatabases();
    const hub = await small();
    const { client } = tracker;
    const put = (body: Json) => client.O.put(hub.at, { propertyId: hub.column, ...body });
    await person({ [hub.plan]: "editor" });
    let { confirm } = ok(await put({}));
    const added = ok(await client.O.post(`/api/databases/${hub.items}/properties`, { name: "Budget", type: "select" })).property;
    const properties = `/api/databases/${hub.items}/properties/${added.id}`;
    for (const change of [{}, { name: "Salaries" }, { config: { options: [{ id: "high", name: "High", color: "gray" }] } }]) {
      if (Object.keys(change).length) ok(await client.O.patch(properties, change));
      const again = await put({ confirm });
      refused(again, 409, "access_changed");
      expect(ok(await client.O.get(hub.at)).propertyId).toBeNull();
      confirm = again.json().confirm;
    }
    expect(ok(await put({ confirm }))).toEqual({ done: true });
  });

  it("can show the past of the items, which the log says", async () => {
    usePartialDatabases();
    const { client } = tracker;
    for (const earlierHistory of [false, true]) {
      const hub = await small();
      ok(await client.O.post(`/api/pages/${hub.jobs[0]}/comments`, { body: "Said before" }));
      await new Promise((done) => setTimeout(done, 5));
      const reader = await person({ [hub.plan]: "viewer" });
      const { confirm } = ok(await client.O.put(hub.at, { propertyId: hub.column }));
      ok(await client.O.put(hub.at, { propertyId: hub.column, confirm, earlierHistory }));
      const comments = await reader.client.get(`/api/pages/${hub.jobs[0]}/comments`);
      expect(comments.body.includes("Said before")).toBe(earlierHistory);
      const [set] = app.db.$client
        .prepare("SELECT details FROM audit_events WHERE target_id = ? AND action = 'database.access_set'")
        .pluck()
        .all(hub.items) as string[];
      expect(JSON.parse(set!).earlierHistory).toBe(earlierHistory || undefined);
      if (earlierHistory) continue;
      const show = () => client.O.put(`/api/databases/${hub.items}/rows/${hub.jobs[0]}/earlier-history`, {});
      ok(await show());
      ok(await show());
      expect((await reader.client.get(`/api/pages/${hub.jobs[0]}/comments`)).body).toContain("Said before");
      expect(
        app.db.$client.prepare("SELECT count(*) FROM audit_events WHERE target_id = ? AND action = 'page.earlier_history_shown'").pluck().get(hub.jobs[0]),
      ).toBe(1);
    }
  });

  it("is another list with another role, group or invitation, and when an invitation stops counting", async () => {
    usePartialDatabases();
    const hub = await small();
    const { client } = tracker;
    const put = (body: Json = {}) => client.O.put(hub.at, { propertyId: hub.column, ...body });
    const reader = await person({ [hub.plan]: "viewer" });
    const sender = await person({ [hub.projects]: "full", [hub.items]: "editor" });
    const [crew, email] = [randomUUID(), `${randomUUID()}@example.test`];
    group(crew);
    const shareWithCrew = async (role: PageRole) => ok(await client.O.put(`/api/pages/${hub.plan}/group-shares`, { groupId: crew, role }));
    let seen = ok(await put());
    const changes: [string, () => Promise<unknown>][] = [
      // Who may comment sees the same names as who may read.
      ["a person's role", async () => ok(await shareWith(client.O, hub.plan, reader, "commenter"))],
      ["a group", () => shareWithCrew("viewer")],
      ["a group's role", () => shareWithCrew("editor")],
      ["an invitation", async () => ok(await inviteGuest(sender.client, hub.plan, { email, role: "editor" }))],
      ["one that stops counting", async () => ok(await shareWith(client.O, hub.items, sender, "viewer"))],
      ["one that has run out", async () => run("UPDATE invitations SET expires_at = 1 WHERE email = ?", email)],
    ];
    for (const [what, change] of changes) {
      await change();
      const again = await put({ confirm: seen.confirm });
      expect([again.statusCode, again.json().error], what).toEqual([409, "access_changed"]);
      expect(ok(await client.O.get(hub.at)).propertyId, what).toBeNull();
      seen = again.json();
    }
    expect(JSON.stringify(seen.access)).not.toContain(email);
    expect(ok(await put({ confirm: seen.confirm }))).toEqual({ done: true });
  });

  it("is switched off without full access to the projects, and says then that the list isn't theirs", async () => {
    usePartialDatabases();
    const hub = await small();
    await person({ [hub.plan]: "viewer" });
    app.db.transaction((tx) => setAccessColumn(tx, tracker.ids.O, hub.items, hub.column));
    const worker = await person({ [hub.items]: "full" });
    const preview = ok(await worker.client.put(hub.at, { propertyId: null }));
    expect(preview.access).toBeNull();
    expect(JSON.stringify(preview)).not.toContain("Kiosk");
    ok(await worker.client.put(hub.at, { propertyId: null, confirm: preview.confirm }));
    expect(ok(await tracker.client.O.get(hub.at)).propertyId).toBeNull();
  });

  it("keeps the column to one entry and to itself while access follows it", async () => {
    usePartialDatabases();
    const hub = await small();
    const { client } = tracker;
    const [other, several] = [await hub.relation("Other plan"), await hub.relation("Several", hub.projects, false)];
    expect(ok(await client.O.get(hub.at)).columns).toEqual([{ id: hub.column }, { id: other }, { id: several, problem: "one_entry" }]);
    expect((await client.O.put(hub.at, { propertyId: several })).statusCode).toBe(404);
    // Projects of another space: whoever has one there is nobody of this one.
    const elsewhere = ok(await client.O.post("/api/workspaces", { name: "Elsewhere" })).workspace.id;
    const theirs = ok(await client.O.post("/api/databases", { workspaceId: elsewhere, title: "Their plan" })).database.id;
    const across = await hub.relation("Across", theirs, false);
    expect(ok(await client.O.get(hub.at)).columns).toContainEqual({ id: across, problem: "unfit" });
    app.db.transaction((tx) => setAccessColumn(tx, tracker.ids.O, hub.items, hub.column));
    const single = (id: string) => client.O.put(`/api/databases/${hub.items}/properties/${id}/meaning`, { single: false });
    refused(await single(hub.column), 409, "access_follows");
    ok(await single(other));
    ok(await client.O.put(`/api/databases/${hub.items}/properties/${other}/meaning`, { single: true }));
    refused(await client.O.put(hub.at, { propertyId: other }), 409, "access_follows");
    // Nobody is asked before a column goes: then access does, too.
    ok(await client.O.delete(`/api/databases/${hub.items}/properties/${hub.column}`));
    expect(ok(await client.O.get(hub.at)).propertyId).toBeNull();
  });

  it("is off in a copy, which says so, and on its projects as well", async () => {
    usePartialDatabases();
    const { client, workspaceId } = tracker;
    const hub = await small();
    ok(await client.O.put(`/api/databases/${hub.items}/properties/${hub.column}/meaning`, { meaning: ["tracker.project"] }));
    const reader = await person({ [hub.plan]: "viewer" });
    const above = await client.O.createPage(workspaceId, "Tracker");
    for (const id of [hub.items, hub.projects]) ok(await client.O.post(`/api/pages/${id}/move`, { parentId: above }));
    const duplicate = async () => ok(await client.O.post(`/api/pages/${above}/duplicate`));
    expect(await duplicate()).not.toHaveProperty("accessOff");
    expect((await sharesOf(client.O, hub.plan)).itemsShared).toEqual([
      { follows: false, database: { id: hub.items, title: "Jobs", propertyId: hub.column, column: "Plan" }, maySwitch: true },
    ]);
    app.db.transaction((tx) => setAccessColumn(tx, tracker.ids.O, hub.items, hub.column));
    const copy = await duplicate();
    expect(copy.accessOff).toBe(true);
    const copied = app.db.$client.prepare("SELECT id FROM pages WHERE parent_id = ? AND title = 'Plans'").pluck().get(copy.page.id) as string;
    const plan = app.db.$client.prepare("SELECT id FROM pages WHERE parent_id = ? AND title = 'Kiosk'").pluck().get(copied) as string;
    const inCopy = (await sharesOf(client.O, plan)).itemsShared!;
    expect(inCopy).toMatchObject([{ follows: false, database: { title: "Jobs" }, maySwitch: true }]);
    expect(app.db.$client.prepare("SELECT count(*) FROM access_columns WHERE database_id = ?").pluck().get(inCopy[0]!.database!.id)).toBe(0);
    ok(await shareWith(client.O, plan, reader, "viewer"));
    expect((await reader.client.get(`/api/databases/${inCopy[0]!.database!.id}`)).statusCode).toBe(404);
    // Who can't open the items isn't told of them.
    const planner = await person({ [copied]: "full" });
    expect(await sharesOf(planner.client, plan)).not.toHaveProperty("itemsShared");
    usePartialDatabases(false);
    expect(await duplicate()).not.toHaveProperty("accessOff");
    expect(await sharesOf(client.O, plan)).not.toHaveProperty("itemsShared");
  });
});
