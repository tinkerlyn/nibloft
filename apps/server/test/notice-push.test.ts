/** Notices of watching as pushes, the switches for them in the browser, and what comes back from "later". */
import { pushAlertKindSchema, type PushAlertKind } from "@nibloft/mobile-push-contract";
import type { NoticeGroup, PushDevices } from "@nibloft/shared";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reminders } from "../src/db/schema.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { inviteUser, type Client } from "./helpers.js";
import { closeInstances, device, enroll, instance, ok, relayResponse, StubRelay, type Device } from "./push-helpers.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const all = [...pushAlertKindSchema.options];
let relay: StubRelay;
let fixture: Awaited<ReturnType<typeof instance>>;
let boris: Client;
let alice: Client;
let aliceId: string;
let space: string;
let tasks: string;
let col: { status: string; who: string; due: string };
let ipad: Device;

afterEach(closeInstances);
beforeEach(async () => {
  relay = new StubRelay();
  fixture = await instance(relay);
  boris = fixture.admin;
  alice = await inviteUser(fixture.app, boris, { name: "Alice", email: "alice@example.test", password: "password-alice" });
  aliceId = await alice.id();
  space = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  await member(true);
  tasks = ok(await boris.post("/api/databases", { workspaceId: space, title: "Confidential tasks" })).database.id;
  const column = async (name: string, type: string, config = {}) =>
    ok(await boris.post(`/api/databases/${tasks}/properties`, { name, type, config })).property.id as string;
  const options = [
    { id: "todo", name: "To do", color: "gray", group: "todo" },
    { id: "done", name: "Done", color: "green", group: "done" },
  ];
  col = { status: await column("Status", "status", { options }), who: await column("Assignee", "person"), due: await column("Due", "date") };
  ok(await boris.put(`/api/databases/${tasks}/task-columns`, { status: col.status, assignee: col.who, due: col.due }));
  ipad = await device(fixture.app, alice);
});

const member = async (on: boolean) =>
  ok(
    await (on
      ? boris.put(`/api/workspaces/${space}/members`, { userId: aliceId, role: "editor" })
      : boris.delete(`/api/workspaces/${space}/members/${aliceId}`)),
  );
const add = async (title: string, values: Record<string, unknown> = {}) =>
  ok(await boris.post(`/api/databases/${tasks}/rows`, { title, values })).row.id as string;
const edit = async (row: string, values: Record<string, unknown>) => ok(await boris.patch(`/api/databases/${tasks}/rows/${row}`, { values }));
const watch = async (page: string, watching = true) => ok(await alice.put(`/api/pages/${page}/watch`, { watching }));
/** The changes are delivered, their wait is over, and the notices are in the outbox of the pushes. */
const given = async () => {
  await fixture.app.eventDelivery.idle();
  await fixture.app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
  await fixture.app.eventDelivery.idle();
};
const push = async () => {
  await given();
  await fixture.app.mobilePush.drain();
  expect(relay.errors).toEqual([]);
};
const sent = () => relay.sends.map(({ raw }) => JSON.parse(raw).kind as PushAlertKind);
const events = async (d = ipad) => ok(await d.pending()).events;
const notices = async () => (ok(await alice.get("/api/notices")).groups as NoticeGroup[]).flatMap((group) => group.notices);
const outbox = (where = "1") => fixture.sql.prepare(`SELECT count(*) FROM mobile_push_events WHERE ${where}`).pluck().get();

