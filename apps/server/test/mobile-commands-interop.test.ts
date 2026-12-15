import { randomBytes, randomUUID } from "node:crypto";
import { mobileCommandResultsSchema, mobileCommandRevisionSchema, type MobileCommand } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { applyChanges, changesSince, mergePage, type SyncPage } from "../src/sync.js";
import { openDb } from "../src/db/index.js";
import { workspaces } from "../src/db/schema.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

const PATH = "/api/mobile/v1/commands";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let token: TokenPair;
let workspaceId: string;
let incarnation: string;

function uuidAt(time: number) {
  const clock = time.toString(16).padStart(12, "0");
  const entropy = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
}
const make = (type: string, payload: Record<string, unknown>, base: MobileCommand["base"] = {}, dependsOn: string[] = [], id = uuidAt(Date.now())) => ({
  id,
  type,
  payload,
  base,
  dependsOn,
});
function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}
const send = (commands: unknown[], device = token) => anon.post(PATH, { incarnation, commands }, bearer(device.access_token));
const outcomes = async (commands: unknown[], device = token) => mobileCommandResultsSchema.parse(ok(await send(commands, device))).outcomes;
const revise = async (id: string, device = token) =>
  mobileCommandRevisionSchema.parse(ok(await anon.request("GET", `${PATH}/revisions?id=${id}`, undefined, bearer(device.access_token))));
const q = (query: string, ...parameters: unknown[]) =>
  app.db.$client
    .prepare(query)
    .pluck()
    .get(...parameters);

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  workspaceId = await admin.personalWorkspace();
  token = await signInDevice(anon, admin);
  incarnation = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, bearer(token.access_token))).watermark.incarnation;
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
});

