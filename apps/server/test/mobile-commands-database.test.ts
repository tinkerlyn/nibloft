import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  MOBILE_CLIENT_ID,
  MOBILE_COMMAND_BATCH_MAX_BYTES,
  mobileCommandResultsSchema,
  mobileCommandRevisionSchema,
  mobileDatabaseCommandSchema,
  tIn,
  type DatabaseData,
  type MobileCommandTarget,
  type MobileDatabaseCommand,
} from "@nibloft/shared";
import { declaredTaskColumnIds, taskColumns } from "@nibloft/shared/task-columns";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { newToken } from "../src/auth/tokens.js";
import { databaseProperties, databaseViews, pagePermissions, pages, workspaceMembers, workspaces } from "../src/db/schema.js";
import { listProperties } from "../src/databases.js";
import { deviceCredential } from "../src/mobile/sessions/store.js";
import { createCommandStore } from "../src/mobile/commands/store.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { applyPage, collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

const PATH = "/api/mobile/v1/commands";
let app: FastifyInstance;
let owner: Client;
let anon: Client;
let headers: Record<string, string>;
let space: string;
let incarnation: string;

function uuidAt(time: number) {
  const clock = time.toString(16).padStart(12, "0");
  const entropy = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
}

function command(
  type: MobileDatabaseCommand["type"] | "row.setCells" | "page.create",
  payload: Record<string, unknown>,
  base: MobileDatabaseCommand["base"] = {},
  dependsOn: string[] = [],
) {
  return { id: uuidAt(Date.now()), type, payload, base, dependsOn };
}

function ok<T>(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json<T>();
}

async function device(client: Client) {
  return bearer((await signInDevice(anon, client)).access_token);
}

const webDatabase = async (id: string) => ok<{ database: DatabaseData }>(await owner.get(web(id))).database;
const web = (databaseId: string, suffix = "") => `/api/databases/${databaseId}${suffix}`;
const send = (commands: unknown[], auth = headers) => anon.post(PATH, { incarnation, commands }, auth);
const outcomes = async (commands: unknown[], auth = headers) => mobileCommandResultsSchema.parse(ok(await send(commands, auth))).outcomes;
const getRevision = (id: string, selector: Record<string, string> = {}, auth = headers) =>
  anon.request("GET", `${PATH}/revisions?${new URLSearchParams({ id, ...selector })}`, undefined, auth);
const revise = async (id: string, selector: Record<string, string> = {}, auth = headers) =>
  mobileCommandRevisionSchema.parse(ok(await getRevision(id, selector, auth)));
const bases = (state: MobileCommandTarget, ...fields: string[]) => Object.fromEntries(fields.map((field) => [field, state.fields[field]!.revision]));
const database = async (client = owner, workspaceId = space) =>
  ok<{ database: { id: string } }>(await client.post("/api/databases", { workspaceId, title: "Test" })).database.id;
const properties = async (databaseId: string) =>
  ok<{ properties: { id: string; name: string; type: string }[] }>(await owner.get(web(databaseId, "/properties"))).properties;
const property = async (databaseId: string, body: Record<string, unknown>) =>
  ok<{ property: { id: string } }>(await owner.post(web(databaseId, "/properties"), body)).property.id;
const view = async (databaseId: string, body: Record<string, unknown>) =>
  ok<{ view: { id: string } }>(await owner.post(web(databaseId, "/views"), body)).view.id;
const row = async (databaseId: string, title: string, values = {}) =>
  ok<{ row: { id: string } }>(await owner.post(web(databaseId, "/rows"), { title, values })).row.id;
const viewRevision = (id: string, databaseId: string, owner?: { pageId: string; blockId: string }, auth = headers) =>
  revise(id, { kind: "view", databaseId, ...owner }, auth);
const propertyRevision = (id: string, databaseId: string) => revise(id, { kind: "property", databaseId });
const orderRevision = (id: string) => revise(id, { kind: "propertyOrder" });
const positionRevision = (id: string, databaseId: string) => revise(id, { kind: "rowPosition", databaseId });
const seq = () => app.db.$client.prepare("SELECT seq FROM mobile_database_clock WHERE id=1").pluck().get();

async function applied(input: ReturnType<typeof command>) {
  // Drop the reply. A duplicate request must reconstruct the first receipt without
  // a second write, even for a move that would otherwise be an idempotent no-op.
  const first = await send([input]);
  const position = seq();
  const [replay] = await outcomes([input]);
  expect(replay).toEqual(mobileCommandResultsSchema.parse(ok(first)).outcomes[0]);
  expect(seq()).toBe(position);
  expect(replay).toMatchObject({ outcome: "applied" });
  if (replay?.outcome !== "applied") throw new Error(JSON.stringify(replay));
  return replay.target;
}

function paired(databaseIds: [string, string]) {
  const mappings = new Map<string, string>([databaseIds]);
  return {
    add(deviceId: string, browserId: string) {
      mappings.set(deviceId, browserId);
    },
    normalize(value: unknown) {
      let json = JSON.stringify(value, (key, value: unknown) => (["createdAt", "updatedAt", "lastEditedAt"].includes(key) ? undefined : value));
      for (const [deviceId, browserId] of mappings) json = json.replaceAll(deviceId, browserId);
      return JSON.parse(json);
    },
  };
}

async function pairProperties(ids: [string, string], pair: ReturnType<typeof paired>) {
  const a = await properties(ids[0]);
  const b = await properties(ids[1]);
  a.forEach((p, index) => pair.add(p.id, b[index]!.id));
}

