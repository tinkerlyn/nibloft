import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Notice, NoticeGroup, NoticeList, WatchInfo } from "@nibloft/shared";
import Database from "better-sqlite3";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { setAccessColumn } from "../src/access-columns.js";
import { newOperation } from "../src/change-context.js";
import { cleanNotices, NOTICE_WAIT } from "../src/notices.js";
import { recordChanges } from "../src/row-changes.js";
import { setWatching, watchByItself } from "../src/watching.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });
let app: FastifyInstance;
let boris: Client;
let alice: Client;
let carl: Client;
const id = { boris: "", alice: "", carl: "" };
let space: string;
let tasks: string;
let col: { status: string; who: string; due: string; reviewer: string };

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const raw = () => app.db.$client;
const OPTIONS = [
  { id: "todo", name: "To do", color: "gray", group: "todo" },
  { id: "doing", name: "Doing", color: "blue", group: "in_progress" },
  { id: "done", name: "Done", color: "green", group: "done" },
];

async function taskList(name = "Tasks") {
  const { database } = ok(await boris.post("/api/databases", { workspaceId: space, title: name }));
  const column = async (title: string, type: string, config = {}) =>
    ok(await boris.post(`/api/databases/${database.id}/properties`, { name: title, type, config })).property.id as string;
  const columns = {
    status: await column("Status", "status", { options: OPTIONS }),
    who: await column("Assignee", "person"),
    due: await column("Due", "date"),
    reviewer: await column("Reviewer", "person"),
  };
  ok(await boris.put(`/api/databases/${database.id}/task-columns`, { status: columns.status, assignee: columns.who, due: columns.due }));
  return { id: database.id as string, columns };
}

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "password-alice", locale: "en" });
  carl = await inviteUser(app, boris, { name: "Carl", email: "carl@example.com", password: "password-carl", locale: "en" });
  Object.assign(id, { boris: await boris.id(), alice: await alice.id(), carl: await carl.id() });
  space = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  for (const userId of [id.alice, id.carl]) ok(await boris.put(`/api/workspaces/${space}/members`, { userId, role: "editor" }));
  const list = await taskList();
  [tasks, col] = [list.id, list.columns];
});
afterEach(async () => {
  vi.useRealTimers();
  usePartialDatabases(false);
  await app.close();
});

const add = async (title: string, values: Record<string, unknown> = {}, by = boris, database = tasks) =>
  ok(await by.post(`/api/databases/${database}/rows`, { title, values })).row.id as string;
const edit = async (row: string, values: Record<string, unknown>, by = boris) => ok(await by.patch(`/api/databases/${tasks}/rows/${row}`, { values }));
const comment = async (page: string, body: string, by = boris) => ok(await by.post(`/api/pages/${page}/comments`, { body })).thread;
const watch = async (page: string, watching: boolean, by: Client) => ok<WatchInfo>(await by.put(`/api/pages/${page}/watch`, { watching }));
const watchOf = async (page: string, by: Client) => ok<WatchInfo>(await by.get(`/api/pages/${page}/watch`));
/** The deliveries are made and the wait of five minutes is over. */
const wait = async (on = app) => {
  await on.eventDelivery.idle();
  await on.notices.tick(Date.now() + NOTICE_WAIT + 1000);
};
const groups = async (by: Client, list: NoticeList = "open") => ok<{ groups: NoticeGroup[] }>(await by.get(`/api/notices?list=${list}`)).groups;
const inbox = async (by: Client, list: NoticeList = "open"): Promise<Notice[]> => (await groups(by, list)).flatMap(({ notices }) => notices);
const kinds = async (by: Client) => (await inbox(by)).map(({ kind }) => kind);
const unread = async (by: Client) => ok(await by.get("/api/notices/count")).unread as number;
const share = async (page: string, userId: string, role = "editor") => ok(await boris.put(`/api/pages/${page}/shares`, { userId, role }));
const leave = async (userId: string) => ok(await boris.delete(`/api/workspaces/${space}/members/${userId}`));

