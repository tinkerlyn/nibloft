/** Watching a saved view, and adding others to those who watch a page. */
import type { AddableWatcher, Notice, NoticeGroup, ViewConfig, WatchedView, WatchInfo } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { newOperation } from "../src/change-context.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { recordChanges } from "../src/row-changes.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });
let app: FastifyInstance;
let boris: Client;
let alice: Client;
let carl: Client;
const id = { boris: "", alice: "", carl: "" };
let space: string;
let projects: string;
let tasks: string;
let web: string;
let other: string;
let col: { project: string; status: string; who: string; items: string };
let webView: string;
let mails: { to: string; subject: string; text: string }[];

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const raw = () => app.db.$client;
const database = async (title: string, workspaceId = space) => ok(await boris.post("/api/databases", { workspaceId, title })).database.id as string;
const column = async (on: string, name: string, type: string, config = {}, more = {}) =>
  ok(await boris.post(`/api/databases/${on}/properties`, { name, type, config, ...more })).property.id as string;
const add = async (title: string, values: Record<string, unknown> = {}, by = boris, on = tasks) =>
  ok(await by.post(`/api/databases/${on}/rows`, { title, values })).row.id as string;
const edit = async (row: string, values: Record<string, unknown>, by = boris, on = tasks) => ok(await by.patch(`/api/databases/${on}/rows/${row}`, { values }));
/** A space of Boris alone. */
const privately = async () => ok(await boris.post("/api/workspaces", { name: "Alone" })).workspace.id as string;
const view = async (name: string, config: ViewConfig, more: object = {}, on = tasks) => {
  const made = ok(await boris.post(`/api/databases/${on}/views`, { name, type: "table", ...more })).view.id as string;
  ok(await boris.patch(`/api/databases/${on}/views/${made}`, { config }));
  return made;
};
const watchView = async (viewId: string, watching: boolean, by: Client) =>
  ok<{ views: WatchedView[] }>(await by.put(`/api/views/${viewId}/watch`, { watching })).views;
/** What was done so far is worked out, and waits for its five minutes. */
const settle = async () => {
  await app.eventDelivery.idle();
  await app.mailer.idle();
};
/** The five minutes are over. */
const give = async () => {
  await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
  await settle();
};
const wait = async () => {
  await settle();
  await give();
};
/** Every handler gets its events once more, as after a stop of the server in the middle. */
const deliverAgain = (which = "") => raw().exec(`UPDATE event_deliveries SET state = 'waiting', next_at = 0, finished_at = NULL ${which}`);
const filtered = (...filters: object[]) => ({ filters }) as unknown as ViewConfig;
const isOpen = () => view("Open", filtered({ propertyId: col.status, operator: "is", value: "open" }));
const importCsv = async (...lines: string[]) =>
  ok(await boris.post(`/api/databases/${tasks}/import`, { csv: ["Name,Status", ...lines].join("\n"), createColumns: false }));
const rowId = (title: string) => raw().prepare("SELECT id FROM pages WHERE parent_id = ? AND title = ?").pluck().get(tasks, title) as string;
const trash = async (...titles: string[]) => ok(await boris.post(`/api/databases/${tasks}/rows/delete`, { ids: titles.map(rowId) }));
/** With how many items, where a notice tells of several. */
const counted = async (by: Client) =>
  (await groups(by)).flatMap(({ title, notices }) => notices.map(({ items }) => (items ? `${title}: ${items}` : title))).sort();
/** A linked view on a page of Boris that only Alice can open besides, and how to take the page away from her. */
const onSharedPage = async () => {
  const pageId = ok(await boris.post("/api/pages", { workspaceId: await privately(), title: "Mine" })).page.id as string;
  await share(pageId, id.alice, "viewer");
  const linked = await view("Private name", {}, { owner: { pageId, blockId: "block" } });
  return { linked, takeAway: async () => ok(await boris.delete(`/api/pages/${pageId}/shares/${id.alice}`)) };
};
/** A view that asks for an item of a project which Carl can read and Alice can't. */
const aboutHush = async () => {
  const secrets = await database("Secrets", await privately());
  const secret = await column(tasks, "Secret", "relation", { databaseId: secrets });
  const hush = await add("Hush", {}, boris, secrets);
  await share(secrets, id.carl, "viewer");
  return { hidden: await view("About Hush", filtered({ propertyId: secret, operator: "contains", rowIds: [hush] })), secrets, secret, hush };
};
const useMail = async () =>
  ok(
    await boris.put("/api/admin/mail", {
      provider: "smtp",
      from: "Nibloft <nibloft@example.com>",
      smtp: { host: "127.0.0.1", port: 25, security: "none", user: "" },
    }),
  );
