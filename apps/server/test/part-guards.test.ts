import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { databaseViews, pages } from "../src/db/schema.js";
import { makeApp } from "./helpers.js";
import { makeLeakTracker, SECRET, withoutTrace, type LeakTracker } from "./project-leaks-data.js";

let app: FastifyInstance;
let t: LeakTracker;
type Answer = { statusCode: number; body: string; json: () => any };
const ok = (answer: Answer) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
beforeAll(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  t = await makeLeakTracker(app);
  await t.followProjects();
  // The item that came from B keeps an option of B otherwise, which its readers then know.
  ok(await t.client.O.patch(`${items()}/rows/${t.page.moved}`, { values: { [t.column.area]: null } }));
});
afterAll(() => app.close());
const items = () => `/api/databases/${t.page.items}`;
const at = (block: string, page = t.page.a) => `${items()}?${new URLSearchParams({ page, block })}`;
const stored = (id: string) => app.db.select().from(databaseViews).where(eq(databaseViews.id, id)).get()!.config as Record<string, any>;
/** A view on A's page, with settings exactly as given: the server adds columns of its own on saving. */
async function viewOf(block: string, config: object, type = "table") {
  const { id } = ok(await t.client.O.post(`${items()}/views`, { name: block, type, owner: { pageId: t.page.a, blockId: block } })).view;
  app.db.update(databaseViews).set({ config: config as never }).where(eq(databaseViews.id, id)).run();
  return id as string;
}
const configOf = async (block: string) => ok(await t.client.V.get(at(block))).database.views[0].config;

it("sends no setting it doesn't know, no condition that does nothing, and no hidden column to group or date by", async () => {
  await viewOf("unknown", { someday: t.page.b });
  expect(await configOf("unknown")).toEqual({});
  await viewOf("inert", { simpleFilters: [{ propertyId: randomUUID(), operator: "contains", rowIds: [t.page.b] }] });
  expect(JSON.stringify(await configOf("inert"))).not.toContain(t.page.b);
  await viewOf("grouped", { groupBy: t.column.ofB, groupOrder: [`${SECRET} text`], collapsedGroups: [`${SECRET} text`] }, "board");
  withoutTrace(t, (await t.client.V.get(at("grouped"))).body, "grouped");
  await viewOf("dated", { dateProperty: t.column.ofB }, "calendar");
  withoutTrace(t, (await t.client.V.get(at("dated"))).body, "dated");
});

it("sends no template of another project, nor that it is the default, and keeps the tag when that changes", async () => {
  const { id } = ok(await t.client.O.post(`${items()}/templates`, {})).template;
  app.db.$client.prepare("UPDATE pages SET title = ?, props = json_set(props, '$.\"' || ? || '\"', json(?)) WHERE id = ?").run(`${SECRET} template`, t.column.project, JSON.stringify([t.page.b]), id);
  const before = await t.client.V.get(at("templates"));
  app.db.update(pages).set({ defaultTemplateId: id }).where(eq(pages.id, t.page.items)).run();
  const after = await t.client.V.get(at("templates"));
  const { templates, defaultTemplateId } = ok(after).database;
  expect(templates.map((template: any) => template.id)).not.toContain(id);
  expect(defaultTemplateId).toBeNull();
  expect(after.headers.etag).toBe(before.headers.etag);
  app.db.update(pages).set({ defaultTemplateId: null }).where(eq(pages.id, t.page.items)).run();
});

it("stores no hidden column they name, and keeps the hidden ones the view had", async () => {
  const id = await viewOf("saved", { dateProperty: t.column.ofB, groupBy: t.column.ofB });
  ok(await t.client.E.patch(`${items()}/views/${id}`, { config: { columns: [{ propertyId: t.column.ofB, width: 300 }] } }));
  expect(JSON.stringify(stored(id).columns ?? [])).not.toContain(t.column.ofB);
  expect(stored(id)).toMatchObject({ dateProperty: t.column.ofB, groupBy: t.column.ofB });
});

it("refuses changes to views on a locked page, and says so in the answer", async () => {
  const id = await viewOf("locked", {});
  const lock = (locked: boolean) => app.db.update(pages).set({ locked }).where(eq(pages.id, t.page.a)).run();
  lock(true);
  expect((await t.client.E.patch(`${items()}/views/${id}`, { name: "Mine" })).statusCode).toBeGreaterThanOrEqual(400);
  expect((await t.client.E.post(`${items()}/views`, { name: "Mine", type: "table", owner: { pageId: t.page.a, blockId: "locked" } })).statusCode).toBeGreaterThanOrEqual(400);
  lock(false);
  ok(await t.client.E.patch(`${items()}/views/${id}`, { name: "Mine" }));
});

it("doesn't delete the last view they are told of, in the words used for the last view there is", async () => {
  const id = await viewOf("last", {});
  await viewOf("last", { simpleFilters: [{ propertyId: t.column.project, operator: "contains", rowIds: [t.page.b] }] });
  const refused = await t.client.E.request("DELETE", `${items()}/views/${id}`);
  const alone = await viewOf("alone", {});
  const other = await t.client.E.request("DELETE", `${items()}/views/${alone}`);
  expect([refused.statusCode, refused.body]).toEqual([other.statusCode, other.body]);
  expect(refused.statusCode).toBeGreaterThanOrEqual(400);
});

it("exports for a page they can't read as for one that isn't there", async () => {
  const asked = async (page: string) => {
    const { statusCode, body } = await t.client.V.get(`${items()}/export?${new URLSearchParams({ page, block: "x" })}`);
    return [statusCode, body];
  };
  expect(await asked(t.page.b)).toEqual(await asked(randomUUID()));
});