describe("being assigned", () => {
  it("tells once who was assigned, on a new item and on an old one, and not who did it", async () => {
    const row = await add("Fix login", { [col.who]: [id.alice, id.boris] });
    await wait();
    expect(await groups(alice)).toMatchObject([
      { pageId: row, title: "Fix login", kind: "row", notices: [{ kind: "assigned", actorName: "Boris", unread: true, automatic: false }] },
    ]);
    expect([await unread(alice), await unread(boris)]).toEqual([1, 0]);
    await edit(row, { [col.who]: [id.alice, id.carl] });
    await wait();
    expect([await kinds(alice), await kinds(carl)]).toEqual([["assignee", "assigned"], ["assigned"]]);
    // The worker finds nothing more to give.
    await wait();
    expect((await inbox(carl)).length).toBe(1);
  });

  it("another person column tells nobody, nor does any in a database that isn't a task list", async () => {
    const row = await add("A", { [col.reviewer]: [id.alice] });
    await edit(row, { [col.reviewer]: [id.carl] });
    ok(await boris.put(`/api/databases/${tasks}/task-columns`, { status: null, assignee: null, due: null }));
    await add("B", { [col.who]: [id.alice] });
    await wait();
    expect([await inbox(alice), await inbox(carl)]).toEqual([[], []]);
    expect(raw().prepare("SELECT count(*) FROM events").pluck().get()).toBe(0);
  });

  it("isn't told when it is undone in time, nor who assigns themselves", async () => {
    const row = await add("A");
    await edit(row, { [col.who]: [id.alice] });
    await edit(row, { [col.who]: [] });
    await edit(row, { [col.who]: [id.carl] }, carl);
    await wait();
    // The watching that began with it says how it ended: they aren't responsible any more, and somebody else is.
    expect((await inbox(alice)).filter(({ kind }) => kind === "assigned")).toEqual([]);
    expect(await inbox(carl)).toEqual([]);
  });

  it("by an import: once, though its cells come one after the other", async () => {
    const context = newOperation("import", id.boris);
    const row = await add("Imported");
    await wait();
    recordChanges(app.db, context, () => raw().prepare("UPDATE pages SET props = json_set(props, ?, ?) WHERE id = ?").run(`$.${col.status}`, "todo", row));
    recordChanges(app.db, context, () =>
      raw()
        .prepare("UPDATE pages SET props = json_set(props, ?, json(?)) WHERE id = ?")
        .run(`$.${col.who}`, JSON.stringify([id.alice]), row),
    );
    await wait();
    expect(await kinds(alice)).toEqual(["assigned"]);
    const csv = `Name,Status,Assignee\nFrom a file,To do,Alice\nAnother,To do,`;
    ok(await boris.post(`/api/databases/${tasks}/import`, { csv, createColumns: false }));
    await wait();
    expect((await groups(alice)).map(({ title }) => title)).toEqual(["From a file", "Imported"]);
    // Whoever brings a file in doesn't watch all of its lines.
    expect(raw().prepare("SELECT count(*) FROM page_watches WHERE user_id = ? AND reason = 'created'").pluck().get(id.boris)).toBe(1);
  });
});

describe("an import", () => {
  const bring = async (lines: string[], by = boris) =>
    ok(await by.post(`/api/databases/${tasks}/import`, { csv: ["Name,Status,Assignee", ...lines].join("\n"), createColumns: false }));

  it("tells each person once how many items it gave them, and they watch each", async () => {
    await bring(["One,To do,Alice", "Two,To do,Alice", "Three,To do,Alice", "Four,To do,Carl", "Five,To do,Boris"]);
    await wait();
    const [group, ...others] = await groups(alice);
    expect(others).toEqual([]);
    expect(group).toMatchObject({ pageId: tasks, title: "Tasks", notices: [{ kind: "assigned", actorName: "Boris", items: 3, unread: true }] });
    expect(await unread(alice)).toBe(1);
    // A single one is a notice of that item.
    expect(await groups(carl)).toMatchObject([{ title: "Four", kind: "row", notices: [{ kind: "assigned" }] }]);
    expect((await inbox(carl))[0]).not.toHaveProperty("items");
    expect(await inbox(boris)).toEqual([]);
    expect(raw().prepare("SELECT count(*) FROM page_watches WHERE user_id = ? AND watching = 1 AND reason = 'assigned'").pluck().get(id.alice)).toBe(3);
    // The next import is another one.
    await bring(["Six,To do,Alice", "Seven,To do,Alice"]);
    await wait();
    expect((await inbox(alice)).map(({ items }) => items)).toEqual([2, 3]);
  });

  it("counts what is still theirs when it is told, and says nothing if that is nothing", async () => {
    await bring(["One,To do,Alice", "Two,To do,Alice", "Three,To do,Alice", "Four,To do,Carl", "Five,To do,Carl"]);
    const row = (title: string) => raw().prepare("SELECT id FROM pages WHERE title = ? AND kind = 'row'").pluck().get(title) as string;
    await edit(row("One"), { [col.who]: [] });
    raw().prepare("UPDATE pages SET deleted_at = 1 WHERE id IN (?, ?, ?)").run(row("Two"), row("Four"), row("Five"));
    await wait();
    expect((await groups(alice)).filter(({ notices }) => notices.some(({ kind }) => kind === "assigned"))).toMatchObject([{ title: "Three" }]);
    expect(await inbox(carl)).toEqual([]);
  });

  it("counts all of them, also when it is told while the first is still on its way", async () => {
    await bring(["One,To do,Alice", "Two,To do,Alice", "Three,To do,Alice"]);
    raw()
      .prepare("UPDATE event_deliveries SET next_at = ? WHERE id = (SELECT min(id) FROM event_deliveries)")
      .run(Date.now() + 5000);
    await wait();
    expect((await inbox(alice)).map(({ items }) => items)).toEqual([3]);
    raw().prepare("UPDATE event_deliveries SET next_at = 0").run();
    await wait();
    expect((await inbox(alice)).map(({ items }) => items)).toEqual([3]);
  });

  it("isn't told again by deliveries that come after it was told", async () => {
    await bring(["One,To do,Alice", "Two,To do,Alice", "Three,To do,Alice"]);
    await wait();
    raw()
      .prepare(
        "UPDATE event_deliveries SET state = 'waiting', next_at = 0, finished_at = NULL, effects = '{}' WHERE id > (SELECT min(id) FROM event_deliveries)",
      )
      .run();
    await wait();
    expect((await inbox(alice)).map(({ items }) => items)).toEqual([3]);
  });

  it("whoever lost access to the database, or reads only a part of it now, isn't told the number", async () => {
    await bring(["One,To do,Alice", "Two,To do,Alice"]);
    await wait();
    await leave(id.alice);
    expect([await groups(alice), await unread(alice)]).toEqual([[], 0]);
    await share(raw().prepare("SELECT id FROM pages WHERE title = 'One' AND kind = 'row'").pluck().get() as string, id.alice);
    expect([await groups(alice), await unread(alice)]).toEqual([[], 0]);
  });
});