const groups = async (by: Client) => ok<{ groups: NoticeGroup[] }>(await by.get("/api/notices")).groups;
const inbox = async (by: Client): Promise<Notice[]> => (await groups(by)).flatMap(({ notices }) => notices);
/** The items somebody is told of, and what of them. */
const told = async (by: Client) => (await groups(by)).flatMap(({ title, notices }) => notices.map(({ kind }) => `${title}: ${kind}`)).sort();
const leave = async (userId: string) => ok(await boris.delete(`/api/workspaces/${space}/members/${userId}`));
const share = async (page: string, userId: string, role = "editor") => ok(await boris.put(`/api/pages/${page}/shares`, { userId, role }));

beforeEach(async () => {
  mails = [];
  app = await makeApp(undefined, {}, { mailSender: async (mail) => void mails.push(mail) });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "password-alice", locale: "en" });
  carl = await inviteUser(app, boris, { name: "Carl", email: "carl@example.com", password: "password-carl", locale: "en" });
  Object.assign(id, { boris: await boris.id(), alice: await alice.id(), carl: await carl.id() });
  space = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  for (const userId of [id.alice, id.carl]) ok(await boris.put(`/api/workspaces/${space}/members`, { userId, role: "editor" }));
  [projects, tasks] = [await database("Projects"), await database("Tasks")];
  const project = await column(tasks, "Project", "relation", { databaseId: projects }, { twoWay: true });
  const { properties } = ok(await boris.get(`/api/databases/${projects}`)).database;
  col = {
    project,
    items: properties.find((p: { type: string }) => p.type === "relation")?.id,
    status: await column(tasks, "Status", "status", {
      options: [
        { id: "open", name: "Open", color: "gray", group: "todo" },
        { id: "done", name: "Done", color: "green", group: "done" },
      ],
    }),
    who: await column(tasks, "Assignee", "person"),
  };
  [web, other] = [await add("Web", {}, boris, projects), await add("App", {}, boris, projects)];
  webView = await view("Project is Web", { filters: [{ propertyId: project, operator: "contains", rowIds: [web] }] } as ViewConfig);
});
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
});

