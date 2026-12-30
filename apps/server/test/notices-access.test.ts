/** Notices for somebody who reads a part of a database: each check of their access has a test that fails without it. */
import type { Notice, NoticeGroup } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { NOTICE_WAIT } from "../src/notices.js";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, type LeakTracker } from "./project-leaks-data.js";
let app: FastifyInstance, tr: LeakTracker, st: string, due: string;
const ok = (a: LightMyRequestResponse) => (expect(a.statusCode, a.body).toBe(200), a.json());
const pause = () => new Promise((r) => setTimeout(r, 5));
const O = () => tr.client.O;
const items = async (a: "E" | "V" = "E") => ok(await tr.client[a].get("/api/notices")).groups as NoticeGroup[];
const make = async (title: string, project: string, values = {}) =>
  ok(await O().post(`/api/databases/${tr.page.items}/rows`, { title, values: { [tr.column.project]: [project], ...values } })).row.id as string;
const write = async (id: string, values: object, title?: string) => (
  await pause(),
  ok(await O().patch(`/api/databases/${tr.page.items}/rows/${id}`, { values, ...(title && { title }) }))
);
const give = () => app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
const wait = async () => {
  await app.eventDelivery.idle();
  await give();
};
const inbox = async (a: "E" | "V" = "E") => ok(await tr.client[a].get("/api/notices")).groups.flatMap((group: NoticeGroup) => group.notices) as Notice[];
const watch = async (id: string, watching = true) => ok(await tr.client.E.put(`/api/pages/${id}/watch`, { watching }));
const hideDue = async (hidden: boolean) => {
  const doc = ok(await O().get(`/api/databases/${tr.page.items}/presentation`));
  const { document, version } = doc.document ? doc : doc.presentation;
  const { [due]: _, ...others } = document.properties;
  ok(
    await O().put(`/api/databases/${tr.page.items}/presentation`, {
      baseVersion: version,
      document: { ...document, properties: { ...others, ...(hidden && { [due]: { propertyId: tr.column.project, isAnyOf: [tr.page.b] } }) } },
    }),
  );
};
beforeEach(async () => {
  app = await makeApp();
  tr = await makeLeakTracker(app);
  await tr.followProjects();
  const add = async (name: string, type: string, config = {}) =>
    ok(await O().post(`/api/databases/${tr.page.items}/properties`, { name, type, config })).property.id as string;
  const option = (id: string, name: string, group: string) => ({ id, name, color: "red", group });
  st = await add("Status", "status", { options: [option("todo", "To do", "todo"), option("b", "Only in B", "in_progress"), option("done", "Done", "done")] });
  due = await add("Due", "date");
  ok(await O().put(`/api/databases/${tr.page.items}/task-columns`, { status: st, assignee: tr.column.lead, due }));
}, 60_000);
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
});