describe("watching", () => {
  it("begins by itself with what somebody makes, is assigned to, comments on or is named in", async () => {
    const row = await add("A", { [col.who]: [id.alice] });
    expect(await watchOf(row, boris)).toMatchObject({ watching: true, reason: "created", people: [{ name: "Alice" }, { name: "Boris" }] });
    expect(await watchOf(row, alice)).toMatchObject({ watching: true, reason: "assigned" });
    expect(await watchOf(row, carl)).toMatchObject({ watching: false, reason: null });
    await comment(row, "Hm", carl);
    expect(await watchOf(row, carl)).toMatchObject({ watching: true, reason: "commented" });
    const named = await add("B");
    await comment(named, `<@${id.carl}> look`);
    expect(await watchOf(named, carl)).toMatchObject({ watching: true, reason: "mentioned" });
    // A plain page only by hand.
    const page = await boris.createPage(space, "Plain");
    await comment(page, `<@${id.carl}> look`);
    expect((await watchOf(page, carl)).watching).toBe(false);
    expect((await watch(page, true, carl)).people.map(({ name }) => name)).toEqual(["Carl"]);
    expect(ok(await carl.get(`/api/pages/${page}`)).page.watching).toBe(true);
    ok(await carl.get(`/api/pages/${tasks}/watch`), 400);
  });

  it("stays off once it was stopped, whatever happens then, and still says who is assigned", async () => {
    const row = await add("A");
    await comment(row, "I begin", alice);
    await watch(row, false, alice);
    await comment(row, "Again", alice);
    await comment(row, `<@${id.alice}> look`);
    await edit(row, { [col.who]: [id.alice] });
    await edit(row, { [col.status]: "doing" });
    await wait();
    expect(await watchOf(row, alice)).toMatchObject({ watching: false, people: [{ name: "Boris" }] });
    expect((await kinds(alice)).sort()).toEqual(["assigned", "mention"]);
    expect((await inbox(alice)).find(({ kind }) => kind === "assigned")).not.toHaveProperty("status");
  });

  it("doesn't begin by a reason that somebody turned off", async () => {
    raw()
      .prepare("UPDATE users SET watch_prefs = ? WHERE id = ?")
      .run(JSON.stringify({ assigned: false }), id.alice);
    const row = await add("A", { [col.who]: [id.alice] });
    expect((await watchOf(row, alice)).watching).toBe(false);
    await comment(row, "Hm", alice);
    expect((await watchOf(row, alice)).watching).toBe(true);
    await wait();
    expect(await kinds(alice)).toEqual(["assigned"]);
  });
});