it("an assignment is one push that says nothing, and leads to the item in its database", async () => {
  await enroll(fixture.app, ipad, all);
  const row = await add("Confidential item", { [col.who]: [aliceId], [col.status]: "todo" });
  await push();
  await push();
  expect(sent()).toEqual(["assigned"]);
  const { raw } = relay.sends[0]!;
  expect(Object.keys(JSON.parse(raw)).sort()).toEqual(["capabilityId", "expiresAt", "idempotencyKey", "kind"]);
  const [notice] = await notices();
  for (const secret of [row, tasks, aliceId, notice!.id, "Confidential", "Alice"]) expect(raw).not.toContain(secret);

  const [event] = await events();
  expect(event).toMatchObject({ kind: "assigned", destination: { pageId: row, databaseId: tasks, noticeId: notice!.id } });
  expect(JSON.stringify(event)).not.toContain("Confidential");
  expect(ok(await ipad.resolve(event.eventHandle)).destination).toEqual(event.destination);

  // Read or done, it is no news any more; a tap on what is still on the screen finds it all the same.
  ok(await alice.post("/api/notices/read", {}));
  expect(await events()).toEqual([]);
  expect(ok(await ipad.resolve(event.eventHandle)).destination.pageId).toBe(row);
  ok(await alice.post("/api/notices/done", { ids: [notice!.id] }));
  expect(ok(await ipad.resolve(event.eventHandle)).destination.pageId).toBe(row);
});

it("ten quick changes to what is watched are one push, and only for whoever switched it on", async () => {
  await enroll(fixture.app, ipad, ["assigned"]);
  const row = await add("A", { [col.status]: "todo" });
  await watch(row);
  await edit(row, { [col.status]: "done" });
  await push();
  expect([sent(), outbox()]).toEqual([[], 0]);

  ok(await ipad.categories(["assigned", "watched"]));
  for (let i = 0; i < 9; i++) await edit(row, { [col.status]: i % 2 ? "done" : "todo" });
  const { thread } = ok(await boris.post(`/api/pages/${row}/comments`, { body: "Look" }));
  await edit(row, { [col.status]: "done" });
  await push();
  expect(sent()).toEqual(["watched"]);
  expect((await events())[0].destination).toMatchObject({ pageId: row, databaseId: tasks, threadId: thread.id });
});

it("a notice about both is one push, that of the kind that is wanted", async () => {
  await enroll(fixture.app, ipad, all);
  const other = await device(fixture.app, alice);
  await enroll(fixture.app, other, ["watched"]);
  const row = await add("A", { [col.status]: "todo" });
  await watch(row);
  await edit(row, { [col.who]: [aliceId], [col.status]: "done" });
  await push();
  expect((await events()).map(({ kind }: { kind: string }) => kind)).toEqual(["assigned"]);
  expect((await events(other)).map(({ kind }: { kind: string }) => kind)).toEqual(["watched"]);
  expect(sent().sort()).toEqual(["assigned", "watched"]);
});

it("asks again at the moment of sending: no access, no longer watching, read, done or switched off meanwhile", async () => {
  await enroll(fixture.app, ipad, all);
  const waits = async () => {
    const row = await add("A", { [col.status]: "todo" });
    await watch(row);
    await edit(row, { [col.status]: "done" });
    await add("B", { [col.who]: [aliceId] });
    await given();
    expect(outbox("retry_at IS NOT NULL")).toBe(2);
    return row;
  };
  const expectNothing = async () => {
    await fixture.app.mobilePush.drain();
    expect(sent()).toEqual([]);
    expect(await events()).toEqual([]);
    expect(outbox("retry_at IS NOT NULL")).toBe(0);
    fixture.sql.exec("DELETE FROM mobile_push_events");
  };
  await waits();
  await member(false);
  await expectNothing();
  await member(true);
  ok(await alice.post("/api/notices/done", { ids: (await notices()).map(({ id }) => id) }));

  const row = await waits();
  await watch(row, false);
  ok(await alice.post("/api/notices/read", { ids: (await notices()).filter(({ kind }) => kind === "assigned").map(({ id }) => id) }));
  await expectNothing();

  await waits();
  ok(await ipad.categories([]));
  await expectNothing();

  ok(await ipad.categories(all));
  await waits();
  fixture.sql.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(aliceId);
  await fixture.app.mobilePush.drain();
  expect(sent()).toEqual([]);
  expect(outbox()).toBe(0);
});

