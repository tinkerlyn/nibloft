import { randomBytes, randomUUID } from "node:crypto";
import {
  applyView,
  groupRows,
  mobileCommandResultsSchema,
  withRowPlaced,
  type DatabaseData,
  type DatabaseProperty,
  type MobileCommandOutcome,
  type RowPlace,
  type ViewContext,
} from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { pagePermissions } from "../src/db/schema.js";
import { changesOfDatabase } from "../src/row-change-log.js";
import { placeRow } from "../src/row-order.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { applyPage, collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** The order by hand: one for all the views of a database without a sort. */
vi.setConfig({ testTimeout: 60_000 });

let app: FastifyInstance;
let owner: Client;
let ownerId: string;
let space: string;
let items: string;
let status: string;
const r = {} as Record<"A" | "B" | "C" | "D", string>;

const ok = (answer: LightMyRequestResponse) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const newDatabase = async (title: string) => ok(await owner.post("/api/databases", { workspaceId: space, title })).database.id as string;
const add = async (title: string, values = {}, id = items): Promise<string> => ok(await owner.post(`/api/databases/${id}/rows`, { title, values })).row.id;
const read = async (client = owner): Promise<DatabaseData> => ok(await client.get(`/api/databases/${items}`)).database;
const titles = async () => (await read()).rows.map(({ title }) => title).join("");
const patch = (row: string, body: object, client = owner) => client.patch(`/api/databases/${items}/rows/${row}`, body);
const db = () => app.db.$client;
/** The record of changes, oldest first. */
const records = () => [...changesOfDatabase(app.db, ownerId, items, { since: 0 })].sort((a, b) => a.id - b.id);
/** How many rows of the table of pages `write` changes. */
async function written(write: () => unknown) {
  db().exec("CREATE TEMP TABLE IF NOT EXISTS moved (id TEXT); DELETE FROM moved");
  db().exec("CREATE TEMP TRIGGER IF NOT EXISTS count_moved AFTER UPDATE OF position ON pages BEGIN INSERT INTO moved VALUES (new.id); END");
  await write();
  return db().prepare("SELECT count(*) FROM moved").pluck().get() as number;
}

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  ownerId = await owner.id();
  space = await owner.personalWorkspace();
  items = await newDatabase("Items");
  const options = ["todo", "doing", "done"].map((id) => ({ id, name: id, color: "gray" }));
  status = ok(await owner.post(`/api/databases/${items}/properties`, { name: "Status", type: "select", config: { options } })).property.id;
  for (const name of ["A", "B", "C", "D"] as const) r[name] = await add(name, { [status]: "todo" });
});
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
  app.db.$client.close();
});