describe("what watchers are told", () => {
  it("changes of status, assignee and due date, with what they were and are; nothing else", async () => {
    const row = await add("A", { [col.status]: "todo", [col.due]: { start: "2027-01-05" } });
    await watch(row, true, alice);
    await edit(row, { [col.reviewer]: [id.carl] });
    await wait();
    expect(await inbox(alice)).toEqual([]);
    await edit(row, { [col.status]: "doing", [col.due]: { start: "2027-01-08" }, [col.who]: [id.carl] });
    await wait();
    expect(await inbox(alice)).toMatchObject([
      {
        kind: "status",
        actorName: "Boris",
        status: { before: { name: "To do", color: "gray" }, after: { name: "Doing", color: "blue" } },
        due: { before: { start: "2027-01-05" }, after: { start: "2027-01-08" } },
        assignees: { added: { names: ["Carl"], others: 0 }, removed: { names: [], others: 0 } },
      },
    ]);
  });

  it("ten quick changes by one person are one notice, from the first value to the last; what was put back is none", async () => {
    const [row, back] = [await add("A", { [col.status]: "todo" }), await add("B", { [col.status]: "todo" })];
    for (const one of [row, back]) await watch(one, true, alice);
    for (let i = 0; i < 10; i++) await edit(row, { [col.status]: i % 2 ? "done" : "doing" });
    await edit(back, { [col.status]: "done" });
    await edit(back, { [col.status]: "todo" });
    await app.eventDelivery.idle();
    // Not before the wait is over, and nobody hears of it until then.
    await app.notices.tick();
    expect([await inbox(alice), await unread(alice)]).toEqual([[], 0]);
    await edit(row, { [col.status]: "doing" }, carl);
    await wait();
    const told = await groups(alice);
    expect(told.map(({ title }) => title)).toEqual(["A"]);
    const byActor = Object.fromEntries(told[0]!.notices.map((notice) => [notice.actorName, notice.status]));
    expect(byActor).toMatchObject({
      Boris: { before: { name: "To do" }, after: { name: "Done" } },
      Carl: { before: { name: "Done" }, after: { name: "Doing" } },
    });
  });

  it("of comments, one with the strongest reason: a mention or a reply says it already", async () => {
    const row = await add("A");
    for (const one of [alice, carl]) await watch(row, true, one);
    const thread = await comment(row, `<@${id.alice}> what do you think?`);
    await comment(row, "And another", boris);
    await wait();
    expect((await kinds(alice)).sort()).toEqual(["comment", "mention"]);
    expect(await inbox(carl)).toMatchObject([{ kind: "comment", actorName: "Boris", comment: { excerpt: "And another", count: 2 } }]);
    expect((await inbox(alice)).find(({ kind }) => kind === "comment")).toMatchObject({ comment: { count: 1 } });
    ok(await alice.post(`/api/comments/threads/${thread.id}/replies`, { body: "Fine" }));
    await wait();
    expect((await kinds(boris)).filter((kind) => kind !== "comment")).toEqual(["reply"]);
    expect((await inbox(boris)).length).toBe(1);
    // A comment that is gone by then is told to nobody.
    const { comments } = await comment(row, "Oops", alice);
    ok(await alice.delete(`/api/comments/${comments[0].id}`));
    await wait();
    expect((await inbox(boris)).length).toBe(1);
  });

  it("of automations, only who is assigned and the status, without naming anybody", async () => {
    ok(
      await boris.post(`/api/databases/${tasks}/automations`, {
        enabled: true,
        trigger: { type: "property_changed", propertyId: col.reviewer },
        steps: [{ type: "update_row", values: { [col.due]: "2027-02-01", [col.status]: "done", [col.who]: id.carl } }],
      }),
    );
    const row = await add("A", { [col.status]: "todo" });
    for (const one of [alice, boris]) await watch(row, true, one);
    await edit(row, { [col.reviewer]: [id.boris] });
    await app.automations.idle();
    await wait();
    const [notice] = await inbox(alice);
    expect(notice).toMatchObject({ kind: "status", automatic: true, actorName: null, status: { after: { name: "Done" } } });
    expect(notice).not.toHaveProperty("due");
    expect(await inbox(carl)).toMatchObject([{ kind: "assigned", automatic: true }]);
    // Whoever set it off knows.
    expect(await inbox(boris)).toEqual([]);
  });

  it("nothing of rows that came with a copy of the page around them", async () => {
    const page = await boris.createPage(space, "Plan");
    const inside = ok(await boris.post("/api/databases", { workspaceId: space, parentId: page, title: "Inside" })).database.id as string;
    const status = ok(await boris.post(`/api/databases/${inside}/properties`, { name: "S", type: "status", config: { options: OPTIONS } })).property.id;
    const who = ok(await boris.post(`/api/databases/${inside}/properties`, { name: "W", type: "person" })).property.id;
    ok(await boris.put(`/api/databases/${inside}/task-columns`, { status, assignee: who, due: null }));
    const row = await add("Original", { [who]: [id.alice] }, boris, inside);
    ok(await boris.post(`/api/pages/${page}/duplicate`));
    await wait();
    expect((await groups(alice)).map(({ pageId }) => pageId)).toEqual([row]);
    // A copy of the item alone is a new task.
    ok(await boris.post(`/api/databases/${inside}/rows/${row}/duplicate`));
    await wait();
    expect((await groups(alice)).length).toBe(2);
  });
});