describe("watching a view", () => {
  it("tells once of a new item that is in it and of one that comes into it; not of another, nor of what stays or leaves", async () => {
    expect(await watchView(webView, true, alice)).toEqual([
      { id: webView, name: "Project is Web", type: "table", database: { id: tasks, title: "Tasks", icon: null }, page: null },
    ]);
    const inWeb = await add("New in Web", { [col.project]: [web] });
    const inApp = await add("New in App", { [col.project]: [other] });
    await wait();
    expect(await groups(alice)).toMatchObject([
      {
        pageId: inWeb,
        title: "New in Web",
        notices: [{ kind: "entered", actorName: "Boris", views: [{ id: webView, name: "Project is Web" }], unread: true }],
      },
    ]);
    // It stays there, whatever else changes.
    await edit(inWeb, { [col.status]: "done" });
    await edit(inWeb, { [col.project]: [web, other] });
    await wait();
    expect(await told(alice)).toEqual(["New in Web: entered"]);
    await edit(inApp, { [col.project]: [web] });
    await edit(inWeb, { [col.project]: [] });
    await wait();
    expect(await told(alice)).toEqual(["New in App: entered", "New in Web: entered"]);
    // Whoever doesn't watch it, and who did it, hear nothing.
    await watchView(webView, true, boris);
    await add("By Boris", { [col.project]: [web] });
    await wait();
    expect([await told(boris), await told(carl)]).toEqual([[], []]);
  });

  it("several quick changes are one notice, and none if the item is out again before it is given", async () => {
    await watchView(webView, true, alice);
    const [stays, leaves] = [await add("Stays"), await add("Leaves")];
    for (const project of [[web], [], [web], [other], [web]]) await edit(stays, { [col.project]: project });
    await edit(leaves, { [col.project]: [web] });
    await edit(leaves, { [col.project]: [] });
    await wait();
    expect(await told(alice)).toEqual(["Stays: entered"]);
  });

  it("of an item that is linked from the page of the project", async () => {
    expect(col.items).toBeTruthy();
    const row = await add("Linked");
    await watchView(webView, true, alice);
    await edit(web, { [col.items]: [row] }, boris, projects);
    await wait();
    expect(await told(alice)).toEqual(["Linked: entered"]);
  });

  it("says in one line each view it came into", async () => {
    const all = await view("Everything", {});
    const open = await view("Open", { simpleFilters: [{ propertyId: col.status, operator: "is", value: "open" }] } as ViewConfig);
    for (const one of [all, open, webView]) await watchView(one, true, alice);
    const row = await add("A", { [col.status]: "open" });
    await wait();
    expect((await inbox(alice))[0]!.views!.map(({ name }) => name).sort()).toEqual(["Everything", "Open"]);
    // A view without a filter: only of new items.
    await edit(row, { [col.status]: "done" });
    ok(await boris.patch(`/api/databases/${tasks}/rows/${row}`, { title: "B" }));
    await wait();
    expect((await inbox(alice)).length).toBe(1);
  });

  it("decides with the rights and as the person who watches: “me”, and projects they can't read", async () => {
    const mine = await view("Mine", { filters: [{ propertyId: col.who, operator: "contains", value: "me" }] } as ViewConfig);
    const { hidden, secret, hush } = await aboutHush();
    for (const who of [alice, carl]) for (const one of [mine, hidden]) await watchView(one, true, who);
    await add("For Alice", { [col.who]: [id.alice] });
    await add("Quiet", { [secret]: [hush] });
    await wait();
    // Shown to nobody who can't read the project: the view has no such row for them either.
    expect([await told(alice), await told(carl)]).toEqual([["For Alice: entered"], ["Quiet: entered"]]);
  });

  it("follows formulas, rollups and whether an item is blocked", async () => {
    ok(await boris.put(`/api/databases/${tasks}/structure`, { dependencies: true }));
    const { properties } = ok(await boris.get(`/api/databases/${tasks}`)).database;
    const blockedBy = properties.find((p: { config: { role?: string } }) => p.config.role === "blockedBy").id as string;
    const urgent = await column(tasks, "Urgent", "formula", { expression: 'if(prop("Status") == "Open", "yes", "no")' });
    const inProjects = ok(await boris.get(`/api/databases/${projects}`)).database.properties.find((p: { type: string }) => p.type === "title").id;
    const rolled = await column(tasks, "Names", "rollup", { relationPropertyId: col.project, targetPropertyId: inProjects, rollupFunction: "count_all" });
    const views = {
      formula: await view("Urgent", { filters: [{ propertyId: urgent, operator: "contains", value: "yes" }] } as ViewConfig),
      rollup: await view("With a project", { filters: [{ propertyId: rolled, operator: "gt", value: 0 }] } as ViewConfig),
      blocked: await view("Blocked", { filters: [{ propertyId: "$blocked", operator: "checked", value: null }] } as ViewConfig),
    };
    for (const one of Object.values(views)) await watchView(one, true, alice);
    const [a, b, c, d] = [await add("A"), await add("B"), await add("C"), await add("D", { [col.status]: "open" })];
    await edit(a, { [col.status]: "open" });
    await edit(b, { [col.project]: [web] });
    await edit(c, { [blockedBy]: [d] });
    await wait();
    const said = (await groups(alice)).map(({ title, notices }) => [title, notices[0]!.views!.map((one) => one.name)]);
    expect(Object.fromEntries(said)).toEqual({ A: ["Urgent"], B: ["With a project"], C: ["Blocked"], D: ["Urgent"] });
  });

  it("an import is told once, with how many items came into the view", async () => {
    const open = await view("Open", { filters: [{ propertyId: col.status, operator: "is", value: "open" }] } as ViewConfig);
    const done = await view("Done", { filters: [{ propertyId: col.status, operator: "is", value: "done" }] } as ViewConfig);
    for (const one of [open, done]) await watchView(one, true, alice);
    ok(
      await boris.post(`/api/databases/${tasks}/import`, {
        csv: ["Name,Status", "One,Open", "Two,Open", "Three,Done", "Four,Open", "Five,"].join("\n"),
        createColumns: false,
      }),
    );
    await wait();
    expect((await groups(alice)).map(({ title, kind, notices }) => [title, kind, notices.map(({ items, kind }) => [kind, items])]).sort()).toEqual([
      ["Tasks", "page", [["entered", 3]]],
      ["Three", "row", [["entered", undefined]]],
    ]);
    expect(raw().prepare("SELECT count(*) FROM notifications").pluck().get()).toBe(2);
  });

  it("a delivery that runs again adds nothing", async () => {
    await watchView(webView, true, alice);
    await add("Once", { [col.project]: [web] });
    await app.eventDelivery.idle();
    deliverAgain();
    await wait();
    deliverAgain();
    await wait();
    expect(await told(alice)).toEqual(["Once: entered"]);
  });

  it("by e-mail only to who wants it, and not after they stopped", async () => {
    await useMail();
    for (const who of [alice, carl]) await watchView(webView, true, who);
    ok(await alice.put("/api/account/email", { watched: true }));
    await add("Mailed", { [col.project]: [web] });
    await wait();
    expect(mails.map(({ to, subject }) => [to, subject])).toEqual([["alice@example.com", "Mailed – Boris brought this into a view you watch"]]);
    expect(mails[0]!.text).toContain("View: Project is Web");
    expect(mails[0]!.text).not.toContain("You watch this");
    await add("Not mailed", { [col.project]: [web] });
    await watchView(webView, false, alice);
    await wait();
    expect(mails.length).toBe(1);
    expect((await told(alice)).length).toBe(1);
  });
});

