import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deviceDatabase, collect } from "./mobile-database-fixture.js";
import { insertUser } from "../src/users.js";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, SECRET, type LeakTracker } from "./project-leaks-data.js";

let app: FastifyInstance;
let t: LeakTracker;
const ok = (answer: { statusCode: number; body: string; json: () => any }) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
beforeEach(async () => {
  usePartialDatabases(false);
  app = await makeApp();
  t = await makeLeakTracker(app);
});
afterEach(() => app.close());
const items = () => `/api/databases/${t.page.items}`;
const makeView = async (block: string, config: object, type = "board") =>
  ok(await t.client.O.post(`${items()}/views`, { name: block, type, owner: { pageId: t.page.a, blockId: block }, config })).view.id as string;
const shown = (block: string) => t.client.V.get(`${items()}?page=${t.page.a}&block=${block}`);

describe("a view that is told", () => {
  beforeEach(() => t.followProjects());
  it.each([
    ["a hidden group folded", () => ({ groupBy: t.column.sprint }), () => ({ groupBy: t.column.sprint, collapsedGroups: [t.page.sprint] })],
    ["a hidden group moved", () => ({ groupBy: t.column.sprint, groupOrder: [t.page.sprint, ""] }), () => ({ groupBy: t.column.sprint, groupOrder: ["", t.page.sprint] })],
    ["a sum of a hidden column", () => ({}), () => ({ calculations: { [t.column.ofB]: "count_all" } })],
    ["a sort by a hidden column", () => ({}), () => ({ sorts: [{ propertyId: t.column.ofB, direction: "asc" }] })],
    ["a hidden column made wider", () => ({ columns: [{ propertyId: t.column.ofB, visible: true, width: 100 }] }), () => ({ columns: [{ propertyId: t.column.ofB, visible: true, width: 300 }] })],
  ])("keeps its body and its tag: %s", async (_name, before, after) => {
    const id = await makeView("v", {});
    // As stored: on saving, the server adds columns of its own.
    const store = (config: object) => app.db.$client.prepare("UPDATE database_views SET config = ? WHERE id = ?").run(JSON.stringify(config), id);
    store(before());
    const first = await shown("v");
    store(after());
    const second = await shown("v");
    expect(second.json().database.views).toEqual(first.json().database.views);
    expect(second.headers.etag).toBe(first.headers.etag);
  });
  it("isn't told to a guest if a condition names somebody they don't know", async () => {
    const id = app.db.transaction((tx) => insertUser(tx, { name: `${SECRET} person`, email: "hidden@example.test", role: "member", locale: "en", passwordHash: "fixture" })).id;
    const view = await makeView("v", { filters: [{ propertyId: t.column.lead, operator: "is", value: id }] });
    const { body, statusCode } = await t.client.G.get(`${items()}?page=${t.page.a}&block=v`);
    expect(statusCode).toBe(200);
    expect(body).not.toContain(id);
    expect(body).not.toContain(view);
  });
  it("comes without the text of a formula, which may name a hidden option", async () => {
    // The item that came from B keeps an option of B otherwise, which its readers then know.
    ok(await t.client.O.patch(`${items()}/rows/${t.page.moved}`, { values: { [t.column.area]: null } }));
    ok(await t.client.O.post(`${items()}/properties`, { name: "Told", type: "formula", config: { expression: `if(prop("Area") == "${SECRET} option of B", "yes", "no")` } }));
    const answer = await shown("v");
    expect(ok(answer).database.properties.map((property: any) => property.name)).toContain("Told");
    expect(answer.body).not.toContain(`${SECRET} option of B`);
  });
  it("says nothing by its place of a view that is withheld", async () => {
    await makeView("v", {});
    await makeView("v", { filters: [{ propertyId: t.column.project, operator: "contains", rowIds: [t.page.b] }] });
    await makeView("v", {});
    expect(ok(await shown("v")).database.views.map((view: any) => view.position)).toEqual([0, 1]);
    await makeView("w", { filters: [{ propertyId: t.column.project, operator: "contains", rowIds: [t.page.b] }] });
    const made = ok(await t.client.E.post(`${items()}/views`, { name: "Mine", type: "table", owner: { pageId: t.page.a, blockId: "w" } })).view;
    expect(made.position).toBe(0);
  });
});