describe("who may know", () => {
  it("somebody who lost access gets nothing, also of changes just before, isn't shown as watching, and sees none of the old", async () => {
    const [old, row] = [await add("Old secret", { [col.who]: [id.alice] }), await add("Secret")];
    await comment(old, `<@${id.alice}> hello`);
    await wait();
    expect(await unread(alice)).toBe(2);
    await watch(row, true, alice);
    // One change is delivered but still waits, the other isn't delivered yet.
    await edit(row, { [col.status]: "doing" });
    await app.eventDelivery.idle();
    await edit(row, { [col.status]: "done", [col.who]: [id.alice] });
    await leave(id.alice);
    await wait();
    expect([await groups(alice), await unread(alice)]).toEqual([[], 0]);
    for (const list of ["later", "done"] as const) expect(await groups(alice, list)).toEqual([]);
    expect((await watchOf(row, boris)).people.map(({ name }) => name)).toEqual(["Boris"]);
    ok(await alice.get(`/api/pages/${row}/watch`), 404);
    ok(await alice.put(`/api/pages/${row}/watch`, { watching: true }), 404);
    // Nothing of that time was kept for later; what had been given before is there again.
    await share(tasks, id.alice, "viewer");
    await wait();
    expect((await groups(alice)).map(({ title }) => title)).toEqual(["Old secret"]);
    expect((await watchOf(row, boris)).people.map(({ name }) => name)).toEqual(["Alice", "Boris"]);
  });

  it("access that ends between the giving and the reading: the inbox asks again", async () => {
    const row = await add("Secret", { [col.who]: [id.alice] });
    await wait();
    raw().prepare("UPDATE pages SET deleted_at = 1 WHERE id = ?").run(row);
    expect([await inbox(alice), await unread(alice)]).toEqual([[], 0]);
    raw().prepare("UPDATE pages SET deleted_at = NULL WHERE id = ?").run(row);
    expect(await kinds(alice)).toEqual(["assigned"]);
    await leave(id.alice);
    expect(JSON.stringify([await groups(alice), await unread(alice)])).toBe("[[],0]");
  });

  it("somebody with a project: its items only, nothing from before an item came to it, no hidden people or options", async () => {
    usePartialDatabases();
    const projects = ok(await boris.post("/api/databases", { workspaceId: space, title: "Projects" })).database.id as string;
    const link = ok(await boris.post(`/api/databases/${tasks}/properties`, { name: "Project", type: "relation", config: { databaseId: projects } })).property
      .id;
    ok(await boris.put(`/api/databases/${tasks}/properties/${link}/meaning`, { single: true }));
    const [secret, shared] = [await add("Secret", {}, boris, projects), await add("Shared", {}, boris, projects)];
    app.db.transaction((tx) => setAccessColumn(tx, id.boris, tasks, link));
    const gina = await inviteUser(app, boris, { name: "Gina", email: "gina@example.com", password: "password-gina", locale: "en" });
    const ginaId = await gina.id();
    raw().prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(ginaId);
    await share(shared, ginaId);
    const [mine, hidden, moved] = [
      await add("Mine", { [link]: [shared], [col.status]: "todo" }),
      await add("Hidden", { [link]: [secret], [col.who]: [ginaId] }),
      await add("Moved", { [link]: [secret], [col.status]: "todo" }),
    ];
    for (const row of [mine, hidden, moved]) setWatching(app.db, ginaId, row, true);
    setWatching(app.db, id.carl, mine, true);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
    await edit(moved, { [col.status]: "doing" });
    await comment(moved, "Before it moved");
    await pause();
    await edit(moved, { [link]: [shared] });
    await edit(mine, { [col.status]: "done", [col.who]: [id.carl] });
    await edit(hidden, { [col.status]: "done" });
    await wait();
    const told = await groups(gina);
    expect(told.map(({ title }) => title)).toEqual(["Mine"]);
    expect(JSON.stringify(told)).not.toMatch(/Secret|Hidden|Before|Moved/);
    expect(told[0]!.notices[0]).toMatchObject({ kind: "status", status: { after: { name: "Done" } } });
    // Somebody it was assigned to who is unknown to them is counted, not named; the list of watchers leaves them out.
    const known = (await watchOf(mine, gina)).people.map(({ name }) => name);
    const { added } = told[0]!.notices[0]!.assignees!;
    expect(added.names.length + added.others).toBe(1);
    expect(added.names).toEqual(known.filter((name) => name === "Carl"));
    // Taken out of the project again before the notice is given.
    await edit(mine, { [col.status]: "doing" });
    await app.eventDelivery.idle();
    await edit(mine, { [link]: [secret] });
    await wait();
    expect([await groups(gina), await unread(gina)]).toEqual([[], 0]);
    expect((await watchOf(mine, boris)).people.map(({ name }) => name)).not.toContain("Gina");
  });

  it("an account that was disabled, and tokens, get nothing", async () => {
    const row = await add("A");
    await watch(row, true, alice);
    const { token } = ok(await alice.post("/api/tokens", { name: "Script", workspaceIds: [space], readOnly: false, expiresInDays: null }));
    const headers = { authorization: `Bearer ${token}` };
    for (const [method, url] of [
      ["GET", "/api/notices"],
      ["GET", "/api/notices/count"],
      ["POST", "/api/notices/read"],
      ["POST", "/api/notices/done"],
      ["POST", "/api/notices/later"],
      ["GET", `/api/pages/${row}/watch`],
      ["PUT", `/api/pages/${row}/watch`],
    ] as const)
      expect((await new Client(app).request(method, url, method === "GET" ? undefined : {}, headers)).statusCode, url).toBe(403);
    raw().prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(id.alice);
    await edit(row, { [col.status]: "done" });
    await wait();
    expect(raw().prepare("SELECT count(*) FROM notifications").pluck().get()).toBe(0);
    expect((await watchOf(row, boris)).people.map(({ name }) => name)).toEqual(["Boris"]);
    // What the panel says watchers are told: of an item outside a task list, comments only.
    expect((await watchOf(row, boris)).changes).toBe(true);
    ok(await boris.put(`/api/databases/${tasks}/task-columns`, { status: null, assignee: null, due: null }));
    expect((await watchOf(row, boris)).changes).toBe(false);
  });
});