describe("what brings an item into a view", () => {
  it("who made it and when, though no cell says so", async () => {
    const [by, at] = [await column(tasks, "By", "created_by"), await column(tasks, "Made", "created_time")];
    const byCarl = { propertyId: by, operator: "contains", value: id.carl };
    const views = {
      "By Carl": filtered(byCarl),
      "This week": filtered({ propertyId: at, operator: "within", value: "this:week" }),
      "Open, by Carl": filtered({ propertyId: col.status, operator: "is", value: "open" }, byCarl),
    };
    for (const [name, config] of Object.entries(views)) await watchView(await view(name, config), true, alice);
    const row = await add("New", {}, carl);
    await add("By Boris");
    await wait();
    const names = async () => (await inbox(alice)).map(({ views }) => views!.map(({ name }) => name).sort()).sort();
    expect(await names()).toEqual([["By Carl", "This week"], ["This week"]]);
    await edit(row, { [col.status]: "open" }, carl);
    await wait();
    expect(await names()).toEqual([["By Carl", "This week"], ["Open, by Carl"], ["This week"]]);
  });

  it("not who edited it last: only a new item, or another column of the filter", async () => {
    const by = await column(tasks, "Edited by", "last_edited_by");
    const byCarl = { propertyId: by, operator: "contains", value: id.carl };
    await watchView(await view("Edited by Carl", filtered(byCarl)), true, alice);
    await watchView(await view("Open, edited by Carl", filtered(byCarl, { propertyId: col.status, operator: "is", value: "open" })), true, alice);
    const old = await add("Old");
    await wait();
    ok(await carl.patch(`/api/databases/${tasks}/rows/${old}`, { title: "Old one" }));
    await wait();
    expect(await inbox(alice)).toEqual([]);
    await edit(old, { [col.status]: "open" }, carl);
    await wait();
    expect((await inbox(alice)).map(({ views }) => views!.map(({ name }) => name))).toEqual([["Open, edited by Carl"]]);
  });

  it("not a change of the column itself: an option or a column that is deleted, or another type", async () => {
    await importCsv("A,Open", "B,Open", "C,Open");
    const text = await column(tasks, "Size", "text");
    for (const title of ["A", "B", "C"]) await edit(rowId(title), { [text]: "big", [col.project]: [web] });
    const without = (propertyId: string) => ({ propertyId, operator: "is_empty", value: null });
    for (const propertyId of [col.status, text, col.project]) await watchView(await view(`Without ${propertyId}`, filtered(without(propertyId))), true, alice);
    const url = (property: string, on = tasks) => `/api/databases/${on}/properties/${property}`;
    const { properties } = ok(await boris.get(`/api/databases/${tasks}`)).database;
    const { config } = properties.find((p: { id: string }) => p.id === col.status);
    ok(await boris.patch(url(col.status), { config: { ...config, options: config.options.filter((option: { id: string }) => option.id !== "open") } }));
    expect(raw().prepare("SELECT count(*) FROM pages WHERE parent_id = ? AND props ->> ? = 'open'").pluck().get(tasks, `$."${col.status}"`)).toBe(0);
    ok(await boris.patch(url(text), { type: "number" }));
    // The other side of the links goes with it.
    ok(await boris.delete(url(col.items, projects)));
    await wait();
    expect(await told(alice)).toEqual([]);
    // Emptied by hand it is news.
    await edit(await add("D", { [col.status]: "done" }), { [col.status]: null });
    await wait();
    expect((await told(alice)).length).toBe(1);
  });

  it("is judged by who watched at the change, and by the item as it was then", async () => {
    const open = await isOpen();
    const notDone = await view("Not done", filtered({ propertyId: col.status, operator: "is_not", value: "done" }));
    await watchView(open, true, alice);
    await watchView(notDone, true, carl);
    const row = await add("A", { [col.status]: "done" });
    await edit(row, { [col.status]: "open" });
    await settle();
    await watchView(open, true, carl);
    raw().prepare("UPDATE pages SET props = json_set(props, ?, 'done') WHERE id = ?").run(`$."${col.status}"`, row);
    raw().exec("DELETE FROM notifications; UPDATE event_deliveries SET effects = '{}'");
    deliverAgain();
    await settle();
    const lines = raw().prepare("SELECT user_id, content ->> '$.entered' FROM notifications").raw().all() as [string, string][];
    expect(Object.fromEntries(lines)).toEqual({ [id.alice]: JSON.stringify([open]), [id.carl]: JSON.stringify([notDone]) });
  });
});