describe("what a condition or a column of a part may name", () => {
  beforeEach(async () => {
    await t.followProjects();
    // The item that came from B keeps an option of B otherwise, which its readers then know.
    ok(await t.client.O.patch(`${items()}/rows/${t.page.moved}`, { values: { [t.column.area]: null } }));
  });
  const make = (who: "E" | "G", filter: object) => t.client[who].post(`${items()}/views`, { name: "Mine", type: "table", owner: { pageId: t.page.a, blockId: "mine" }, config: { filters: [filter] } });
  const answer = ({ statusCode, body }: { statusCode: number; body: string }) => [statusCode, body];

  it("changes the tag with the groups of a formula only where they have them", async () => {
    const id = await makeView("v", {});
    const own = ok(await shown("v")).database.rows[0].values[t.column.text].value;
    const store = (config: object) => app.db.$client.prepare("UPDATE database_views SET config = ? WHERE id = ?").run(JSON.stringify({ groupBy: t.column.text, ...config }), id);
    const read = async (config: object) => {
      store(config);
      const { headers, json } = await shown("v");
      return { tag: headers.etag, config: json().database.views[0].config };
    };
    const before = await read({});
    expect(await read({ collapsedGroups: [`2: ${SECRET} item of B`] })).toEqual(before);
    const folded = await read({ collapsedGroups: [own] });
    expect(folded.config.collapsedGroups).toEqual([own]);
    expect(folded.tag).not.toBe(before.tag);
  });

  it("isn't an option offered for hidden things alone, neither read nor saved", async () => {
    await makeView("v", { filters: [{ propertyId: t.column.area, operator: "is_not", value: "of-b" }] });
    expect(ok(await shown("v")).database.views).toMatchObject([{ id: "" }]);
    // One offered everywhere is no secret, also where no item of theirs has it. One that is gone names nothing.
    for (const value of ["everywhere", "gone"]) {
      const id = await makeView(value, { filters: [{ propertyId: t.column.area, operator: "is_not", value }] });
      expect(ok(await shown(value)).database.views).toMatchObject([{ id }]);
    }
    const saved = await Promise.all(["of-b", "invented"].map((value) => make("E", { propertyId: t.column.area, operator: "is", value })));
    expect(answer(saved[0]!)).toEqual(answer(saved[1]!));
    expect(saved[0]!.statusCode).toBe(400);
    ok(await make("E", { propertyId: t.column.area, operator: "is", value: "used" }));
  });

  it("keeps a condition on an option that is gone when they save the view", async () => {
    const filters = [{ propertyId: t.column.area, operator: "is_not", value: "gone" }];
    const id = await makeView("v", { filters });
    ok(await t.client.E.patch(`${items()}/views/${id}`, { config: { filters, showPreview: true } }));
    expect(ok(await shown("v")).database.views[0].config).toMatchObject({ filters, showPreview: true });
  });

  it("isn't a person a guest doesn't know, neither read nor saved", async () => {
    t.unshare("G", t.page.a);
    t.share("G", t.page.a, "editor");
    const id = app.db.transaction((tx) => insertUser(tx, { name: `${SECRET} person`, email: "hidden@example.test", role: "member", locale: "en", passwordHash: "fixture" })).id;
    const saved = [await make("G", { propertyId: t.column.lead, operator: "contains", value: id }), await make("G", { propertyId: t.column.lead, operator: "contains", value: randomUUID() })];
    expect(answer(saved[0]!)).toEqual(answer(saved[1]!));
    expect(saved[0]!.statusCode).toBe(400);
    ok(await make("G", { propertyId: t.column.lead, operator: "contains", value: "me" }));
  });

  it("isn't the name of an option in a text that a formula is compared with", async () => {
    const formula = ok(await t.client.O.post(`${items()}/properties`, { name: "Copy", type: "formula", config: { expression: 'prop("Area")' } })).property.id;
    await makeView("v", { filters: [{ propertyId: formula, operator: "contains", value: `${SECRET} option of B` }] });
    const read = await shown("v");
    expect(ok(read).database.views).toMatchObject([{ id: "" }]);
    expect(read.body).not.toContain(SECRET);
  });

  it("isn't in the text of a formula, whichever way it comes to them in the browser", async () => {
    const formula = ok(await t.client.O.post(`${items()}/properties`, { name: "Told", type: "formula", config: { expression: `if(prop("Area") == "${SECRET} option of B", "yes", "no")` } })).property.id;
    const { properties } = ok(await t.client.O.get(`/api/databases/${t.page.reports}/properties`));
    const relationPropertyId = properties.find((property: any) => property.type === "relation").id;
    const rollup = ok(await t.client.O.post(`/api/databases/${t.page.reports}/properties`, { name: "Rolled", type: "rollup", config: { relationPropertyId, targetPropertyId: formula, rollupFunction: "show_original" } })).property.id;
    const row = await t.client.E.get(`${items()}/rows/${t.page.inA}`);
    const reports = await t.client.E.get(`/api/databases/${t.page.reports}`);
    expect(ok(row).properties.map((property: any) => property.name)).toContain("Told");
    expect(ok(reports).database.rollupTargets[rollup]).toMatchObject({ type: "formula" });
    for (const { body } of [row, reports]) expect(body).not.toContain(`${SECRET} option of B`);
  });
});

it("a part comes without the steps of buttons, in the browser, in the copy of one row and as a device asks for a button", async () => {
  await t.followProjects();
  const button = { label: "Go", color: "blue", steps: [{ type: "update_row", values: { [t.column.project]: t.page.b } }, { type: "open", url: `https://example.test/${SECRET}` }] };
  const id = ok(await t.client.O.post(`${items()}/properties`, { name: "Go", type: "button", config: { button } })).property.id;
  for (const [who, row] of [["S", t.page.alone], ["E", t.page.inA]] as const) {
    const headers = await t.device(who);
    const query = new URLSearchParams({ kind: "column", databaseId: t.page.items, rowId: row, propertyId: id });
    const answers = [await t.client[who].get(`${items()}/rows/${row}`), await app.inject({ method: "GET", url: `/api/mobile/v1/actions/revisions?${query}`, headers })];
    if (who === "E") answers.push(await t.client.E.get(`${items()}?page=${t.page.a}&block=v`));
    const bodies = answers.map((one) => (ok(one), one.body));
    bodies.push(JSON.stringify([...(await collect(deviceDatabase(app, headers), { databaseId: t.page.items, rowId: row })).frames.values()]));
    for (const body of bodies) {
      expect(body).toContain('"label":"Go"');
      expect(body).not.toContain("example.test");
      expect(body).not.toContain(t.page.b);
    }
  }
});