it("an app from before these kinds is answered as it always was", async () => {
  await enroll(fixture.app, ipad, all);
  const row = await add("A", { [col.who]: [aliceId] });
  await given();
  ok(await boris.post(`/api/pages/${row}/comments`, { body: `Look, <@${aliceId}>` }));
  await fixture.app.mobilePush.drain();
  const state = ok(await ipad.call("GET", "/registration"));
  expect(Object.keys(state).sort()).toEqual(["available", "categories", "installationId", "receipt", "renewAt", "status"]);
  expect(state.categories).toEqual(["reminder_due", "comment_reply", "mention"]);
  const told = await events();
  expect(told).toHaveLength(2);
  const { events: old } = ok(await ipad.call("POST", "/pending", ipad.body));
  expect(old.map(({ kind }: { kind: string }) => kind)).toEqual(["mention"]);
  expect(Object.keys(old[0].destination).sort()).toEqual(["commentId", "pageId", "threadId"]);
  const handle = told.find(({ kind }: { kind: string }) => kind === "assigned").eventHandle;
  expect((await ipad.call("POST", "/resolve", { ...ipad.body, eventHandle: handle })).statusCode).toBe(404);
});

it("a tap after the access is gone leads nowhere", async () => {
  await enroll(fixture.app, ipad, all);
  await add("A", { [col.who]: [aliceId] });
  await push();
  const [event] = await events();
  await member(false);
  expect(await events()).toEqual([]);
  expect((await ipad.resolve(event.eventHandle)).statusCode).toBe(404);
});

it("an import is one push, which leads to its database or its only item", async () => {
  await enroll(fixture.app, ipad, all);
  const file = (count: number) => ["Name,Assignee", ...Array.from({ length: count }, (_, i) => `Row ${i},Alice`)].join("\n");
  ok(await boris.post(`/api/databases/${tasks}/import`, { csv: file(30), createColumns: false }));
  await push();
  expect(sent()).toEqual(["assigned"]);
  expect((await events())[0].destination.pageId).toBe(tasks);
});

it("a relay from before these kinds is sent the first three, and the rest once it is up to date", async () => {
  relay.version = { minContractVersion: 1, contractVersion: 1 };
  await fixture.app.mobilePush.drain(Date.now() + 31_000);
  await enroll(fixture.app, ipad, all);
  expect(ok(await ipad.state())).toMatchObject({ status: "active", categories: all, sends: ["reminder_due", "comment_reply", "mention"] });
  expect((ok(await alice.get("/api/account/push")) as PushDevices).complete).toBe(false);
  const row = await add("A", { [col.who]: [aliceId] });
  await given();
  ok(await boris.post(`/api/pages/${row}/comments`, { body: `Look, <@${aliceId}>` }));
  await fixture.app.mobilePush.drain();
  expect(sent()).toEqual(["mention"]);
  // The iPad finds it when it asks for what is pending.
  expect((await events()).map(({ kind }: { kind: string }) => kind).sort()).toEqual(["assigned", "mention"]);

  relay.version = { minContractVersion: 1, contractVersion: 2 };
  await fixture.app.mobilePush.drain(Date.now() + 65_000);
  expect(sent()).toEqual(["mention", "assigned"]);
  expect((ok(await alice.get("/api/account/push")) as PushDevices).complete).toBe(true);
});

