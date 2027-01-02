import { randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { mobileCommandResultsSchema, type MobileCommandOutcome, type MobileManyRowsCommand, type MobileManyRowsResult } from "@nibloft/shared";
import { BULK_ROWS_MAX, type BulkEditAnswer } from "@nibloft/shared/bulk-edit";
import { CHANGE_SOURCES } from "@nibloft/shared/row-events";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { timeOrderedId } from "../src/audit.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { makeLeakTracker, type LeakTracker } from "./project-leaks-data.js";
import type { Account } from "./project-leaks-matrix.js";

/** The same values for many rows from a device (mobile/commands/many-rows.ts). What a change of many rows does is in bulk.test.ts. */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type Json = Record<string, any>;
type Auth = Record<string, string>;
type Applied = Extract<MobileCommandOutcome, { outcome: "applied" }> & { rows: MobileManyRowsResult };
const ok = <T = Json>(answer: LightMyRequestResponse, code = 200): T => {
  expect(answer.statusCode, answer.body).toBe(code);
  return answer.json();
};
const device = async (anon: Client, client: Client) => bearer((await signInDevice(anon, client)).access_token);
const incarnation = async (anon: Client, auth: Auth) =>
  ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot?sidebarVersion=2", undefined, auth)).watermark.incarnation as string;
const command = (databaseId: string, ids: string[], values: Json, id = timeOrderedId()) =>
  ({ id, type: "rows.setCells", payload: { databaseId, ids, values }, base: {}, dependsOn: [] }) as MobileManyRowsCommand;

describe("in a task list", () => {
  let app: FastifyInstance;
  let boris: Client;
  let alice: Client;
  let carl: Client;
  let anon: Client;
  const id = { boris: "", alice: "" };
  let space: string;
  let tasks: string;
  let generation: string;
  let aliceAuth: Auth;
  let col: Record<"status" | "who" | "note" | "labels", string>;
  const raw = () => app.db.$client;
  const count = (sql: string, ...params: unknown[]) =>
    raw()
      .prepare(sql)
      .pluck()
      .get(...params) as number;
  const lines = () => count("SELECT count(*) FROM row_changes WHERE kind = 1");

  beforeEach(async () => {
    app = await makeApp(undefined, { RATE_LIMIT: "false" });
    boris = await setupAdmin(app);
    anon = new Client(app);
    alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "password-alice", locale: "en" });
    carl = await inviteUser(app, boris, { name: "Carl", email: "carl@example.com", password: "password-carl", locale: "en" });
    Object.assign(id, { boris: await boris.id(), alice: await alice.id() });
    space = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
    ok(await boris.put(`/api/workspaces/${space}/members`, { userId: id.alice, role: "editor" }));
    ok(await boris.put(`/api/workspaces/${space}/members`, { userId: await carl.id(), role: "viewer" }));
    tasks = ok(await boris.post("/api/databases", { workspaceId: space, title: "Tasks" })).database.id;
    const column = async (name: string, type: string, config = {}) =>
      ok(await boris.post(`/api/databases/${tasks}/properties`, { name, type, config })).property.id as string;
    const option = (name: string, group: string) => ({ id: name, name, color: "gray", group });
    col = {
      status: await column("Status", "status", { options: [option("todo", "todo"), option("done", "done")] }),
      who: await column("Assignee", "person"),
      note: await column("Note", "text"),
      labels: await column("Labels", "multi_select", { options: [{ id: "l", name: "L", color: "gray" }] }),
    };
    ok(await boris.put(`/api/databases/${tasks}/properties/${col.who}/meaning`, { single: true }));
    ok(await boris.put(`/api/databases/${tasks}/task-columns`, { status: col.status, assignee: col.who, due: null }));
    aliceAuth = await device(anon, alice);
    generation = await incarnation(anon, aliceAuth);
  });
  afterEach(() => app.close());

  const rows = (many: number, props: Json = {}) => {
    const position = count("SELECT coalesce(max(position), 0) FROM pages");
    const insert = raw().prepare("INSERT INTO pages (id, kind, workspace_id, parent_id, title, props, position, created_by) VALUES (?, 'row', ?, ?, ?, ?, ?, ?)");
    return Array.from({ length: many }, (_, i) => {
      const row = randomUUID();
      insert.run(row, space, tasks, `Task ${i}`, JSON.stringify(props), position + i + 1, id.boris);
      return row;
    });
  };
  const cell = (row: string, column: string) => JSON.parse(raw().prepare("SELECT props FROM pages WHERE id = ?").pluck().get(row) as string)[column] ?? null;
  const lock = (row: string, locked = 1) => raw().prepare("UPDATE pages SET locked = ? WHERE id = ?").run(locked, row);
  const post = (commands: unknown[], auth = aliceAuth) => anon.post("/api/mobile/v1/commands", { incarnation: generation, commands }, auth);
  const send = async (queued: MobileManyRowsCommand, auth = aliceAuth) => mobileCommandResultsSchema.parse(ok(await post([queued], auth))).outcomes[0]!;
  const applied = async (queued: MobileManyRowsCommand, auth = aliceAuth) => {
    const outcome = await send(queued, auth);
    expect(outcome).toMatchObject({ id: queued.id, outcome: "applied", target: { id: tasks, fields: {} } });
    return (outcome as Applied).rows;
  };
  const refused = async (queued: MobileManyRowsCommand, reason: string, auth = aliceAuth) => {
    const outcome = await send(queued, auth);
    expect(outcome).toMatchObject({ outcome: "refused", reason });
    return (outcome as { message: string }).message;
  };

  it("is advertised", async () => {
    expect(ok(await anon.get("/api/mobile/discovery")).operations.commands.manyRows).toBe(true);
  });

  it("gives 250 items a status as one change of this person on the iPad, and names those that stay as they were", async () => {
    const ids = rows(250, { [col.status]: "todo" });
    const locked = [ids[3]!, ids[220]!];
    for (const row of locked) lock(row);
    const queued = command(tasks, ids, { [col.status]: "done" });
    expect(await applied(queued)).toEqual({ refused: [{ reason: "locked", message: expect.stringContaining("locked"), ids: locked }], missing: [] });
    expect(ids.filter((row) => cell(row, col.status) === "done")).toHaveLength(248);
    expect(locked.map((row) => cell(row, col.status))).toEqual(["todo", "todo"]);
    expect(
      raw().prepare("SELECT count(*) AS lines, count(DISTINCT operation) AS operations, lower(hex(min(operation))) AS operation, min(actor_id) AS actor, max(source) AS source FROM row_changes WHERE kind = 1").get(),
    ).toMatchObject({ lines: 248, operations: 1, operation: queued.id.replaceAll("-", ""), actor: id.alice, source: CHANGE_SOURCES.indexOf("ipad") });
  });

  it("changes nothing twice: when its answer was lost, when the server stopped before it, and after a new sign-in", async () => {
    const ids = rows(120, { [col.status]: "todo" });
    lock(ids[1]!);
    const queued = command(tasks, ids, { [col.status]: "done" });
    const first = await applied(queued);
    const before = lines();
    // Meanwhile somebody puts one back, and unlocks the other.
    ok(await boris.patch(`/api/databases/${tasks}/rows/${ids[0]}`, { values: { [col.status]: "todo" } }));
    lock(ids[1]!, 0);
    expect(await applied(queued)).toEqual(first);
    // As if the steps were done and the receipt wasn't written.
    expect(raw().prepare("DELETE FROM mobile_command_receipts").run().changes).toBe(1);
    expect(await applied(queued)).toEqual(first);
    expect(await applied(queued, await device(anon, alice))).toEqual(first);
    expect(lines() - before).toBe(1);
    expect([ids[0]!, ids[1]!].map((row) => cell(row, col.status))).toEqual(["todo", "todo"]);
    // The id stands for this change alone.
    await refused(command(tasks, ids, { [col.status]: "todo" }, queued.id), "id_reused");
    await refused(command(tasks, ids, { [col.status]: "todo" }, queued.id), "id_reused", await device(anon, alice));
    expect(lines() - before).toBe(1);
  });

  it("does it once when both tries are under way together, and goes on where it stopped half-way", async () => {
    const both = rows(300);
    const twice = command(tasks, both, { [col.status]: "done" });
    expect(await Promise.all([applied(twice), applied(twice)])).toEqual([0, 1].map(() => ({ refused: [], missing: [] })));
    expect(lines()).toBe(300);

    const ids = rows(250);
    raw().exec(`CREATE TRIGGER breaks BEFORE UPDATE ON pages WHEN new.id = '${ids[130]}' BEGIN SELECT RAISE(ABORT, 'the disk is gone'); END`);
    const queued = command(tasks, ids, { [col.status]: "done" });
    expect((await post([queued])).statusCode).toBe(500);
    const done = lines() - 300;
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(131);
    raw().exec("DROP TRIGGER breaks");
    expect(await applied(queued)).toEqual({ refused: [], missing: [] });
    expect(lines()).toBe(550);
    expect(count("SELECT count(DISTINCT operation) FROM row_changes WHERE kind = 1")).toBe(2);
  });

  it("asks before each step whether the iPad may still: one that was signed out in between changes no more", async () => {
    const ids = rows(300);
    const asked = post([command(tasks, ids, { [col.status]: "done" })]);
    while (!lines()) await nextTurn();
    raw().prepare("UPDATE mobile_device_sessions SET revoked_at = 1 WHERE user_id = ?").run(id.alice);
    expect((await asked).statusCode).toBe(401);
    expect(lines()).toBeLessThanOrEqual(100);
  });

  it("stops when the server is put back to a backup in between", async () => {
    const ids = rows(300);
    const asked = post([command(tasks, ids, { [col.status]: "done" })]);
    while (!lines()) await nextTurn();
    raw().prepare("UPDATE sync_instance SET incarnation = ?").run(randomUUID());
    expect((await asked).json()).toMatchObject({ error: "commands_reset" });
    expect(lines()).toBeLessThanOrEqual(100);
  });

  it("is this iPad's own change of the column, as one of a single cell is", async () => {
    await applied(command(tasks, rows(3), { [col.note]: "x" }));
    expect(count("SELECT count(*) FROM mobile_database_own_cells WHERE property_id = ?", col.note)).toBe(1);
    expect(count("SELECT count(*) FROM mobile_command_writer")).toBe(0);
  });

  it("takes ids and no keys, and says of a key what it says of a row that isn't there or is in another database", async () => {
    ok(await boris.post(`/api/databases/${tasks}/properties`, { name: "ID", type: "unique_id", config: { prefix: "TSK" } }));
    const other = ok(await boris.post("/api/databases", { workspaceId: space, title: "Other" })).database.id;
    const elsewhere = ok(await boris.post(`/api/databases/${other}/rows`, { title: "There" })).row.id;
    const mine = ok(await boris.post(`/api/databases/${tasks}/rows`, { title: "Here" })).row.id;
    const number = (raw().prepare("SELECT props FROM pages WHERE id = ?").pluck().get(mine) as string).match(/:(\d+)/)![1];
    // The browser finds it by this key.
    const key = `TSK-${number}`;
    expect(ok<BulkEditAnswer>(await alice.post(`/api/databases/${tasks}/rows/bulk`, { operation: randomUUID(), ids: [key], values: { [col.note]: "web" } })).rows).toEqual([{ id: key, result: "changed" }]);
    const invented = randomUUID();
    expect(await applied(command(tasks, [key, elsewhere, invented], { [col.note]: "iPad" }))).toEqual({ refused: [], missing: [key, elsewhere, invented] });
    expect(cell(mine, col.note)).toBe("web");
    expect(await applied(command(tasks, [mine], { [col.note]: "iPad" }))).toEqual({ refused: [], missing: [] });
  });

  it("refuses a column with lists as a whole, and what isn't a command for many rows", async () => {
    const ids = rows(3);
    expect(await refused(command(tasks, ids, { [col.labels]: ["l"] }), "validation")).toContain("Labels");
    expect((await applied(command(tasks, ids, { [col.status]: "nowhere" }))).refused).toEqual([expect.objectContaining({ ids })]);
    await refused({ ...command(tasks, ids, { [col.note]: "x" }), base: { ["p:" + col.note]: "1.1." + "0".repeat(64) + "." + "0".repeat(64) } } as never, "validation");
    for (const [some, values] of [[[], { [col.note]: "x" }], [ids, {}], [[ids[0]!, ids[0]!], { [col.note]: "x" }], [Array.from({ length: BULK_ROWS_MAX + 1 }, () => randomUUID()), { [col.note]: "x" }]] as const)
      expect((await post([command(tasks, [...some], values)])).statusCode).toBe(400);
    expect(lines()).toBe(0);
  });

  it("changes nothing for somebody who only reads, or who doesn't know the database", async () => {
    const ids = rows(2);
    const carlAuth = await device(anon, carl);
    const queued = command(tasks, ids, { [col.status]: "done" });
    // As for a change of one of them in the browser.
    ok(await carl.patch(`/api/databases/${tasks}/rows/${ids[0]}`, { values: { [col.status]: "done" } }), 404);
    expect(await applied(queued, carlAuth)).toEqual({ refused: [], missing: ids });
    const eve = await inviteUser(app, boris, { name: "Eve", email: "eve@example.com", password: "password-eve", locale: "en" });
    const eveAuth = await device(anon, eve);
    expect(await applied(command(tasks, ids, { [col.status]: "done" }), eveAuth)).toEqual({ refused: [], missing: ids });
    const [known, invented] = [command(tasks, ids, { [col.status]: "done" }), command(randomUUID(), ids, { [col.status]: "done" })];
    expect(await send(known, eveAuth)).toMatchObject({ rows: ((await send(invented, eveAuth)) as Applied).rows });
    expect(lines()).toBe(0);
  });

  it("comes after the commands before it in the same request, and before those after it", async () => {
    const row = randomUUID();
    const create = { id: timeOrderedId(), type: "row.create", payload: { id: row, databaseId: tasks, title: "New" }, base: {}, dependsOn: [] };
    const queued = command(tasks, [row], { [col.status]: "done" });
    const after = command(tasks, [row], { [col.status]: "todo" });
    const answer = ok(await post([create, queued, after]));
    expect(answer.outcomes.map(({ outcome }: Json) => outcome)).toEqual(["applied", "applied", "applied"]);
    expect(cell(row, col.status)).toBe("todo");
  });

  it("sets off automations once for each row, and tells whoever is made responsible once", async () => {
    const steps = [{ type: "update_row", values: { [col.note]: "done" } }];
    ok(await boris.post(`/api/databases/${tasks}/automations`, { name: "Done", trigger: { type: "property_changed", propertyId: col.status, to: "done" }, steps }));
    const ids = rows(30, { [col.status]: "todo" });
    const queued = command(tasks, ids, { [col.status]: "done", [col.who]: [id.boris] });
    await applied(queued);
    await app.automations.idle();
    expect(ids.map((row) => cell(row, col.note))).toEqual(ids.map(() => "done"));
    const before = lines();
    raw().prepare("DELETE FROM mobile_command_receipts").run();
    await applied(queued);
    await app.automations.idle();
    expect(lines()).toBe(before);
    await app.eventDelivery.idle();
    await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
    expect(count("SELECT count(*) FROM notifications WHERE user_id = ?", id.boris)).toBe(1);
  });

  it("answers for 500 items in little, and lets others have their turn", async () => {
    const ids = rows(BULK_ROWS_MAX);
    for (const row of ids) lock(row);
    const answer = await post([command(tasks, ids, { [col.status]: "done" })]);
    expect((ok(answer).outcomes[0] as Applied).rows.refused[0]!.ids).toHaveLength(BULK_ROWS_MAX);
    // Every one of them named. The browser's answer, a line for each, has 262 KB.
    expect(Buffer.byteLength(answer.body)).toBeLessThan(25_000);
    for (const row of ids) lock(row, 0);
    const done = post([command(tasks, ids, { [col.status]: "done" })]);
    let most = 0;
    let busy = true;
    void done.finally(() => (busy = false));
    for (let last = 0; busy; ) {
      await nextTurn();
      const now = lines();
      most = Math.max(most, now - last);
      last = now;
    }
    expect(Buffer.byteLength((await done).body)).toBeLessThan(1000);
    expect(lines()).toBe(BULK_ROWS_MAX);
    expect(most).toBeLessThanOrEqual(100);
  });
});