describe("an import, counted again when it is told", () => {
  it("only what the view shows then, and nothing if that is none", async () => {
    await watchView(await isOpen(), true, alice);
    await importCsv("A,Open", "B,Open", "C,Open", "D,Done");
    await settle();
    await edit(rowId("A"), { [col.status]: "done" });
    await give();
    expect(await counted(alice)).toEqual(["Tasks: 2"]);
    // One is left: a notice of that item, though it wasn't the first.
    await importCsv("E,Open", "F,Open", "G,Open");
    await settle();
    await trash("E");
    await edit(rowId("F"), { [col.status]: "done" });
    await give();
    expect(await counted(alice)).toEqual(["G", "Tasks: 2"]);
    await importCsv("H,Open", "I,Open", "J,Done");
    await settle();
    await trash("H", "I");
    await importCsv("K,Open", "L,Done");
    await settle();
    await edit(rowId("K"), { [col.status]: "done" });
    await give();
    expect(await counted(alice)).toEqual(["G", "Tasks: 2"]);
  });

  it("not what was in the view before, though the import changed it", async () => {
    await watchView(await view("Not closed", filtered({ propertyId: col.status, operator: "is_not", value: "done" })), true, alice);
    const [stays, one, two] = [
      await add("Stays", { [col.status]: "open" }, alice),
      await add("One", { [col.status]: "done" }, alice),
      await add("Two", { [col.status]: "done" }, alice),
    ];
    const set = raw().prepare("UPDATE pages SET props = json_set(props, ?, ?), title = title || '!' WHERE id = ?");
    const refresh = (cells: [string, string | null][]) =>
      recordChanges(app.db, newOperation("import", id.boris), () => {
        for (const [row, status] of cells) set.run(`$."${col.status}"`, status, row);
      });
    refresh([[stays, null], [one, "open"], [two, "open"]]); // prettier-ignore
    await settle();
    await edit(one, { [col.status]: "done" });
    await edit(two, { [col.status]: "done" });
    await give();
    expect(await inbox(alice)).toEqual([]);
    refresh([[stays, "open"], [one, "open"], [two, "open"]]); // prettier-ignore
    await wait();
    expect(await counted(alice)).toEqual(["Tasks: 2"]);
  });

  it("with the rights of that moment: a project they can't read any more", async () => {
    const { hidden, secrets, secret, hush } = await aboutHush();
    await watchView(hidden, true, carl);
    recordChanges(app.db, newOperation("import", id.boris), () => {
      for (const title of ["A", "B"])
        raw()
          .prepare(
            "INSERT INTO pages (id, workspace_id, parent_id, kind, title, props, position, created_at, updated_at) VALUES (?, ?, ?, 'row', ?, ?, 1, ?, ?)",
          )
          .run(`imported-${title}`, space, tasks, title, JSON.stringify({ [secret]: [hush] }), Date.now(), Date.now());
    });
    await settle();
    expect(raw().prepare("SELECT content ->> '$.imported.items' FROM notifications WHERE user_id = ?").pluck().get(id.carl)).toBe(2);
    ok(await boris.delete(`/api/pages/${secrets}/shares/${id.carl}`));
    await give();
    expect(raw().prepare("SELECT count(*) FROM notifications").pluck().get()).toBe(0);
  });

  it("not to whoever stopped meanwhile, nor through a view on a page that was taken away, before or after", async () => {
    const open = await isOpen();
    const { linked, takeAway } = await onSharedPage();
    for (const one of [open, linked]) await watchView(one, true, alice);
    await importCsv("A,Open", "B,Open");
    await wait();
    expect((await inbox(alice)).map(({ items, views }) => [views![0]!.name, items]).sort()).toEqual([
      ["Open", 2],
      ["Private name", 2],
    ]);
    await importCsv("C,Open", "D,Open");
    await settle();
    await watchView(open, false, alice);
    await takeAway();
    await give();
    // The old notice of the view they can still open stays; the other isn't shown nor counted.
    expect([(await inbox(alice)).map(({ views }) => views![0]!.name), ok(await alice.get("/api/notices/count")).unread]).toEqual([["Open"], 1]);
    expect(raw().prepare("SELECT count(*) FROM notifications").pluck().get()).toBe(2);
  });
});