it("exports a part to a device as to a browser", async () => {
  const answer = await app.inject({ method: "GET", url: `${items()}/export`, headers: await t.device("V") });
  expect(answer.statusCode).toBe(200);
  expect(answer.body).toBe((await t.client.V.get(`${items()}/export`)).body);
  withoutTrace(t, answer.body, "export");
});

it("answers a calendar feed that names a hidden date column like one that names none there is", async () => {
  const add = async (name: string) => ok(await t.client.O.post(`${items()}/properties`, { name, type: "date" })).property.id as string;
  const seen = await add("Day");
  const hidden = await add(`${SECRET} date`);
  ok(await t.client.O.patch(`${items()}/rows/${t.page.inA}`, { values: { [seen]: { start: "2027-03-04", end: null } } }));
  ok(await t.client.O.patch(`${items()}/rows/${t.page.inB}`, { values: { [hidden]: { start: "2027-05-06", end: null } } }));
  const { version, document } = ok(await t.client.O.get(`${items()}/presentation`));
  const properties = { ...document.properties, [hidden]: { propertyId: t.column.project, isAnyOf: [t.page.b] } };
  ok(await t.client.O.put(`${items()}/presentation`, { baseVersion: version, document: { ...document, properties } }));
  expect(ok(await t.client.V.get(at("feed"))).database.properties.map((property: any) => property.id)).not.toContain(hidden);
  const events = async (propertyId: string) => {
    const content = { type: "doc", content: [{ type: "calendarBlock", attrs: { id: "cal", sources: [{ databaseId: t.page.items, propertyId, color: "blue" }] } }] };
    app.db.update(pages).set({ contentJson: content }).where(eq(pages.id, t.page.a)).run();
    const { feed } = ok(await t.client.V.post(`/api/calendar-feeds/${t.page.a}/cal`));
    const { body } = await app.inject({ method: "GET", url: new URL(feed.url).pathname });
    return body.match(/^(DTSTART|SUMMARY).*$/gm);
  };
  const invented = await events(randomUUID());
  expect(invented?.join()).toContain("20270304");
  expect(await events(hidden)).toEqual(invented);
});

it("doesn't say that a hidden item links to a row beyond the first hundred, of a database they read", async () => {
  const sqlite = app.db.$client;
  t.share("V", t.page.sprints, "viewer");
  const insert = sqlite.prepare("INSERT INTO pages (id, parent_id, workspace_id, title, kind, props, position, created_at, updated_at) VALUES (?, ?, ?, ?, 'row', '{}', ?, 1, 1)");
  const ids = Array.from({ length: 130 }, () => randomUUID());
  sqlite.transaction(() => ids.forEach((id, i) => insert.run(id, t.page.sprints, t.workspaceId, `Sprint ${i}`, 1000 + i)))();
  sqlite.prepare("UPDATE pages SET props = json_set(props, '$.\"' || ? || '\"', json(?)) WHERE id = ?").run(t.column.sprint, JSON.stringify([ids[125]]), t.page.inB);
  sqlite.prepare("UPDATE pages SET props = json_set(props, '$.\"' || ? || '\"', json(?)) WHERE id = ?").run(t.column.sprint, JSON.stringify([ids[126]]), t.page.plain);
  const view = await viewOf("many", { groupBy: t.column.sprint }, "board");
  const answer = ok(await t.client.V.get(`${items()}/groups?${new URLSearchParams({ property: t.column.sprint, viewId: view })}`));
  expect(answer.later).toEqual([ids[126]]);
});

it("has no calendar of the database for somebody with a single row of it", async () => {
  const { id } = ok(await t.client.O.post(`${items()}/properties`, { name: "Due", type: "date" })).property;
  ok(await t.client.O.patch(`${items()}/rows/${t.page.alone}`, { values: { [id]: { start: "2027-03-04", end: null } } }));
  const content = { type: "doc", content: [{ type: "calendarBlock", attrs: { id: "cal", sources: [{ databaseId: t.page.items, propertyId: id, color: "blue" }] } }] };
  // On the row itself, and on a project.
  app.db.update(pages).set({ contentJson: content }).where(inArray(pages.id, [t.page.alone, t.page.a])).run();
  const events = async (who: "S" | "V", page: string) => {
    const { feed } = ok(await t.client[who].post(`/api/calendar-feeds/${page}/cal`));
    return (await app.inject({ method: "GET", url: new URL(feed.url).pathname })).body.includes("BEGIN:VEVENT");
  };
  expect(await events("V", t.page.a)).toBe(true);
  expect(await events("S", t.page.alone)).toBe(false);
});

it("tells a device of the groups of a view that they are sent, as a browser, and of no other view", async () => {
  const view = await viewOf("device", { groupBy: t.column.sprint }, "board");
  const hidden = await viewOf("device", { groupBy: t.column.sprint, simpleFilters: [{ propertyId: t.column.project, operator: "contains", rowIds: [t.page.b] }] }, "board");
  const headers = await t.device("E");
  const asked = async (viewId: string) => {
    const query = new URLSearchParams({ property: t.column.sprint, viewId });
    const there = await t.client.E.get(`${items()}/groups?${query}`);
    const here = await app.inject({ method: "GET", url: `/api/mobile/v1/database/groups?databaseId=${t.page.items}&${query}`, headers });
    expect([here.statusCode, here.body]).toEqual([there.statusCode, there.body]);
    return [here.statusCode, here.body];
  };
  expect((await asked(view))[0]).toBe(200);
  const invented = await asked(randomUUID());
  expect(invented[0]).toBe(404);
  expect(await asked(hidden)).toEqual(invented);
});