describe.each([false, true])("with rights on a part of a database, switch %s", (on) => {
  let app: FastifyInstance;
  let tracker: LeakTracker;
  let anon: Client;
  beforeAll(async () => {
    app = await makeApp(undefined, { RATE_LIMIT: "false" });
    tracker = await makeLeakTracker(app);
    await tracker.followProjects();
    anon = new Client(app);
  });
  beforeEach(() => usePartialDatabases(on));
  afterAll(async () => {
    usePartialDatabases(false);
    await app.close();
  });

  it("answers an iPad as the browser, and for a hidden row as for one that never was", async () => {
    const { page, column, client } = tracker;
    const hidden = [page.inB, page.none, page.two, page.b, page.notShared];
    for (const account of ["E", "H", "V", "G", "S"] as Account[]) {
      const auth = await device(anon, client[account]);
      const generation = await incarnation(anon, auth);
      const invented = randomUUID();
      const ids = [page.inA, page.plain, page.alone, page.moved, page.elsewhere, ...hidden, invented];
      for (const values of [{ [column.estimate]: 21 }, { [column.ofB]: "x" }, { [column.area]: "of-b" }, { nowhere: 1 }]) {
        const place = `${account} ${JSON.stringify(values)}`;
        const answer = ok(await anon.post("/api/mobile/v1/commands", { incarnation: generation, commands: [command(page.items, ids, values)] }, auth));
        const { rows, target } = answer.outcomes[0] as Applied;
        const web = ok<BulkEditAnswer>(await client[account].post(`/api/databases/${page.items}/rows/bulk`, { operation: randomUUID(), ids, values })).rows;
        expect(target.fields, place).toEqual({});
        expect(rows.missing, place).toEqual(web.flatMap((row) => (row.result === "not_found" ? [row.id] : [])));
        expect(rows.missing, place).toEqual(expect.arrayContaining([...hidden, invented]));
        expect(rows.refused.flatMap(({ ids, reason, message }) => ids.map((id) => ({ id, result: "refused", reason, message }))).sort((a, b) => a.id.localeCompare(b.id)), place).toEqual(
          web.filter(({ result }) => result === "refused").sort((a, b) => a.id.localeCompare(b.id)),
        );
      }
    }
  });
});