describe("the inbox", () => {
  const mark = async (action: "read" | "done" | "later", body: object, by = alice) => ok(await by.post(`/api/notices/${action}`, body));

  it("read, done and later, for all kinds alike, and only one's own", async () => {
    const row = await add("A", { [col.who]: [id.alice] });
    await comment(row, `<@${id.alice}> look`);
    raw()
      .prepare(
        "INSERT INTO reminders (id, page_id, mention_id, user_id, date, remind_at, text, created_at) VALUES ('r1', ?, 'm', ?, '2026-01-01', 1000, '', 0)",
      )
      .run(row, id.alice);
    await wait();
    const all = await inbox(alice);
    expect(all.map(({ kind }) => kind).sort()).toEqual(["assigned", "mention", "reminder"]);
    expect(await unread(alice)).toBe(3);
    const idOf = (kind: string) => all.find((notice) => notice.kind === kind)!.id;
    const everyId = all.map((notice) => notice.id);

    // Somebody else's ids do nothing.
    for (const action of ["read", "done"] as const) await mark(action, { ids: everyId }, carl);
    await mark("later", { ids: everyId, until: "2099-01-01T00:00:00Z" }, carl);
    expect(await inbox(alice)).toEqual(all);

    await mark("later", { ids: everyId, until: "2099-01-01T00:00:00Z" });
    expect([await inbox(alice), await unread(alice)]).toEqual([[], 0]);
    expect((await inbox(alice, "later")).map(({ laterUntil }) => laterUntil)).toEqual(Array(3).fill("2099-01-01T00:00:00.000Z"));
    // The time comes: they are open and unread again, at that time.
    const passed = Date.now() + 2 * NOTICE_WAIT;
    vi.setSystemTime(passed + 1000);
    for (const table of ["notifications", "comment_notifications", "reminders"])
      raw().prepare(`UPDATE ${table} SET later_until = ? WHERE later_until > 0`).run(passed);
    expect((await inbox(alice)).map(({ unread, at }) => [unread, Date.parse(at)])).toEqual(Array(3).fill([true, passed]));
    await mark("read", {});
    // A reminder stays until it is done.
    expect((await inbox(alice)).filter((notice) => notice.unread).map(({ kind }) => kind)).toEqual(["reminder"]);
    expect(await unread(alice)).toBe(1);

    await mark("done", { read: true });
    expect(await kinds(alice)).toEqual(["reminder"]);
    await mark("done", { ids: [idOf("reminder")] });
    expect([await inbox(alice), await unread(alice)]).toEqual([[], 0]);
    expect((await inbox(alice, "done")).map(({ done }) => done)).toEqual([true, true, true]);
    ok(await alice.post("/api/notices/done", {}), 400);
    ok(await alice.post("/api/notices/later", { ids: [], until: null }), 400);
  });

  it("brings back at once what was put off, and gives no more groups than asked for", async () => {
    const rows = [await add("A", { [col.who]: [id.alice] }), await add("B", { [col.who]: [id.alice] }), await add("C", { [col.who]: [id.alice] })];
    await wait();
    const ids = (await inbox(alice)).map((notice) => notice.id);
    await mark("later", { ids, until: "2099-01-01T00:00:00Z" });
    await mark("later", { ids, until: null });
    expect((await inbox(alice)).length).toBe(3);
    const some = ok(await alice.get("/api/notices?limit=2"));
    expect([some.groups.length, some.more]).toEqual([2, true]);
    expect(rows).toEqual(expect.arrayContaining(some.groups.map(({ pageId }: NoticeGroup) => pageId)));
  });

  it("counts to 100, takes everything an item has in one go, and forgets what was done 90 days ago", async () => {
    const row = await add("A");
    const insert = raw().prepare(
      `INSERT INTO notifications (id, user_id, kind, page_id, actor_id, content, group_key, created_at, ready_at, delivered_at, done_at)
       VALUES (?, ?, 'assigned', ?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    const now = Date.now();
    for (let i = 0; i < 1100; i++) insert.run(`n${i}`, id.alice, row, id.boris, JSON.stringify({ assigned: col.who }), `g${i}`, now, now, null);
    expect(await unread(alice)).toBe(100);
    const ids = (await inbox(alice)).map((notice) => notice.id);
    expect(ids).toHaveLength(1000);
    ok(await alice.post("/api/notices/done", { ids }));
    expect(await inbox(alice)).toHaveLength(100);
    insert.run("old", id.alice, row, id.boris, "{}", "old", 0, 0, now - 91 * 86_400_000);
    insert.run("new", id.alice, row, id.boris, "{}", "new", 0, 0, now - 89 * 86_400_000);
    expect(cleanNotices(app.db)).toBe(1);
  });

  it("shows an older one behind a thousand on pages that can't be read any more", async () => {
    const [old, gone] = [await add("Old", { [col.who]: [id.alice] }), await add("Gone")];
    await wait();
    const insert = raw().prepare(
      `INSERT INTO notifications (id, user_id, kind, page_id, content, group_key, created_at, ready_at, delivered_at) VALUES (?, ?, 'assigned', ?, '{}', ?, ?, 0, ?)`,
    );
    for (let i = 0; i < 1000; i++) insert.run(`g${i}`, id.alice, gone, `g${i}`, Date.now(), Date.now() + NOTICE_WAIT + 60_000);
    raw().prepare("UPDATE pages SET deleted_at = 1 WHERE id = ?").run(gone);
    expect((await groups(alice)).map(({ pageId }) => pageId)).toEqual([old]);
    expect(await unread(alice)).toBe(1);
  });

  it("tells open tabs when it changes, and those who have the page open when its watchers do", async () => {
    const got: { type: string }[] = [];
    app.liveEvents.connect(id.alice, { write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, ""))), end() {} } as never);
    const about = () => (app.liveEvents.flush(), got.splice(0).filter(({ type }) => ["notices", "watching"].includes(type)));
    const row = await add("A");
    expect(about()).toEqual([]);
    await edit(row, { [col.who]: [id.alice] });
    await app.eventDelivery.idle();
    expect(about()).toEqual([{ type: "watching", pageId: row }]);
    await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
    expect(about()).toEqual([{ type: "notices" }]);
    await mark("read", {});
    expect(about()).toEqual([{ type: "notices" }]);
    await mark("read", {});
    expect(about()).toEqual([]);
    await comment(row, `<@${id.carl}> not you`);
    expect(about()).toEqual([{ type: "watching", pageId: row }]);
    await leave(id.alice);
    about();
    await watch(row, false, carl);
    expect(about()).toEqual([]);
  });
});

describe("nothing is lost or told twice", () => {
  it("a delivery that runs again adds nothing, and one that fails halfway isn't told until it is whole", async () => {
    const row = await add("A");
    await watch(row, true, alice);
    await edit(row, { [col.status]: "doing" });
    await app.eventDelivery.idle();
    raw().prepare("UPDATE event_deliveries SET state = 'waiting', next_at = 0, finished_at = NULL").run();
    await wait();
    expect(await inbox(alice)).toMatchObject([{ kind: "status" }]);
    expect((await inbox(alice)).length).toBe(1);
  });

  it("after a long stop, waits for what is still on its way, but not for what fails again and again", async () => {
    const row = await add("A", { [col.status]: "todo" });
    await watch(row, true, alice);
    await edit(row, { [col.status]: "done" });
    await app.eventDelivery.idle();
    await edit(row, { [col.status]: "doing" });
    await app.eventDelivery.idle();
    // As if the server had been killed while it delivered the second change, and came back when the wait was long over.
    const last = "id = (SELECT max(id) FROM event_deliveries)";
    raw().prepare("UPDATE notifications SET content = json_set(content, '$.status.after', 'done')").run();
    raw()
      .prepare(`UPDATE event_deliveries SET state = 'waiting', next_at = ?, finished_at = NULL, effects = '{}' WHERE ${last}`)
      .run(Date.now() + 40_000);
    raw().exec("UPDATE notifications SET ready_at = ready_at - 600000, created_at = created_at - 600000; UPDATE events SET at = at - 600000");
    await app.notices.tick();
    expect(await inbox(alice)).toEqual([]);
    raw().prepare(`UPDATE event_deliveries SET next_at = 0 WHERE ${last}`).run();
    await app.eventDelivery.idle();
    await app.notices.tick();
    expect(await inbox(alice)).toMatchObject([{ kind: "status", status: { before: { name: "To do" }, after: { name: "Doing" } } }]);
    expect(await inbox(alice)).toHaveLength(1);

    await edit(row, { [col.status]: "done" });
    await app.eventDelivery.idle();
    raw()
      .prepare(`UPDATE event_deliveries SET state = 'waiting', next_at = ?, finished_at = NULL WHERE ${last}`)
      .run(Date.now() + 30 * 60_000);
    raw().exec("UPDATE notifications SET ready_at = ready_at - 600000 WHERE delivered_at IS NULL; UPDATE events SET at = at - 600000");
    await app.notices.tick();
    expect(await inbox(alice)).toHaveLength(2);
  });

  it("a clock that was ahead delays nothing for long", async () => {
    await add("A", { [col.who]: [id.alice] });
    await app.eventDelivery.idle();
    raw()
      .prepare("UPDATE notifications SET ready_at = ?")
      .run(Date.now() + 86_400_000);
    await app.notices.tick();
    expect(await kinds(alice)).toEqual(["assigned"]);
  });

  it("a big change goes to many watchers, each once", async () => {
    const row = await add("A");
    const add60 = raw().prepare("INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (?, ?, ?, '', 'member', 0)");
    const people = Array.from({ length: 60 }, (_, i) => `p${i}`);
    for (const one of people) {
      add60.run(one, one, `${one}@example.com`);
      raw().prepare("INSERT INTO workspace_members (workspace_id, user_id, role, created_at) VALUES (?, ?, 'editor', 0)").run(space, one);
    }
    watchByItself(app.db, row, people, "assigned");
    await edit(row, { [col.status]: "doing" });
    await wait();
    const given = raw().prepare("SELECT count(*), count(DISTINCT user_id) FROM notifications WHERE delivered_at IS NOT NULL AND user_id LIKE 'p%'").raw().get();
    expect(given).toEqual([60, 60]);
  });

  it.each(["SIGTERM", "SIGKILL"] as const)(
    "ten changes with a restart of the server in the middle (%s) are one notice",
    async (signal) => {
      const row = await add("A", { [col.status]: "todo" });
      await watch(row, true, alice);
      const dataDir = makeTestTempDir("stopped-notices-");
      fs.writeFileSync(path.join(dataDir, "nibloft.db"), raw().serialize());
      const { PATH = "", HOME = "", TMPDIR = "" } = process.env;
      /** The server as it runs everywhere, in a process of its own. */
      const run = async <T>(work: (send: (method: string, url: string, body?: object, by?: Client) => Promise<any>) => Promise<T>, end: NodeJS.Signals) => {
        const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          env: {
            ...{ PATH, HOME, TMPDIR, HOST: "127.0.0.1", PORT: "0", DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false" },
            ...{ APP_SECRET: app.config.appSecret, APP_URL: app.config.appUrl },
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        const exited = once(child, "exit");
        try {
          let output = "";
          for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += String(chunk)));
          const address = await vi.waitFor(
            () => {
              const found = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
              if (!found) throw new Error(`Not listening yet: ${output}`);
              return found;
            },
            { timeout: 50_000, interval: 50 },
          );
          return await work(async (method, url, body, by = boris) => {
            const headers = { cookie: by.cookie, ...(body && { "content-type": "application/json" }) };
            const res = await fetch(address + url, { method, headers, body: body && JSON.stringify(body) });
            expect(res.status, output).toBe(200);
            return res.json();
          });
        } finally {
          child.kill(end);
          await exited;
        }
      };
      const onDisk = (work: (db: Database.Database) => unknown) => {
        const db = new Database(path.join(dataDir, "nibloft.db"));
        try {
          work(db);
        } finally {
          db.close();
        }
      };
      const change = (send: Parameters<Parameters<typeof run>[0]>[0], status: string) =>
        send("PATCH", `/api/databases/${tasks}/rows/${row}`, { values: { [col.status]: status } });
      try {
        await run(async (send) => {
          for (let i = 0; i < 5; i++) await change(send, i % 2 ? "todo" : "doing");
        }, signal);
        // What was being delivered when it was killed is taken again once its minute is over: that minute is over.
        onDisk((db) => db.prepare("UPDATE event_deliveries SET next_at = 0 WHERE state = 'waiting'").run());
        await run(async (send) => {
          for (let i = 0; i < 5; i++) await change(send, i % 2 ? "doing" : "done");
          expect((await send("GET", "/api/notices", undefined, alice)).groups).toEqual([]);
          // While it runs, the wait ends: the server gives it by itself.
          await vi.waitFor(() => onDisk((db) => expect(db.prepare("SELECT count(*) FROM event_deliveries WHERE state = 'waiting'").pluck().get()).toBe(0)));
          onDisk((db) => db.prepare("UPDATE notifications SET ready_at = 0").run());
          await vi.waitFor(async () => expect((await send("GET", "/api/notices/count", undefined, alice)).unread).toBe(1), { timeout: 15_000, interval: 200 });
          const { groups: told } = await send("GET", "/api/notices", undefined, alice);
          expect(told).toMatchObject([{ notices: [{ kind: "status", status: { before: { name: "To do" }, after: { name: "Done" } } }] }]);
          expect(told[0].notices).toHaveLength(1);
        }, "SIGTERM");
      } finally {
        removeTestTempDirSync(dataDir);
      }
    },
    120_000,
  );
});

it("is kept off by an operation the server makes by itself", async () => {
  const row = await add("A");
  await watch(row, true, alice);
  recordChanges(app.db, newOperation("repair", null), () =>
    raw().prepare("UPDATE pages SET props = json_set(props, ?, 'done') WHERE id = ?").run(`$.${col.status}`, row),
  );
  await wait();
  expect(await inbox(alice)).toEqual([]);
});