describe("a change of a row", () => {
  it("can be its place alone: right after a row, right before one, or before all", async () => {
    const { updatedAt } = (await read()).rows[3]!;
    const before = records().length;
    const places: [string, object, string][] = [
      ["D", { after: r.A }, "ADBC"],
      ["D", { before: r.A }, "DABC"],
      ["A", { values: {}, after: r.C }, "DBCA"],
      ["C", { after: null }, "CDBA"],
      // Where it is already.
      ["C", { before: r.D }, "CDBA"],
      ["B", { after: r.D }, "CDBA"],
    ];
    for (const [row, place, order] of places) {
      const answer = ok(await patch(r[row as "A"], place));
      expect(await titles()).toBe(order);
      // What somebody is told of the row, the places of others neither.
      expect(JSON.stringify(answer)).not.toMatch(/position/);
    }
    // As with the move route: nothing of the row itself was changed.
    expect((await read()).rows.find(({ title }) => title === "D")!.updatedAt).toBe(updatedAt);
    expect(records()).toHaveLength(before);
    ok(await owner.post(`/api/databases/${items}/rows/${r.B}/move`, { before: r.D }));
    expect(await titles()).toBe("CBDA");
  });

  it("changes cells and place as one operation of the record", async () => {
    const before = records().length;
    const { row } = ok(await patch(r.D, { values: { [status]: "doing" }, after: r.A }));
    expect(row.values[status]).toBe("doing");
    expect(await titles()).toBe("ADBC");
    const [line, ...more] = records().slice(before);
    expect(more).toEqual([]);
    expect(line).toMatchObject({ rowId: r.D, kind: "row.changed" });
    expect(Object.keys(line!.cells!)).toEqual([status]);
  });

  it("is made whole or not at all", async () => {
    const other = await newDatabase("Other");
    const foreign = await add("Foreign", {}, other);
    const trashed = await add("T");
    ok(await owner.delete(`/api/pages/${trashed}`));
    const template = ok(await owner.post(`/api/databases/${items}/templates`, {})).template?.id as string | undefined;
    const before = records().length;
    const answers = new Set<string>();
    for (const target of [randomUUID(), foreign, trashed, r.D, items, ...(template ? [template] : [])])
      for (const place of [{ after: target }, { before: target }])
        for (const values of [{}, { [status]: "done" }]) {
          const answer = await patch(r.D, { values, ...place });
          expect(answer.statusCode).toBe(400);
          answers.add(answer.body);
        }
    // The same for a row that never was, and one that is there but isn't to be named.
    expect([...answers].map((body) => JSON.parse(body).error)).toEqual(["unknown_place"]);
    expect((await patch(r.D, { after: r.A, before: r.B })).statusCode).toBe(400);
    // The other way round: a cell that is refused leaves the place.
    expect((await patch(r.D, { values: { [status]: "no such option" }, after: r.A })).statusCode).toBe(400);
    expect((await patch(r.D, { values: { [randomUUID()]: 1 }, after: r.A })).statusCode).toBe(400);
    const list = ok(await owner.post(`/api/databases/${items}/properties`, { name: "Link", type: "relation", config: { databaseId: items } })).property.id;
    expect((await patch(r.D, { values: { [list]: [foreign] }, after: r.A })).statusCode).toBeGreaterThanOrEqual(400);
    expect(await titles()).toBe("ABCD");
    expect((await read()).rows[3]!.values[status]).toBe("todo");
    expect(records()).toHaveLength(before);
  });

  it("leaves a locked row its cells, and with them its place; the place alone can change, as before", async () => {
    ok(await owner.patch(`/api/pages/${r.D}`, { locked: true }));
    expect((await patch(r.D, { values: { [status]: "done" }, after: r.A })).statusCode).toBeGreaterThanOrEqual(400);
    expect(await titles()).toBe("ABCD");
    ok(await patch(r.D, { after: r.A }));
    expect(await titles()).toBe("ADBC");
  });

  it("puts a row beside one that went to another column meanwhile, as the one order has it", async () => {
    ok(await patch(r.B, { values: { [status]: "done" } }));
    ok(await patch(r.D, { after: r.B }));
    expect(await titles()).toBe("ABDC");
  });

  it("needs an editor of the database, or of a part of it; whoever has a part learns nothing from a refusal", async () => {
    const person = async (name: string) => inviteUser(app, owner, { name, email: `${name}@example.test`, password: "row-order-passphrase" });
    const give = async (client: Client, pageId: string, role: "viewer" | "editor") =>
      app.db
        .insert(pagePermissions)
        .values({ pageId, userId: await client.id(), role })
        .run();
    const [viewer, part] = [await person("viewer"), await person("part")];
    await give(viewer, items, "viewer");
    expect((await patch(r.D, { after: r.A }, viewer)).statusCode).toBe(404);

    const projects = await newDatabase("Projects");
    const link = ok(await owner.post(`/api/databases/${items}/properties`, { name: "Project", type: "relation", config: { databaseId: projects } })).property
      .id;
    const project = await add("P", {}, projects);
    ok(await owner.put(`/api/databases/${items}/properties/${link}/meaning`, { single: true }));
    usePartialDatabases();
    setAccessColumn(app.db, ownerId, items, link);
    for (const row of [r.A, r.D]) ok(await patch(row, { values: { [link]: [project] } }));
    await give(part, project, "editor");
    for (const on of [false, true]) {
      usePartialDatabases(on);
      const answers: unknown[][] = [];
      // One that is hidden, one that never was, and with the switch off also one they read, and the first place.
      for (const after of [r.B, randomUUID(), ...(on ? [] : [r.A, null])])
        for (const values of [{}, { [status]: "done" }]) {
          const { statusCode, body } = await patch(r.D, { values, after }, part);
          answers.push([statusCode, body]);
        }
      expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
      expect(answers[0]![0]).toBe(on ? 400 : 404);
      expect(await titles()).toBe("ABCD");
      // Their own cells they do change.
      expect((await patch(r.D, { values: { [status]: on ? "todo" : "doing" } }, part)).statusCode).toBe(200);
    }
    // Beside what they read, and first among it: the rows they don't have keep their order.
    ok(await patch(r.D, { after: r.A }, part));
    expect(await titles()).toBe("ADBC");
    ok(await patch(r.A, { after: r.D }, part));
    expect(await titles()).toBe("DABC");
    ok(await patch(r.A, { after: null }, part));
    expect(await titles()).toBe("ADBC");
    usePartialDatabases(false);
  });
});