describe("which views can be watched", () => {
  it("not one that asks for “this page”, nor one that isn't there or can't be opened: these are answered alike", async () => {
    const page = ok(await boris.post("/api/pages", { workspaceId: space, title: "Board" })).page.id as string;
    const owner = { pageId: page, blockId: "block" };
    const here = await view("Here", { filters: [{ propertyId: col.project, operator: "contains", rowIds: ["@page"] }] } as ViewConfig, { owner });
    expect((await alice.put(`/api/views/${here}/watch`, { watching: true })).json().error).toBe("view_needs_page");
    const linked = await view("Linked", {}, { owner });
    expect(await watchView(linked, true, alice)).toMatchObject([{ id: linked, page: { id: page, title: "Board" } }]);
    // The page it lies on is taken away.
    const outsider = await inviteUser(app, boris, { name: "Dora", email: "dora@example.com", password: "password-dora", locale: "en" });
    await share(tasks, await outsider.id(), "viewer");
    const [hidden, unknown] = [
      await outsider.put(`/api/views/${linked}/watch`, { watching: true }),
      await outsider.put("/api/views/nothing/watch", { watching: true }),
    ];
    expect([hidden.statusCode, hidden.json()]).toEqual([404, unknown.json()]);
    expect(unknown.statusCode).toBe(404);
    expect(await watchView(webView, true, outsider)).toHaveLength(1);
    const stranger = await inviteUser(app, boris, { name: "Eve", email: "eve@example.com", password: "password-eve", locale: "en" });
    expect((await stranger.put(`/api/views/${webView}/watch`, { watching: true })).statusCode).toBe(404);
    // To stop asks no right, and says nothing.
    expect(ok(await stranger.put(`/api/views/${webView}/watch`, { watching: false }))).toEqual(
      ok(await stranger.put("/api/views/nothing/watch", { watching: false })),
    );
  });

  it("not the section of a layout, nor a view whose block is gone: answered like one that isn't there, and told of to nobody", async () => {
    const missing = await alice.put("/api/views/nothing/watch", { watching: true });
    await watchView(webView, true, alice);
    const states = [
      `owner_page_id = '${tasks}', owner_block_id = 'section', orphaned_at = NULL`,
      "owner_page_id = NULL, owner_block_id = NULL, orphaned_at = 1",
    ];
    for (const state of states) {
      raw().exec(`UPDATE database_views SET ${state} WHERE id = '${webView}'`);
      const answer = await alice.put(`/api/views/${webView}/watch`, { watching: true });
      expect([answer.statusCode, answer.body]).toEqual([404, missing.body]);
      expect(ok(await alice.get("/api/account/watched-views")).views).toEqual([]);
      await add("Told to nobody", { [col.project]: [web] });
    }
    await wait();
    expect(await inbox(alice)).toEqual([]);
  });

  it("the database says which ones its reader watches, also when it is asked again", async () => {
    const first = await alice.get(`/api/databases/${tasks}`);
    expect(ok(first).database).not.toHaveProperty("watchedViews");
    await watchView(webView, true, alice);
    const again = await alice.request("GET", `/api/databases/${tasks}`, undefined, { "if-none-match": String(first.headers.etag) });
    expect(ok(again).database.watchedViews).toEqual([webView]);
    expect(ok(await boris.get(`/api/databases/${tasks}`)).database).not.toHaveProperty("watchedViews");
    ok(await boris.delete(`/api/databases/${tasks}/views/${webView}`));
    expect(ok(await alice.get("/api/account/watched-views"))).toEqual({ views: [] });
  });

  it("a view that begins to ask for “this page” tells nothing, and one that is changed is followed as it is then", async () => {
    await watchView(webView, true, alice);
    ok(
      await boris.patch(`/api/databases/${tasks}/views/${webView}`, {
        config: { filters: [{ propertyId: col.project, operator: "contains", rowIds: [other] }] },
      }),
    );
    await add("Web item", { [col.project]: [web] });
    await add("App item", { [col.project]: [other] });
    await wait();
    expect(await told(alice)).toEqual(["App item: entered"]);
  });
});