it("what was put off comes back as one reminder push, once, unless it was done or put off again", async () => {
  await enroll(fixture.app, ipad, all);
  const row = await add("A", { [col.who]: [aliceId] });
  await given();
  ok(await boris.post(`/api/pages/${row}/comments`, { body: `Look, <@${aliceId}>` }));
  await push();
  const [handled, count] = [await notices(), relay.sends.length];
  expect(handled.map(({ kind }) => kind).sort()).toEqual(["assigned", "mention"]);
  const ids = handled.map(({ id }) => id);
  const later = async (ms: number) => ok(await alice.post("/api/notices/later", { ids, until: new Date(Date.now() + ms).toISOString() }));
  await later(3_600_000);
  expect(await events()).toEqual([]);
  await fixture.app.mobilePush.drain(Date.now() + 3_590_000);
  expect(relay.sends).toHaveLength(count);

  const back = Date.now() + 3_601_000;
  await fixture.app.mobilePush.drain(back);
  await fixture.app.mobilePush.drain(back + 10_000);
  // Two that come back together are one push; both are in the list.
  expect(sent().slice(count)).toEqual(["reminder_due"]);
  const pending = await events();
  expect(pending).toHaveLength(2);
  for (const one of pending) expect(one).toMatchObject({ kind: "reminder_due", again: true, destination: { pageId: row, databaseId: tasks } });

  await later(7_200_000);
  expect(await events()).toEqual([]);
  ok(await alice.post("/api/notices/done", { ids }));
  await fixture.app.mobilePush.drain(Date.now() + 7_201_000);
  expect(relay.sends).toHaveLength(count + 1);
  expect(await events()).toEqual([]);
});

/** Puts all mentions off to one time, oldest first, and looks what comes then after what happened meanwhile. */
const pushesAfterLater = async (meanwhile: (ids: string[]) => Promise<unknown>) => {
  const ids = fixture.sql.prepare("SELECT id FROM comment_notifications ORDER BY rowid").pluck().all() as string[];
  const at = Date.now() + 3_600_000;
  ok(await alice.post("/api/notices/later", { ids, until: new Date(at).toISOString() }));
  await meanwhile(ids);
  const count = relay.sends.length;
  for (const after of [500, 2000, 6000, 60_000]) await fixture.app.mobilePush.drain(at + after);
  return sent().slice(count);
};
const mention = async (page: string) => ok(await boris.post(`/api/pages/${page}/comments`, { body: `Look, <@${aliceId}>` }));

it.each([0, 1, 2])("of three put off to one time, number %i is done before: the others come back as one push", async (done) => {
  await enroll(fixture.app, ipad, all);
  const row = await add("A");
  for (let i = 0; i < 3; i++) await mention(row);
  await push();
  expect(await pushesAfterLater(async (ids) => ok(await alice.post("/api/notices/done", { ids: [ids[done]] })))).toEqual(["reminder_due"]);
  expect(await pushesAfterLater(async (ids) => ok(await alice.post("/api/notices/done", { ids })))).toEqual([]);
});

it("of two put off to one time, the first is on a page that can't be read any more: the other comes back", async () => {
  await enroll(fixture.app, ipad, all);
  const other = ok(await boris.post("/api/workspaces", { name: "Other" })).workspace.id;
  ok(await boris.put(`/api/workspaces/${other}/members`, { userId: aliceId, role: "editor" }));
  await mention(ok(await boris.post("/api/pages", { workspaceId: other, title: "P" })).page.id);
  await mention(await add("A"));
  await push();
  expect(await pushesAfterLater(async () => ok(await boris.delete(`/api/workspaces/${other}/members/${aliceId}`)))).toEqual(["reminder_due"]);
});

it("while the relay is away, the first of two is read or gets too old: the other is sent once it is back", async () => {
  await enroll(fixture.app, ipad, all);
  const drain = (after: number) => fixture.app.mobilePush.drain(Date.now() + after);
  const away = async (on: boolean) => {
    relay.sendFailure = on ? () => relayResponse(503, {}) : undefined;
    relay.dedupe.clear();
  };
  const two = async () => {
    await away(true);
    for (const title of ["A", "B"]) await add(title, { [col.who]: [aliceId] });
    await given();
    await drain(0);
    expect(outbox("retry_at IS NOT NULL")).toBe(1);
    return fixture.sql.prepare("SELECT source_id, id FROM mobile_push_events ORDER BY id DESC LIMIT 1 OFFSET 1").get() as { source_id: string; id: number };
  };
  const first = await two();
  ok(await alice.post("/api/notices/read", { ids: [first.source_id] }));
  await away(false);
  let count = relay.sends.length;
  for (const after of [10_000, 20_000, 40_000]) await drain(after);
  expect(sent().slice(count)).toEqual(["assigned"]);

  fixture.sql.prepare("DELETE FROM mobile_push_events").run();
  const old = await two();
  // As if it had come four and a half minutes before the other.
  fixture.sql.prepare("UPDATE mobile_push_events SET expires_at = expires_at - 270, attempts = 8 WHERE id = ?").run(old.id);
  await drain(20_000);
  expect(outbox(`retry_at IS NOT NULL AND id > ${old.id}`)).toBe(1);
  await away(false);
  count = relay.sends.length;
  for (const after of [100_000, 200_000, 290_000]) await drain(after);
  expect(sent().slice(count)).toEqual(["assigned"]);
});