async function equalProjections(ids: [string, string], pair: ReturnType<typeof paired>, selector = {}) {
  const read = deviceDatabase(app, headers);
  const a = await collect(read, { ...selector, databaseId: ids[0] });
  const b = await collect(read, { ...selector, databaseId: ids[1] });
  expect(pair.normalize([...a.frames.values()])).toEqual(pair.normalize([...b.frames.values()]));
}

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  anon = new Client(app);
  space = await owner.personalWorkspace();
  headers = await device(owner);
  incarnation = ok<{ watermark: { incarnation: string } }>(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark
    .incarnation;
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

it("matches browser view create, settings replacement and delete for a linked placement, with one write per command", async () => {
  const ids = await Promise.all([database(), database()]);
  const pair = paired(ids);
  const host = { pageId: await owner.createPage(space, "Placement"), blockId: "linked" };
  const existing = [];
  for (const db of ids) existing.push(await view(db, { name: "Existing", owner: host }));
  pair.add(existing[0]!, existing[1]!);
  const first = (await properties(ids[0]))[0]!.id;
  await pairProperties(ids, pair);
  const p = { id: randomUUID(), databaseId: ids[0], owner: host };
  const browser = await view(ids[1], { name: "New view", type: "calendar", owner: host, duplicateOf: existing[1] });
  pair.add(p.id, browser);
  const created = await applied(command("view.create", { ...p, name: "New view", type: "calendar", duplicateOf: existing[0] }));
  await equalProjections(ids, pair, host);
  const config = {
    filters: [{ propertyId: first, operator: "contains", value: "Hello" }],
    simpleFilters: [{ propertyId: first, operator: "is_not_empty" }],
    filterMode: "or",
    sorts: [{ propertyId: first, direction: "desc" }],
    groupBy: first,
    collapsedGroups: ["folded"],
    groupOrder: ["A", "B"],
    subGroupBy: first,
    collapsedSubGroups: ["A"],
    subGroupOrder: ["B", "A"],
    columns: [{ propertyId: first, width: 140, hidden: false }],
    calculations: { [first]: "count_all" },
    dateProperty: null,
    calendarMode: "week",
    timelineScale: "month",
    showPreview: false,
    cardSize: "large",
  };
  const fields = ["name", "type", "position", ...Object.keys(config).map((field) => `config:${field}`)];
  const patch = { name: "Configured", type: "table", position: 2, config };
  ok(await owner.patch(web(ids[1], `/views/${browser}`), pair.normalize(patch)));
  const updated = await applied(command("view.update", { ...p, ...patch }, bases(created, ...fields)));
  const saved = app.db.select().from(databaseViews).where(eq(databaseViews.id, p.id)).get()!;
  expect(pair.normalize({ name: saved.name, type: saved.type, position: saved.position, config: saved.config })).toEqual(pair.normalize(patch));
  await equalProjections(ids, pair, host);
  ok(await owner.delete(web(ids[1], `/views/${browser}`)));
  await applied(command("view.delete", p, bases(updated, "view")));
  expect(app.db.select().from(databaseViews).where(eq(databaseViews.id, p.id)).get()).toBeUndefined();
  await equalProjections(ids, pair, host);
});

it("counts the rows that all filters of a view name, also when an edit brings only some of them", async () => {
  const db = await database();
  const other = await database();
  const relation = await property(db, { name: "Sprint", type: "relation", config: { databaseId: other } });
  const p = { id: await view(db, { name: "Rows" }), databaseId: db };
  const naming = (name: string, conditions: number) =>
    Array.from({ length: conditions }, (_, n) => ({ propertyId: relation, operator: "contains", rowIds: Array.from({ length: 100 }, (_, i) => `${name}-${n}-${i}`) }));
  const change = async (config: object) =>
    command("view.update", { ...p, config }, bases(await viewRevision(p.id, db), ...Object.keys(config).map((key) => `config:${key}`)));
  await applied(await change({ filters: naming("a", 6) }));
  const [refused] = await outcomes([await change({ simpleFilters: naming("b", 5) })]);
  const message = tIn("fr", "filter.viewRowsLimit", { max: 1000 });
  expect(refused).toMatchObject({ outcome: "refused", reason: "validation", message });
  // As the browser is told, which sends all settings at once.
  const browser = await owner.patch(web(db, `/views/${p.id}`), { config: { filters: naming("a", 6), simpleFilters: naming("b", 5) } });
  expect([browser.statusCode, browser.json().message]).toEqual([400, expect.stringContaining(message)]);
  await applied(await change({ simpleFilters: naming("b", 4) }));
});

it("matches browser property create, conversion, formula rename, reorder and delete in storage and projection", async () => {
  const ids = await Promise.all([database(), database()]);
  const pair = paired(ids);
  const [source, twin] = ids;
  await pairProperties(ids, pair);
  pair.add((await webDatabase(source)).views[0]!.id, (await webDatabase(twin)).views[0]!.id);
  const input = { name: "Amount", type: "text" };
  const p = { id: randomUUID(), databaseId: source };
  const twinProp = await property(twin, input);
  pair.add(p.id, twinProp);
  await applied(command("property.create", { ...p, ...input }));
  await equalProjections(ids, pair);
  const formula = { name: "Twice", type: "formula", config: { expression: 'prop("Amount") * 2' } };
  pair.add(await property(source, formula), await property(twin, formula));
  const rowId = await row(source, "Row", { [p.id]: "12.5" });
  pair.add(rowId, await row(twin, "Row", { [twinProp]: "12.5" }));
  const payload = { name: "Price", type: "currency", config: { currency: "EUR", decimals: 2 } };
  const state = await propertyRevision(p.id, source);
  ok(await owner.patch(web(twin, `/properties/${twinProp}`), payload));
  await applied(command("property.update", { ...p, ...payload }, bases(state, "property", "cells")));
  expect(app.db.select().from(pages).where(eq(pages.id, rowId)).get()?.props).toEqual({ [p.id]: 12.5 });
  expect((await properties(source)).map((p) => p.name).slice(-2)).toEqual(["Price", "Twice"]);
  await equalProjections(ids, pair);
  const propertyIds = (await properties(source)).map((p) => p.id).reverse();
  for (const [position, id] of (pair.normalize(propertyIds) as string[]).entries()) ok(await owner.patch(web(twin, `/properties/${id}`), { position }));
  await applied(command("properties.reorder", { id: source, propertyIds }, bases(await orderRevision(source), "order")));
  expect((await properties(source)).map((p) => p.id)).toEqual(propertyIds);
  await equalProjections(ids, pair);
  ok(await owner.delete(web(twin, `/properties/${twinProp}`)));
  await applied(command("property.delete", p, bases(await propertyRevision(p.id, source), "property", "cells")));
  expect(app.db.select().from(pages).where(eq(pages.id, rowId)).get()?.props).toEqual({});
  await equalProjections(ids, pair);
});

it("matches browser row placement and parent-cell edits, including backlinks, detach and manual order", async () => {
  const ids = await Promise.all([database(), database()]);
  const pair = paired(ids);
  for (const db of ids) ok(await owner.put(web(db, "/structure"), { subItems: true }));
  const original = await properties(ids[0]);
  const twin = await properties(ids[1]);
  original.forEach((p, index) => pair.add(p.id, twin[index]!.id));
  pair.add((await webDatabase(ids[0])).views[0]!.id, (await webDatabase(ids[1])).views[0]!.id);
  const parents: string[][] = [[], []];
  for (const [index, databaseId] of ids.entries()) {
    for (const name of ["Parent A", "Parent B", "Child"]) parents[index]!.push(await row(databaseId, name));
  }
  parents[0]!.forEach((id, i) => pair.add(id, parents[1]![i]!));
  const [a, b, child] = parents[0]!;
  const [, , twinChild] = parents[1]!;
  const p = { id: child!, databaseId: ids[0] };
  const parentCol = app.db
    .select()
    .from(databaseProperties)
    .where(eq(databaseProperties.databaseId, ids[0]))
    .all()
    .find((p) => p.config.role === "parent")!.id;
  const setParent = async (parentId: string | null, after: string | null) => {
    const rev = await positionRevision(p.id, ids[0]);
    const pairs = pair.normalize({ parentId, after, parentCol });
    ok(await owner.patch(web(ids[1], `/rows/${twinChild}`), { values: { [pairs.parentCol]: pairs.parentId ? [pairs.parentId] : [] } }));
    ok(await owner.post(web(ids[1], `/rows/${twinChild}/move`), { after: pairs.after }));
    const base = bases(rev, "position");
    if (after) base.anchor = (await positionRevision(after, ids[0])).fields.position!.revision;
    await applied(command("row.move", { ...p, after, parentId }, base));
    for (const [pos, id] of parents[0]!.entries()) {
      const rowA = app.db.select().from(pages).where(eq(pages.id, id)).get()!;
      const rowB = app.db.select().from(pages).where(eq(pages.id, parents[1]![pos]!)).get()!;
      expect(pair.normalize({ props: rowA.props, position: rowA.position })).toEqual({ props: rowB.props, position: rowB.position });
    }
  };
  await setParent(a!, a!);
  await setParent(b!, b!);
  await setParent(null, null);
  await equalProjections(ids, pair);
});

it.each([false, true])("replays the property, view and reorder dependency chain in separate batches=%s", async (separate) => {
  const db = await database();
  const initialIds = (await properties(db)).map((p) => p.id);
  const order = await orderRevision(db);
  const field = randomUUID();
  const id = randomUUID();
  const add = command("property.create", { id: field, databaseId: db, name: "Offline", type: "date" }, bases(order, "order"));
  const newView = command("view.create", { id, databaseId: db, name: "Offline view" }, {}, [add.id]);
  const configure = command(
    "view.update",
    { id, databaseId: db, config: { columns: [{ propertyId: field, width: 300 }] } },
    { "config:columns": { commandId: newView.id } },
    [newView.id],
  );
  const reorder = command("properties.reorder", { id: db, propertyIds: [field, ...initialIds] }, { order: { commandId: add.id } }, [configure.id, add.id]);
  expect((await outcomes([reorder]))[0]).toMatchObject({ outcome: "blocked", reason: "dependency_missing" });
  const queue = [reorder, configure, newView, add];
  const result = separate ? [...(await outcomes([add, newView])), ...(await outcomes([configure])), ...(await outcomes([reorder]))] : await outcomes(queue);
  expect(result.map((outcome) => outcome.outcome)).toEqual(queue.map(() => "applied"));
  expect((await properties(db)).map((p) => p.id)).toEqual([field, ...initialIds]);
  expect(app.db.select().from(databaseViews).where(eq(databaseViews.id, id)).get()?.config).toEqual({ columns: [{ propertyId: field, width: 300 }] });
});

it("conflicts on the same view setting unless it was changed back, merges independent settings, and reports a deleted view as null", async () => {
  const db = await database();
  const id = await view(db, { name: "Original" });
  const p = { id, databaseId: db };
  const original = await viewRevision(id, db);
  ok(await owner.patch(web(db, `/views/${id}`), { name: "Browser", config: { cardSize: "small" } }));
  const [conflict] = await outcomes([command("view.update", { ...p, name: "Device" }, bases(original, "name"))]);
  expect(conflict).toMatchObject({ outcome: "conflicted", current: { fields: { name: { value: "Browser" } } } });
  await applied(command("view.update", { ...p, config: { showPreview: true } }, bases(original, "config:showPreview")));
  ok(await owner.patch(web(db, `/views/${id}`), { config: { showPreview: true } }));
  // The browser took the card size away again: the device saw what is there now.
  await applied(command("view.update", { ...p, config: { cardSize: "large" } }, bases(original, "config:cardSize")));
  const [late] = await outcomes([command("view.update", { ...p, config: { cardSize: "medium" } }, bases(original, "config:cardSize"))]);
  expect(late).toMatchObject({ outcome: "conflicted", current: { fields: { "config:cardSize": { value: { value: "large" } } } } });
  const fresh = await viewRevision(id, db);
  await applied(command("view.update", { ...p, unsetConfig: ["showPreview"] }, bases(fresh, "config:showPreview")));
  const beforeDelete = await viewRevision(id, db);
  ok(await owner.delete(web(db, `/views/${id}`)));
  expect((await outcomes([command("view.update", { ...p, name: "Device" }, bases(beforeDelete, "name"))]))[0]).toMatchObject({
    outcome: "conflicted",
    current: { fields: { view: { value: null } } },
  });
});

it("keeps which linked rows a board has columns for, which a device doesn't know, until it is grouped by another database", async () => {
  const [db, sprints, projects] = [await database(), await database(), await database()];
  const state = await property(sprints, { name: "Open", type: "checkbox", config: {} });
  const sprint = await property(db, { name: "Sprint", type: "relation", config: { databaseId: sprints } });
  const project = await property(db, { name: "Project", type: "relation", config: { databaseId: projects } });
  const id = await view(db, { name: "Board", type: "board" });
  const relatedGroups = { filters: [{ propertyId: state, operator: "checked" as const }] };
  ok(await owner.patch(web(db, `/views/${id}`), { config: { groupBy: sprint, relatedGroups } }));
  const saved = async () => (await webDatabase(db)).views.find((v) => v.id === id)!.config;
  const p = { id, databaseId: db };
  const update = async (config: object) =>
    applied(command("view.update", { ...p, config }, bases(await viewRevision(id, db), ...Object.keys(config).map((key) => `config:${key}`))));

  await update({ collapsedGroups: [], cardSize: "large" });
  expect(await saved()).toMatchObject({ groupBy: sprint, relatedGroups, cardSize: "large" });
  await update({ groupBy: project, collapsedGroups: [], groupOrder: [] });
  expect(await saved()).toMatchObject({ groupBy: project });
  expect(await saved()).not.toHaveProperty("relatedGroups");
});

it("fences both sides of a column type race and reports a browser-deleted column as null", async () => {
  const db = await database();
  const field = await property(db, { name: "Number", type: "text" });
  const id = await row(db, "Row", { [field]: "2" });
  const p = { id: field, databaseId: db };
  const initial = await propertyRevision(field, db);
  const cell = `p:${field}`;
  const cellState = await revise(id);
  const convert = command("property.update", { ...p, type: "number" }, bases(initial, "property", "cells"));
  ok(await owner.patch(web(db, `/rows/${id}`), { values: { [field]: "3" } }));
  expect((await outcomes([command("row.setCells", { id, databaseId: db, values: { [field]: "4" } }, bases(cellState, cell))]))[0]!.outcome).toBe("applied");
  expect((await outcomes([convert]))[0]).toMatchObject({ outcome: "conflicted", current: { fields: { cells: {} } } });
  const oldType = await revise(id);
  const oldTypeEdit = {
    ...command("row.setCells", { id, databaseId: db, values: { [field]: 4 } }, bases(oldType, cell)),
    id: uuidAt(Date.now() + 60_000),
  };
  ok(await owner.patch(web(db, `/properties/${field}`), { type: "number" }));
  expect((await outcomes([oldTypeEdit]))[0]).toMatchObject({
    outcome: "conflicted",
    current: { fields: { [cell]: { value: 4 } } },
  });
  const fresh = await propertyRevision(field, db);
  ok(await owner.delete(web(db, `/properties/${field}`)));
  expect((await outcomes([command("property.update", { ...p, name: "Device" }, bases(fresh, "property"))]))[0]).toMatchObject({
    outcome: "conflicted",
    current: { fields: { property: { value: null } } },
  });
});

it("keeps a device's proof of the cells and the column order good through its own changes, and nobody else's", async () => {
  const db = await database();
  const options = ["Open", "Closed"].map((name) => ({ id: name.toLowerCase(), name, color: "gray" }));
  const field = await property(db, { name: "State", type: "select", config: { options } });
  const other = await property(db, { name: "Other", type: "text" });
  const [a, b] = [await row(db, "A", { [field]: "open" }), await row(db, "B", { [field]: "open" })];
  const p = { id: field, databaseId: db };
  const setCell = async (id: string, value: string, auth = headers) =>
    command("row.setCells", { id, databaseId: db, values: { [field]: value } }, bases(await revise(id, {}, auth), `p:${field}`));
  const seen = await propertyRevision(field, db);
  const order = await orderRevision(db);
  // Two edits of the device's own come first, in one case from the same batch.
  await applied(await setCell(a, "closed"));
  const dropOption = command("property.update", { ...p, config: { options: options.slice(0, 1) } }, bases(seen, "property", "cells"));
  expect(await outcomes([await setCell(b, "closed"), dropOption])).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
  expect((await webDatabase(db)).rows.map((entry) => entry.values[field] ?? null)).toEqual([null, null]);
  // The device deletes a column and then sends the order it chose with the proof from before that.
  await applied(command("property.delete", { id: other, databaseId: db }, bases(await propertyRevision(other, db), "property", "cells")));
  const reversed = (await properties(db)).map(({ id }) => id).reverse();
  await applied(command("properties.reorder", { id: db, propertyIds: reversed }, bases(order, "order")));

  // An edit by a browser or by another device of the same person, before or after an own one, is not the device's.
  const second = await device(owner);
  for (const change of [
    async () => ok(await owner.patch(web(db, `/rows/${a}`), { values: { [field]: "open" } })),
    async () => expect((await outcomes([await setCell(a, "open", second)], second))[0]!.outcome).toBe("applied"),
  ]) {
    ok(await owner.patch(web(db, `/rows/${a}`), { values: { [field]: null } }));
    const proof = await propertyRevision(field, db);
    await change();
    expect((await outcomes([command("property.delete", p, bases(proof, "property", "cells"))]))[0]!.outcome).toBe("conflicted");
    await applied(await setCell(b, "open"));
    expect((await outcomes([command("property.delete", p, bases(proof, "property", "cells"))]))[0]!.outcome).toBe("conflicted");
    ok(await owner.patch(web(db, `/rows/${b}`), { values: { [field]: null } }));
  }
  const stale = await orderRevision(db);
  const added = await property(db, { name: "Added", type: "text" });
  expect((await outcomes([command("properties.reorder", { id: db, propertyIds: [added, ...reversed] }, bases(stale, "order"))]))[0]!.outcome).toBe(
    "conflicted",
  );
});

it("refuses a proof of the cells that holds a digest instead of their counters, whoever changed them since", async () => {
  const db = await database();
  const field = await property(db, { name: "Note", type: "text" });
  const [a, b] = [await row(db, "A", { [field]: "a" }), await row(db, "B", { [field]: "b" })];
  const p = { id: field, databaseId: db };
  const { user, sessionId } = deviceCredential(app.db, headers.authorization!.slice("Bearer ".length)).principal!;
  const binding = JSON.stringify(["database-command", ["property", db], field]);
  // Signed as the server signs, over the digest that such a proof used to have.
  const digest = (proof: string) => {
    const [clock, created] = proof.split(".");
    const body = `${clock}.${created}.${createHash("sha256").update("cells").digest("hex")}`;
    const signature = createHmac("sha256", app.config.appSecret)
      .update(JSON.stringify(["mobile-command-revision-v2", user.id, sessionId, incarnation, binding, "cells", body]))
      .digest("hex");
    return `${body}.${signature}`;
  };
  const seen = await propertyRevision(field, db);
  const old = digest(seen.fields.cells!.revision);
  const refused = async () => {
    const now = await propertyRevision(field, db);
    const [outcome] = await outcomes([command("property.delete", p, { ...bases(now, "property"), cells: old })]);
    expect(outcome).toMatchObject({ outcome: "conflicted", current: { fields: { cells: {} } } });
  };
  await refused();
  ok(await owner.patch(web(db, `/rows/${a}`), { values: { [field]: "by somebody else" } }));
  await refused();
  await applied(command("row.setCells", { id: b, databaseId: db, values: { [field]: "own" } }, bases(await revise(b), `p:${field}`)));
  await refused();
  expect((await properties(db)).some(({ id }) => id === field)).toBe(true);
});

it("needs the cells only for options that go, and keeps the name and colour of one sent without them", async () => {
  const db = await database();
  const options = [
    { id: "a", name: "Alpha", color: "red" },
    { id: "b", name: "Beta", color: "blue" },
  ];
  const field = await property(db, { name: "Kind", type: "select", config: { options } });
  const p = { id: field, databaseId: db };
  const seen = await propertyRevision(field, db);
  await row(db, "By somebody else", { [field]: "a" });
  // The cells changed, but nothing is taken from them.
  const next = [options[1], { id: "a" }, { id: "c", name: "New", color: "green" }];
  await applied(command("property.update", { ...p, config: { options: next } }, bases(seen, "property")));
  const stored = () => app.db.select().from(databaseProperties).where(eq(databaseProperties.id, field)).get()!.config.options as { id: string }[];
  expect(stored()).toEqual([options[1], options[0], next[2]]);
  const fresh = await propertyRevision(field, db);
  for (const change of [
    command("property.update", { ...p, config: { options: next.slice(1) } }, bases(fresh, "property")),
    command("property.update", { ...p, config: { options: [...stored(), { id: "unknown" }] } }, bases(fresh, "property")),
  ]) {
    expect((await outcomes([change]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  }
});

it("sends the proofs of the columns with the database, to a device that may change them", async () => {
  const db = await database();
  const field = await property(db, { name: "Note", type: "text" });
  const other = await property(db, { name: "Other", type: "text" });
  const rowId = await row(db, "Row", { [field]: "x" });
  const read = deviceDatabase(app, headers);
  const { page } = await collect(read, { databaseId: db });
  const expected = async () => ({
    order: (await orderRevision(db)).fields.order!.revision,
    properties: Object.fromEntries(
      await Promise.all(
        (await properties(db)).map(async ({ id }) => {
          const { property, cells } = (await propertyRevision(id, db)).fields;
          return [id, { property: property!.revision, cells: cells!.revision }] as const;
        }),
      ),
    ),
  });
  expect(page.propertyRevisions).toEqual(await expected());
  // Without a change they come only on request.
  expect(responsePage(await read("changes", { databaseId: db }, page.cursor)).propertyRevisions).toBeUndefined();
  expect(responsePage(await read("changes", { databaseId: db, propertyRevisions: "1" }, page.cursor)).propertyRevisions).toEqual(await expected());
  ok(await owner.patch(web(db, `/rows/${rowId}`), { values: { [field]: "y" } }));
  const changed = responsePage(await read("changes", { databaseId: db }, page.cursor));
  // An edit brings those that are new, also when the page is asked for again.
  const { properties: now } = await expected();
  expect(now[field]!.cells).not.toBe(page.propertyRevisions!.properties[field]!.cells);
  expect(changed.propertyRevisions).toEqual({ properties: { [field]: now[field] } });
  expect(responsePage(await read("changes", { databaseId: db }, page.cursor)).propertyRevisions).toEqual(changed.propertyRevisions);
  ok(await owner.patch(web(db, `/properties/${other}`), { name: "Another" }));
  const renamed = responsePage(await read("changes", { databaseId: db }, changed.cursor));
  expect(renamed.propertyRevisions).toEqual({ properties: { [other]: (await expected()).properties[other] } });
  await applied(
    command(
      "properties.reorder",
      { id: db, propertyIds: (await properties(db)).map(({ id }) => id).reverse() },
      { order: (await orderRevision(db)).fields.order!.revision },
    ),
  );
  const moved = responsePage(await read("changes", { databaseId: db }, renamed.cursor));
  expect(moved.propertyRevisions).toEqual({ order: (await expected()).order, properties: {} });
  // Not for a single row, a locked database or a reader.
  expect((await collect(read, { databaseId: db, rowId })).page.propertyRevisions).toBeUndefined();
  ok(await owner.patch(`/api/pages/${db}`, { locked: true }));
  expect((await collect(read, { databaseId: db, propertyRevisions: "1" })).page.propertyRevisions).toBeUndefined();
  ok(await owner.patch(`/api/pages/${db}`, { locked: false }));
  const reader = await inviteUser(app, owner, { name: "Reader", email: "reader@example.test", password: "reader-passphrase" });
  app.db
    .insert(workspaceMembers)
    .values({ workspaceId: space, userId: await reader.id(), role: "viewer" })
    .run();
  expect((await collect(deviceDatabase(app, await device(reader)), { databaseId: db, propertyRevisions: "1" })).page.propertyRevisions).toBeUndefined();
});

it("invalidates the projection and returns applied IDs only to the sender on a final page", async () => {
  const db = await database();
  const second = await device(owner);
  const readA = deviceDatabase(app, headers);
  const readB = deviceDatabase(app, second);
  const selector = { databaseId: db };
  const [a, b] = await Promise.all([collect(readA, selector), collect(readB, selector)]);
  const id = randomUUID();
  const create = command("property.create", { id, databaseId: db, type: "formula", name: "Computed", config: { expression: "1 + 1" } });
  await row(db, "Another");
  await applied(create);
  const pending = { ...selector, pendingCommands: create.id, limit: "1" };
  let reply = responsePage(await readA("changes", pending, a.page.cursor));
  expect(reply.more).toBe(true);
  expect(reply.settledCommands).toBeUndefined();
  while (reply.more) reply = responsePage(await readA("changes", pending, reply.cursor));
  expect(reply.settledCommands).toEqual([create.id]);
  const other = responsePage(await readB("changes", { ...selector, pendingCommands: create.id }, b.page.cursor));
  applyPage(b.frames, other);
  expect(other.settledCommands).toEqual([]);
  expect([...b.frames.values()]).toContainEqual(
    expect.objectContaining({
      type: "row",
      computed: { [id]: { value: { kind: "number", value: 2 } } },
    }),
  );
  expect(responsePage(await readA("changes", selector, reply.cursor)).settledCommands).toBeUndefined();
});

it("rechecks space, page and row-only grants after revisions were captured", async () => {
  const shared = "command-shared";
  app.db.insert(workspaces).values({ id: shared, name: "Shared", kind: "shared" }).run();
  app.db
    .insert(workspaceMembers)
    .values({ workspaceId: shared, userId: await owner.id(), role: "owner" })
    .run();
  const db = await database(owner, shared);
  const id = await row(db, "Shared row");
  const field = await property(db, { name: "Name to edit", type: "text" });
  const member = await inviteUser(app, owner, { name: "Member", email: "db-member@example.test", password: "db-password" });
  const userId = await member.id();
  const auth = await device(member);
  const grant = (role: "editor" | "viewer" | "commenter") =>
    app.db
      .insert(workspaceMembers)
      .values({ workspaceId: shared, userId, role })
      .onConflictDoUpdate({ target: [workspaceMembers.workspaceId, workspaceMembers.userId], set: { role } })
      .run();
  grant("editor");
  let base = bases(await revise(field, { kind: "property", databaseId: db }, auth), "property");
  ok(await owner.patch(web(db, `/properties/${field}`), { name: "Browser edit after queueing" }));
  const rename = () => command("property.update", { id: field, databaseId: db, name: "Queued" }, base);
  for (const role of ["viewer", "commenter"] as const) {
    grant(role);
    expect((await outcomes([rename()], auth))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  }
  app.db.$client.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").run(shared, userId);
  expect((await outcomes([rename()], auth))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  app.db.insert(pagePermissions).values({ pageId: id, userId, role: "editor" }).run();
  expect(await outcomes([rename(), command("row.move", { id, databaseId: db, after: null })], auth)).toMatchObject([
    { outcome: "refused", reason: "no_permission" },
    { outcome: "refused", reason: "no_permission" },
  ]);
  expect((await getRevision(field, { kind: "property", databaseId: db }, auth)).statusCode).toBe(404);
  expect((await getRevision(id, { kind: "rowPosition", databaseId: db }, auth)).statusCode).toBe(404);
  app.db.insert(pagePermissions).values({ pageId: db, userId, role: "commenter" }).run();
  expect((await outcomes([rename()], auth))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  app.db.$client.prepare("UPDATE page_permissions SET role = 'editor' WHERE page_id = ? AND user_id = ?").run(db, userId);
  base = bases(await revise(field, { kind: "property", databaseId: db }, auth), "property");
  expect((await outcomes([rename()], auth))[0]).toMatchObject({ outcome: "applied" });
});

it("keeps a linked placement separate and enforces the guest's current host grant and lock", async () => {
  const db = await database();
  const host = { pageId: await owner.createPage(space, "Host"), blockId: "linked" };
  const sibling = { pageId: host.pageId, blockId: "sibling" };
  const hidden = { pageId: await owner.createPage(space, "Hidden placement"), blockId: "hidden" };
  const hiddenView = await view(db, { name: "Hidden", owner: hidden });
  const guest = new Client(app);
  const { url } = ok<{ url: string }>(await owner.post(`/api/pages/${host.pageId}/guests`, { email: "db-guest@example.test", role: "editor" }));
  ok(
    await guest.post(`/api/invitations/${url.split("/invite/")[1]}/accept`, {
      name: "Guest",
      email: "db-guest@example.test",
      password: "db-password",
      locale: "en",
    }),
  );
  const guestId = await guest.id();
  const auth = await device(guest);
  const id = randomUUID();
  const create = (owner?: typeof host, extra = {}) => command("view.create", { id, databaseId: db, name: "Guest view", owner, ...extra });
  expect((await outcomes([create(host)], auth))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  app.db.insert(pagePermissions).values({ pageId: db, userId: guestId, role: "viewer" }).run();
  expect(await outcomes([create(), create(host, { duplicateOf: hiddenView })], auth)).toMatchObject([
    { outcome: "refused", reason: "no_permission" },
    { outcome: "refused", reason: "no_permission" },
  ]);
  const [created] = await outcomes([create(host)], auth);
  expect(created).toMatchObject({ outcome: "applied" });
  const rev = await viewRevision(id, db, host, auth);
  expect((await getRevision(id, { kind: "view", databaseId: db, ...sibling }, auth)).statusCode).toBe(404);
  const update = (owner: typeof host) => command("view.update", { id, databaseId: db, owner, name: "Queued" }, bases(rev, "name"));
  const siblingReply = await outcomes([update(sibling)], auth);
  expect(siblingReply[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  ok(await owner.patch(web(db, `/views/${id}`), { name: "Browser edit after queueing" }));
  app.db.update(pages).set({ locked: true }).where(eq(pages.id, host.pageId)).run();
  expect((await outcomes([update(host)], auth))[0]).toMatchObject({ outcome: "refused", reason: "locked" });
  app.db.update(pages).set({ locked: false }).where(eq(pages.id, host.pageId)).run();
  app.db.$client.prepare("DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?").run(host.pageId, guestId);
  expect((await outcomes([update(host)], auth))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  const ownerRead = deviceDatabase(app, headers);
  const main = await collect(ownerRead, { databaseId: db });
  const linked = await collect(ownerRead, { databaseId: db, ...host });
  expect([...main.frames.values()]).not.toContainEqual(expect.objectContaining({ type: "view", view: expect.objectContaining({ id }) }));
  expect([...linked.frames.values()]).toContainEqual(
    expect.objectContaining({ type: "view", view: expect.objectContaining({ id, name: "Browser edit after queueing" }) }),
  );
});

it("uses the browser lock rules for schema, linked placements, manual order and parent edits", async () => {
  const db = await database();
  const host = { pageId: await owner.createPage(space, "Host"), blockId: "linked" };
  const id = await view(db, { name: "Linked", owner: host });
  ok(await owner.put(web(db, "/structure"), { subItems: true }));
  const a = await row(db, "A");
  const b = await row(db, "B");
  const linked = await viewRevision(id, db, host);
  const pos = await positionRevision(b, db);
  app.db.update(pages).set({ locked: true }).where(eq(pages.id, db)).run();
  const create = (type: "view.create" | "property.create") =>
    command(type, { id: randomUUID(), databaseId: db, name: "Locked", type: type === "view.create" ? "table" : "text" });
  expect(await outcomes([create("view.create"), create("property.create")])).toMatchObject([
    { outcome: "refused", reason: "locked" },
    { outcome: "refused", reason: "locked" },
  ]);
  await applied(command("view.update", { id, databaseId: db, owner: host, name: "Editable placement" }, bases(linked, "name")));
  app.db.update(pages).set({ locked: true }).where(eq(pages.id, b)).run();
  expect((await outcomes([command("row.move", { id: b, databaseId: db, parentId: a }, bases(pos, "position"))]))[0]).toMatchObject({
    outcome: "refused",
    reason: "locked",
  });
  await applied(command("row.move", { id: b, databaseId: db, after: null }, bases(pos, "position")));
});

it("rejects stale property order and row positions and validates an exact reorder permutation", async () => {
  const db = await database();
  const initialIds = (await properties(db)).map((p) => p.id);
  const field = await property(db, { type: "text", name: "Other" });
  const order = await orderRevision(db);
  ok(await owner.patch(web(db, `/properties/${field}`), { position: 4 }));
  expect((await outcomes([command("properties.reorder", { id: db, propertyIds: [field, ...initialIds] }, bases(order, "order"))]))[0]).toMatchObject({
    outcome: "conflicted",
    current: { fields: { order: { value: [...initialIds, field] } } },
  });
  const fresh = bases(await orderRevision(db), "order");
  for (const propertyIds of [[field], [field, field, ...initialIds.slice(1)], [field, randomUUID(), ...initialIds.slice(1)]]) {
    expect((await outcomes([command("properties.reorder", { id: db, propertyIds }, fresh)]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  }
  const a = await row(db, "A");
  const b = await row(db, "B");
  const pos = await positionRevision(b, db);
  ok(await owner.post(web(db, `/rows/${b}/move`), { after: null }));
  expect((await outcomes([command("row.move", { id: b, databaseId: db, after: a }, bases(pos, "position"))]))[0]).toMatchObject({
    outcome: "conflicted",
    current: { fields: (await positionRevision(b, db)).fields },
  });
  const missingParent = command("row.move", { id: b, databaseId: db, parentId: a }, bases(await positionRevision(b, db), "position"));
  expect((await outcomes([missingParent]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  ok(await owner.put(web(db, "/structure"), { subItems: true }));
  const old = await positionRevision(a, db);
  await applied(command("row.move", { id: b, databaseId: db, parentId: a }, bases(await positionRevision(b, db), "position")));
  expect((await outcomes([command("row.move", { id: a, databaseId: db, parentId: b, after: null }, bases(old, "position"))]))[0]).toMatchObject({
    outcome: "refused",
    reason: "validation",
  });
});

it("uses signed and scoped bases and refuses a create ID collision, empty patches and last-view deletion", async () => {
  const db = await database();
  const [only] = (await webDatabase(db)).views;
  const target = { id: only!.id, databaseId: db };
  const rev = await viewRevision(target.id, db);
  const fake = rev.fields.name!.revision.replace(/[0-9a-f]$/, (digit) => (digit === "0" ? "1" : "0"));
  const array = [
    command("view.update", { ...target, name: "Invalid" }, { name: fake }),
    command("view.update", { ...target, name: "Invalid" }, bases(rev, "type")),
    command("view.update", target),
    command("view.update", { ...target, config: { showPreview: true }, unsetConfig: ["showPreview"] }, bases(rev, "config:showPreview")),
    command("view.create", { ...target, name: "Collision" }),
    command("view.create", { ...target, id: randomUUID(), name: "Has a base" }, bases(rev, "name")),
    command("view.delete", target, bases(rev, "view")),
  ];
  expect(await outcomes(array)).toMatchObject(array.map(() => ({ outcome: "refused", reason: "validation" })));
  const field = (await properties(db))[0]!.id;
  const p = { id: field, databaseId: db };
  const fieldRevision = await propertyRevision(field, db);
  expect(
    await outcomes([
      command("property.update", p, bases(fieldRevision, "property")),
      command("property.delete", p, bases(fieldRevision, "property", "cells")),
      command("property.create", { ...p, name: "Collision", type: "text" }),
    ]),
  ).toMatchObject(Array.from({ length: 3 }, () => ({ outcome: "refused", reason: "validation" })));
  expect((await webDatabase(db)).views).toHaveLength(1);
});

it("keeps two-way relation changes in both projections and rechecks write permission on the twin database", async () => {
  const sources = await Promise.all([database(), database()]);
  const targets = await Promise.all([database(), database()]);
  const pair = paired(sources);
  pair.add(targets[0], targets[1]);
  for (const [a, b] of [sources, targets]) {
    await pairProperties([a, b], pair);
    pair.add((await webDatabase(a)).views[0]!.id, (await webDatabase(b)).views[0]!.id);
  }
  const payload = { name: "Related", type: "relation", twoWay: true, config: { databaseId: targets[0] } };
  const p = { id: randomUUID(), databaseId: sources[0] };
  const editor = await inviteUser(app, owner, { name: "Related editor", email: "related@example.test", password: "db-password" });
  const userId = await editor.id();
  const auth = await device(editor);
  app.db
    .insert(pagePermissions)
    .values([
      { pageId: sources[0], userId, role: "editor" },
      { pageId: targets[0], userId, role: "viewer" },
    ])
    .run();
  expect((await outcomes([command("property.create", { ...p, ...payload })], auth))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  const read = deviceDatabase(app, headers);
  const before = await collect(read, { databaseId: targets[0] });
  const browser = await property(sources[1], { ...payload, config: { databaseId: targets[1] } });
  pair.add(p.id, browser);
  await applied(command("property.create", { ...p, ...payload }));
  const twin = (await properties(targets[0])).find((p) => p.type === "relation")!.id;
  const webTwin = (await properties(targets[1])).find((p) => p.type === "relation")!.id;
  pair.add(twin, webTwin);
  expect(responsePage(await read("changes", { databaseId: targets[0] }, before.page.cursor)).changes).toContainEqual(
    expect.objectContaining({
      op: "upsert",
      frame: expect.objectContaining({ type: "schema", properties: expect.arrayContaining([expect.objectContaining({ id: twin })]) }),
    }),
  );
  await equalProjections(sources, pair);
  await equalProjections(targets, pair);
  ok(await owner.delete(web(sources[1], `/properties/${browser}`)));
  await applied(command("property.delete", p, bases(await propertyRevision(p.id, sources[0]), "property", "cells")));
  expect(app.db.select().from(databaseProperties).where(eq(databaseProperties.id, twin)).get()?.config.twinPropertyId).toBeNull();
  await equalProjections(sources, pair);
  await equalProjections(targets, pair);
});

it("bounds incoming view filters, property options, formula length, batch count and row-wide writes", async () => {
  const db = await database();
  const id = await row(db, "Row");
  const field = await property(db, { name: "Other", type: "text" });
  const v = (await webDatabase(db)).views[0]!.id;
  const p = { id: field, databaseId: db };
  const option = { id: "red", name: "Red", color: "red" };
  const invalid = [
    command("view.update", { id: v, databaseId: db, config: { filters: Array(51).fill({ propertyId: field, operator: "is_empty" }) } }),
    command("view.update", { id: v, databaseId: db, config: { filters: [{ filters: [{ propertyId: field, operator: "is_empty" }] }] } }),
    command("property.update", { ...p, config: { options: Array(501).fill(option) } }),
    command("property.update", { ...p, config: { expression: "a".repeat(5001) } }),
  ];
  for (const input of invalid) expect((await send([input])).statusCode).toBe(400);
  expect((await send(Array(51).fill(invalid[0]))).statusCode).toBe(400);
  const large = command("view.update", { id: v, databaseId: db, config: { calculations: { ["k".repeat(262_144)]: "count_all" } } });
  expect((await send([large])).statusCode).toBe(413);
  app.db.$client
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<5000)
    INSERT INTO pages (id, kind, workspace_id, parent_id, title, created_at, updated_at)
    SELECT 'bound-row-' || i, 'row', ?, ?, '', 0, 0 FROM n
  `,
    )
    .run(space, db);
  const rev = await propertyRevision(field, db);
  const pos = await positionRevision(id, db);
  const refusals = [
    command("property.update", { ...p, type: "number" }, bases(rev, "property", "cells")),
    command("property.delete", p, bases(rev, "property", "cells")),
    command("property.create", { id: randomUUID(), databaseId: db, name: "ID", type: "unique_id" }),
    command("row.move", { id, databaseId: db, after: null }, bases(pos, "position")),
  ];
  expect(await outcomes(refusals)).toMatchObject(refusals.map(() => ({ outcome: "refused", reason: "validation", message: expect.stringContaining("5000") })));
  expect((await properties(db)).map((p) => p.id)).toContain(field);
});

it("uses the browser's option cleanup, date format, formula and rollup edits", async () => {
  const sources = await Promise.all([database(), database()]);
  const targets = await Promise.all([database(), database()]);
  const pair = paired(sources);
  pair.add(targets[0], targets[1]);
  for (const [a, b] of [sources, targets]) {
    await pairProperties([a, b], pair);
    pair.add((await webDatabase(a)).views[0]!.id, (await webDatabase(b)).views[0]!.id);
  }
  const options = [
    { id: "red", name: "Red", color: "red", group: "todo" },
    { id: "blue", name: "Blue", color: "blue", group: "done" },
  ];
  const sample = [];
  for (const [index, db] of sources.entries()) {
    const target = targets[index]!;
    const numeric = await property(target, { name: "Points", type: "number" });
    const targetRow = await row(target, "Linked row", { [numeric]: 12 });
    const relation = await property(db, { name: "Relation", type: "relation", config: { databaseId: target } });
    const rollup = await property(db, {
      name: "Rollup",
      type: "rollup",
      config: { relationPropertyId: relation, targetPropertyId: numeric, rollupFunction: "sum" },
    });
    const formula = await property(db, { name: "Formula", type: "formula", config: { expression: "1 + 1" } });
    const date = await property(db, { name: "Date", type: "date" });
    const status = await property(db, { name: "Status", type: "status", config: { options } });
    const sourceRow = await row(db, "Test row", { [status]: "red", [relation]: [targetRow], [date]: { start: "2009-01-03", end: null } });
    sample.push({ numeric, targetRow, relation, rollup, formula, date, status, sourceRow });
  }
  const [a, b] = sample;
  for (const key of Object.keys(a!) as (keyof NonNullable<typeof a>)[]) pair.add(a![key], b![key]);
  const updates = {
    status: { options: options.slice(1) },
    date: { includeTime: true },
    formula: { expression: "4 * 3", formulaFormat: "percent", decimals: 1 },
    rollup: { relationPropertyId: a!.relation, targetPropertyId: a!.numeric, rollupFunction: "max" },
    relation: { databaseId: targets[1], twinPropertyId: randomUUID() },
  };
  for (const [key, config] of Object.entries(updates) as [keyof typeof updates, unknown][]) {
    const id = a![key];
    const rev = await propertyRevision(id, sources[0]);
    const edit = { id, databaseId: sources[0], config };
    ok(await owner.patch(web(sources[1], `/properties/${b![key]}`), { config: pair.normalize(config) }));
    await applied(command("property.update", edit, bases(rev, ...(key === "status" ? ["property", "cells"] : ["property"]))));
  }
  expect(app.db.select().from(pages).where(eq(pages.id, a!.sourceRow)).get()?.props).not.toHaveProperty(a!.status);
  expect(app.db.select().from(databaseProperties).where(eq(databaseProperties.id, a!.relation)).get()?.config).toEqual({
    databaseId: targets[0],
    twinPropertyId: null,
  });
  await equalProjections(sources, pair);
});

it("limits new views and properties to projection capacity, including self-relation twins", async () => {
  const db = await database();
  app.db.$client
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<63)
    INSERT INTO database_views (id, database_id, name) SELECT 'bound-view-' || i, ?, 'Bound' FROM n
  `,
    )
    .run(db);
  app.db.$client
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<125)
    INSERT INTO database_properties (id, database_id, name, type) SELECT 'bound-property-' || i, ?, 'Bound', 'text' FROM n
  `,
    )
    .run(db);
  const createView = command("view.create", { id: randomUUID(), databaseId: db, name: "Too many views" });
  const twin = command("property.create", { id: randomUUID(), databaseId: db, name: "Self", type: "relation", config: { databaseId: db }, twoWay: true });
  const scalar = () => command("property.create", { id: randomUUID(), databaseId: db, name: "Scalar", type: "number" });
  expect(await outcomes([createView, twin])).toMatchObject([
    { outcome: "refused", reason: "validation", message: expect.stringContaining("too many views") },
    { outcome: "refused", reason: "validation", message: expect.stringContaining("too many properties") },
  ]);
  await applied(scalar());
  expect((await outcomes([scalar()]))[0]).toMatchObject({ outcome: "refused", reason: "validation", message: expect.stringContaining("too many properties") });
});

it("checks parent, anchor and template constraints inside the row-move savepoint", async () => {
  const db = await database();
  const other = await database();
  ok(await owner.put(web(db, "/structure"), { subItems: true }));
  const r = await row(db, "Move me");
  const parent = await row(db, "Parent");
  const foreign = await row(other, "Foreign");
  const template = await row(db, "Template");
  app.db.update(pages).set({ template: true }).where(eq(pages.id, template)).run();
  const base = bases(await positionRevision(r, db), "position");
  const move = (patch: Record<string, unknown>) => command("row.move", { id: r, databaseId: db, ...patch }, base);
  expect(
    await outcomes([
      move({}),
      move({ parentId: foreign }),
      move({ parentId: r }),
      move({ parentId: parent, after: foreign }),
      move({ parentId: parent, after: template }),
      move({ after: parent }),
      command("row.move", { id: template, databaseId: db, after: null }, base),
    ]),
  ).toMatchObject([
    { outcome: "refused", reason: "validation" },
    { outcome: "refused", reason: "no_permission" },
    { outcome: "refused", reason: "validation" },
    { outcome: "refused", reason: "no_permission" },
    { outcome: "refused", reason: "validation" },
    { outcome: "refused", reason: "validation" },
    { outcome: "refused", reason: "validation" },
  ]);
  expect((await positionRevision(r, db)).fields.position?.value).toMatchObject({ parentId: null });
  expect((await getRevision(template, { kind: "rowPosition", databaseId: db })).statusCode).toBe(400);
});

it("binds an offline reorder to its original property order and database", async () => {
  const db = await database();
  const other = await database();
  const original = (await properties(db)).map((p) => p.id);
  const order = await orderRevision(db);
  ok(await owner.patch(web(db, `/properties/${original[0]}`), { position: 5 }));
  const addOne = (databaseId: string, base: MobileDatabaseCommand["base"]) =>
    command("property.create", { id: randomUUID(), databaseId, name: "Queued", type: "text" }, base);
  const stale = addOne(db, bases(order, "order"));
  expect((await outcomes([stale]))[0]).toMatchObject({ outcome: "conflicted", current: { fields: { order: { value: [...original].reverse() } } } });
  const unrelated = addOne(other, bases(await orderRevision(other), "order"));
  await applied(unrelated);
  expect(
    (await outcomes([command("properties.reorder", { id: db, propertyIds: original }, { order: { commandId: unrelated.id } }, [unrelated.id])]))[0],
  ).toMatchObject({ outcome: "refused", reason: "validation" });
  expect((await outcomes([command("properties.reorder", { id: db, propertyIds: original }, { order: { commandId: unrelated.id } })]))[0]).toMatchObject({
    outcome: "refused",
    reason: "validation",
  });
});

it("keeps a view receipt out of an older checkpoint and other selections", async () => {
  const db = await database();
  const host = { pageId: await owner.createPage(space, "Host"), blockId: "linked" };
  const id = randomUUID();
  const create = command("view.create", { id, databaseId: db, owner: host, name: "Linked view" });
  const read = deviceDatabase(app, headers);
  const selector = { databaseId: db, ...host, pendingCommands: create.id, limit: "1" };
  let reply = responsePage(await read("projection", selector));
  expect(reply.more).toBe(true);
  await applied(create);
  while (reply.more) reply = responsePage(await read("projection", selector, reply.cursor));
  expect(reply.settledCommands).toEqual([]);
  const main = await collect(read, { databaseId: db, pendingCommands: create.id });
  expect(main.page.settledCommands).toEqual([]);
  const foreign = await collect(read, { databaseId: await database(), pendingCommands: create.id });
  expect(foreign.page.settledCommands).toEqual([]);
  do {
    reply = responsePage(await read("changes", selector, reply.cursor));
  } while (reply.more);
  expect(reply.settledCommands).toEqual([create.id]);
});

it("treats a browser sub-item parent change and revert as a newer row move", async () => {
  const db = await database();
  ok(await owner.put(web(db, "/structure"), { subItems: true }));
  const id = await row(db, "Child");
  const parent = await row(db, "Parent");
  const column = app.db
    .select()
    .from(databaseProperties)
    .where(eq(databaseProperties.databaseId, db))
    .all()
    .find((property) => property.config.role === "parent")!.id;
  const position = await positionRevision(id, db);
  ok(await owner.patch(web(db, `/rows/${id}`), { values: { [column]: [parent] } }));
  ok(await owner.patch(web(db, `/rows/${id}`), { values: { [column]: [] } }));
  expect((await outcomes([command("row.move", { id, databaseId: db, parentId: parent }, bases(position, "position"))]))[0]).toMatchObject({
    outcome: "conflicted",
    current: { fields: { position: { value: { parentId: null } } } },
  });
});

it("recovers both creates across sessions with current proofs and preserves original dependency proofs", async () => {
  const db = await database();
  const original = (await properties(db)).map((p) => p.id);
  const viewId = randomUUID();
  const propId = randomUUID();
  const v = command("view.create", { id: viewId, databaseId: db, name: "Mine" });
  const p = command("property.create", { id: propId, databaseId: db, name: "Mine", type: "text" }, bases(await orderRevision(db), "order"));
  const page = command("page.create", { id: randomUUID(), workspaceId: space, title: "Mine" });
  expect((await outcomes([v, p, page])).map((o) => o.outcome)).toEqual(["applied", "applied", "applied"]);
  ok(await owner.patch(web(db, `/views/${viewId}`), { name: "Current name" }));
  ok(await owner.patch(web(db, `/properties/${propId}`), { name: "Current property" }));
  const firstSession = deviceCredential(app.db, headers.authorization!.slice("Bearer ".length)).principal!.sessionId;
  app.db.$client.prepare("DELETE FROM mobile_device_sessions WHERE id = ?").run(firstSession);
  const auth = await device(owner);
  const revision = await viewRevision(viewId, db, undefined, auth);
  const propertyRev = await revise(propId, { kind: "property", databaseId: db }, auth);
  const update = command("view.update", { id: viewId, databaseId: db, name: "Queued" }, { name: { commandId: v.id } }, [v.id]);
  const configure = command(
    "view.update",
    { id: viewId, databaseId: db, config: { columns: [{ propertyId: propId }] } },
    { "config:columns": { commandId: v.id } },
    [v.id, p.id],
  );
  const reorder = command("properties.reorder", { id: db, propertyIds: [propId, ...original] }, { order: { commandId: p.id } }, [p.id]);
  const result = await outcomes([v, p, page, update, configure, reorder], auth);
  expect(result).toMatchObject([
    { outcome: "refused", reason: "already_created", current: { id: viewId, fields: { name: revision.fields.name } } },
    { outcome: "refused", reason: "already_created", current: { id: propId, fields: { property: propertyRev.fields.property } } },
    { outcome: "refused", reason: "already_created" },
    { outcome: "conflicted", current: { fields: { name: { value: "Current name" } } } },
    { outcome: "applied" },
    { outcome: "applied" },
  ]);
  const third = await device(owner);
  const swapped = (c: typeof v) => ({ ...c, payload: { ...c.payload, id: randomUUID() } });
  expect(await outcomes([swapped(v), swapped(p)], third)).toMatchObject([
    { outcome: "refused", reason: "id_reused" },
    { outcome: "refused", reason: "id_reused" },
  ]);
  const member = await inviteUser(app, owner, { name: "Another editor", email: "other-create@example.test", password: "db-password" });
  app.db
    .insert(pagePermissions)
    .values({ pageId: db, userId: await member.id(), role: "editor" })
    .run();
  expect(await outcomes([v, p], await device(member))).toMatchObject([
    { outcome: "refused", reason: "validation" },
    { outcome: "refused", reason: "validation" },
  ]);
  incarnation = randomBytes(16).toString("hex");
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ? WHERE id = 1").run(incarnation);
  expect(await outcomes([v, p], third)).toMatchObject([
    { outcome: "refused", reason: "validation" },
    { outcome: "refused", reason: "validation" },
  ]);
});

it("retains the original command receipt across access-token refresh and expires account create receipts", async () => {
  const first = await signInDevice(anon, owner);
  const db = await database();
  const input = command("property.create", { id: randomUUID(), databaseId: db, name: "Mine", type: "text" });
  const original = await outcomes([input], bearer(first.access_token));
  expect(original).toMatchObject([{ outcome: "applied" }]);
  const second = ok<TokenPair>(
    await anon.post("/api/oauth/token", {
      grant_type: "refresh_token",
      client_id: MOBILE_CLIENT_ID,
      refresh_token: first.refresh_token,
      refresh_request_id: newToken(),
    }),
  );
  const sessionId = deviceCredential(app.db, second.access_token).principal!.sessionId;
  expect(app.db.$client.prepare("SELECT session_id FROM mobile_command_receipts WHERE command_id = ?").pluck().get(input.id)).toBe(sessionId);
  expect(await outcomes([input], bearer(second.access_token))).toEqual(original);
  createCommandStore(app.db, app.config.appSecret).expire(Date.now() + 31 * 86400_000);
  expect(app.db.$client.prepare("SELECT count(*) FROM mobile_database_create_receipts WHERE command_id = ?").pluck().get(input.id)).toBe(0);
  expect(await outcomes([input], await device(owner))).toMatchObject([{ outcome: "refused", reason: "expired" }]);
});

it.each(["property", "view"] as const)("refuses recovery of a deleted or replaced %s", async (kind) => {
  const db = await database();
  const id = randomUUID();
  const create = command(`${kind}.create`, { id, databaseId: db, name: "Original", ...(kind === "property" && { type: "text" }) });
  await applied(create);
  ok(await owner.delete(web(db, `/${kind === "view" ? "views" : "properties"}/${id}`)));
  expect(await outcomes([create], await device(owner))).toMatchObject([{ outcome: "refused", reason: "target_deleted" }]);
  await applied(command(`${kind}.create`, { ...create.payload, name: "Replacement" }));
  expect(await outcomes([create], await device(owner))).toMatchObject([{ outcome: "refused", reason: "target_deleted" }]);
});

it("rechecks the creator's current database grant before recovering a receipt", async () => {
  const db = await database();
  const editor = await inviteUser(app, owner, { name: "Editor", email: "recover-grant@example.test", password: "db-password" });
  const userId = await editor.id();
  app.db.insert(pagePermissions).values({ pageId: db, userId, role: "editor" }).run();
  const create = command("property.create", { id: randomUUID(), databaseId: db, name: "Original", type: "text" });
  expect(await outcomes([create], await device(editor))).toMatchObject([{ outcome: "applied" }]);
  app.db.$client.prepare("DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?").run(db, userId);
  expect(await outcomes([create], await device(editor))).toMatchObject([{ outcome: "refused", reason: "no_permission" }]);
});

it("keeps a property rename valid when browser column reordering changes its numeric position", async () => {
  const db = await database();
  const p = await property(db, { name: "P", type: "text" });
  const q = await property(db, { name: "Q", type: "text" });
  const base = await propertyRevision(p, db);
  const order = [q, ...(await properties(db)).map(({ id }) => id).filter((id) => id !== q)];
  for (const [position, id] of order.entries()) ok(await owner.patch(web(db, `/properties/${id}`), { position }));
  await applied(command("property.update", { id: p, databaseId: db, name: "Renamed" }, bases(base, "property")));
  expect((await properties(db)).find(({ id }) => id === p)?.name).toBe("Renamed");
});

it("keeps a row move valid after a browser insertion shifts its numeric index", async () => {
  const db = await database();
  const a = await row(db, "A");
  await row(db, "B");
  const c = await row(db, "C");
  const base = await positionRevision(c, db);
  ok(await owner.post(web(db, "/rows"), { title: "New", values: {}, after: a }));
  await applied(command("row.move", { id: c, databaseId: db, after: null }, bases(base, "position")));
});

it.each(["manual move", "new parent", "trash"])("conflicts if a captured anchor changes by %s", async (change) => {
  const db = await database();
  ok(await owner.put(web(db, "/structure"), { subItems: true }));
  const a = await row(db, "A");
  const b = await row(db, "B");
  const c = await row(db, "C");
  const position = await positionRevision(c, db);
  const anchor = (await positionRevision(b, db)).fields.position!.revision;
  if (change === "manual move") ok(await owner.post(web(db, `/rows/${b}/move`), { after: null }));
  if (change === "new parent") {
    const parent = (await webDatabase(db)).properties.find((p) => p.config.role === "parent")!;
    ok(await owner.patch(web(db, `/rows/${b}`), { values: { [parent.id]: [a] } }));
  }
  if (change === "trash") ok(await owner.post(web(db, "/rows/delete"), { ids: [b] }));
  expect(await outcomes([command("row.move", { id: c, databaseId: db, after: b }, { ...bases(position, "position"), anchor })])).toMatchObject([
    { outcome: "conflicted", current: { id: b } },
  ]);
});

it("uses a retype receipt for a following cell edit and reports invalid values with their cell IDs", async () => {
  const db = await database();
  const propertyId = await property(db, { name: "Text", type: "text" });
  const rowId = await row(db, "Row", { [propertyId]: "1" });
  const field = `p:${propertyId}`;
  const rev = await propertyRevision(propertyId, db);
  const convert = command("property.update", { id: propertyId, databaseId: db, type: "number" }, bases(rev, "property", "cells"));
  const set = (value: string | number) =>
    command("row.setCells", { id: rowId, databaseId: db, values: { [propertyId]: value } }, { [field]: { commandId: convert.id } }, [convert.id]);
  expect(await outcomes([set(12), convert])).toMatchObject([
    { outcome: "applied", target: { fields: { [field]: { value: 12 } } } },
    { outcome: "applied", target: { fields: { cellType: { revision: expect.any(String) } } } },
  ]);
  expect(await outcomes([set("not a number")])).toMatchObject([{ outcome: "refused", reason: "validation", cell: { rowId, propertyId } }]);
  expect(await outcomes([set(13)])).toMatchObject([{ outcome: "conflicted", current: { id: rowId, fields: { [field]: { value: 12 } } } }]);
  const select = await property(db, { name: "Options", type: "text" });
  const queued = await revise(rowId);
  ok(await owner.patch(web(db, `/properties/${select}`), { type: "select" }));
  expect(
    await outcomes([command("row.setCells", { id: rowId, databaseId: db, values: { [select]: "unknown option" } }, bases(queued, `p:${select}`))]),
  ).toMatchObject([{ outcome: "refused", reason: "validation", cell: { rowId, propertyId: select } }]);
  const other = await property(db, { name: "Other", type: "text" });
  const base = await propertyRevision(other, db);
  const bad = command("property.update", { id: other, databaseId: db, type: "title" }, bases(base, "property", "cells"));
  const after = command("row.setCells", { id: rowId, databaseId: db, values: { [other]: "still text" } }, { [`p:${other}`]: { commandId: bad.id } }, [bad.id]);
  expect(await outcomes([bad, after])).toMatchObject([
    { outcome: "refused", reason: "validation" },
    { outcome: "blocked", reason: "dependency_failed" },
  ]);
  const rename = command("property.update", { id: other, databaseId: db, name: "Renamed" }, bases(base, "property"));
  const notRetyped = command("row.setCells", { id: rowId, databaseId: db, values: { [other]: "still text" } }, { [`p:${other}`]: { commandId: rename.id } }, [
    rename.id,
  ]);
  expect(await outcomes([rename, notRetyped])).toMatchObject([{ outcome: "applied" }, { outcome: "refused", reason: "validation" }]);
});

it("requires the whole-view and property bases for deletes", async () => {
  const db = await database();
  const id = await view(db, { name: "Second" });
  const v = await viewRevision(id, db);
  ok(await owner.patch(web(db, `/views/${id}`), { config: { filters: [] } }));
  expect(await outcomes([command("view.delete", { id, databaseId: db }, bases(v, "view"))])).toMatchObject([{ outcome: "conflicted" }]);
  const field = await property(db, { name: "Original", type: "text" });
  const p = await propertyRevision(field, db);
  ok(await owner.patch(web(db, `/properties/${field}`), { name: "New" }));
  expect(await outcomes([command("property.delete", { id: field, databaseId: db }, bases(p, "property", "cells"))])).toMatchObject([{ outcome: "conflicted" }]);
});

it("fences a deletion when a browser insert populated the column after capture", async () => {
  const db = await database();
  const field = await property(db, { name: "Status", type: "text" });
  const base = await propertyRevision(field, db);
  await row(db, "New row", { [field]: "new" });
  expect(await outcomes([command("property.delete", { id: field, databaseId: db }, bases(base, "property", "cells"))])).toMatchObject([
    { outcome: "conflicted", current: { fields: { cells: { value: [1, 0] } } } },
  ]);
});

it.each([
  ["subItems", "parent", "children"],
  ["dependencies", "blockedBy", "blocks"],
  ["duplicates", "duplicatedBy", "duplicates"],
])("fences deletion of either side of %s after the paired column changes", async (feature, role, pairedRole) => {
  const db = await database();
  ok(await owner.put(web(db, "/structure"), { [feature]: true }));
  const props = (await webDatabase(db)).properties;
  const field = props.find((p) => p.config.role === role)!.id;
  const twin = props.find((p) => p.config.role === pairedRole)!.id;
  const a = await row(db, "A");
  const b = await row(db, "B");
  const base = await propertyRevision(field, db);
  // A one-sided sync write isolates the paired counter from the source counter.
  app.db
    .update(pages)
    .set({ props: { [twin]: [b] } })
    .where(eq(pages.id, a))
    .run();
  expect(await outcomes([command("property.delete", { id: field, databaseId: db }, bases(base, "property", "cells"))])).toMatchObject([
    { outcome: "conflicted", current: { fields: { cells: { value: [0, 1] } } } },
  ]);
});

it("keeps the kinds of links whatever a device sends for their columns, and deletes related as the one column it is", async () => {
  const db = await database();
  ok(await owner.put(web(db, "/structure"), { related: true, duplicates: true }));
  const columnOf = async (role: string) => (await webDatabase(db)).properties.find((p) => p.config.role === role)!;
  const [a, b] = [await row(db, "A"), await row(db, "B")];
  for (const role of ["related", "duplicates"]) {
    const { id, config } = await columnOf(role);
    ok(await owner.patch(web(db, `/rows/${a}`), { values: { [id]: [b] } }));
    const change = { id, databaseId: db, name: `My ${role}`, config: { databaseId: randomUUID(), twinPropertyId: null } };
    const state = await applied(command("property.update", change, bases(await propertyRevision(id, db), "property")));
    expect(await columnOf(role)).toMatchObject({ id, name: `My ${role}`, config });
    expect(await outcomes([command("property.setMeaning", { id, databaseId: db, single: true }, bases(state, "property"))])).toMatchObject([
      { outcome: "refused", reason: "validation" },
    ]);
  }
  const { id } = await columnOf("related");
  await applied(command("property.delete", { id, databaseId: db }, bases(await propertyRevision(id, db), "property", "cells")));
  const { properties, rows } = await webDatabase(db);
  expect(properties.map((p) => p.config.role).filter(Boolean)).toEqual(["duplicates", "duplicatedBy"]);
  expect(app.db.select().from(pages).where(eq(pages.parentId, db)).all().some((page) => id in (page.props ?? {}))).toBe(false);
  expect(rows).toHaveLength(2);
});

it("takes a view setting that was removed and put back as unchanged, and a view that is again as it was for its deletion", async () => {
  const db = await database();
  const id = await view(db, { name: "Second" });
  ok(await owner.patch(web(db, `/views/${id}`), { config: { showPreview: true } }));
  const v = await viewRevision(id, db);
  ok(await owner.patch(web(db, `/views/${id}`), { config: {} }));
  ok(await owner.patch(web(db, `/views/${id}`), { config: { showPreview: true } }));
  await applied(command("view.update", { id, databaseId: db, config: { showPreview: false } }, bases(v, "config:showPreview")));
  const remove = () => outcomes([command("view.delete", { id, databaseId: db }, bases(v, "view"))]);
  expect(await remove()).toMatchObject([{ outcome: "conflicted", current: { fields: { view: { value: { config: { showPreview: false } } } } } }]);
  ok(await owner.patch(web(db, `/views/${id}`), { config: { showPreview: true } }));
  expect(await remove()).toMatchObject([{ outcome: "applied" }]);
});

it("doesn't take what was seen of a deleted view for a new one with the same id and the same settings", async () => {
  const db = await database();
  const id = randomUUID();
  const create = () => applied(command("view.create", { id, databaseId: db, name: "Board", type: "board" }));
  await create();
  const old = await viewRevision(id, db);
  ok(await owner.delete(web(db, `/views/${id}`)));
  await create();
  const now = await viewRevision(id, db);
  expect(now.fields.view!.value).toEqual(old.fields.view!.value);
  const rename = (state: MobileCommandTarget) => outcomes([command("view.update", { id, databaseId: db, name: "Mine" }, bases(state, "name"))]);
  expect(await rename(old)).toMatchObject([{ outcome: "conflicted", current: { fields: { name: { value: "Board" } } } }]);
  expect(await outcomes([command("view.delete", { id, databaseId: db }, bases(old, "view"))])).toMatchObject([{ outcome: "conflicted" }]);
  expect(await rename(now)).toMatchObject([{ outcome: "applied" }]);
});

it("returns a property conflict before selecting base fields for a retyped option edit", async () => {
  const db = await database();
  const field = await property(db, { name: "Status", type: "select", config: { options: [] } });
  const base = await propertyRevision(field, db);
  ok(await owner.patch(web(db, `/properties/${field}`), { type: "text" }));
  expect(await outcomes([command("property.update", { id: field, databaseId: db, config: { options: [] } }, bases(base, "property", "cells"))])).toMatchObject([
    { outcome: "conflicted", current: { fields: { property: { value: { type: "text" } } } } },
  ]);
});

it("requires database access for property-order revisions and a live property for property revisions", async () => {
  const db = await database();
  const member = await inviteUser(app, owner, { name: "No access", email: "order-revisions@example.test", password: "db-password" });
  expect((await getRevision(db, { kind: "propertyOrder" }, await device(member))).statusCode).toBe(404);
  expect((await getRevision(randomUUID(), { kind: "property", databaseId: db })).statusCode).toBe(404);
});

it("requires the exact base keys even when all required proofs are valid", async () => {
  const db = await database();
  const id = await view(db, { name: "Second" });
  const v = await viewRevision(id, db);
  expect(
    await outcomes([
      command("view.update", { id, databaseId: db, name: "Device" }, bases(v, "name", "type")),
      command("view.update", { id, databaseId: db, config: { showPreview: false }, unsetConfig: ["showPreview"] }, bases(v, "config:showPreview", "type")),
    ]),
  ).toMatchObject([
    { outcome: "refused", reason: "validation" },
    { outcome: "refused", reason: "validation" },
  ]);
});

it("guards twin capacity and oversized property-order revisions without exposing the target schema", async () => {
  const source = await database();
  const twin = await database();
  const add = app.db.$client.prepare("INSERT INTO database_properties (id, database_id, type, name) VALUES (?, ?, 'text', 'Column')");
  app.db.transaction(() => {
    for (let i = 0; i < 126; i++) add.run(`capacity-${i}`, twin);
  });
  const makeTwin = () =>
    command("property.create", { id: randomUUID(), databaseId: source, name: "Twin", type: "relation", twoWay: true, config: { databaseId: twin } });
  expect(await outcomes([makeTwin()])).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  const member = await inviteUser(app, owner, { name: "No twin access", email: "twin-limit@example.test", password: "db-password" });
  app.db
    .insert(pagePermissions)
    .values({ pageId: source, userId: await member.id(), role: "editor" })
    .run();
  expect(await outcomes([makeTwin()], await device(member))).toMatchObject([{ outcome: "refused", reason: "no_permission" }]);
  const order = await orderRevision(twin);
  const propertyIds = order.fields.order!.value as string[];
  add.run("overflow", twin);
  expect((await getRevision(twin, { kind: "propertyOrder" })).statusCode).toBe(400);
  expect(await outcomes([command("properties.reorder", { id: twin, propertyIds }, bases(order, "order"))])).toMatchObject([
    { outcome: "refused", reason: "validation" },
  ]);
});

it("queues the browser automation effect once for a sub-item parent change", async () => {
  const db = await database();
  ok(await owner.put(web(db, "/structure"), { subItems: true }));
  const parentCol = (await webDatabase(db)).properties.find((p) => p.config.role === "parent")!.id;
  const parentId = await row(db, "Parent");
  const id = await row(db, "Child");
  ok(
    await owner.post(web(db, "/automations"), {
      trigger: { type: "property_changed", propertyId: parentCol },
      steps: [{ type: "webhook", url: "https://example.test/parent" }],
    }),
  );
  const spy = vi.spyOn(app.automations, "runCommandEvent").mockResolvedValue();
  try {
    const move = command("row.move", { id, databaseId: db, parentId }, bases(await positionRevision(id, db), "position"));
    await applied(move);
    expect(spy).toHaveBeenCalledExactlyOnceWith(expect.any(String), move.id, db, id, expect.arrayContaining([expect.anything()]));
  } finally {
    spy.mockRestore();
  }
});

it("does not settle a database command in another database or a single-row selection", async () => {
  const db = await database();
  const other = await database();
  const rowId = await row(db, "Visible");
  const create = command("property.create", { id: randomUUID(), databaseId: db, name: "New", type: "text" });
  await applied(create);
  const read = deviceDatabase(app, headers);
  const selections: Record<string, string>[] = [{ databaseId: other }, { databaseId: db, rowId }];
  for (const selection of selections) {
    expect((await collect(read, { ...selection, pendingCommands: create.id })).page.settledCommands).toEqual([]);
  }
});

function storedButtonSettings() {
  const name = { id: "name", label: "Name", type: "text", required: true, hint: "Full name" };
  const choice = { id: "choice", label: "Choice", type: "select", required: false, options: ["a", "b"], futureField: { multiple: false } };
  return {
    futureProperty: { layout: [1, { enabled: false }] },
    button: {
      label: "Open",
      color: "blue",
      steps: [{ type: "open", url: "https://example.test/registration", futureStep: { mode: "in-app" } }],
      futureButton: { separator: "·" },
      form: { title: "Registration", description: "Form instructions", fields: [name, choice] as const },
    },
  };
}

async function formColumn(config: object) {
  const db = await database();
  const id = await property(db, { name: "Register", type: "button" });
  app.db.$client.prepare("UPDATE database_properties SET config = ? WHERE id = ?").run(JSON.stringify(config), id);
  const statement = app.db.$client.prepare("SELECT name, type, config FROM database_properties WHERE id = ?");
  const read = () => statement.get(id) as { name: string; type: string; config: string };
  const before = read();
  const revision = await propertyRevision(id, db);
  const update = (config: object, settings: { name?: string; type?: string } = {}) =>
    command(
      "property.update",
      { id, databaseId: db, config, ...settings },
      bases(revision, ...(!settings.type || settings.type === "button" ? ["property"] : ["property", "cells"])),
    );
  return { db, id, update, read, before };
}

it("stores an exact button form merge with opaque property, button, form and field settings intact", async () => {
  const original = storedButtonSettings();
  const { button } = original;
  const { update, read } = await formColumn(original);
  const [name, choice] = button.form.fields;
  const config = {
    ...original,
    button: {
      ...button,
      form: {
        ...button.form,
        title: "Updated",
        fields: [{ ...choice, required: true }, { id: "new", label: "Count", type: "number", required: false }, name],
      },
    },
  };
  expect((await outcomes([update(config)]))[0]).toMatchObject({ outcome: "applied" });
  expect(read().config).toBe(JSON.stringify(config));
});

it("refuses changes outside the form and keeps the stored button config byte-identical", async () => {
  const { button } = storedButtonSettings();
  const original = { button };
  const { update, read, before } = await formColumn(original);
  const [step] = button.steps;
  const edits = [
    { ...original, newPropertyKey: "added" },
    { ...original, button: { ...button, futureButton: { separator: "/" } } },
    { ...original, button: { ...button, steps: [{ ...step, futureStep: { mode: "outside" } }] } },
    { ...original, button: { ...button, steps: [{ ...step, url: "https://example.test/another-page" }] } },
  ];
  for (const [index, edit] of edits.entries()) {
    expect((await outcomes([update(edit)]))[0], `edit ${index}`).toMatchObject({ outcome: "refused", reason: "validation" });
    expect(read()).toEqual(before);
  }
});

it("refuses adding or moving opaque keys inside a button form", async () => {
  const { button } = storedButtonSettings();
  const original = { button };
  const { update, read, before } = await formColumn(original);
  const [name, choice] = button.form.fields;
  const { hint, ...withoutHint } = name;
  const edits = [
    { ...button.form, fields: [withoutHint, { ...choice, hint }] },
    { ...button.form, fields: [name, choice, { id: "added", label: "Extra", type: "text", required: false, hint }] },
    { ...button.form, extra: true },
    { ...button.form, fields: [{ ...name, extra: true }, choice] },
  ];
  for (const [index, form] of edits.entries()) {
    expect((await outcomes([update({ ...original, button: { ...button, form } })]))[0], `edit ${index}`).toMatchObject({
      outcome: "refused",
      reason: "validation",
    });
    expect(read()).toEqual(before);
  }
});

it("matches duplicate button form field IDs to stored occurrences in order", async () => {
  const { button } = storedButtonSettings();
  const first = { id: "same", label: "First", type: "text", required: false, hint: "first hint" };
  const second = { ...first, label: "Second", hint: "second hint" };
  const original = { button: { ...button, form: { ...button.form, fields: [first, second] } } };
  const { update, read, before } = await formColumn(original);
  const withFields = (fields: object[]) => ({ button: { ...button, form: { ...button.form, fields } } });
  for (const fields of [
    [second, first],
    [first, first],
  ]) {
    expect((await outcomes([update(withFields(fields))]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
    expect(read()).toEqual(before);
  }
  const config = withFields([
    { ...first, label: "Changed first" },
    { ...second, label: "Changed second" },
  ]);
  expect((await outcomes([update(config)]))[0]).toMatchObject({ outcome: "applied" });
  expect(read().config).toBe(JSON.stringify(config));
});

it("omits deleted options from a retained button form field", async () => {
  const original = storedButtonSettings();
  const { button } = original;
  const { update, read } = await formColumn(original);
  const [name, { options: _options, ...choice }] = button.form.fields;
  const config = { ...original, button: { ...button, form: { ...button.form, fields: [name, { ...choice, type: "text" }] } } };
  expect((await outcomes([update(config)]))[0]).toMatchObject({ outcome: "applied" });
  expect(read().config).toBe(JSON.stringify(config));
});

it("clears a button form and its opaque settings while retaining the rest of the config", async () => {
  const original = storedButtonSettings();
  const { update, read } = await formColumn(original);
  const config = { ...original, button: { ...original.button, form: null } };
  expect((await outcomes([update(config)]))[0]).toMatchObject({ outcome: "applied" });
  expect(read().config).toBe(JSON.stringify(config));
});

it("refuses a label change over opaque button settings and localizes both validation messages", async () => {
  ok(await owner.patch("/api/auth/me", { locale: "fr" }));
  const { button } = storedButtonSettings();
  const { update, read, before } = await formColumn({ button });
  const changed = { button: { ...button, label: "Different" } };
  expect((await outcomes([update(changed)]))[0]).toMatchObject({
    outcome: "refused",
    reason: "validation",
    message: "Ce bouton utilise des paramètres d’une version plus récente. Modifiez-le dans le navigateur ou mettez Nibloft à jour.",
  });
  expect(read()).toEqual(before);
  expect((await outcomes([update({ ...changed, undeliverable: true })]))[0]).toMatchObject({
    outcome: "refused",
    reason: "validation",
    message: "Les paramètres du bouton sont invalides.",
  });
  expect(read()).toEqual(before);
});

it("accepts a label change on a partial button without unknown keys and stores the parsed config", async () => {
  const form = { title: "Partial", fields: [{ id: "name", label: "Name", type: "text" }] };
  const { update, read } = await formColumn({ button: { label: "Open", steps: [], form } });
  const config = { button: { label: "Changed", steps: [], form } };
  expect((await outcomes([update(config)]))[0]).toMatchObject({ outcome: "applied" });
  expect(JSON.parse(read().config)).toEqual({
    button: { label: "Changed", color: "default", steps: [], form: { ...form, fields: [{ ...form.fields[0], required: false }] } },
  });
});

it("stores the parsed config when a clean button update sends a new opaque button key", async () => {
  const original = { button: { label: "Open", color: "default", steps: [], form: null } };
  const { update, read } = await formColumn(original);
  const config = { button: { ...original.button, label: "Changed", injectedKey: { unknown: true } } };
  expect((await outcomes([update(config)]))[0]).toMatchObject({ outcome: "applied" });
  expect(JSON.parse(read().config)).toEqual({ button: { ...original.button, label: "Changed" } });
});

it("applies a rename alongside an exact button form merge", async () => {
  const original = storedButtonSettings();
  const { update, read } = await formColumn(original);
  const config = { ...original, button: { ...original.button, form: { ...original.button.form, title: "Updated" } } };
  const [outcome] = await outcomes([update(config, { name: "New column name", type: "button" })]);
  expect(outcome).toMatchObject({ outcome: "applied", target: { fields: { property: { value: { name: "New column name" } } } } });
  expect(read()).toEqual({ name: "New column name", type: "button", config: JSON.stringify(config) });
});

it("requires the property type to stay unchanged to write the raw form merge", async () => {
  const original = storedButtonSettings();
  const { update, read, before } = await formColumn(original);
  const config = { ...original, button: { ...original.button, form: { ...original.button.form, title: "Updated" } } };
  expect((await outcomes([update(config, { type: "text" })]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(read()).toEqual(before);
});

it("replays the first button form receipt without writing again, even after a browser rename", async () => {
  const original = storedButtonSettings();
  const { db, id, update, read } = await formColumn(original);
  const config = { ...original, button: { ...original.button, form: { ...original.button.form, title: "Updated" } } };
  const input = update(config);
  const [first] = await outcomes([input]);
  expect(first).toMatchObject({ outcome: "applied" });
  const saved = read();
  expect(saved.config).toBe(JSON.stringify(config));
  app.db.$client.exec(`
    CREATE TEMP TABLE form_replay_writes (id TEXT);
    CREATE TEMP TRIGGER count_form_replay_write AFTER UPDATE OF config ON database_properties
      BEGIN INSERT INTO form_replay_writes VALUES (NEW.id); END;
  `);
  const count = () => app.db.$client.prepare("SELECT count(*) FROM form_replay_writes WHERE id = ?").pluck().get(id);
  expect((await outcomes([input]))[0]).toEqual(first);
  expect(count()).toBe(0);
  expect(read()).toEqual(saved);
  ok(await owner.patch(web(db, `/properties/${id}`), { name: "Renamed in browser" }));
  const afterBrowser = read();
  expect(afterBrowser).toEqual({ ...saved, name: "Renamed in browser" });
  const writes = count();
  expect((await outcomes([input]))[0]).toEqual(first);
  expect(count()).toBe(writes);
  expect(read()).toEqual(afterBrowser);
});

it("refuses a button form merge from a member without structure permissions", async () => {
  const original = storedButtonSettings();
  const { db, update, read, before } = await formColumn(original);
  const member = await inviteUser(app, owner, { name: "Form viewer", email: "form-viewer@example.test", password: "form-viewer-password" });
  app.db
    .insert(pagePermissions)
    .values({ pageId: db, userId: await member.id(), role: "viewer" })
    .run();
  expect((await member.get(web(db))).statusCode).toBe(200);
  const config = { ...original, button: { ...original.button, form: null } };
  expect((await outcomes([update(config)], await device(member)))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(read()).toEqual(before);
});

it("rejects deeply nested and oversized opaque button JSON before the parsed fallback", async () => {
  const original = { button: { label: "Open", color: "default", steps: [], form: null } };
  const { update, read, before } = await formColumn(original);
  let deep: unknown = 0;
  for (let depth = 0; depth < 1_800; depth++) deep = [deep];
  for (const hidden of [deep, Array.from({ length: 20_000 }, () => 0)]) {
    const input = update({ button: { ...original.button, label: "Must not apply", hidden } });
    const response = await send([input]);
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toMatchObject({ error: "invalid_input" });
    expect(read()).toEqual(before);
  }
  const tooMuchText = "x".repeat(MOBILE_COMMAND_BATCH_MAX_BYTES + 1);
  expect(mobileDatabaseCommandSchema.safeParse(update({ button: { ...original.button, description: tooMuchText } })).success).toBe(false);
  expect(mobileDatabaseCommandSchema.safeParse(update({ button: { ...original.button, [tooMuchText]: true } })).success).toBe(false);
});

it("sets what a column means through its own command, and an ordinary change leaves it", async () => {
  const db = await database();
  const who = await property(db, { name: "Assignee", type: "person" });
  const p = { id: who, databaseId: db };
  const stored = () => app.db.select().from(databaseProperties).where(eq(databaseProperties.id, who)).get()!.config;
  const target = await applied(
    command("property.setMeaning", { ...p, single: true, meaning: ["task.assignee"] }, bases(await propertyRevision(who, db), "property")),
  );
  expect(target.fields.property!.value).toMatchObject({ config: { single: true, meaning: ["task.assignee"] } });

  await applied(command("property.update", { ...p, name: "Who", config: {} }, bases(await propertyRevision(who, db), "property")));
  expect(stored()).toMatchObject({ single: true, meaning: ["task.assignee"] });
  await applied(command("property.update", { ...p, config: { meaning: ["tracker.owner"] } }, bases(await propertyRevision(who, db), "property")));
  expect(stored()).toMatchObject({ single: true, meaning: ["task.assignee"] });

  // Two entries are refused, naming the cell.
  const me = await owner.id();
  const other = await (await inviteUser(app, owner, { name: "Alice", email: "alice@example.test", password: "alice-passphrase" })).id();
  const rowId = await row(db, "Task", { [who]: [me] });
  const field = `p:${who}`;
  const base = async () => bases(await revise(rowId), field);
  expect((await outcomes([command("row.setCells", { id: rowId, databaseId: db, values: { [who]: [me, other] } }, await base())]))[0]).toMatchObject({
    outcome: "refused",
    reason: "validation",
    cell: { rowId, propertyId: who },
  });
  await applied(command("row.setCells", { id: rowId, databaseId: db, values: { [who]: [other] } }, await base()));

  await applied(command("property.update", { ...p, type: "text" }, bases(await propertyRevision(who, db), "property", "cells")));
  expect(stored()).not.toHaveProperty("meaning");
  expect(stored()).not.toHaveProperty("single");
});

it("declares a task list with one command for each column, moves a part to another column, and takes it away", async () => {
  const db = await database();
  const add = (name: string, type: string) => property(db, { name, type });
  const [stage, who, second, due] = [await add("Stage", "status"), await add("Who", "person"), await add("Reviewer", "person"), await add("When", "date")];
  const mean = async (id: string, ...meaning: string[]) =>
    command("property.setMeaning", { id, databaseId: db, meaning }, bases(await propertyRevision(id, db), "property"));
  const list = () => {
    const found = taskColumns({ properties: listProperties(app.db, db) });
    return found && { status: found.status.id, assignee: found.assignee?.id, due: found.due?.id };
  };
  await applied(await mean(due, "task.due"));
  await applied(await mean(who, "task.assignee"));
  expect(list()).toBeUndefined();
  await applied(await mean(stage, "task.status"));
  expect(list()).toEqual({ status: stage, assignee: who, due });
  for (const id of [stage, who, due])
    await applied(command("property.update", { id, databaseId: db, name: `New ${id}`, config: {} }, bases(await propertyRevision(id, db), "property")));
  expect(list()).toEqual({ status: stage, assignee: who, due });
  // The copy on the device has them.
  const { frames } = await collect(deviceDatabase(app, headers), { databaseId: db });
  const schema = frames.get("schema");
  if (schema?.type !== "schema") throw new Error("no schema");
  expect(schema.properties.flatMap(({ id, config }) => (config.meaning ? [[id, config.meaning]] : []))).toEqual([
    [stage, ["task.status"]],
    [who, ["task.assignee"]],
    [due, ["task.due"]],
  ]);
  // One column at a time has a part, of its type.
  for (const [id, meaning] of [
    [second, "task.assignee"],
    [second, "task.due"],
  ] as const)
    expect((await outcomes([await mean(id, meaning)]))[0]).toMatchObject({ outcome: "refused" });
  await applied(await mean(who));
  await applied(await mean(second, "task.assignee"));
  expect(list()).toEqual({ status: stage, assignee: second, due });
  await applied(await mean(stage));
  expect(list()).toBeUndefined();
});

it("sets all columns of a task list with one command, whole or not at all, and says who changed them meanwhile", async () => {
  const db = await database();
  const add = (name: string, type: string) => property(db, { name, type });
  const [stage, second, who, due] = [await add("Stage", "status"), await add("Phase", "status"), await add("Who", "person"), await add("When", "date")];
  const none = { status: null, assignee: null, due: null };
  const set = (columns: object, expected: object, base = {}) => command("properties.setTaskColumns", { id: db, ...columns, expected }, base);
  const list = () => declaredTaskColumnIds({ properties: listProperties(app.db, db) });
  const all = { status: stage, assignee: who, due };

  const target = await applied(set(all, none));
  expect(list()).toEqual(all);
  expect(target).toMatchObject({ id: db, fields: { taskColumns: { value: all } } });
  // The web has the same declaration.
  expect(declaredTaskColumnIds(await webDatabase(db))).toEqual(all);
  // Moved to another column and one part taken away.
  await applied(set({ status: second, assignee: who, due: null }, all));
  expect(list()).toEqual({ status: second, assignee: who, due: null });

  // Changed on the web since: a conflict with what is declared now, and nothing is changed.
  ok(await owner.put(web(db, "/task-columns"), all));
  expect((await outcomes([set(none, { status: second, assignee: who, due: null })]))[0]).toMatchObject({
    outcome: "conflicted",
    current: { id: db, fields: { taskColumns: { value: all } } },
  });
  expect(list()).toEqual(all);
  // Unless that is what this command wants too.
  await applied(set(all, none));
  // One column that doesn't fit, or is gone: none of the three is changed.
  expect((await outcomes([set({ status: second, assignee: due, due: null }, all)]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  expect((await outcomes([set({ status: second, assignee: who, due: "gone" }, all)]))[0]).toMatchObject({ outcome: "refused", reason: "target_deleted" });
  expect((await outcomes([set({ status: second, assignee: who, due }, all, bases(await propertyRevision(who, db), "property"))]))[0]).toMatchObject({
    outcome: "refused",
    reason: "validation",
  });
  expect(list()).toEqual(all);
  // Without a status there is no list to say the rest of: such a command isn't read.
  expect((await send([set({ status: null, assignee: who, due: null }, all)])).statusCode).toBe(400);
  await applied(set(none, all));
  expect(list()).toEqual(none);
});

it.each(["rename", "options", "delete"] as const)("never lets a change that follows a task list overwrite somebody else's: %s", async (kind) => {
  const db = await database();
  const stage = await property(db, { name: "Stage", type: "status" });
  const now = () => listProperties(app.db, db).find(({ id }) => id === stage);
  const none = { status: null, assignee: null, due: null };
  const seen = await propertyRevision(stage, db);
  const options = now()!.config.options!;
  const renamed = (index: number, name: string) => ({ config: { options: options.map((option, i) => (i === index ? { ...option, name } : option)) } });
  const mine = kind === "rename" ? { name: "Mine" } : kind === "options" ? renamed(1, "Mine") : {};
  const theirs = kind === "options" ? renamed(0, "Theirs") : { name: "Theirs" };
  const change = (base: MobileDatabaseCommand["base"], dependsOn: string[] = []) =>
    command(
      kind === "delete" ? "property.delete" : "property.update",
      { id: stage, databaseId: db, ...mine },
      { ...base, ...(kind === "delete" && bases(seen, "cells")) },
      dependsOn,
    );
  const kept = () => (kind === "options" ? now()?.config.options![0]!.name : now()?.name);

  ok(await owner.patch(web(db, `/properties/${stage}`), theirs));
  expect(await outcomes([change(bases(seen, "property"))])).toMatchObject([{ outcome: "conflicted" }]);
  // The task list was declared without saying how the device saw the column, so it is no base for a change of it.
  const declare = command("properties.setTaskColumns", { id: db, ...none, status: stage, expected: none });
  expect(await outcomes([declare, change({ property: { commandId: declare.id } }, [declare.id])])).toMatchObject([
    { outcome: "applied" },
    { outcome: "refused", reason: "validation" },
  ]);
  expect(kept()).toBe("Theirs");
  // With what the device saw before, it stays the conflict that it is.
  expect(await outcomes([change(bases(seen, "property"))])).toMatchObject([{ outcome: "conflicted" }]);
  expect(kept()).toBe("Theirs");
});

it("tells somebody without the role nothing of a task list, and a device that its copy has the change", async () => {
  const db = await database();
  const stage = await property(db, { name: "Stage", type: "status" });
  const none = { status: null, assignee: null, due: null };
  const declared = { ...none, status: stage };
  const set = (id: string, columns: object, expected: object) => command("properties.setTaskColumns", { id, ...columns, expected });
  const declare = set(db, declared, none);
  await applied(declare);
  const { page } = await collect(deviceDatabase(app, headers), { databaseId: db, pendingCommands: declare.id });
  expect(page.settledCommands).toEqual([declare.id]);

  // A conflict would name the columns, and a missing one would say that the others are there.
  const person = await inviteUser(app, owner, { name: "Alice", email: "alice@example.test", password: "alice-passphrase" });
  const theirs = await device(person);
  const ask = async (id: string) =>
    (await outcomes([set(id, none, none), set(id, none, { ...none, status: "guess" }), set(id, { ...none, status: "gone" }, declared)], theirs)).map(
      ({ id: _, ...answer }) => answer,
    );
  const missing = await ask(randomUUID());
  expect(missing).toMatchObject(Array(3).fill({ outcome: "refused", reason: "no_permission" }));
  expect(await ask(db)).toEqual(missing);
  app.db.insert(pagePermissions).values({ pageId: db, userId: await person.id(), role: "viewer" }).run();
  expect(await ask(db)).toEqual(missing);
  expect(declaredTaskColumnIds({ properties: listProperties(app.db, db) })).toEqual(declared);
});

it("refuses the columns of a task list from somebody who may not change the whole database, and in a locked one", async () => {
  const db = await database();
  const stage = await property(db, { name: "Stage", type: "status" });
  const declare = () =>
    command("properties.setTaskColumns", { id: db, status: stage, assignee: null, due: null, expected: { status: null, assignee: null, due: null } });
  const declared = () => declaredTaskColumnIds({ properties: listProperties(app.db, db) }).status;
  const person = await inviteUser(app, owner, { name: "Alice", email: "alice@example.test", password: "alice-passphrase" });
  const theirs = await device(person);
  const refused = { outcome: "refused", reason: "no_permission" };
  // No access at all, then to read, then to one row to edit: the answer is the same.
  expect((await outcomes([declare()], theirs))[0]).toMatchObject(refused);
  const userId = await person.id();
  const share = (pageId: string, role: "viewer" | "editor") => app.db.insert(pagePermissions).values({ pageId, userId, role }).run();
  share(await row(db, "Task"), "editor");
  expect((await outcomes([declare()], theirs))[0]).toMatchObject(refused);
  share(db, "viewer");
  expect((await outcomes([declare()], theirs))[0]).toMatchObject(refused);
  expect(declared()).toBeNull();

  ok(await owner.patch(`/api/pages/${db}`, { locked: true }));
  expect((await outcomes([declare()]))[0]).toMatchObject({ outcome: "refused", reason: "locked" });
  expect(declared()).toBeNull();
  ok(await owner.patch(`/api/pages/${db}`, { locked: false }));
  app.db.update(pagePermissions).set({ role: "editor" }).where(eq(pagePermissions.pageId, db)).run();
  expect((await outcomes([declare()], theirs))[0]).toMatchObject({ outcome: "applied" });
  expect(declared()).toBe(stage);
});

it("asks before cells are cut down to one entry, needs the cells the person saw, and the right to do it", async () => {
  const db = await database();
  const who = await property(db, { name: "Assignee", type: "person" });
  const me = await owner.id();
  const guest = await inviteUser(app, owner, { name: "Alice", email: "alice@example.test", password: "alice-passphrase" });
  const rowId = await row(db, "Task", { [who]: [me, await guest.id()] });
  const p = { id: who, databaseId: db };
  const cell = () => (app.db.select().from(pages).where(eq(pages.id, rowId)).get()!.props as Record<string, unknown>)[who];
  const seen = await propertyRevision(who, db);
  // The refusal says how many rows have several, and names those this person can read, a template marked.
  const template = ok<{ template: { id: string } }>(await owner.post(web(db, "/templates"), {})).template.id;
  ok(await owner.patch(web(db, `/rows/${template}`), { values: { [who]: [me, await guest.id()] } }));
  expect((await outcomes([command("property.setMeaning", { ...p, single: true }, bases(seen, "property"))]))[0]).toMatchObject({
    outcome: "refused",
    reason: "validation",
    severalEntries: {
      total: 2,
      rows: expect.arrayContaining([
        { id: rowId, title: "Task", entries: 2 },
        { id: template, title: expect.any(String), entries: 2, template: true },
      ]),
    },
  });
  // Without the cells' revision, or with an old one, nothing is cut.
  expect((await outcomes([command("property.setMeaning", { ...p, single: true, keep: "first" }, bases(seen, "property"))]))[0]!.outcome).not.toBe("applied");
  ok(await owner.patch(web(db, `/rows/${rowId}`), { values: { [who]: [await guest.id(), me] } }));
  expect((await outcomes([command("property.setMeaning", { ...p, single: true, keep: "first" }, bases(seen, "property", "cells"))]))[0]!.outcome).toBe(
    "conflicted",
  );
  expect(cell()).toHaveLength(2);
  await applied(command("property.setMeaning", { ...p, single: true, keep: "first" }, bases(await propertyRevision(who, db), "property", "cells")));
  expect(cell()).toEqual([await guest.id()]);

  const stranger = await device(guest);
  expect(
    (await outcomes([command("property.setMeaning", { ...p, single: false }, bases(await propertyRevision(who, db), "property"))], stranger))[0],
  ).toMatchObject({
    outcome: "refused",
  });
});