describe("who may know", () => {
  it("whoever lost access is told nothing, also of what came into the view just before, and sees no old notice", async () => {
    for (const who of [alice, carl]) await watchView(webView, true, who);
    await add("Before", { [col.project]: [web] });
    await wait();
    expect(await told(alice)).toEqual(["Before: entered"]);
    await add("Just before", { [col.project]: [web] });
    await app.eventDelivery.idle();
    await leave(id.alice);
    await add("After", { [col.project]: [web] });
    await wait();
    expect([await groups(alice), ok(await alice.get("/api/notices/count")).unread, ok(await alice.get("/api/account/watched-views")).views]).toEqual([
      [],
      0,
      [],
    ]);
    expect((await told(carl)).length).toBe(3);
    expect(raw().prepare("SELECT count(*) FROM notifications WHERE user_id = ?").pluck().get(id.alice)).toBe(1);
  });

  it("what waits is not told once they can't read the project it is about, or their account is disabled", async () => {
    const { hidden, secrets, secret, hush } = await aboutHush();
    for (const who of [alice, carl]) await watchView(await isOpen(), true, who);
    await watchView(hidden, true, carl);
    await add("About a secret", { [secret]: [hush] });
    await add("Open one", { [col.status]: "open" });
    await settle();
    expect(raw().prepare("SELECT count(*) FROM notifications").pluck().get()).toBe(3);
    ok(await boris.delete(`/api/pages/${secrets}/shares/${id.carl}`));
    const disable = raw().prepare("UPDATE users SET disabled = ? WHERE id = ?");
    disable.run(1, id.alice);
    await give();
    disable.run(0, id.alice);
    expect([await told(alice), await told(carl)]).toEqual([[], ["Open one: entered"]]);
  });

  it("with only a part of the database there are no views: neither the items one can read nor the others are told through one", async () => {
    usePartialDatabases();
    ok(await boris.put(`/api/databases/${tasks}/properties/${col.project}/meaning`, { single: true }));
    app.db.transaction((tx) => setAccessColumn(tx, id.boris, tasks, col.project));
    const everything = await view("Everything", {});
    for (const one of [webView, everything]) await watchView(one, true, alice);
    await add("While a member", { [col.project]: [web] });
    await wait();
    expect(await told(alice)).toEqual(["While a member: entered"]);
    await leave(id.alice);
    await share(web, id.alice, "viewer");
    const [readable, hidden] = [await add("Readable", { [col.project]: [web] }), await add("Hidden", { [col.project]: [other] })];
    expect([(await alice.get(`/api/pages/${readable}`)).statusCode, (await alice.get(`/api/pages/${hidden}`)).statusCode]).toEqual([200, 404]);
    await wait();
    // The old notice names a view they can't open any more.
    const answers = [await alice.get("/api/notices"), await alice.get("/api/account/watched-views")];
    expect(answers.map((answer) => ok(answer))).toEqual([{ groups: [], more: false }, { views: [] }]);
    expect((await alice.put(`/api/views/${webView}/watch`, { watching: true })).statusCode).toBe(404);
  });

  it("a view on a page that was taken away is not named and tells nothing", async () => {
    const { linked, takeAway } = await onSharedPage();
    await watchView(linked, true, alice);
    await add("One");
    await wait();
    expect(await told(alice)).toEqual(["One: entered"]);
    await takeAway();
    await add("Two");
    await wait();
    expect(await groups(alice)).toEqual([]);
    expect(JSON.stringify([ok(await alice.get("/api/account/watched-views")), ok(await alice.get(`/api/databases/${tasks}`))])).not.toContain("Private name");
  });
});