it("a reminder that was put off comes back, too, and is in the list once", async () => {
  await enroll(fixture.app, ipad, all);
  const row = await add("A");
  const id = randomUUID();
  const remindAt = new Date(Date.now() - 1000);
  fixture.app.db
    .insert(reminders)
    .values({ id, mentionId: randomUUID(), userId: aliceId, pageId: row, remindAt, date: "2026-01-01", text: "Confidential" })
    .run();
  await fixture.app.notifier.tick();
  await fixture.app.mobilePush.drain();
  expect(sent()).toEqual(["reminder_due"]);
  ok(await alice.post("/api/notices/later", { ids: [id], until: new Date(Date.now() + 60_000).toISOString() }));
  expect(await events()).toEqual([]);
  await fixture.app.mobilePush.drain(Date.now() + 61_000);
  expect(sent()).toEqual(["reminder_due", "reminder_due"]);
  expect(await events()).toMatchObject([{ again: true, destination: { pageId: row, databaseId: tasks, reminderId: id } }]);
});

it("a notice that was put off and came back needs the access, too", async () => {
  await enroll(fixture.app, ipad, all);
  await add("A", { [col.who]: [aliceId] });
  await push();
  const ids = (await notices()).map(({ id }) => id);
  ok(await alice.post("/api/notices/later", { ids, until: new Date(Date.now() + 60_000).toISOString() }));
  await member(false);
  await fixture.app.mobilePush.drain(Date.now() + 61_000);
  expect(sent()).toEqual(["assigned"]);
  expect(outbox("again = 1")).toBe(1);
});

it("the browser shows and changes the choice of each iPad that is switched on, only for its person", async () => {
  const url = "/api/account/push";
  const read = async (who = alice) => ok(await who.get(url)) as PushDevices;
  expect(await read()).toEqual({ devices: [], complete: true });
  // Registered but not finished: there is nothing to choose yet.
  ok(await ipad.prepare());
  expect((await read()).devices).toEqual([]);
  await enroll(fixture.app, ipad, ["assigned", "mention"]);
  const off = { assigned: false, mentions: false, replies: false, watched: false, reminders: false };
  const [one] = (await read()).devices;
  expect(one).toEqual({ id: expect.any(String), name: expect.any(String), prefs: { ...off, assigned: true, mentions: true } });
  expect(await read(boris)).toEqual({ devices: [], complete: true });

  await add("A", { [col.who]: [aliceId] });
  await given();
  expect(outbox()).toBe(1);
  const changed = ok(await alice.put(`${url}/${one!.id}`, { assigned: false, watched: true }));
  expect(changed).toEqual({ ...one, prefs: { ...off, mentions: true, watched: true } });
  expect((await read()).devices).toEqual([changed]);
  expect(ok(await ipad.state()).categories).toEqual(["mention", "watched"]);
  expect(outbox()).toBe(0);

  expect((await boris.put(`${url}/${one!.id}`, { mentions: false })).statusCode).toBe(404);
  expect((await alice.put(`${url}/unknown`, { mentions: false })).statusCode).toBe(404);
  expect((await alice.put(`${url}/${one!.id}`, { mentions: "no" })).statusCode).toBe(400);
  expect(ok(await ipad.state()).categories).toEqual(["mention", "watched"]);
  ok(await ipad.remove(), 204);
  expect((await read()).devices).toEqual([]);
});