it("G1: guest editor: create under shared page, rename, move; guests turned off before replay", async () => {
  const page = await admin.createPage(workspaceId, "Shared");
  const other = await admin.createPage(workspaceId, "Not shared");
  const { url } = ok(await admin.post(`/api/pages/${page}/guests`, { email: "gina@dehors.fr", role: "editor" }));
  const gina = new Client(app);
  ok(
    await gina.post(`/api/invitations/${url.split("/invite/")[1]}/accept`, { name: "Gina", email: "gina@dehors.fr", password: "gina-password", locale: "fr" }),
  );
  const ginaAnon = new Client(app);
  const ginaToken = await signInDevice(ginaAnon, gina);
  const sub = randomUUID();
  const webCreate = await gina.post("/api/pages", { workspaceId, parentId: page, title: "web sub" });
  const got = await outcomes(
    [
      make("page.create", { id: sub, workspaceId, parentId: page, title: "Guest sub", linkInParent: false }),
      make("page.create", { id: randomUUID(), workspaceId, parentId: null, title: "root", linkInParent: false }),
      make("page.create", { id: randomUUID(), workspaceId, parentId: other, title: "elsewhere", linkInParent: false }),
    ],
    ginaToken,
  );
  expect(got.map((o) => o.outcome)).toEqual([webCreate.statusCode === 200 ? "applied" : "refused", "refused", "refused"]);
  // Move: guest has editor, browser requires full.
  const rev = await revise(sub, ginaToken);
  const webMove = await gina.post(`/api/pages/${sub}/move`, { parentId: page, index: 0 });
  const move = await outcomes([make("page.move", { id: sub, parentId: page, index: 0 }, { location: rev.fields.location!.revision })], ginaToken);
  expect(webMove.statusCode).toBe(404);
  expect(move[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  // Guests off: device must get 401, nothing applied.
  ok(await admin.put("/api/admin/settings", { allowGuests: false }));
  const rename = make("page.rename", { id: sub, title: "after off" }, { title: rev.fields.title!.revision });
  const res = await send([rename], ginaToken);
  expect(res.statusCode).toBe(401);
  expect(q("SELECT title FROM pages WHERE id = ?", sub)).toBe("Guest sub");
});

it("K1: a real desktop replica pulls a web edit after a fast iPad clock", async () => {
  const id = await admin.createPage(workspaceId, "Start");
  const rev = await revise(id);
  // Device clock 4 minutes fast (inside the accepted skew).
  const skewed = Date.now() + 4 * 60_000;
  const got = await outcomes([make("page.rename", { id, title: "iPad" }, { title: rev.fields.title!.revision }, [], uuidAt(skewed))]);
  expect(got[0]).toMatchObject({ outcome: "applied" });
  const mobileClock = JSON.parse(q("SELECT field_clock FROM pages WHERE id = ?", id) as string).title as number;
  expect(mobileClock).toBeLessThan(skewed);
  const replica = openDb(":memory:");
  try {
    replica.insert(workspaces).values({ id: workspaceId, name: "Desktop replica", kind: "shared" }).run();
    const first = changesSince(app.db, workspaceId, 0, null);
    await applyChanges(replica, null, workspaceId, "server", first.changes);
    const readTitle = () => replica.$client.prepare("SELECT title FROM pages WHERE id = ?").pluck().get(id);
    expect(readTitle()).toBe("iPad");
    // Make the later web write occur in a different desktop clock millisecond.
    await new Promise((resolve) => setTimeout(resolve, 5));
    ok(await admin.patch(`/api/pages/${id}`, { title: "Web" }));
    const webClock = JSON.parse(q("SELECT field_clock FROM pages WHERE id = ?", id) as string).title as number;
    const desktop = { title: "iPad", fieldClock: { title: mobileClock } } as unknown as SyncPage;
    const merged = mergePage(desktop, { title: "Web", fieldClock: { title: webClock } } as unknown as SyncPage);
    expect(merged?.fields.title).toBe("Web");
    const second = changesSince(app.db, workspaceId, first.seq, null);
    await applyChanges(replica, null, workspaceId, "server", second.changes);
    expect(readTitle()).toBe("Web");
  } finally {
    replica.$client.close();
  }
});

it("K2: two devices, same cell, current base vs stale base, and a multi-cell edit where one cell loses", async () => {
  const db = ok(await admin.post("/api/databases", { workspaceId, title: "DB" })).database;
  const p = async (name: string) => ok(await admin.post(`/api/databases/${db.id}/properties`, { name, type: "text" })).property.id as string;
  const left = await p("L");
  const right = await p("R");
  const row = ok(await admin.post(`/api/databases/${db.id}/rows`, { values: {} })).row.id as string;
  const t0 = Date.now();
  const a = await revise(row);
  const second = await signInDevice(anon, admin);
  const b = await revise(row, second);
  const base = (r: typeof a, f: string) => ({ [`p:${f}`]: r.fields[`p:${f}`]!.revision });
  // Device B edits left later in wall time, device A earlier; B arrives first.
  const bEdit = make("row.setCells", { id: row, databaseId: db.id, values: { [left]: "B" } }, base(b, left), [], uuidAt(t0 + 2000));
  expect((await outcomes([bEdit], second))[0]).toMatchObject({ outcome: "applied" });
  const aEdit = make(
    "row.setCells",
    { id: row, databaseId: db.id, values: { [left]: "A", [right]: "A-right" } },
    { ...base(a, left), ...base(a, right) },
    [],
    uuidAt(t0 + 1000),
  );
  const got = (await outcomes([aEdit]))[0];
  expect(got.outcome).toBe("conflicted");
  const props = JSON.parse(q("SELECT props FROM pages WHERE id = ?", row) as string);
  expect(props[right]).toBeUndefined();
  expect(props[left]).toBe("B");
});

it("X1: blocked command is not counted as applied and a dependency on another user's command stays missing", async () => {
  const create = make("page.create", { id: randomUUID(), workspaceId, parentId: null, title: "Mine", linkInParent: false });
  expect((await outcomes([create]))[0]).toMatchObject({ outcome: "applied" });
  const other = await signInDevice(anon, admin); // same user, other lineage
  const dependent = make("page.rename", { id: create.payload.id, title: "x" }, { title: { commandId: create.id } }, [create.id]);
  const got = (await outcomes([dependent], other))[0];
  expect(got).toMatchObject({ outcome: "blocked", reason: "dependency_missing" });
});

it("X2: 50 commands, each depending on 50 ids, is bounded work", async () => {
  const ids = Array.from({ length: 50 }, () => uuidAt(Date.now()));
  const commands = ids.map((id, i) =>
    make(
      "page.create",
      { id: randomUUID(), workspaceId, parentId: null, title: `p${i}`, linkInParent: false },
      {},
      ids.filter((x) => x !== id),
      id,
    ),
  );
  const res = await send(commands);
  expect(res.statusCode).toBe(200);
});

it("stores only the named cell and row revision for a one-cell edit in a 50-column row", async () => {
  const database = ok(await admin.post("/api/databases", { workspaceId, title: "Wide" })).database;
  const values: Record<string, string> = { [database.properties[0].id]: "Title" };
  let edited = "";
  for (let i = database.properties.length; i < 50; i++) {
    edited = ok(await admin.post(`/api/databases/${database.id}/properties`, { name: `Field ${i}`, type: "text" })).property.id;
    values[edited] = "x".repeat(32);
  }
  const row = ok(await admin.post(`/api/databases/${database.id}/rows`, { values })).row.id;
  const field = `p:${edited}`;
  const base = await revise(row);
  expect(Object.keys(base.fields).filter((key) => key.startsWith("p:"))).toHaveLength(50);
  const edit = make("row.setCells", { id: row, databaseId: database.id, values: { [edited]: "Changed" } }, { [field]: base.fields[field]!.revision });
  const response = await send([edit]);
  const outcome = mobileCommandResultsSchema.parse(ok(response)).outcomes[0]!;
  expect(outcome).toMatchObject({ outcome: "applied", target: { revision: expect.any(String), fields: { [field]: { value: "Changed" } } } });
  if (outcome.outcome !== "applied") throw new Error("Expected an applied cell edit.");
  expect(Object.keys(outcome.target.fields)).toEqual([field]);

  const { incarnation: _, ...full } = await revise(row);
  expect(outcome.target.revision).toBe(full.revision);
  const saved = q("SELECT length(CAST(outcome AS BLOB)) FROM mobile_command_receipts WHERE command_id = ?", edit.id) as number;
  const unprojected = Buffer.byteLength(JSON.stringify({ ...outcome, target: full }));
  if (process.env.NIBLOFT_MEASURE_RECEIPT) console.log(`stored cell receipt ${saved} bytes, full target receipt ${unprojected} bytes`);
  expect(saved).toBeLessThan(600);
  expect(unprojected).toBeGreaterThan(saved * 10);
  ok(await admin.patch(`/api/databases/${database.id}/rows/${row}`, { values: { [edited]: "Changed again" } }));
  expect((await send([edit])).body).toBe(response.body);
});

it.each([0, -60_000])("advances the Desktop clock when SQLite wall time changes by %i ms between renames", async (step) => {
  const id = await admin.createPage(workspaceId, "Start");
  const firstTime = Math.ceil(Date.now() / 1000) * 1000 + 1000;
  let wallTime = firstTime;
  app.db.$client.function("unixepoch", (_mode: string) => wallTime / 1000);
  const rename = async (title: string) => {
    const base = (await revise(id)).fields.title!.revision;
    const command = make("page.rename", { id, title }, { title: base }, [], uuidAt(firstTime + 120_000));
    expect(await outcomes([command])).toMatchObject([{ outcome: "applied" }]);
    return JSON.parse(q("SELECT field_clock FROM pages WHERE id = ?", id) as string).title as number;
  };

  const replica = openDb(":memory:");
  try {
    replica.insert(workspaces).values({ id: workspaceId, name: "Desktop replica", kind: "shared" }).run();
    const readTitle = () => replica.$client.prepare("SELECT title FROM pages WHERE id = ?").pluck().get(id);
    const firstClock = await rename("First edit");
    expect(firstClock).toBe(firstTime);
    const first = changesSince(app.db, workspaceId, 0, null);
    await applyChanges(replica, null, workspaceId, "server", first.changes);
    expect(readTitle()).toBe("First edit");

    wallTime += step;
    const secondClock = await rename("Second edit");
    expect(secondClock).toBe(firstClock + 1);
    const second = changesSince(app.db, workspaceId, first.seq, null);
    await applyChanges(replica, null, workspaceId, "server", second.changes);
    expect(readTitle()).toBe("Second edit");
  } finally {
    replica.$client.close();
  }
});

it("uses the web field clock after a web rename supersedes a fast iPad's order entry", async () => {
  const id = await admin.createPage(workspaceId, "Original");
  const second = await signInDevice(anon, admin);
  const stale = (await revise(id, second)).fields.title!.revision;
  const fresh = (await revise(id)).fields.title!.revision;
  const firstTime = Math.ceil(Date.now() / 1000) * 1000 + 1000;
  let wallTime = firstTime;
  app.db.$client.function("unixepoch", (_mode: string) => wallTime / 1000);

  const fast = uuidAt(firstTime + 4 * 60_000);
  expect(await outcomes([make("page.rename", { id, title: "Fast iPad" }, { title: fresh }, [], fast)])).toMatchObject([{ outcome: "applied" }]);
  expect(q("SELECT clock FROM mobile_command_field_order WHERE page_id = ? AND field = 'title'", id)).toBe(firstTime + 4 * 60_000);

  wallTime += 60_000;
  ok(await admin.patch(`/api/pages/${id}`, { title: "Browser" }));
  expect(JSON.parse(q("SELECT field_clock FROM pages WHERE id = ?", id) as string).title).toBe(wallTime);
  wallTime += 1000;
  const later = make("page.rename", { id, title: "Second iPad" }, { title: stale }, [], uuidAt(wallTime));
  expect(await outcomes([later], second)).toMatchObject([{ outcome: "conflicted" }]);
  expect(q("SELECT title FROM pages WHERE id = ?", id)).toBe("Browser");
  const current = (await revise(id, second)).fields.title!.revision;
  const reviewed = make("page.rename", later.payload, { title: current }, [], uuidAt(wallTime + 1));
  expect(await outcomes([reviewed], second)).toMatchObject([{ outcome: "applied" }]);
  expect(q("SELECT clock FROM mobile_command_field_order WHERE page_id = ? AND field = 'title'", id)).toBe(wallTime + 1);
  expect(q("SELECT title FROM pages WHERE id = ?", id)).toBe("Second iPad");
});

it("conflicts only stale dependent fields and replays the original applied and conflict receipts", async () => {
  const db = ok(await admin.post("/api/databases", { workspaceId, title: "DB" })).database;
  const route = `/api/databases/${db.id}`;
  const number = ok(await admin.post(route + "/properties", { name: "Amount", type: "number" })).property.id as string;
  const notes = ok(await admin.post(route + "/properties", { name: "Notes", type: "text" })).property.id as string;
  const id = ok(await admin.post(route + "/rows", { values: { [number]: 1 } })).row.id as string;
  const field = "p:" + number;
  const noteField = "p:" + notes;
  const before = await revise(id);
  const edit = (values: Record<string, unknown>, base: MobileCommand["base"], dependsOn: string[] = []) =>
    make("row.setCells", { id, databaseId: db.id, values }, base, dependsOn, uuidAt(Date.now() + 30_000));
  const first = edit({ [number]: 2 }, { [field]: before.fields[field]!.revision });
  const [applied] = await outcomes([first]);
  expect(applied).toMatchObject({ outcome: "applied", target: { fields: { [field]: { value: 2 } } } });
  ok(await admin.patch(route + "/rows/" + id, { values: { [number]: 5 } }));
  const second = edit({ [number]: 3, [notes]: "independent" }, { [field]: { commandId: first.id }, [noteField]: before.fields[noteField]!.revision }, [
    first.id,
  ]);
  const [replayed, conflict] = await outcomes([first, second]);
  expect(replayed).toEqual(applied);
  expect(conflict).toMatchObject({ outcome: "conflicted", current: { id, fields: { [field]: { value: 5 } } } });
  expect(Object.keys(conflict!.outcome === "conflicted" ? conflict!.current.fields : {})).toEqual([field]);
  expect(ok(await admin.get(route + "/rows/" + id)).row.values[notes] ?? null).toBeNull();
  ok(await admin.patch(route + "/rows/" + id, { values: { [number]: 6 } }));
  expect(await outcomes([second, first])).toEqual([conflict, applied]);

  // A direct base from an older client still uses timestamps.
  const legacy = edit({ [number]: 7 }, { [field]: before.fields[field]!.revision });
  expect(await outcomes([legacy])).toMatchObject([{ outcome: "applied", target: { fields: { [field]: { value: 7 } } } }]);

  const fresh = await revise(id);
  const a = edit({ [number]: 8 }, { [field]: fresh.fields[field]!.revision });
  const b = edit({ [number]: 9 }, { [field]: { commandId: a.id } }, [a.id]);
  const together = await outcomes([a, b]);
  expect(together).toMatchObject([
    { outcome: "applied", target: { fields: { [field]: { value: 8 } } } },
    { outcome: "applied", target: { fields: { [field]: { value: 9 } } } },
  ]);
  expect(await outcomes([a, b])).toEqual(together);
});

it("lets desktop pull a browser cell edit after an iPad with a fast clock", async () => {
  const db = ok(await admin.post("/api/databases", { workspaceId, title: "DB" })).database;
  const route = `/api/databases/${db.id}`;
  const field = ok(await admin.post(route + "/properties", { name: "Amount", type: "number" })).property.id as string;
  const id = ok(await admin.post(route + "/rows", { values: { [field]: 1 } })).row.id as string;
  const key = "p:" + field;
  const initial = await revise(id);
  const ahead = Date.now() + 299_000;
  const ipad = make("row.setCells", { id, databaseId: db.id, values: { [field]: 2 } }, { [key]: initial.fields[key]!.revision }, [], uuidAt(ahead));
  expect(await outcomes([ipad])).toMatchObject([{ outcome: "applied" }]);
  const readClock = () => (JSON.parse(q("SELECT field_clock FROM pages WHERE id = ?", id) as string) as Record<string, number>)[key]!;
  const ipadClock = readClock();
  expect(ipadClock).toBeLessThan(ahead);
  expect(Date.parse(ok(await admin.get(route + "/rows/" + id)).row.updatedAt)).toBeLessThan(ahead);
  const desktop = openDb(":memory:");
  try {
    desktop.insert(workspaces).values({ id: workspaceId, name: "Desktop replica", kind: "shared" }).run();
    const first = changesSince(app.db, workspaceId, 0, null);
    await applyChanges(desktop, null, workspaceId, "server", first.changes);
    const readCell = () => JSON.parse(desktop.$client.prepare("SELECT props FROM pages WHERE id = ?").pluck().get(id) as string)[field];
    expect(readCell()).toBe(2);

    await new Promise((resolve) => setTimeout(resolve, 5));
    ok(await admin.patch(route + "/rows/" + id, { values: { [field]: 3 } }));
    expect(readClock()).toBeGreaterThan(ipadClock);
    const after = changesSince(app.db, workspaceId, first.seq, null);
    await applyChanges(desktop, null, workspaceId, "server", after.changes);
    expect(readCell()).toBe(3);
    expect(ok(await admin.get(route + "/rows/" + id)).row.values[field]).toBe(3);
  } finally {
    desktop.$client.close();
  }
});

it("accepts a dependent no-op but conflicts after the browser changes the cell and puts it back", async () => {
  const db = ok(await admin.post("/api/databases", { workspaceId, title: "DB" })).database;
  const route = `/api/databases/${db.id}`;
  const property = ok(await admin.post(route + "/properties", { name: "Amount", type: "number" })).property.id as string;
  const row = ok(await admin.post(route + "/rows", { values: { [property]: 1 } })).row.id as string;
  const field = "p:" + property;
  const edit = (value: number, base: MobileCommand["base"], dependsOn: string[] = []) =>
    make("row.setCells", { id: row, databaseId: db.id, values: { [property]: value } }, base, dependsOn, uuidAt(Date.now() + 30_000));
  const first = edit(2, { [field]: (await revise(row)).fields[field]!.revision });
  const noOp = edit(2, { [field]: { commandId: first.id } }, [first.id]);
  expect(await outcomes([noOp, first])).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);

  const rowRoute = route + "/rows/" + row;
  await new Promise((resolve) => setTimeout(resolve, 5));
  ok(await admin.patch(rowRoute, { values: { [property]: 5 } }));
  ok(await admin.patch(rowRoute, { values: { [property]: 2 } }));
  const dependent = edit(3, { [field]: { commandId: noOp.id } }, [noOp.id]);
  expect(await outcomes([dependent])).toMatchObject([{ outcome: "conflicted", current: { fields: { [field]: { value: 2 } } } }]);
  expect(ok(await admin.get(rowRoute)).row.values[property]).toBe(2);
});
