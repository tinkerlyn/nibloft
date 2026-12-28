import { randomBytes, randomUUID } from "node:crypto";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mobileCommandResultsSchema, type DatabaseData, type DatabaseProperty, type DatabaseRow } from "@nibloft/shared";
import type { NumberingPreview } from "@nibloft/shared/property-meanings";
import { rowKeyText } from "@nibloft/shared/row-keys";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databaseCsv, databaseJson } from "../src/export.js";
import { canReadAs, wholeOrNothing } from "../src/databases.js";
import { computingOutside } from "../src/formula-turns.js";
import { addKeys } from "../src/item-keys.js";
import { projectDatabase, selectionAccess } from "../src/mobile/database/projection.js";
import { refreshCellsText } from "../src/search-index.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** "Number per project" of an ID column: WEB-1, WEB-2, APP-1. */

let app: FastifyInstance;
let boris: Client;
let space: string;
let items: string;
let projects: string;
/** The columns: ID, project and, of the projects, key and the list of items. */
let ref: string;
let project: string;
let key: string;
let list: string;
let web: string;
let mobile: string;

const ok = <T = any>(res: LightMyRequestResponse, status = 200): T => {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
};
const url = (rest = "", id = items) => `/api/databases/${id}${rest}`;
const newDatabase = async (title: string) => ok(await boris.post("/api/databases", { workspaceId: space, parentId: null, title })).database.id as string;
const column = async (type: string, config = {}, id = items, twoWay = false, name = `${type} ${randomUUID().slice(0, 4)}`) =>
  ok(await boris.post(url("/properties", id), { name, type, config, twoWay })).property as { id: string; config: Record<string, any> };
const add = async (values: Record<string, unknown> = {}, id = items, title = "") =>
  ok(await boris.post(url("/rows", id), { title, values })).row as DatabaseRow;
const edit = (id: string, values: Record<string, unknown>, database = items) => boris.patch(url(`/rows/${id}`, database), { values });
const trash = async (id: string) => ok(await boris.delete(`/api/pages/${id}`));
const purge = async (id: string) => (await trash(id), ok(await boris.delete(`/api/pages/${id}/permanent`)));
const load = async (id = items, who = boris) => ok(await who.get(url("", id))).database as DatabaseData;
const mean = (input: Record<string, unknown>, propId = ref, id = items) => boris.put(url(`/properties/${propId}/meaning`, id), input);
const by = (extra = {}) => ({ relationPropertyId: project, keyPropertyId: key, ...extra });
const switchOn = async (extra: Record<string, unknown> = {}) => ok(await mean({ numberBy: by(), ...extra }));
/** What each row shows, in the order the rows were made. */
const texts = async (who = boris) => (await load(items, who)).rows.map((r) => r.keys?.[ref] ?? r.values[ref]);
const textOf = async (id: string) => {
  const row = (await load()).rows.find((r) => r.id === id)!;
  return row.keys?.[ref] ?? row.values[ref];
};
const raw = () => app.db.$client;
const stored = (pageId: string) =>
  raw().prepare("SELECT key, current FROM item_keys WHERE property_id = ? AND page_id = ? ORDER BY current DESC, key").all(ref, pageId) as {
    key: string;
    current: number;
  }[];
const keysOf = (pageId: string) => stored(pageId).map((k) => (k.current ? k.key : `(${k.key})`));
const preview = async (query: Record<string, string> = by()) =>
  ok<NumberingPreview>(await boris.get(url(`/properties/${ref}/numbering?${new URLSearchParams(query)}`)));

/** The text of a row, as every place that shows an ID has it. */
const shownIn = ({ properties }: Pick<DatabaseData, "properties">, row: Pick<DatabaseRow, "values" | "keys">) =>
  rowKeyText(properties.find((p) => p.id === ref)!.config, row.values[ref], row.keys?.[ref]);
const shownOn = async (id: string) => {
  const data = await load();
  return shownIn(
    data,
    data.rows.find((row) => row.id === id)!,
  );
};