it("made: only what the person is sent is written down", async () => {
  const id = await make("Item", tr.page.a, { [st]: "todo", [due]: { start: "2027-01-01" } });
  await watch(id);
  await hideDue(true);
  await write(id, { [st]: "done", [due]: null });
  const stored = app.db.$client.prepare("SELECT content FROM notifications WHERE user_id = ?");
  await app.eventDelivery.idle();
  expect(JSON.parse(stored.pluck().get(tr.ids.E) as string)).not.toHaveProperty("due");
  await write(id, { [tr.column.project]: [tr.page.b] });
  app.db.$client.exec("DELETE FROM notifications");
  await write(id, { [st]: "todo" });
  await app.eventDelivery.idle();
  expect(stored.pluck().all(tr.ids.E)).toEqual([]);
});
it("given: not to an account that was disabled while it waited", async () => {
  const id = await make("Item", tr.page.a, { [st]: "todo" });
  await watch(id);
  await write(id, { [st]: "done" });
  await app.eventDelivery.idle();
  const set = app.db.$client.prepare("UPDATE users SET disabled = ? WHERE id = ?");
  set.run(1, tr.ids.E);
  await give();
  set.run(0, tr.ids.E);
  expect(await inbox()).toEqual([]);
});
it("given and read: nothing from a stay in the project that ended, also when the item is back", async () => {
  const [waits, given] = [await make("Waits", tr.page.a, { [st]: "todo" }), await make("Given", tr.page.a, { [st]: "todo" })];
  await watch(given);
  await write(given, { [st]: "done" });
  await wait();
  expect(await inbox()).toHaveLength(1);
  await watch(waits);
  await write(waits, { [st]: "done" });
  await app.eventDelivery.idle();
  for (const id of [waits, given]) {
    await write(id, { [tr.column.project]: [tr.page.b] });
    await write(id, { [tr.column.project]: [tr.page.a] });
  }
  await give();
  expect(await inbox()).toEqual([]);
  expect(ok(await tr.client.E.get("/api/notices/count")).unread).toBe(0);
  expect(app.db.$client.prepare("SELECT count(*) FROM notifications WHERE page_id = ? AND user_id = ?").pluck().get(waits, tr.ids.E)).toBe(0);
});
it("read: no column and no option that the person isn't sent any more", async () => {
  const id = await make("Item", tr.page.a, { [st]: "b", [due]: { start: "2027-01-01" } });
  await watch(id);
  await write(id, { [st]: "done", [due]: null });
  await wait();
  expect(await inbox()).toMatchObject([{ status: { before: { name: "Only in B" } }, due: {} }]);
  const raw = app.db.$client;
  const config = JSON.parse(raw.prepare("SELECT config FROM database_properties WHERE id = ?").pluck().get(st) as string);
  config.options[1].when = { propertyId: tr.column.project, isAnyOf: [tr.page.b] };
  raw.prepare("UPDATE database_properties SET config = ? WHERE id = ?").run(JSON.stringify(config), st);
  await hideDue(true);
  const [notice] = await inbox();
  expect(notice!.status!.before!.name).toBeNull();
  expect(notice).not.toHaveProperty("due");
});
it("read: an assignment isn't told while the column isn't sent", async () => {
  const id = await make("Item", tr.page.a);
  await write(id, { [tr.column.lead]: [tr.ids.E] });
  await wait();
  expect(await inbox()).toMatchObject([{ kind: "assigned" }]);
  const raw = app.db.$client;
  raw.prepare("UPDATE pages SET props = json_remove(props, ?) WHERE id = ?").run(`$."${tr.column.lead}"`, id);
  const doc = ok(await O().get(`/api/databases/${tr.page.items}/presentation`));
  const { document, version } = doc.document ? doc : doc.presentation;
  ok(
    await O().put(`/api/databases/${tr.page.items}/presentation`, {
      baseVersion: version,
      document: { ...document, properties: { ...document.properties, [tr.column.lead]: { propertyId: tr.column.project, isAnyOf: [tr.page.b] } } },
    }),
  );
  expect(await inbox()).toEqual([]);
});
it("given: nothing of what they stopped watching while it waited", async () => {
  const id = await make("Item", tr.page.a, { [st]: "todo" });
  await watch(id);
  await write(id, { [st]: "done" });
  await app.eventDelivery.idle();
  await watch(id, false);
  await give();
  expect(await inbox()).toEqual([]);
});
it("the change that brings an item into the project tells nothing of what was before", async () => {
  const id = await make("Item", tr.page.b, { [st]: "b", [due]: { start: "2020-02-02" }, [tr.column.lead]: [tr.ids.E, tr.ids.G] });
  await wait();
  await write(id, { [tr.column.project]: [tr.page.a], [st]: "todo", [due]: { start: "2027-01-01" }, [tr.column.lead]: [tr.ids.E] });
  await wait();
  expect(JSON.stringify(await inbox())).not.toMatch(/Only in B|2020-02-02|Account G/);
  await write(id, { [st]: "done" });
  await wait();
  expect((await inbox()).map(({ status }) => [status?.before?.name, status?.after?.name])).toContainEqual(["To do", "Done"]);
  // Assigned by the same change: that is told.
  const other = await make("Other", tr.page.b, { [tr.column.lead]: [tr.ids.G] });
  await write(other, { [tr.column.project]: [tr.page.a], [tr.column.lead]: [tr.ids.E] });
  await wait();
  const told = await inbox();
  expect(told.filter(({ kind }) => kind === "assigned")).toHaveLength(1);
  expect(JSON.stringify(told)).not.toContain("Account G");
});
it("a duplicate in a database that is older than the change record", async () => {
  const id = await make("Old", tr.page.a, { [tr.column.lead]: [tr.ids.E] });
  await wait();
  app.db.$client.exec("DELETE FROM notifications; DELETE FROM event_deliveries; DELETE FROM events; DELETE FROM row_changes");
  app.db.$client.exec("UPDATE row_change_starts SET since = since - 86400000");
  ok(await O().post(`/api/databases/${tr.page.items}/rows/${id}/duplicate`));
  await wait();
  expect((await inbox()).map(({ kind }) => kind)).toEqual(["assigned"]);
});

it("a new stay in the project isn't lost with what waits from the one before", async () => {
  const id = await make("Item", tr.page.a, { [st]: "todo" });
  await watch(id);
  await write(id, { [st]: "done" });
  await app.eventDelivery.idle();
  await write(id, { [tr.column.project]: [tr.page.b] });
  await write(id, { [tr.column.project]: [tr.page.a] });
  await write(id, { [st]: "todo" });
  await wait();
  expect(await inbox()).toMatchObject([{ kind: "status", status: { before: { name: "Done" }, after: { name: "To do" } } }]);
});
it("an import: whoever reads a part of the database is told of their items, not how many there are", async () => {
  const column = async (id: string) => app.db.$client.prepare("SELECT name FROM database_properties WHERE id = ?").pluck().get(id) as string;
  const title = (id: string) => app.db.$client.prepare("SELECT title FROM pages WHERE id = ?").pluck().get(id) as string;
  const name = app.db.$client.prepare("SELECT name FROM users WHERE id = ?").pluck().get(tr.ids.E) as string;
  const line = (n: number, project: string) => `Row ${n},${title(project)},${name}`;
  const csv = [
    `Name,${await column(tr.column.project)},${await column(tr.column.lead)}`,
    line(1, tr.page.a),
    line(2, tr.page.a),
    line(3, tr.page.b),
    line(4, tr.page.b),
  ].join("\n");
  ok(await O().post(`/api/databases/${tr.page.items}/import`, { csv, createColumns: false }));
  await wait();
  const told = await items();
  expect(told.map((group) => group.title).sort()).toEqual(["Row 1", "Row 2"]);
  expect(JSON.stringify(told)).not.toMatch(/"items"|Row 3|Row 4/);
  // Told while they read all of it: once they don't, the number isn't for them any more.
  ok(await O().put(`/api/pages/${tr.page.items}/shares`, { userId: tr.ids.E, role: "viewer" }));
  ok(await O().post(`/api/databases/${tr.page.items}/import`, { csv, createColumns: false }));
  await wait();
  expect((await inbox()).filter((notice) => notice.items)).toMatchObject([{ kind: "assigned", items: 4 }]);
  ok(await O().delete(`/api/pages/${tr.page.items}/shares/${tr.ids.E}`));
  expect((await inbox()).map((notice) => notice.items)).toEqual([undefined, undefined]);
});