describe("adding people to those who watch", () => {
  const people = async (page: string, by: Client) =>
    ok<{ people: AddableWatcher[] }>(await by.get(`/api/pages/${page}/watch/people`)).people.map(({ name }) => name);
  const addTo = (page: string, userIds: string[], by: Client) => by.post(`/api/pages/${page}/watch/people`, { userIds });

  it("they are told once who did it, and can stop; whoever watches already isn't told", async () => {
    const row = await add("Item");
    expect(await people(row, alice)).toEqual(["Carl"]);
    const answer = ok<WatchInfo>(await addTo(row, [id.carl], alice));
    expect(answer.people.map(({ name }) => name)).toEqual(["Boris", "Carl"]);
    ok(await addTo(row, [id.carl, id.boris], alice));
    await wait();
    expect(await groups(carl)).toMatchObject([{ pageId: row, title: "Item", notices: [{ kind: "added", added: true, actorName: "Alice" }] }]);
    expect(await inbox(boris)).toEqual([]);
    expect(ok(await carl.get(`/api/pages/${row}/watch`))).toMatchObject({ watching: true, reason: "added" });
    ok(await addTo(row, [id.carl], boris));
    await wait();
    expect((await inbox(carl)).length).toBe(1);
    // From then on like any other watcher.
    ok(await boris.post(`/api/pages/${row}/comments`, { body: "Hello" }));
    await wait();
    expect((await told(carl)).sort()).toEqual(["Item: added", "Item: comment"]);
  });

  it("who had stopped stays so by itself, and watches again when somebody adds them, who is named", async () => {
    const row = await add("Item");
    ok(await addTo(row, [id.carl], alice));
    ok(await carl.put(`/api/pages/${row}/watch`, { watching: false }));
    await edit(row, { [col.who]: [id.carl] });
    await wait();
    expect([await inbox(carl), ok(await carl.get(`/api/pages/${row}/watch`)).watching]).toEqual([[], false]);
    // That they stopped shows in no way.
    expect(await people(row, boris)).toEqual(["Alice", "Carl"]);
    ok(await addTo(row, [id.carl], boris));
    await wait();
    expect(await inbox(carl)).toMatchObject([{ kind: "added", actorName: "Boris" }]);
  });

  it("only those one knows and who can read the page; the others are answered alike", async () => {
    const page = ok(await boris.post("/api/pages", { workspaceId: await privately(), title: "Private" })).page.id as string;
    const [fay, gil] = await Promise.all(
      ["Fay", "Gil"].map((name) => inviteUser(app, boris, { name, email: `${name.toLowerCase()}@example.com`, password: `password-${name}`, locale: "en" })),
    );
    await share(page, id.alice, "commenter");
    await share(page, await fay!.id(), "viewer");
    expect(await people(page, alice)).toEqual(["Boris", "Fay"]);
    const answers = [id.carl, await gil!.id(), "nobody"].map((userId) => addTo(page, [userId], alice));
    for (const answer of await Promise.all(answers)) expect([answer.statusCode, answer.json().error]).toEqual([400, "not_addable"]);
    // Nobody of a list with somebody like that.
    expect((await addTo(page, [await fay!.id(), id.carl], alice)).statusCode).toBe(400);
    expect(raw().prepare("SELECT count(*) FROM page_watches WHERE page_id = ?").pluck().get(page)).toBe(0);
    // To read it isn't enough to add somebody.
    expect(ok(await fay!.get(`/api/pages/${page}/watch`)).watching).toBe(false);
    for (const by of [fay!, gil!])
      expect([(await by.get(`/api/pages/${page}/watch/people`)).statusCode, (await addTo(page, [id.alice], by)).statusCode]).toEqual([404, 404]);
  });

  it("who can't read it any more when it is told gets nothing, and isn't shown", async () => {
    const page = ok(await boris.post("/api/pages", { workspaceId: await privately(), title: "Private" })).page.id as string;
    await share(page, id.alice, "viewer");
    ok(await addTo(page, [id.alice], boris));
    ok(await boris.delete(`/api/pages/${page}/shares/${id.alice}`));
    await wait();
    expect([await inbox(alice), ok(await boris.get(`/api/pages/${page}/watch`)).people]).toEqual([[], []]);
  });

  it("neither offers nor accepts whom the one who adds doesn't know, though they can read it, nor a disabled account", async () => {
    const row = await add("Item");
    const guest = await inviteUser(app, boris, { name: "Gina", email: "gina@example.com", password: "password-gina", locale: "en" });
    raw()
      .prepare("UPDATE users SET role = 'guest' WHERE id = ?")
      .run(await guest.id());
    await share(row, await guest.id(), "commenter");
    expect(await people(row, guest)).not.toContain("Alice");
    const [unknown, nobody] = [await addTo(row, [id.alice], guest), await addTo(row, ["nobody"], guest)];
    expect([unknown.statusCode, unknown.body]).toEqual([400, nobody.body]);
    raw().prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(id.carl);
    expect(await people(row, alice)).not.toContain("Carl");
    expect((await addTo(row, [id.carl], alice)).json().error).toBe("not_addable");
  });

  it("no e-mail to whoever stopped, also when the notice was there already", async () => {
    await useMail();
    ok(await alice.put("/api/account/email", { watched: true }));
    const open = await isOpen();
    await watchView(open, true, alice);
    const row = await add("Added");
    ok(await addTo(row, [id.alice], carl));
    await add("Entered", { [col.status]: "open" });
    await wait();
    expect(mails.length).toBe(2);
    await watchView(open, false, alice);
    ok(await alice.put(`/api/pages/${row}/watch`, { watching: false }));
    raw().exec("UPDATE event_deliveries SET effects = '{}'");
    deliverAgain("WHERE event_id IN (SELECT id FROM events WHERE kind = 'notice.given')");
    await settle();
    expect(mails.length).toBe(2);
  });
});