const titleColumn = (properties: DatabaseProperty[]) => properties.find((p) => p.type === "title")!.id;
/** Sends commands as an iPad does. */
async function device() {
  const anon = new Client(app);
  const headers = bearer((await signInDevice(anon, boris)).access_token);
  const { incarnation } = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark;
  return async (type: string, payload: Record<string, unknown>, expected: object = { outcome: "applied" }, on?: Record<string, string>) => {
    const [clock, entropy] = [Date.now().toString(16).padStart(12, "0"), randomBytes(9).toString("hex")];
    const id = `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
    const { fields } = on
      ? ok(await anon.request("GET", `/api/mobile/v1/commands/revisions?${new URLSearchParams({ id: payload.id as string, ...on })}`, undefined, headers))
      : { fields: {} };
    const base = fields.property ? { property: fields.property.revision } : {};
    const command = { id, type, base, dependsOn: [], payload };
    const answer = await anon.post("/api/mobile/v1/commands", { incarnation, commands: [command] }, headers);
    expect(mobileCommandResultsSchema.parse(ok(answer)).outcomes).toMatchObject([expected]);
  };
}

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  space = await boris.personalWorkspace();
  items = await newDatabase("Items");
  projects = await newDatabase("Projects");
  key = (await column("text", {}, projects, false, "Key")).id;
  ref = (await column("unique_id", { prefix: "TASK" }, items, false, "Ref")).id;
  const relation = await column("relation", { databaseId: projects }, items, true, "Project");
  project = relation.id;
  list = relation.config.twinPropertyId;
  web = (await add({ [key]: "web" }, projects, "Website")).id;
  mobile = (await add({ [key]: "APP" }, projects, "App")).id;
});
afterEach(() => app.close());

describe("each project counts for itself", () => {
  it("WEB-1, WEB-2, APP-1", async () => {
    await switchOn();
    for (const p of [web, web, mobile]) await add({ [project]: [p] });
    expect(await texts()).toEqual(["WEB-1", "WEB-2", "APP-1"]);
    // Typed in small letters, stored in capitals; the relation takes one entry; the key column has its meaning.
    expect((await load(projects)).rows.map((r) => r.values[key])).toEqual(["WEB", "APP"]);
    const { properties } = await load();
    expect(properties.find((p) => p.id === project)!.config.single).toBe(true);
    expect(properties.find((p) => p.id === ref)!.config.numberBy).toEqual(by());
    expect((await load(projects)).properties.find((p) => p.id === key)!.config.meaning).toEqual(["number.key"]);
  });

  it("never uses a number again, not even that of the newest row deleted for good", async () => {
    await add();
    const plain = await add();
    await purge(plain.id);
    expect((await add()).values[ref]).toBe(3);
    await switchOn({ numberBy: by({ prefix: "GEN" }) });
    for (const [values, next] of [
      [{ [project]: [web] }, "WEB"],
      [{}, "GEN"],
    ] as const) {
      const newest = await add(values);
      const text = (await textOf(newest.id)) as string;
      await purge(newest.id);
      expect(await textOf((await add(values)).id)).toBe(`${next}-${Number(text.split("-")[1]) + 1}`);
    }
  });

  it("when many are added at once by two people", async () => {
    const camille = await inviteUser(app, boris, { name: "Camille", email: "camille@example.com", password: "password-camille" });
    for (const id of [items, projects]) ok(await boris.put(`/api/pages/${id}/shares`, { userId: await camille.id(), role: "editor" }));
    await switchOn();
    await Promise.all(
      Array.from({ length: 16 }, async (_, i) => ok(await (i % 2 ? boris : camille).post(url("/rows"), { values: { [project]: [i % 4 < 2 ? web : mobile] } }))),
    );
    expect((await texts()).sort()).toEqual([...Array.from({ length: 8 }, (_, i) => `APP-${i + 1}`), ...Array.from({ length: 8 }, (_, i) => `WEB-${i + 1}`)]);
  });

  it("whichever way the project is set", async () => {
    await switchOn();
    const [onWeb, fromProject, byButton] = [await add(), await add(), await add()];
    ok(await edit(onWeb.id, { [project]: [web] }));
    ok(await edit(web, { [list]: [onWeb.id, fromProject.id] }, projects));
    expect([await textOf(onWeb.id), await textOf(fromProject.id)]).toEqual(["WEB-1", "WEB-2"]);
    const button = (await column("button", { button: { label: "To the website", steps: [{ type: "update_row", values: { [project]: web } }] } })).id;
    ok(
      await boris.post("/api/buttons/run", { now: "2026-11-02T10:00", source: { kind: "column", databaseId: items, propertyId: button, rowId: byButton.id } }),
    );
    expect(await textOf(byButton.id)).toBe("WEB-3");
    ok(await boris.post(url("/import"), { csv: "Name,Project\nFrom a file,App\nAnother,App" }));
    expect((await texts()).slice(3)).toEqual(["APP-1", "APP-2"]);
    const send = await device();
    const id = randomUUID();
    await send("row.create", { id, databaseId: items, title: "Offline", values: {} });
    expect(await textOf(id)).toBeNull();
    ok(await edit(id, { [project]: [mobile] }));
    expect(await textOf(id)).toBe("APP-3");
  });

  it("an item moved to another project gets a key there and its old one back when it returns", async () => {
    await switchOn();
    await add({ [project]: [web] });
    const item = await add({ [project]: [web] });
    ok(await edit(item.id, { [project]: [mobile] }));
    expect(await textOf(item.id)).toBe("APP-1");
    expect(keysOf(item.id)).toEqual(["APP-1", "(WEB-2)"]);
    // Neither key is given to another row.
    await add({ [project]: [web] });
    expect((await texts()).at(-1)).toBe("WEB-3");
    ok(await edit(item.id, { [project]: [web] }));
    expect(keysOf(item.id)).toEqual(["WEB-2", "(APP-1)"]);
    // Added on the side of the other project: moved, never in two.
    ok(await edit(mobile, { [list]: [item.id] }, projects));
    expect(await textOf(item.id)).toBe("APP-1");
    const { rows } = await load();
    expect(rows.find((r) => r.id === item.id)!.values[project]).toEqual([mobile]);
    expect((await edit(item.id, { [project]: [web, mobile] })).json().error).toBe("one_entry");
    // Without a project it keeps the last one.
    ok(await edit(item.id, { [project]: [] }));
    expect(await textOf(item.id)).toBe("APP-1");
  });

  it("a project in the trash, restored, or deleted for good leaves the keys as they are", async () => {
    await switchOn();
    const item = await add({ [project]: [web] });
    await trash(web);
    expect(await textOf(item.id)).toBe("WEB-1");
    ok(await boris.patch(url(`/rows/${item.id}`), { title: "Renamed" }));
    expect(await textOf(item.id)).toBe("WEB-1");
    ok(await boris.post(`/api/pages/${web}/restore`));
    expect(await textOf((await add({ [project]: [web] })).id)).toBe("WEB-2");
    await purge(web);
    expect(await texts()).toEqual(["WEB-1", "WEB-2"]);
    // The key is free for another project, which goes on after the numbers there were.
    const again = await add({ [key]: "WEB" }, projects, "Website 2");
    expect(await textOf((await add({ [project]: [again.id] })).id)).toBe("WEB-3");
  });

  it("an item restored after its project changed hands gets a key", async () => {
    const item = await add({ [project]: [web] });
    await trash(item.id);
    await switchOn();
    expect(keysOf(item.id)).toEqual(["1", "(TASK-1)"]);
    ok(await boris.post(`/api/pages/${item.id}/restore`));
    expect(await textOf(item.id)).toBe("WEB-1");
  });
});

describe("the keys of projects", () => {
  it("are checked when they are written", async () => {
    await switchOn();
    const error = async (id: string, value: string | null) => (await edit(id, { [key]: value }, projects)).json().error;
    expect(await error(web, "app")).toBe("project_key_taken");
    expect(await error(web, "W-1")).toBe("project_key_format");
    // Free as long as no row shows it.
    ok(await edit(web, { [key]: "site" }, projects));
    await add({ [project]: [web] });
    expect(await texts()).toEqual(["SITE-1"]);
    expect(await error(web, "WEB")).toBe("project_key_used");
    expect(await error(web, null)).toBe("project_key_used");
    expect((await boris.post(url("/rows", projects), { values: { [key]: "SITE" } })).json().error).toBe("project_key_taken");
    // Everything else on the project can still change, and the same key can be written again.
    ok(await boris.patch(url(`/rows/${web}`, projects), { title: "Site", values: { [key]: "site" } }));
    expect(raw().prepare("SELECT json_extract(props, ?) FROM pages WHERE id = ?").pluck().get(`$."${key}"`, web)).toBe("SITE");
  });

  it("can't be the prefix of rows without a project, also not in a project written together with its items", async () => {
    await switchOn({ numberBy: by({ prefix: "GEN" }) });
    const item = await add();
    const made = await boris.post(url("/rows", projects), { title: "General", values: { [key]: "GEN", [list]: [item.id] } });
    expect([made.statusCode, made.json().error]).toEqual([400, "project_key_taken"]);
    expect([await textOf(item.id), keysOf(item.id)]).toEqual(["GEN-1", ["GEN-1"]]);
  });

  it("in a CSV are checked too: nothing of a file with one that can't be used is imported", async () => {
    await switchOn();
    const refused = await boris.post(url("/import", projects), { csv: "Name,Key\nGood,GOOD\nBad,not a key" });
    expect([refused.statusCode, refused.json().error]).toEqual([400, "project_key_format"]);
    expect((await load(projects)).rows).toHaveLength(2);
    ok(await boris.post(url("/import", projects), { csv: "Name,Key\nGood,good\nNone," }));
    expect((await load(projects)).rows.slice(2).map((r) => r.values[key])).toEqual(["GOOD", null]);
  });

  it("one that gets its key later gives it to the rows it has", async () => {
    const later = (await add({}, projects, "Later")).id;
    await switchOn();
    const [first, second] = [await add({ [project]: [later] }), await add({ [project]: [later] })];
    expect([await textOf(first.id), await textOf(second.id)]).toEqual([null, null]);
    ok(await edit(later, { [key]: "LATE" }, projects));
    expect([await textOf(first.id), await textOf(second.id)]).toEqual(["LATE-1", "LATE-2"]);
  });

  it("aren't taken over by a copy of the project, and a copied item counts on", async () => {
    await switchOn();
    const item = await add({ [project]: [web] });
    const copy = ok(await boris.post(url(`/rows/${web}/duplicate`, projects), {}));
    const { rows } = await load(projects);
    expect(rows.find((r) => r.id === (copy.row?.id ?? copy.id))!.values[key]).toBeNull();
    const twin = ok(await boris.post(url(`/rows/${item.id}/duplicate`), {}));
    expect(await textOf(twin.row?.id ?? twin.id)).toBe("WEB-2");
  });
});

describe("switching it on and off", () => {
  it("over rows that are there, with a next number, and off again", async () => {
    const made = [
      await add({ [project]: [web] }),
      await add({ [project]: [mobile] }),
      await add({ [project]: [web] }),
      await add(),
      await add({ [project]: [web] }),
    ];
    const before = await texts();
    const shown = await preview();
    expect(shown).toMatchObject({ several: 0, total: 2, without: { items: 1, given: 0 } });
    expect(shown.projects.map(({ key, items, given, next }) => [key, items, given, next])).toEqual([
      ["WEB", 3, 3, 1],
      ["APP", 1, 1, 1],
    ]);
    await switchOn({ next: { [web]: 101 } });
    expect(await texts()).toEqual(["WEB-101", "APP-1", "WEB-102", 4, "WEB-103"]);
    expect(await textOf((await add({ [project]: [web] })).id)).toBe("WEB-104");
    // The text it showed is kept as a former key.
    expect(keysOf(made[0]!.id)).toEqual(["WEB-101", "(1)", "(TASK-1)"]);
    expect((await mean({ next: { [web]: 100 } })).json().error).toBe("next_number_low");
    ok(await mean({ next: { [web]: 200 } }));
    expect((await preview({})).projects[0]).toMatchObject({ key: "WEB", items: 4, given: 0, next: 200 });

    ok(await mean({ numberBy: null }));
    expect(await texts()).toEqual([...before, 6]);
    expect((await load()).rows.every((r) => !r.keys)).toBe(true);
    expect((await load(projects)).properties.find((p) => p.id === key)!.config.meaning).toBeUndefined();
    // On once more: the keys from before.
    await switchOn();
    expect(await texts()).toEqual(["WEB-101", "APP-1", "WEB-102", 4, "WEB-103", "WEB-104"]);
  });

  it("rows without a project count with a prefix of their own, and keep the texts they had with it", async () => {
    for (const p of [[], [web], []]) await add({ [project]: p });
    expect((await preview({ ...by(), prefix: "TASK" })).without).toEqual({ items: 2, given: 0, next: 4 });
    await switchOn({ numberBy: by({ prefix: "TASK" }) });
    expect(await texts()).toEqual(["TASK-1", "WEB-1", "TASK-3"]);
    const next = await add();
    expect(await textOf(next.id)).toBe("TASK-4");
    ok(await edit(next.id, { [project]: [web] }));
    ok(await edit(next.id, { [project]: [] }));
    expect(await textOf(next.id)).toBe("WEB-2");
  });

  it("rows that counted on with the prefix of the column keep these numbers when it is switched off", async () => {
    const [a, b] = [await add(), await add({ [project]: [web] })];
    await switchOn({ numberBy: by({ prefix: "TASK" }) });
    const c = await add();
    const shown = async () => [await shownOn(a.id), await shownOn(b.id), await shownOn(c.id)];
    expect(await shown()).toEqual(["TASK-1", "WEB-1", "TASK-3"]);
    ok(await mean({ numberBy: null }));
    expect(await shown()).toEqual(["TASK-1", "TASK-2", "TASK-3"]);
    ok(await edit(b.id, { [project]: [] }));
    await switchOn({ numberBy: by({ prefix: "TASK" }) });
    const d = await add({ [project]: [web] });
    const e = await add();
    ok(await mean({ numberBy: null }));
    // `d` never had a number of the column; `e` has the one it was shown with.
    expect([await shownOn(d.id), await shownOn(e.id)]).toEqual(["TASK-5", "TASK-4"]);
    expect(await shownOn((await add()).id)).toBe("TASK-6");
    await switchOn({ numberBy: by({ prefix: "TASK" }) });
    expect([await shownOn(d.id), await shownOn(e.id)]).toEqual(["WEB-2", "TASK-4"]);
  });

  it("a prefix with small letters is the same key in capitals", async () => {
    ok(await boris.patch(url(`/properties/${ref}`), { config: { prefix: "Task" } }));
    const rows = [await add({ [project]: [web] }), await add(), await add({ [project]: [web] }), await add()];
    expect(await shownOn(rows[1]!.id)).toBe("Task-2");
    expect((await preview({ ...by(), prefix: "TASK" })).without).toEqual({ items: 2, given: 0, next: 5 });
    await switchOn({ numberBy: by({ prefix: "TASK" }) });
    expect(await texts()).toEqual(["WEB-1", "TASK-2", "WEB-2", "TASK-4"]);
    expect(keysOf(rows[0]!.id)).toEqual(["WEB-1", "(1)", "(TASK-1)"]);
    ok(await mean({ numberBy: null }));
    expect(await texts()).toEqual([1, 2, 3, 4]);
  });

  it("says which project has the prefix of the column as its key", async () => {
    await add();
    expect(await preview()).not.toHaveProperty("replacing");
    await add({ [key]: "Task" }, projects, "Chores");
    expect((await preview()).replacing).toBe("Chores");
    await switchOn();
    expect(await preview({})).not.toHaveProperty("replacing");
  });

  it("takes no other key column while rows have keys from this one", async () => {
    const other = (await column("text", {}, projects, false, "Short")).id;
    for (const [id, name] of [
      [web, "SITE"],
      [mobile, "PHONE"],
    ] as const)
      ok(await edit(id, { [other]: name }, projects));
    await switchOn();
    const change = () => mean({ numberBy: by({ keyPropertyId: other }) });
    // Without a key of a project there is nothing to renumber.
    ok(await change());
    await switchOn();
    await add({ [project]: [web] });
    const refused = await change();
    expect([refused.statusCode, refused.json().error, refused.json().message]).toEqual([409, "project_key_used", expect.stringContaining("WEB")]);
    const query = new URLSearchParams(by({ keyPropertyId: other }));
    expect((await boris.get(url(`/properties/${ref}/numbering?${query}`))).json().error).toBe("project_key_used");
    expect(await texts()).toEqual(["WEB-1"]);
    // Paused, one has to be chosen again.
    ok(await boris.delete(url(`/properties/${key}`, projects)));
    ok(await change());
    expect(await texts()).toEqual(["SITE-1"]);
  });

  it("what is given is what the preview said", async () => {
    for (const p of [web, mobile, web, null, web, null]) await add({ [project]: p ? [p] : [] });
    const said = await preview({ ...by(), prefix: "GEN" });
    await switchOn({ numberBy: by({ prefix: "GEN" }) });
    const after = await texts();
    for (const { key, given, next } of [...said.projects, { key: "GEN", ...said.without }])
      expect(after.filter((text) => String(text).startsWith(`${key}-`))).toEqual(Array.from({ length: given }, (_, i) => `${key}-${next! + i}`));
    expect((await preview({})).projects.map((p) => [p.given, p.next])).toEqual([
      [0, 4],
      [0, 2],
    ]);
  });

  it("is refused with a list where the rows don't fit", async () => {
    const both = await add({ [project]: [web, mobile] }, items, "Both");
    const refused = await mean({ numberBy: by() });
    expect([refused.statusCode, refused.json().error, refused.json().rows]).toEqual([409, "several_entries", [{ id: both.id, title: "Both", entries: 2 }]]);
    expect((await preview()).several).toBe(1);
    const bad = await add({ [key]: "WEB" }, projects, "Twice");
    const worse = await add({ [key]: "Not a key" }, projects, "Wrong");
    const unfit = await mean({ numberBy: by(), keep: "first" });
    expect([unfit.statusCode, unfit.json().error]).toEqual([409, "project_keys_unfit"]);
    expect(unfit.json().rows).toEqual([
      { id: bad.id, title: "Twice", key: "WEB", problem: "taken" },
      { id: worse.id, title: "Wrong", key: "Not a key", problem: "format" },
    ]);
    expect((await preview()).projects.slice(0, 2).map((p) => p.problem)).toEqual(["taken", "format"]);
    // Nothing was changed by what was refused.
    expect((await load()).properties.find((p) => p.id === project)!.config.single).toBeUndefined();
    for (const id of [bad.id, worse.id]) ok(await edit(id, { [key]: null }, projects));
    expect((await mean({ numberBy: by({ prefix: "WEB" }), keep: "first" })).json().error).toBe("project_keys_unfit");
    ok(await mean({ numberBy: by(), keep: "first" }));
    expect(await texts()).toEqual(["WEB-1"]);
  });

  it("by a device, with the same checks", async () => {
    await add({ [project]: [web] });
    const send = await device();
    const set = (settings: Record<string, unknown>, expected?: object) =>
      send("property.setMeaning", { id: ref, databaseId: items, ...settings }, expected, { kind: "property", databaseId: items });
    await set({ numberBy: by(), next: { [web]: 7 } });
    expect(await texts()).toEqual(["WEB-7"]);
    await set({ next: { [web]: 3 } }, { outcome: "refused" });
    await set({ next: { [web]: 20 } });
    expect(await textOf((await add({ [project]: [web] })).id)).toBe("WEB-20");
    await set({ numberBy: null });
    expect(await texts()).toEqual([1, 2]);
  });

  it("beside kinds of links, whose columns it leaves alone and that leave it alone", async () => {
    const structure = (input: Record<string, unknown>) => boris.put(url("/structure"), input);
    ok(await structure({ subItems: true, dependencies: true, duplicates: true, related: true }));
    const [first, second] = [await add({ [project]: [web] }), await add({ [project]: [web] })];
    const kindOf = (data: DatabaseData, role: string) => data.properties.find((p) => p.config.role === role)!.id;
    const before = await load();
    const [parent, children, related] = ["parent", "children", "related"].map((role) => kindOf(before, role));
    ok(await edit(second.id, { [parent!]: [first.id], [related!]: [first.id] }));
    await switchOn();
    expect(await texts()).toEqual(["WEB-1", "WEB-2"]);
    const roles = (data: DatabaseData) => data.properties.flatMap((p) => (p.config.role ? [[p.id, p.config]] : []));
    const after = await load();
    expect(roles(after)).toEqual(roles(before));
    expect(after.rows[0]!.values).toMatchObject({ [children!]: [second.id], [related!]: [second.id] });

    // The project column leads to another database: it can't become a kind of link, and stays what it is.
    const config = (data: DatabaseData, id: string) => data.properties.find((p) => p.id === id)!.config;
    ok(await structure({ related: false }));
    for (const role of ["related", "parent"]) {
      const refused = await structure({ adopt: { propertyId: project, role } });
      expect([refused.statusCode, refused.json().error]).toEqual([400, "link_unfit"]);
    }
    const still = await load();
    for (const id of [project, ref]) expect(config(still, id)).toEqual(config(after, id));
    // One within the database can, and the rows it rewrites keep their keys.
    const own = (await column("relation", { databaseId: items })).id;
    ok(await edit(first.id, { [own]: [second.id] }));
    ok(await structure({ adopt: { propertyId: own, role: "related" } }));
    const adopted = await load();
    expect(adopted.rows[1]!.values[own]).toEqual([first.id]);
    expect(await texts()).toEqual(["WEB-1", "WEB-2"]);
    // A kind of link gives no projects: its rows are those of the same database.
    expect((await mean({ numberBy: by({ relationPropertyId: own }) })).statusCode).toBe(400);
    ok(await mean({ numberBy: null }));
    expect(await texts()).toEqual([1, 2]);
  });

  it("pauses in another space than the projects", async () => {
    await switchOn();
    const item = await add({ [project]: [web] });
    const other = ok(await boris.post("/api/workspaces", { name: "Elsewhere" })).workspace.id as string;
    const home = space;
    ok(await boris.post(`/api/pages/${items}/move`, { workspaceId: other, parentId: null }));
    expect(await textOf(item.id)).toBe("WEB-1");
    expect(await textOf((await add()).id)).toBeNull();
    expect(await preview({})).toMatchObject({ paused: "relation" });
    ok(await boris.post(`/api/pages/${items}/move`, { workspaceId: home, parentId: null }));
    expect(await textOf(item.id)).toBe("WEB-1");
  });

  it("only takes columns that fit", async () => {
    const text = (await column("text")).id;
    expect((await mean({ numberBy: by({ relationPropertyId: text }) })).statusCode).toBe(400);
    expect((await mean({ numberBy: by({ keyPropertyId: "none" }) })).statusCode).toBe(404);
    expect((await mean({ numberBy: by() }, text)).statusCode).toBe(400);
    expect((await mean({ next: { [web]: 5 } })).statusCode).toBe(400);
    // Set in its own way only.
    ok(await boris.patch(url(`/properties/${ref}`), { config: { prefix: "TASK", numberBy: by() } }));
    expect((await load()).properties.find((p) => p.id === ref)!.config.numberBy).toBeUndefined();
  });

  it("pauses without the project column: the keys stay, and a new column gives every row one", async () => {
    await switchOn();
    const [first, second] = [await add({ [project]: [web] }), await add({ [project]: [mobile] })];
    ok(await boris.delete(url(`/properties/${project}`)));
    expect(await texts()).toEqual(["WEB-1", "APP-1"]);
    expect(await textOf((await add()).id)).toBeNull();
    expect(await preview({})).toMatchObject({ paused: "relation", projects: [] });
    const relation = await column("relation", { databaseId: projects }, items, true);
    project = relation.id;
    const third = (await load()).rows[2]!;
    ok(await edit(first.id, { [project]: [mobile] }));
    ok(await edit(second.id, { [project]: [mobile] }));
    ok(await edit(third.id, { [project]: [mobile] }));
    await switchOn();
    expect(await texts()).toEqual(["APP-2", "APP-1", "APP-3"]);
    expect(keysOf(first.id)).toContain("(WEB-1)");
  });

  it("pauses with more than one entry allowed, and goes on once it is one again", async () => {
    await switchOn();
    ok(await mean({ single: false }, project));
    const item = await add({ [project]: [web] });
    expect(await textOf(item.id)).toBeNull();
    ok(await mean({ single: true }, project));
    expect(await textOf(item.id)).toBe("WEB-1");
  });

  it("a column that becomes a text keeps the keys as texts", async () => {
    await switchOn();
    await add({ [project]: [web] });
    ok(await boris.patch(url(`/properties/${ref}`), { type: "text" }));
    expect((await load()).rows[0]!.values[ref]).toBe("WEB-1");
    expect((await load(projects)).properties.find((p) => p.id === key)!.config.meaning).toBeUndefined();
    ok(await boris.patch(url(`/properties/${ref}`), { type: "unique_id" }));
    expect(await texts()).toEqual([1]);
  });
});

describe("where a key is shown", () => {
  beforeEach(async () => {
    await switchOn();
    for (const p of [web, web, mobile]) await add({ [project]: [p] }, items, "Item");
  });

  it("filters, sorting, formulas and rollups", async () => {
    const formula = (await column("formula", { expression: 'concat("#", prop("Ref"))' })).id;
    const rollup = (await column("rollup", { relationPropertyId: list, targetPropertyId: ref, rollupFunction: "show_original" }, projects)).id;
    for (let i = 0; i < 9; i++) await add({ [project]: [web] });
    const query = async (config: Record<string, unknown>) => (ok(await boris.post(url("/query"), config)).rows as DatabaseRow[]).map((r) => r.keys![ref]);
    const filter = (operator: string, value: string) => query({ filters: [{ propertyId: ref, operator, value }] });
    expect(await filter("is", "web-2")).toEqual(["WEB-2"]);
    expect(await filter("starts_with", "APP")).toEqual(["APP-1"]);
    // Conditions on the number, as they were saved before, still compare the number.
    expect(await filter("eq", "1")).toEqual(["WEB-1", "APP-1"]);
    expect(await query({ sorts: [{ propertyId: ref, direction: "asc" }] })).toEqual(["APP-1", ...Array.from({ length: 11 }, (_, i) => `WEB-${i + 1}`)]);
    expect((await load()).rows[0]!.values[formula]).toMatchObject({ value: "#WEB-1" });
    expect((await load(projects)).rows[1]!.values[rollup]).toMatchObject({ values: ["APP-1"] });
  });

  it("the row alone, the relation of another database, exports and the search", async () => {
    const [first] = (await load()).rows;
    const notes = await newDatabase("Notes");
    const link = (await column("relation", { databaseId: items }, notes)).id;
    await add({ [link]: [first!.id] }, notes, "Note");
    expect((await load(notes)).related[first!.id]).toMatchObject({ title: "Item", keys: { [ref]: "WEB-1" } });
    refreshCellsText(app.db);
    expect(raw().prepare("SELECT cells_text FROM pages WHERE id = ?").pluck().get(first!.id)).toContain("Ref: WEB-1");
    // One that stayed behind isn't found by everybody who may read the row.
    ok(await edit(first!.id, { [project]: [] }));
    refreshCellsText(app.db);
    expect(raw().prepare("SELECT cells_text FROM pages WHERE id = ?").pluck().get(first!.id)).not.toContain("WEB-1");
  });

  it("a button's texts, an agent's answers and the export", async () => {
    const [first] = (await load()).rows;
    const config = { label: "Name", steps: [{ type: "update_row", values: { [titleColumn((await load()).properties)]: "{{row.Ref}} by a button" } }] };
    const button = (await column("button", { button: config })).id;
    ok(await boris.post("/api/buttons/run", { now: "2026-11-02T10:00", source: { kind: "column", databaseId: items, propertyId: button, rowId: first!.id } }));
    expect((await load()).rows[0]!.title).toBe("WEB-1 by a button");
    const token = ok(await boris.post("/api/tokens", { name: "Agent", workspaceIds: [space], readOnly: false, expiresInDays: null })).token;
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const agent = new McpClient({ name: "test", version: "1.0.0" });
    await agent.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const said = (await agent.callTool({ name: "query_database", arguments: { databaseId: items } })).content as { text: string }[];
    expect(JSON.parse(said[0]!.text).rows.map((r: { values: Record<string, unknown> }) => r.values.Ref)).toEqual(["WEB-1", "WEB-2", "APP-1"]);
    const list = (await agent.callTool({ name: "query_database", arguments: { databaseId: projects } })).content as { text: string }[];
    expect(JSON.stringify(JSON.parse(list[0]!.text))).toContain('"key":"WEB-1"');
    await agent.close();
    const data = await load();
    expect(databaseCsv(data)).toContain("WEB-2");
    expect(JSON.stringify(databaseJson(data))).toContain("APP-1");
  });

  it("a public page: the keys of the columns it shows, and nothing of where they come from", async () => {
    const [first] = (await load()).rows;
    const visit = async (id: string) => {
      const { link } = ok(await boris.put(`/api/pages/${id}/public-link`, {}));
      return ok(await new Client(app).get(`/api/public/${link.token ?? link.url.split("/").pop()}/databases/${id}`)).database as DatabaseData;
    };
    const shown = await visit(items);
    expect(shown.rows.map((r) => r.keys?.[ref])).toEqual(["WEB-1", "WEB-2", "APP-1"]);
    expect(shown.properties.find((p) => p.id === ref)!.config.numberBy).toBeUndefined();
    // A key left behind names a project visitors know nothing of.
    ok(await edit(first!.id, { [project]: [] }));
    expect((await visit(items)).rows.map((r) => r.keys?.[ref])).toEqual([undefined, "WEB-2", "APP-1"]);
    // Nor one made up from the prefix the column had before: TASK-1 was the text of another number.
    const visited = await visit(items);
    expect(visited.rows.map((row) => shownIn(visited, row))).toEqual(["1", "WEB-2", "APP-1"]);
    const view = (await load()).views[0]!;
    ok(await boris.patch(url(`/views/${view.id}`), { config: { columns: [{ propertyId: ref, hidden: true }] } }));
    const hidden = await visit(items);
    expect(JSON.stringify(hidden)).not.toContain("WEB-2");
  });

  it("the copy of a device", async () => {
    const [first] = (await load()).rows;
    await add({ [list]: [] }, projects, "Third");
    const userId = await boris.id();
    const read = (databaseId: string) =>
      computingOutside(() => projectDatabase(app.db, userId, { databaseId }, selectionAccess(app.db, userId, { databaseId }), Date.now())).frames;
    const row = read(items).find((f) => f.type === "row" && f.row.id === first!.id);
    expect(row).toMatchObject({ row: { keys: { [ref]: "WEB-1" }, values: { [ref]: 1 } } });
    const related = read(projects).find((f) => f.type === "relatedRow" && f.raw.id === first!.id)!;
    expect(related).toMatchObject({ raw: { keys: { [ref]: "WEB-1" } }, label: { title: "Item" } });
    expect((related as { label: object }).label).not.toHaveProperty("keys");
  });

  it("a copied database keeps the keys and counts on by itself", async () => {
    const moved = (await load()).rows[0]!;
    ok(await edit(moved.id, { [project]: [mobile] }));
    const copy = ok(await boris.post(`/api/pages/${items}/duplicate`, {})).page.id as string;
    const data = await load(copy);
    const id = data.properties.find((p) => p.type === "unique_id")!.id;
    const relation = data.properties.find((p) => p.type === "relation")!.id;
    expect(data.rows.map((r) => r.keys?.[id]).sort()).toEqual(["APP-1", "APP-2", "WEB-2"]);
    await add({ [relation]: [web] }, copy);
    expect((await load(copy)).rows.map((r) => r.keys?.[id])).toContain("WEB-3");
    expect(await textOf((await add({ [project]: [web] })).id)).toBe("WEB-3");
  });
});

describe("somebody without access", () => {
  it("gets a key left behind only with the project it names", async () => {
    await switchOn();
    const [stays, left] = [await add({ [project]: [web] }), await add({ [project]: [web] })];
    ok(await edit(left.id, { [project]: [] }));
    const { properties, rows } = await load();
    // Somebody who reads single rows of the databases, and those of the projects given.
    const seen = (whole: boolean, ...readable: string[]) => {
      const some = rows.map(({ id, values }) => ({ id, values }) as DatabaseRow);
      const reader = wholeOrNothing(() => true);
      addKeys(
        app.db,
        properties,
        some,
        whole
          ? reader
          : Object.assign(reader, { row: (_: string, id: string) => readable.includes(id), grants: () => "a part", page: (id: string) => readable.includes(id) }),
      );
      return some.map((row) => row.keys?.[ref]);
    };
    expect(rows.map((r) => r.id)).toEqual([stays.id, left.id]);
    expect(seen(true)).toEqual(["WEB-1", "WEB-2"]);
    expect(seen(false, web)).toEqual(["WEB-1", "WEB-2"]);
    expect(seen(false, mobile)).toEqual(["WEB-1", undefined]);
    // A project that is gone can't be read by anybody.
    raw().prepare("UPDATE item_keys SET project_id = NULL WHERE page_id = ?").run(left.id);
    expect(seen(false, web)).toEqual(["WEB-1", undefined]);
  });

  describe("with a single row", () => {
    let emma: Client;
    const share = async (pageId: string) => ok(await boris.put(`/api/pages/${pageId}/shares`, { userId: await emma.id(), role: "viewer" }));
    const read = async (id: string, databaseId = items) =>
      ok(await emma.get(url(`/rows/${id}`, databaseId))) as Pick<DatabaseData, "properties" | "related"> & { row: DatabaseRow };
    /** What her iPad gets of the row. */
    const copy = async (rowId: string, databaseId = items) => {
      const [userId, selection] = [await emma.id(), { databaseId, rowId }];
      return computingOutside(() => projectDatabase(app.db, userId, selection, selectionAccess(app.db, userId, selection), Date.now())).frames;
    };
    beforeEach(async () => {
      emma = await inviteUser(app, boris, { name: "Emma", email: "emma@example.com", password: "password-emma" });
      await switchOn();
    });

    /** An item that lost its project: it still shows WEB-1, a key of Website. */
    const leftBehind = async () => {
      const item = await add({ [project]: [web] });
      ok(await edit(item.id, { [project]: [] }));
      await share(item.id);
      return item;
    };
    /** Whether the key is beside her row, and whether she finds the row by it: one rule for both. */
    const getsKey = async (id: string) => [(await read(id)).row.keys?.[ref] ?? null, (await emma.get("/api/items/by-key/web-1")).statusCode];
    const given = ["WEB-1", 200];
    const kept = [null, 404];

    describe.each([
      ["off", false],
      ["on", true],
    ])("with a key left behind, and access to a part switched %s", (_, on) => {
      beforeEach(() => usePartialDatabases(on));
      afterEach(() => usePartialDatabases(false));

      it("gets it by a share of the project alone", async () => {
        const item = await leftBehind();
        expect(await getsKey(item.id)).toEqual(kept);
        await share(web);
        expect(await getsKey(item.id)).toEqual(given);
      });

      it("loses it with the project in the trash, also as a reader of all projects", async () => {
        const item = await leftBehind();
        await share(projects);
        expect(await getsKey(item.id)).toEqual(given);
        await trash(web);
        expect(await getsKey(item.id)).toEqual(kept);
      });

      it("doesn't get it by reading another database that the column points to by now", async () => {
        const item = await leftBehind();
        const others = await newDatabase("Other projects");
        await share(others);
        const { properties, row } = await read(item.id);
        const userId = await emma.id();
        const rows = [{ id: item.id, values: row.values }] as DatabaseRow[];
        const pointed = properties.map((p) => (p.id === project ? { ...p, config: { ...p.config, databaseId: others } } : p));
        addKeys(app.db, pointed, rows, canReadAs(app.db, userId));
        expect(rows[0]!.keys).toBeUndefined();
        expect(await getsKey(item.id)).toEqual(kept);
      });
    });

    it("sees no key made up from the prefix the column had before", async () => {
      const left = await add({ [project]: [web] });
      ok(await edit(left.id, { [project]: [] }));
      await share(left.id);
      const answer = await read(left.id);
      expect([answer.row.keys, shownIn(answer, answer.row)]).toEqual([undefined, "1"]);
      expect(answer.properties.find((p) => p.id === ref)!.config).not.toHaveProperty("prefix");
      const copied = await copy(left.id);
      const [schema, row] = ["schema", "row"].map((type) => JSON.stringify(copied.find((frame) => frame.type === type)));
      expect(schema).toContain(ref);
      expect(`${schema}${row}`).not.toMatch(/TASK|WEB/);
    });

    it("gets no key of a column that isn't sent, nor of a related row", async () => {
      const item = await add({ [project]: [web] });
      // The layout has the column for the other project only.
      const document = { format: 1, layouts: [], properties: { [ref]: { propertyId: project, isAnyOf: [mobile] } } };
      ok(await boris.put(url("/presentation"), { baseVersion: 0, document }));
      await share(item.id);
      const answer = await read(item.id);
      expect(answer.properties.map((p) => p.id)).not.toContain(ref);
      expect(answer.row).not.toHaveProperty("keys");
      expect(JSON.stringify(await copy(item.id))).not.toContain("WEB-1");
      // From the project's side, for somebody with a part of the items.
      usePartialDatabases();
      await share(web);
      const from = await read(web, projects);
      expect(from.row.values[list]).toEqual([item.id]);
      expect(from.related[item.id]).toMatchObject({ databaseId: items });
      expect(from.related[item.id]).not.toHaveProperty("keys");
      expect(JSON.stringify(await copy(web, projects))).not.toContain("WEB-1");
      // Whoever reads all of it gets them.
      expect(ok(await boris.get(url(`/rows/${web}`, projects))).related[item.id].keys).toEqual({ [ref]: "WEB-1" });
    });
  });

  it("learns nothing from the setting or the preview", async () => {
    await switchOn();
    await add({ [project]: [web] });
    const emma = await inviteUser(app, boris, { name: "Emma", email: "emma@example.com", password: "password-emma" });
    const path = url(`/properties/${ref}`);
    const nothing = [url("/properties/none/numbering", randomUUID()), url("/properties/none/meaning", randomUUID())];
    expect((await emma.get(`${path}/numbering`)).body).toBe((await emma.get(nothing[0]!)).body);
    expect((await emma.put(`${path}/meaning`, { numberBy: null })).body).toBe((await emma.put(nothing[1]!, { numberBy: null })).body);
    // With the items alone: neither the preview nor the setting, which show and change the projects.
    ok(await boris.put(`/api/pages/${items}/shares`, { userId: await emma.id(), role: "editor" }));
    expect((await emma.get(`${path}/numbering`)).statusCode).toBe(404);
    expect((await emma.put(`${path}/meaning`, { numberBy: by() })).statusCode).toBe(404);
    expect((await emma.put(`${path}/meaning`, { next: { [web]: 50 } })).statusCode).toBe(404);
    // The rows and their keys can still be read.
    expect(await texts(emma)).toEqual(["WEB-1"]);
  });
});

describe("rows to choose from, and those a filter names", () => {
  const find = async (q = "", who = boris, id = items) =>
    ok(await who.get(url(`/rows/search?${new URLSearchParams({ q })}`, id))).rows.map((r: { title: string; key?: string }) => [r.key, r.title]);

  it("have the present key: WEB-1 where projects count, TASK-1 where they don't", async () => {
    const first = await add({ [project]: [web] }, items, "Draft");
    await add({ [project]: [web] }, items, "About WEB-1");
    await add({}, items, "No project");
    expect(await find("task-1")).toEqual([["TASK-1", "Draft"]]);
    expect(await find()).toEqual([
      ["TASK-1", "Draft"],
      ["TASK-2", "About WEB-1"],
      ["TASK-3", "No project"],
    ]);
    // The projects have no ID column.
    expect(await find("web", boris, projects)).toEqual([[undefined, "Website"]]);

    await switchOn();
    // The very key comes before a title that has it.
    expect(await find("web-1")).toEqual([
      ["WEB-1", "Draft"],
      ["WEB-2", "About WEB-1"],
    ]);
    expect(await find("WEB-2")).toEqual([["WEB-2", "About WEB-1"]]);
    ok(await edit(first.id, { [project]: [mobile] }));
    expect(await find("app-1")).toEqual([["APP-1", "Draft"]]);
    // A former key, typed in full, finds its row too: with its present key, before a title that has the text.
    expect(await find("web-1")).toEqual([
      ["APP-1", "Draft"],
      ["WEB-2", "About WEB-1"],
    ]);
  });

  it("have it in the app, on the iPad and for an agent, though no cell links to them", async () => {
    await switchOn();
    const item = await add({ [project]: [web] }, items, "Draft");
    const notes = await newDatabase("Notes");
    const link = (await column("relation", { databaseId: items }, notes)).id;
    const view = (await load(notes)).views[0]!;
    ok(await boris.patch(url(`/views/${view.id}`, notes), { config: { filters: [{ propertyId: link, operator: "contains", rowIds: [item.id] }] } }));
    expect((await load(notes)).related[item.id]).toMatchObject({ title: "Draft", keys: { [ref]: "WEB-1" } });

    const userId = await boris.id();
    const access = selectionAccess(app.db, userId, { databaseId: notes });
    const { frames } = computingOutside(() => projectDatabase(app.db, userId, { databaseId: notes }, access, Date.now()));
    const frame = frames.find((f) => f.type === "relatedRow")!;
    expect(frame).toMatchObject({ raw: { id: item.id, keys: { [ref]: "WEB-1" } }, label: { title: "Draft" } });
    expect((frame as { label: object }).label).not.toHaveProperty("keys");

    const token = ok(await boris.post("/api/tokens", { name: "Agent", workspaceIds: [space], readOnly: true, expiresInDays: null })).token;
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const agent = new McpClient({ name: "test", version: "1.0.0" });
    await agent.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const said = (await agent.callTool({ name: "get_database", arguments: { databaseId: notes } })).content as { text: string }[];
    expect(JSON.parse(said[0]!.text).views[0].filters[0].rows).toEqual([{ id: item.id, key: "WEB-1", title: "Draft" }]);
    await agent.close();
  });

  it("have no key for a reader of single rows who can't read the project it names", async () => {
    await switchOn();
    const [stays, left] = [await add({ [project]: [web] }, items, "Stays"), await add({ [project]: [web] }, items, "Left")];
    ok(await edit(left.id, { [project]: [] }));
    const emma = await inviteUser(app, boris, { name: "Emma", email: "emma@example.com", password: "password-emma" });
    for (const id of [stays.id, left.id]) ok(await boris.put(`/api/pages/${id}/shares`, { userId: await emma.id(), role: "viewer" }));
    usePartialDatabases(false);
    expect((await emma.get(url("/rows/search?q="))).statusCode).toBe(404);
    usePartialDatabases();
    // The number alone is all that the row itself shows them.
    expect(await find("", emma)).toEqual([
      ["WEB-1", "Stays"],
      ["2", "Left"],
    ]);
    expect(await find("web", emma)).toEqual([["WEB-1", "Stays"]]);
    expect(await find("web")).toHaveLength(2);
    // A column that isn't sent to them neither shows nor finds anything.
    const document = { format: 1, layouts: [], properties: { [ref]: { propertyId: project, isAnyOf: [mobile] } } };
    ok(await boris.put(url("/presentation"), { baseVersion: 0, document }));
    expect(await find("web", emma)).toEqual([]);
    expect(await find("", emma)).toEqual([
      [undefined, "Stays"],
      [undefined, "Left"],
    ]);
  });
});

/** Numbers that look random, the same for a seed. */
const randomOf = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

describe("over many changes, no text is ever that of two rows", () => {
  it.each([1, 2, 3, 4])("seed %i", { timeout: 60_000 }, async (seed) => {
    const random = randomOf(seed);
    const pick = <T>(from: readonly T[]) => from[Math.floor(random() * from.length)]!;
    ok(await boris.patch(url(`/properties/${ref}`), { config: { prefix: pick(["TASK", "Task"]) } }));
    const third = (await add({}, projects, "Third")).id;
    const [live, gone]: string[][] = [[], []];
    const owners = new Map<string, string>();
    let before = new Map<string, string>();
    let on = false;
    const take = (from: string[]) => from.splice(Math.floor(random() * from.length), 1)[0]!;
    const inProject = () => ({ [project]: pick([[], [web], [web], [mobile], [third]]) });
    const history: string[] = [];
    /** Each says which rows it changes; all of them without an answer. */
    const steps: Record<string, () => Promise<string[] | void>> = {
      add: async () => (live.push((await add(inProject())).id), []),
      "add another": async () => (live.push((await add(inProject())).id), []),
      move: async () => {
        const id = pick(live);
        ok(await edit(id, inProject()));
        return [id];
      },
      "list in a project": async () => {
        const ids = [...new Set([pick(live), pick(live)])];
        const project = pick([web, mobile]);
        const has = (await load(projects)).rows.find((row) => row.id === project)!.values[list] as string[] | null;
        ok(await edit(project, { [list]: ids }, projects));
        return [...ids, ...(has ?? [])];
      },
      trash: async () => {
        const id = take(live);
        await trash(id);
        gone.push(id);
        return [id];
      },
      restore: async () => {
        if (!gone.length) return [];
        const id = take(gone);
        ok(await boris.post(`/api/pages/${id}/restore`));
        live.push(id);
        return [id];
      },
      "delete for good": async () => (await purge(take(live)), []),
      "switch on or off": async () => {
        ok(await mean({ numberBy: on ? null : by(pick([{}, { prefix: "TASK" }, { prefix: "TASK" }, { prefix: "GEN" }])), ...(!on && { keep: "first" }) }));
        on = !on;
      },
      "next number": async () => {
        if (on) ok(await mean({ next: { [web]: (await preview({})).projects.find((p) => p.key === "WEB")!.next! + 2 } }));
        return [];
      },
      "key of the third": async () => void ok(await edit(third, { [key]: "third" }, projects)),
    };
    for (let i = 0; i < 4; i++) await steps.add!();
    for (let step = 0; step < 70; step++) {
      const name = pick(Object.keys(steps));
      if (!live.length) await steps.add!();
      const changed = await steps[name]!();
      history.push(name);
      const data = await load();
      const now = new Map(data.rows.flatMap((row) => (row.values[ref] == null ? [] : [[row.id, shownIn(data, row).toUpperCase()]])));
      expect(new Set(now.values()).size, history.join(", ")).toBe(now.size);
      for (const [id, text] of now) {
        expect(owners.get(text) ?? id, `${text} after ${history.join(", ")}`).toBe(id);
        owners.set(text, id);
        if (changed && !changed.includes(id) && before.has(id)) expect(text, history.join(", ")).toBe(before.get(id));
      }
      before = now;
    }
  });
});