it("agents put a row in its place over MCP, by id or key", async () => {
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { Client: McpClient } = await import("@modelcontextprotocol/sdk/client/index.js");
  ok(await owner.post(`/api/databases/${items}/properties`, { name: "ID", type: "unique_id", config: { prefix: "WEB" } }));
  const { token } = ok(await owner.post("/api/tokens", { name: "Agent", workspaceIds: [space], readOnly: false, expiresInDays: null }));
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  const client = new McpClient({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${address}/mcp`), { requestInit: { headers: bearer(token) } }) as never);
  const call = async (args: object) => (await client.callTool({ name: "update_database_row", arguments: { databaseId: items, ...args } })).isError ?? false;
  expect(await call({ rowId: "WEB-4", after: "WEB-1" })).toBe(false);
  expect(await titles()).toBe("ADBC");
  expect(await call({ rowId: r.C, values: { Status: "done" }, before: r.A })).toBe(false);
  expect(await titles()).toBe("CADB");
  expect(await call({ rowId: r.B, after: null })).toBe(false);
  expect(await titles()).toBe("BCAD");
  expect(await call({ rowId: r.B, after: randomUUID() })).toBe(true);
  expect(await call({ rowId: r.B, after: r.C, before: r.A })).toBe(true);
  expect(await titles()).toBe("BCAD");
  await client.close();
});

describe("from the iPad", () => {
  let headers: Record<string, string>;
  let incarnation: string;
  beforeEach(async () => {
    const anon = new Client(app);
    headers = bearer((await signInDevice(anon, owner)).access_token);
    incarnation = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark.incarnation;
  });
  const commandId = () => {
    const [time, rest] = [Date.now().toString(16).padStart(12, "0"), randomBytes(9).toString("hex")];
    return `${time.slice(0, 8)}-${time.slice(8)}-7${rest.slice(0, 3)}-8${rest.slice(3, 6)}-${rest.slice(6)}`;
  };
  const setCells = (id: string, payload: object, base = {}, dependsOn: string[] = []) => ({
    id: commandId(),
    type: "row.setCells",
    payload: { id, databaseId: items, values: {}, ...payload },
    base,
    dependsOn,
  });
  const send = (commands: object[], as = headers) => new Client(app).post("/api/mobile/v1/commands", { incarnation, commands }, as);
  const outcomes = async (commands: object[], as = headers): Promise<MobileCommandOutcome[]> =>
    mobileCommandResultsSchema.parse(ok(await send(commands, as))).outcomes;
  const base = async (row: string) => {
    const answer = await new Client(app).request("GET", `/api/mobile/v1/commands/revisions?${new URLSearchParams({ id: row })}`, undefined, headers);
    const field = `p:${status}`;
    return { [field]: ok(answer).fields[field].revision as string };
  };

  it("a place needs no base, is one operation with the cells, and is told to the device's copy", async () => {
    const device = deviceDatabase(app, headers);
    const { page, frames } = await collect(device, { databaseId: items });
    const before = records().length;
    const place = setCells(r.D, { after: r.A });
    const both = setCells(r.C, { values: { [status]: "doing" }, before: r.A }, await base(r.C));
    const first = await outcomes([place, both]);
    expect(first.map(({ outcome }) => outcome)).toEqual(["applied", "applied"]);
    expect(await titles()).toBe("CADB");
    expect(records().slice(before)).toMatchObject([{ rowId: r.C, operationId: both.id }]);

    // Sent again after a lost answer: not made twice, though the order is another one by now.
    ok(await patch(r.D, { after: null }));
    expect(await outcomes([place, both])).toEqual(first);
    expect(await titles()).toBe("DCAB");

    const reply = responsePage(await device("changes", { databaseId: items, pendingCommands: `${place.id},${both.id}` }, page.cursor));
    expect([...(reply.settledCommands ?? [])].sort()).toEqual([place.id, both.id].sort());
    applyPage(frames, reply);
    const fresh = await collect(device, { databaseId: items });
    expect(frames).toEqual(fresh.frames);
  });

  it("moves made offline are taken in their order, after somebody else's of the same rows", async () => {
    const offline = [setCells(r.A, { after: r.D }), setCells(r.B, { after: r.A })];
    ok(await patch(r.A, { after: r.B }));
    ok(await patch(r.D, { after: null }));
    expect((await outcomes(offline)).map(({ outcome }) => outcome)).toEqual(["applied", "applied"]);
    expect(await titles()).toBe("DABC");
  });

  it("a conflict in a cell leaves the place", async () => {
    const old = await base(r.D);
    ok(await patch(r.D, { values: { [status]: "done" } }));
    const [outcome] = await outcomes([setCells(r.D, { values: { [status]: "doing" }, exactBases: true, after: r.A }, old)]);
    expect(outcome).toMatchObject({ outcome: "conflicted" });
    expect(await titles()).toBe("ABCD");
  });

  it("a row to put it beside that is gone changes nothing, and says so", async () => {
    ok(await owner.delete(`/api/pages/${r.B}`));
    const foreign = await add("Foreign", {}, await newDatabase("Other"));
    const known = await base(r.D);
    for (const target of [r.B, randomUUID(), foreign, r.D])
      for (const change of [setCells(r.D, { before: target }), setCells(r.D, { values: { [status]: "done" }, after: target }, known)])
        expect(await outcomes([change])).toMatchObject([{ outcome: "refused", reason: "unknown_place" }]);
    expect(await titles()).toBe("ACD");
    expect((await read()).rows[2]!.values[status]).toBe("todo");
    // The cells alone are still good.
    expect(await outcomes([setCells(r.D, { values: { [status]: "done" } }, known)])).toMatchObject([{ outcome: "applied" }]);
  });

  it("takes one place, and refuses what isn't one", async () => {
    for (const payload of [{ after: r.A, before: r.B }, { after: 5 }, { before: null }, {}]) {
      const answer = await send([setCells(r.D, payload)]);
      if (answer.statusCode === 200) expect(answer.json().outcomes).toMatchObject([{ outcome: "refused" }]);
      else expect(answer.statusCode).toBe(400);
    }
    expect(await outcomes([setCells(r.D, { after: r.A }, await base(r.D))])).toMatchObject([{ outcome: "refused" }]);
    expect(await titles()).toBe("ABCD");
  });

  it("somebody with a part of the database moves nothing, whatever row they name", async () => {
    const part = await inviteUser(app, owner, { name: "Part", email: "part@example.test", password: "row-order-passphrase" });
    app.db
      .insert(pagePermissions)
      .values({ pageId: r.D, userId: await part.id(), role: "editor" })
      .run();
    const theirs = bearer((await signInDevice(new Client(app), part)).access_token);
    for (const on of [false, true]) {
      usePartialDatabases(on);
      const said = [];
      for (const after of [r.A, randomUUID(), null]) {
        const [outcome] = await outcomes([setCells(r.D, { after })], theirs);
        expect(outcome).toMatchObject({ outcome: "refused", reason: "no_permission" });
        said.push(JSON.stringify({ ...outcome, id: "" }));
      }
      expect(new Set(said).size).toBe(1);
    }
    expect(await titles()).toBe("ABCD");
  });
});

/** Numbers that look random and are the same in each run. */
function numbers(seed: number) {
  return (below: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * below);
  };
}

it("keeps the order of a simple list over 3,000 moves, in the table, on the board and in the list", async () => {
  for (let i = 4; i < 40; i++) await add(`R${i}`, { [status]: ["todo", "doing", "done"][i % 3] });
  let model = (await read()).rows.map(({ id, values }) => ({ id, status: values[status] as string }));
  const pick = numbers(7);
  const check = async () => {
    const data = await read();
    expect(data.rows.map(({ id }) => id)).toEqual(model.map(({ id }) => id));
    const ctx: ViewContext = { ...data, me: null };
    const prop = data.properties.find(({ id }) => id === status) as DatabaseProperty;
    const filtered = applyView(ctx, { filters: [{ propertyId: status, operator: "is_not", value: "done" }] } as never);
    expect(filtered.map(({ id }) => id)).toEqual(model.filter((row) => row.status !== "done").map(({ id }) => id));
    // Boards, lists and grouped tables split the rows with the same function.
    for (const { key, rows } of groupRows(prop, applyView(ctx, {}), ctx))
      expect(rows.map(({ id }) => id)).toEqual(model.filter((row) => row.status === key).map(({ id }) => id));
  };
  for (let i = 1; i <= 3000; i++) {
    const row = model[pick(model.length)]!;
    // Half of them close to the front: the same gaps again and again.
    const beside = model[pick(pick(2) ? 4 : model.length)]!;
    const kind = pick(20);
    const place: RowPlace = kind === 0 ? { after: null } : kind < 10 ? { before: beside.id } : { after: beside.id };
    const to = pick(3) ? undefined : ["todo", "doing", "done"][pick(3)]!;
    const answer = await patch(row.id, { ...(to && { values: { [status]: to } }), ...place });
    if (beside.id === row.id && kind) expect(answer.statusCode).toBe(400);
    else {
      expect(answer.statusCode, answer.body).toBe(200);
      model = withRowPlaced(model, row.id, place);
      if (to) model.find(({ id }) => id === row.id)!.status = to;
    }
    if (i % 250 === 0) await check();
  }
}, 300_000);

it("writes the moved row alone, and makes room for hundreds of moves at a time", async () => {
  const insert = db().prepare(
    `INSERT INTO pages (id, workspace_id, parent_id, kind, title, position, created_by, created_at, updated_at)
     SELECT ?, workspace_id, id, 'row', ?, ?, created_by, created_at, updated_at FROM pages WHERE id = ?`,
  );
  // As they were numbered so far: one after the other.
  db().transaction(() => {
    for (let i = 4; i < 3000; i++) insert.run(`row-${i}`, `R${i}`, i, items);
  })();
  const place = (row: string, to: RowPlace) => written(() => app.db.transaction((tx) => placeRow(tx, items, row, to)));
  // The first one spreads the rows on one side; from there on, there is room.
  expect(await place("row-2990", { after: "row-1000" })).toBeLessThanOrEqual(1500);
  expect(await place("row-2980", { after: "row-1000" })).toBe(1);
  expect(await place("row-2980", { after: "row-1000" })).toBe(0);
  let total = 0;
  for (let i = 0; i < 1000; i++) total += await place(`row-${2000 + (i % 900)}`, { after: "row-1000" });
  expect(total / 1000).toBeLessThan(3);
  const order = (await read()).rows.map(({ id }) => id);
  expect(new Set(order).size).toBe(3000);
  expect(order[order.indexOf("row-1000") + 1]).toBe("row-2099");
  const plan = db().prepare(
    `EXPLAIN QUERY PLAN SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND template = 0 AND deleted_at IS NULL AND position + 0 IS NOT NULL
     AND (position, created_at, rowid) > (5, 5, 5) ORDER BY position, created_at, rowid LIMIT 1`,
  );
  const detail = (plan.all(items) as { detail: string }[]).map((step) => step.detail).join();
  expect(detail).toContain("mobile_database_delta_order_idx");
  expect(detail).not.toContain("TEMP B-TREE");
});
