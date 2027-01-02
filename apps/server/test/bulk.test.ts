import { randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { tIn, type Notice, type NoticeGroup } from "@nibloft/shared";
import { BULK_ROWS_MAX, type BulkEditAnswer, type BulkResult } from "@nibloft/shared/bulk-edit";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiToken } from "../src/api-tokens.js";
import { AUTOMATION_HEADER } from "../src/automations.js";
import { INTERNAL_HEADER, INTERNAL_SECRET } from "../src/internal.js";
import { itemsOfKeys, rowIdOfKey } from "../src/key-lookup.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { purgeRowOperations } from "../src/row-operations.js";
import { type Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { bearer } from "./mobile-session-helpers.js";
import { makeLeakTracker, type LeakTracker } from "./project-leaks-data.js";
import type { Account } from "./project-leaks-matrix.js";

/** The same values for many rows at once: docs/TRACKER_CONTRACTS.md, "Changing many rows". */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type Json = Record<string, any>;
const ok = <T = Json>(answer: LightMyRequestResponse, code = 200): T => {
  expect(answer.statusCode, answer.body).toBe(code);
  return answer.json();
};
/** How many rows had which result. */
const tally = (rows: BulkResult[]) => {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const what = row.result === "refused" ? row.reason : row.result;
    counts[what] = (counts[what] ?? 0) + 1;
  }
  return counts;
};

describe("in a task list", () => {
  let app: FastifyInstance;
  let boris: Client;
  let alice: Client;
  let carl: Client;
  const id = { boris: "", alice: "", carl: "" };
  let space: string;
  let tasks: string;
  let col: Record<"status" | "who" | "due" | "note" | "labels" | "team", string>;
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
    alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "password-alice", locale: "en" });
    carl = await inviteUser(app, boris, { name: "Carl", email: "carl@example.com", password: "password-carl", locale: "en" });
    Object.assign(id, { boris: await boris.id(), alice: await alice.id(), carl: await carl.id() });
    space = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
    for (const [userId, role] of [
      [id.alice, "editor"],
      [id.carl, "viewer"],
    ])
      ok(await boris.put(`/api/workspaces/${space}/members`, { userId, role }));
    tasks = ok(await boris.post("/api/databases", { workspaceId: space, title: "Tasks" })).database.id;
    const options = [
      { id: "todo", name: "To do", color: "gray", group: "todo" },
      { id: "done", name: "Done", color: "green", group: "done" },
    ];
    const column = async (name: string, type: string, config = {}) =>
      ok(await boris.post(`/api/databases/${tasks}/properties`, { name, type, config })).property.id as string;
    col = {
      status: await column("Status", "status", { options }),
      who: await column("Assignee", "person"),
      due: await column("Due", "date"),
      note: await column("Note", "text"),
      labels: await column("Labels", "multi_select", { options: [{ id: "l", name: "L", color: "gray" }] }),
      team: await column("Team", "person"),
    };
    ok(await boris.put(`/api/databases/${tasks}/properties/${col.who}/meaning`, { single: true }));
    ok(await boris.put(`/api/databases/${tasks}/task-columns`, { status: col.status, assignee: col.who, due: col.due }));
  });
  afterEach(async () => {
    usePartialDatabases(false);
    await app.close();
  });

  /** Rows, written directly: two hundred requests would take longer than what is tested. */
  const rows = (many: number, props: Json = {}) => {
    const position = count("SELECT coalesce(max(position), 0) FROM pages");
    const insert = raw().prepare(
      "INSERT INTO pages (id, kind, workspace_id, parent_id, title, props, position, created_by) VALUES (?, 'row', ?, ?, ?, ?, ?, ?)",
    );
    return Array.from({ length: many }, (_, i) => {
      const row = randomUUID();
      insert.run(row, space, tasks, `Task ${i}`, JSON.stringify(props), position + i + 1, id.boris);
      return row;
    });
  };
  const cell = (row: string, column: string) => JSON.parse(raw().prepare("SELECT props FROM pages WHERE id = ?").pluck().get(row) as string)[column] ?? null;
  const bulk = (by: Client, ids: string[], values: Json, operation: string = randomUUID()) =>
    by.post(`/api/databases/${tasks}/rows/bulk`, { operation, ids, values });
  const changed = async (by: Client, ids: string[], values: Json, operation?: string) => ok<BulkEditAnswer>(await bulk(by, ids, values, operation)).rows;
  const lock = (row: string) => raw().prepare("UPDATE pages SET locked = 1 WHERE id = ?").run(row);

  it("gives 200 items a status in one step, and names those that are locked, which stay as they are", async () => {
    const ids = rows(200, { [col.status]: "todo" });
    const locked = [ids[3]!, ids[150]!];
    for (const row of locked) lock(row);
    const before = lines();
    const answer = await changed(alice, ids, { [col.status]: "done" });
    expect(answer.map((row) => row.id)).toEqual(ids);
    expect(answer.filter(({ result }) => result !== "changed")).toEqual(
      locked.map((row) => ({ id: row, result: "refused", reason: "locked", message: expect.stringContaining("locked") })),
    );
    expect(ids.filter((row) => cell(row, col.status) === "done")).toHaveLength(198);
    expect(locked.map((row) => cell(row, col.status))).toEqual(["todo", "todo"]);
    // One operation of one person, with a line for each row that changed.
    expect(lines() - before).toBe(198);
    expect(
      raw().prepare("SELECT count(DISTINCT operation) AS operations, min(actor_id) AS actor, min(source) AS source FROM row_changes WHERE kind = 1").get(),
    ).toMatchObject({
      operations: 1,
      actor: id.alice,
    });
    const activity = ok(await boris.get(`/api/pages/${ids[7]}/activity`));
    expect(JSON.stringify(activity)).toContain("Done");
  });

  it("changes nothing twice when it is sent again, also if somebody changed a row in between", async () => {
    const ids = rows(120, { [col.status]: "todo" });
    lock(ids[1]!);
    const operation = randomUUID();
    const first = await changed(boris, ids, { [col.status]: "done" }, operation);
    const before = lines();
    ok(await alice.patch(`/api/databases/${tasks}/rows/${ids[0]}`, { values: { [col.status]: "todo" } }));
    raw().prepare("UPDATE pages SET locked = 0 WHERE id = ?").run(ids[1]);
    expect(await changed(boris, ids, { [col.status]: "done" }, operation)).toEqual(first);
    expect(lines() - before).toBe(1);
    expect([cell(ids[0]!, col.status), cell(ids[1]!, col.status)]).toEqual(["todo", "todo"]);
    // The id stands for this change alone, and for this person's.
    expect(ok(await bulk(boris, ids, { [col.status]: "todo" }, operation), 409).error).toBe("operation_reused");
    expect(tally(await changed(alice, ids.slice(0, 2), { [col.status]: "done" }, operation))).toEqual({ changed: 2 });
    const other = ok(await boris.post("/api/databases", { workspaceId: space, title: "Other" })).database.id;
    const elsewhere = await boris.post(`/api/databases/${other}/rows/bulk`, { operation, ids, values: { [col.status]: "done" } });
    expect(ok(elsewhere, 409).error).toBe("operation_reused");
    // More rows under the same id: the rest of a larger operation.
    const [more] = rows(1);
    expect(await changed(boris, [ids[0]!, more!], { [col.status]: "done" }, operation)).toEqual([first[0], { id: more, result: "changed" }]);
    expect(count("SELECT count(DISTINCT operation) FROM row_changes WHERE actor_id = ? AND kind = 1", id.boris)).toBe(1);
  });

  it("goes on where it stopped half-way", async () => {
    const ids = rows(250);
    raw().exec(`CREATE TRIGGER breaks BEFORE UPDATE ON pages WHEN new.id = '${ids[130]}' BEGIN SELECT RAISE(ABORT, 'the disk is gone'); END`);
    const operation = randomUUID();
    const before = lines();
    expect((await bulk(boris, ids, { [col.status]: "done" }, operation)).statusCode).toBe(500);
    // The step that broke left nothing, also not of the rows before it.
    const first = ids.filter((row) => cell(row, col.status) === "done").length;
    expect([first > 0 && first <= 130, lines() - before]).toEqual([true, first]);
    expect(count("SELECT count(*) FROM row_operation_rows")).toBe(first);
    raw().exec("DROP TRIGGER breaks");
    expect(tally(await changed(boris, ids, { [col.status]: "done" }, operation))).toEqual({ changed: 250 });
    expect(lines() - before).toBe(250);
    expect(count("SELECT count(DISTINCT operation) FROM row_changes WHERE kind = 1")).toBe(1);
  });

  it("does it once when both tries are under way together", async () => {
    const ids = rows(300);
    const before = lines();
    const operation = randomUUID();
    const answers = await Promise.all([1, 2].map(() => changed(boris, ids, { [col.status]: "done" }, operation)));
    expect(answers.map(tally)).toEqual([{ changed: 300 }, { changed: 300 }]);
    expect(lines() - before).toBe(300);
  });

  it("gives others their turn between the steps of several changes, too", async () => {
    const ids = rows(800);
    const before = lines();
    let busy = true;
    const all = Promise.all([0, 1, 2, 3].map((n) => changed(boris, ids.slice(n * 200, n * 200 + 200), { [col.status]: "done" }))).finally(() => (busy = false));
    let most = 0;
    for (let last = before; busy;) {
      await nextTurn();
      const now = lines();
      most = Math.max(most, now - last);
      last = now;
    }
    await all;
    expect(lines() - before).toBe(800);
    // One step at most in a turn.
    expect(most).toBeLessThanOrEqual(100);
  });

  it("keeps changes side by side apart: whose they are, in which language, and how far a token reaches", async () => {
    const ids = rows(300);
    lock(ids[0]!);
    const away = ok(await boris.post("/api/workspaces", { name: "Elsewhere" })).workspace.id;
    const { token } = createApiToken(app.db, id.boris, { name: "one space", readOnly: false, expiresInDays: null, workspaceIds: [away] });
    const send = (by: Client, from: number) => changed(by, [ids[0]!, ...ids.slice(from, from + 150)], { [col.status]: "done" });
    const limited = app.inject({
      method: "POST",
      url: `/api/databases/${tasks}/rows/bulk`,
      payload: { operation: randomUUID(), ids: ids.slice(0, 250), values: { [col.status]: "todo" } },
      headers: bearer(token),
    });
    const [ofBoris, ofAlice, ofToken] = await Promise.all([send(boris, 1), send(alice, 150), limited]);
    expect([ofBoris[0], ofAlice[0]].map((row) => row!.result === "refused" && row!.message)).toEqual([
      tIn("fr", "error.pageLocked"),
      tIn("en", "error.pageLocked"),
    ]);
    expect(tally(ok<BulkEditAnswer>(ofToken).rows)).toEqual({ not_found: 250 });
    expect(ids.map((row) => cell(row, col.status)).filter((value) => value === "done")).toHaveLength(299);
    expect(count("SELECT count(*) FROM row_changes WHERE kind = 1 AND actor_id = ?", id.alice)).toBeGreaterThanOrEqual(149);
  });

  it("asks for the rights before each step: a session that ended in between changes no more", async () => {
    const ids = rows(300);
    const asked = bulk(alice, ids, { [col.status]: "done" });
    const before = lines();
    while (lines() === before) await nextTurn();
    raw().prepare("DELETE FROM sessions WHERE user_id = ?").run(id.alice);
    expect((await asked).statusCode).toBe(401);
    expect(lines() - before).toBeLessThanOrEqual(100);
  });

  it("leaves a row alone that has the value already, and takes an id or key sent twice as one", async () => {
    const [same, other] = rows(2, { [col.status]: "done" });
    raw().prepare("UPDATE pages SET props = '{}', updated_at = 5 WHERE id = ?").run(other);
    raw().prepare("UPDATE pages SET updated_at = 5 WHERE id = ?").run(same);
    const number = ok(await boris.post(`/api/databases/${tasks}/properties`, { name: "ID", type: "unique_id", config: { prefix: "TSK" } })).property.id;
    const key = `TSK-${cell(other!, number)}`;
    raw().prepare("UPDATE pages SET updated_at = 5 WHERE parent_id = ?").run(tasks);
    expect(await changed(boris, [same!, key, other!, same!], { Status: "Done" })).toEqual([
      { id: same, result: "unchanged" },
      { id: key, result: "changed" },
      { id: other, result: "changed" },
    ]);
    const edited = (row: string) => count("SELECT updated_at FROM pages WHERE id = ?", row);
    expect([edited(same!), edited(other!) > 5]).toEqual([5, true]);
  });

  it("takes every column that has one value, and no list, title or key", async () => {
    const add = async (type: string, config = {}) =>
      ok(await boris.post(`/api/databases/${tasks}/properties`, { name: `One ${type}`, type, config })).property.id;
    const options = [{ id: "o", name: "O", color: "gray" }];
    const values: Json = {
      [col.status]: "done",
      [col.who]: [id.alice],
      [col.due]: { start: "2027-03-01", end: null },
      [col.note]: "A text",
      [await add("number")]: 3,
      [await add("currency")]: 3.5,
      [await add("percent")]: 0.5,
      [await add("select", { options })]: "o",
      [await add("checkbox")]: true,
      [await add("url")]: "https://example.test",
      [await add("email")]: "a@example.test",
      [await add("phone")]: "+1 555 0100",
    };
    const ids = rows(3);
    expect(tally(await changed(boris, ids, values))).toEqual({ changed: 3 });
    for (const [column, value] of Object.entries(values)) expect(cell(ids[2]!, column), column).toEqual(value);
    expect(tally(await changed(boris, ids, Object.fromEntries(Object.keys(values).map((column) => [column, null]))))).toEqual({ changed: 3 });
    for (const column of Object.keys(values)) expect(cell(ids[2]!, column), column).toBeNull();

    const key = await add("text");
    raw().prepare("UPDATE database_properties SET config = json_set(config, '$.meaning', json('[\"number.key\"]')) WHERE id = ?").run(key);
    const title = raw().prepare("SELECT id FROM database_properties WHERE database_id = ? AND type = 'title'").pluck().get(tasks) as string;
    const link = await add("relation", { databaseId: tasks });
    const before = lines();
    for (const [column, value] of Object.entries({ [col.labels]: ["l"], [col.team]: [id.alice], [title]: "The same", [key]: "WEB", [link]: [ids[1]] })) {
      const refused = ok(await bulk(boris, [randomUUID(), ...ids], { [col.status]: "done", [column]: value }), 400);
      expect(refused.error, column).toBe("not_for_many_rows");
    }
    expect(lines()).toBe(before);
    expect(cell(ids[0]!, col.status)).toBeNull();
  });

  it("refuses what isn't a request for many rows", async () => {
    const [row] = rows(1);
    const url = `/api/databases/${tasks}/rows/bulk`;
    const operation = randomUUID();
    for (const body of [
      { operation, ids: [], values: { [col.status]: "done" } },
      { operation, ids: Array.from({ length: BULK_ROWS_MAX + 1 }, () => randomUUID()), values: { [col.status]: "done" } },
      { operation, ids: [row], values: {} },
      { operation: "short", ids: [row], values: { [col.status]: "done" } },
      { ids: [row], values: { [col.status]: "done" } },
      { operation, ids: [row], values: { [col.status]: "done" }, undo: true },
    ])
      expect((await boris.post(url, body)).statusCode, JSON.stringify(body).slice(0, 100)).toBe(400);
    expect(lines()).toBe(0);
  });

  it("answers for each row what a change of this row alone answers", async () => {
    const [mine, locked, trashed] = rows(3);
    lock(locked!);
    raw().prepare("UPDATE pages SET deleted_at = 1 WHERE id = ?").run(trashed);
    const ids = [mine!, locked!, trashed!, randomUUID(), tasks, "nowhere"];
    for (const by of [boris, carl])
      for (const values of [{ [col.status]: "done" }, { [col.status]: "nope" }, { [col.who]: [randomUUID()] }, { [col.due]: "tomorrow" }, { nowhere: 1 }]) {
        const many = await changed(by, ids, values);
        for (const [i, row] of ids.entries()) {
          const one = await by.patch(`/api/databases/${tasks}/rows/${row}`, { values });
          const { result, ...why } = many[i] as Json;
          expect([result === "refused" ? { error: why.reason, message: why.message } : result], `${row} ${JSON.stringify(values)}`).toEqual([
            one.statusCode === 200 ? "changed" : one.statusCode === 404 ? "not_found" : { error: one.json().error, message: one.json().message },
          ]);
        }
        raw().prepare("UPDATE pages SET props = '{}' WHERE parent_id = ?").run(tasks);
      }
  });

  it("gives rows that wait for each other the date they are given, and moves only the others", async () => {
    ok(await boris.put(`/api/databases/${tasks}/structure`, { dependencies: true }));
    const properties = ok(await boris.get(`/api/databases/${tasks}/properties`)).properties as Json[];
    const blocks = properties.find(({ config }) => config.role === "blocks")!;
    ok(await boris.patch(`/api/databases/${tasks}/properties/${blocks.id}`, { config: { ...blocks.config, shiftDependents: true } }));
    const [first, second, outside] = rows(3, { [col.due]: { start: "2027-03-01", end: null } });
    ok(await boris.patch(`/api/databases/${tasks}/rows/${first}`, { values: { [blocks.id]: [second, outside] } }));
    for (const order of [
      [first!, second!],
      [second!, first!],
    ]) {
      const day = cell(first!, col.due).start === "2027-03-01" ? "2027-03-04" : "2027-03-01";
      await changed(boris, order, { [col.due]: { start: day, end: null } });
      expect([first, second, outside].map((row) => cell(row!, col.due).start)).toEqual([day, day, day]);
    }
  });

  it("sets off automations for each row, once, as what follows from its change", async () => {
    const steps = [{ type: "update_row", values: { [col.note]: "{{row.Nom}} is done" } }];
    ok(
      await boris.post(`/api/databases/${tasks}/automations`, {
        name: "Done",
        trigger: { type: "property_changed", propertyId: col.status, to: "Done" },
        steps,
      }),
    );
    const ids = rows(105, { [col.status]: "todo" });
    lock(ids[2]!);
    const operation = randomUUID();
    await changed(boris, ids, { [col.status]: "done" }, operation);
    await app.automations.idle();
    expect(ids.filter((row, i) => cell(row, col.note) === `Task ${i} is done`)).toHaveLength(104);
    expect(count("SELECT count(*) FROM row_changes a JOIN row_changes c ON c.id = a.cause AND c.row_id = a.row_id WHERE a.depth = 1")).toBe(104);
    const before = lines();
    await changed(boris, ids, { [col.status]: "done" }, operation);
    await app.automations.idle();
    expect(lines()).toBe(before);
    // What an automation does sets off no other, as with one row.
    const own = { [AUTOMATION_HEADER]: "1", [INTERNAL_HEADER]: INTERNAL_SECRET };
    const more = rows(2, { [col.status]: "todo" });
    ok(await boris.post(`/api/databases/${tasks}/rows/bulk`, { operation: randomUUID(), ids: more, values: { [col.status]: "done" } }, own));
    await app.automations.idle();
    expect(more.map((row) => [cell(row, col.status), cell(row, col.note)])).toEqual([
      ["done", null],
      ["done", null],
    ]);
  });

  it("loses no automation when the server stops, and runs none twice", async () => {
    const say = async (name: string, column: string, steps = [{ type: "update_row", values: { [column]: "{{row.Nom}} is done" } }]) =>
      ok(await boris.post(`/api/databases/${tasks}/automations`, { name, trigger: { type: "property_changed", propertyId: col.status, to: "Done" }, steps }))
        .automation.id;
    const ids = rows(5, { [col.status]: "todo" });
    const [kept, edited] = [await say("Kept", col.note), await say("Edited", col.note)];
    // The server stops before any of them runs.
    const stopped = vi.spyOn(app.automations, "rowsChanged").mockResolvedValue();
    await changed(boris, ids, { [col.status]: "done" });
    stopped.mockRestore();
    const waiting = () => count("SELECT count(*) FROM row_operation_rows WHERE automations IS NOT NULL");
    expect([waiting(), ids.map((row) => cell(row, col.note))]).toEqual([5, Array(5).fill(null)]);
    // One was under way for the first row, one was changed since, a row is gone.
    const operation = raw().prepare("SELECT id FROM row_operations").pluck().get();
    raw()
      .prepare("INSERT INTO automation_runs (id, automation_id, row_id, key) VALUES (?, ?, ?, ?)")
      .run(randomUUID(), kept, ids[0], `many-rows:${operation}:${ids[0]}`);
    raw().prepare("UPDATE automations SET name = 'Edited since' WHERE id = ?").run(edited);
    raw().prepare("DELETE FROM pages WHERE id = ?").run(ids[4]);
    await app.automations.resumeRowsChanged();
    expect([waiting(), ids.slice(0, 4).map((row) => cell(row, col.note))]).toEqual([0, [null, "Task 1 is done", "Task 2 is done", "Task 3 is done"]]);
    expect(count("SELECT count(*) FROM automation_runs WHERE error IS NULL AND automation_id = ?", kept)).toBe(4);
    expect(count("SELECT count(*) FROM automation_runs WHERE automation_id = ?", edited)).toBe(0);
    const before = lines();
    await app.automations.resumeRowsChanged();
    expect(lines()).toBe(before);
  });

  it("is open to tokens as a change of one row is", async () => {
    const ids = rows(3);
    const send = (readOnly: boolean, workspaceIds: string[], operation: string = randomUUID()) => {
      const { token } = createApiToken(app.db, id.boris, { name: "Script", workspaceIds, readOnly, expiresInDays: null });
      const payload = { operation, ids, values: { Status: "Done" } };
      return app.inject({ method: "POST", url: `/api/databases/${tasks}/rows/bulk`, headers: bearer(token), payload });
    };
    expect(ok(await send(true, [space]), 403).error).toBe("token_read_only");
    expect(tally(ok<BulkEditAnswer>(await send(false, [await boris.personalWorkspace()])).rows)).toEqual({ not_found: 3 });
    expect(tally(ok<BulkEditAnswer>(await send(false, [space])).rows)).toEqual({ changed: 3 });
    expect(raw().prepare("SELECT DISTINCT executor FROM row_changes WHERE kind = 1").pluck().all()).toEqual([expect.stringMatching(/^token:/)]);
    expect(raw().prepare("SELECT action, page_id AS page FROM agent_activity ORDER BY created_at DESC LIMIT 1").get()).toEqual({
      action: "row.update",
      page: tasks,
    });
  });

  it("is forgotten after 30 days, with its rows", async () => {
    await changed(boris, rows(2), { [col.status]: "done" });
    expect(purgeRowOperations(app.db)).toBe(0);
    expect(count("SELECT count(*) FROM row_operation_rows")).toBe(2);
    expect(purgeRowOperations(app.db, Date.now() + 31 * 86_400_000)).toBe(1);
    expect(count("SELECT count(*) FROM row_operation_rows")).toBe(0);
  });

  describe("notices", () => {
    const wait = async () => {
      await app.automations.idle();
      await app.eventDelivery.idle();
      await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
      await app.eventDelivery.idle();
    };
    const groups = async (by: Client) => ok<{ groups: NoticeGroup[] }>(await by.get("/api/notices?list=open")).groups;
    const only = async (by: Client): Promise<[NoticeGroup, Notice]> => {
      const all = await groups(by);
      expect(all.map(({ notices }) => notices.length)).toEqual([1]);
      return [all[0]!, all[0]!.notices[0]!];
    };
    const watch = (row: string, by: Client) => by.put(`/api/pages/${row}/watch`, { watching: true });

    it("tells whoever is made responsible once, for all items", async () => {
      const ids = rows(130);
      await changed(boris, ids, { [col.who]: [id.alice] });
      await wait();
      const [group, notice] = await only(alice);
      expect(group).toMatchObject({ pageId: tasks, title: "Tasks", kind: "page" });
      expect(notice).toMatchObject({ kind: "assigned", actorName: "Boris", automatic: false, many: { items: 130, more: 0 } });
      expect(count("SELECT count(*) FROM notifications")).toBe(1);
      expect(count("SELECT count(*) FROM events WHERE kind = 'notice.given'")).toBeLessThanOrEqual(1);
      expect(await groups(boris)).toEqual([]);
    });

    it("tells whoever watches once what all items have now, and only of those they still watch", async () => {
      const ids = rows(6, { [col.status]: "todo" });
      for (const row of ids.slice(0, 5)) ok(await watch(row, carl));
      await changed(boris, ids, { [col.status]: "done" });
      ok(await carl.put(`/api/pages/${ids[0]}/watch`, { watching: false }));
      await app.eventDelivery.idle();
      // One is put back in time: not by whom, but that nothing is left to tell.
      ok(await boris.patch(`/api/databases/${tasks}/rows/${ids[1]}`, { values: { [col.status]: "todo" } }));
      await wait();
      const all = (await groups(carl)).flatMap(({ notices }) => notices);
      const many = all.filter((notice) => notice.many);
      expect(many).toEqual([expect.objectContaining({ kind: "status", many: { items: 4, more: 0 }, status: { after: { name: "Done", color: "green" } } })]);
    });

    it("counts what was assigned, and the other items they watch", async () => {
      const ids = rows(5, { [col.who]: [id.alice] });
      for (const row of ids) ok(await watch(row, carl));
      raw()
        .prepare("UPDATE pages SET props = ? WHERE id = ?")
        .run(JSON.stringify({ [col.who]: [id.boris] }), ids[0]);
      await changed(alice, ids, { [col.who]: [id.carl] });
      await wait();
      expect((await only(carl))[1]).toMatchObject({ kind: "assigned", actorName: "Alice", many: { items: 5, more: 0 } });
    });

    it("tells of a single item as always", async () => {
      const ids = rows(3, { [col.status]: "todo" });
      ok(await watch(ids[1]!, carl));
      await changed(boris, ids, { [col.status]: "done" });
      await wait();
      const [group, notice] = await only(carl);
      expect(group.pageId).toBe(ids[1]);
      expect(notice).toMatchObject({ kind: "status", status: { before: { name: "To do" }, after: { name: "Done" } } });
      expect(notice.many).toBeUndefined();
    });

    it("has what automations did because of it in the same notice", async () => {
      const ids = rows(12, { [col.status]: "todo" });
      for (const row of ids) ok(await watch(row, carl));
      const steps = [{ type: "update_row", values: { [col.who]: id.alice } }];
      ok(
        await boris.post(`/api/databases/${tasks}/automations`, {
          name: "Done",
          trigger: { type: "property_changed", propertyId: col.status, to: "Done" },
          steps,
        }),
      );
      await changed(boris, ids, { [col.status]: "done" });
      await wait();
      expect(ids.every((row) => cell(row, col.who)?.[0] === id.alice)).toBe(true);
      expect((await only(carl))[1]).toMatchObject({ kind: "status", actorName: "Boris", automatic: false, many: { items: 12, more: 0 } });
      expect((await only(alice))[1]).toMatchObject({ kind: "assigned", many: { items: 12, more: 0 } });
    });

    it("waits for all items before it counts them", async () => {
      const ids = rows(150);
      await changed(boris, ids, { [col.who]: [id.alice] });
      // The worker stopped before the last ones.
      await app.eventDelivery.idle();
      const last = raw().prepare("SELECT id FROM event_deliveries WHERE handler = 'notices' ORDER BY id DESC LIMIT 1").pluck().get();
      raw()
        .prepare("UPDATE event_deliveries SET state = 'waiting', next_at = ? WHERE id = ?")
        .run(Date.now() + 30_000, last);
      await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
      expect(await groups(alice)).toEqual([]);
      raw().prepare("UPDATE event_deliveries SET state = 'done' WHERE id = ?").run(last);
      await wait();
      expect((await only(alice))[1].many).toEqual({ items: 150, more: 0 });
    });
  });
});

describe.each([false, true])("with rights on a part of a database, switch %s", (on) => {
  let app: FastifyInstance;
  let tracker: LeakTracker;
  beforeAll(async () => {
    app = await makeApp(undefined, { RATE_LIMIT: "false" });
    tracker = await makeLeakTracker(app);
    await tracker.followProjects();
  });
  beforeEach(() => usePartialDatabases(on));
  afterAll(async () => {
    usePartialDatabases(false);
    await app.close();
  });
  const accounts: Account[] = ["E", "H", "V", "G", "S", "T"];

  it("answers for a hidden row as for one that never was, and for each other as for a change of it alone", async () => {
    const { page, column, client } = tracker;
    const hidden = [page.inB, page.none, page.two, page.b, page.notShared];
    const shown = [page.inA, page.plain, page.alone, page.moved, page.elsewhere];
    for (const account of accounts) {
      const [invented, ids] = [randomUUID(), [...shown, ...hidden]];
      for (const values of [
        { [column.estimate]: 21 },
        { [column.ofB]: "x" },
        { [column.area]: "of-b" },
        { [column.area]: "of-a" },
        { [column.project]: [page.a] },
        { [column.labels]: ["label"] },
        { nowhere: 1 },
      ]) {
        const answer = await client[account].post(`/api/databases/${page.items}/rows/bulk`, { operation: randomUUID(), ids: [...ids, invented], values });
        const ones = await Promise.all(ids.map((row) => client[account].patch(`/api/databases/${page.items}/rows/${row}`, { values })));
        const place = `${account} ${JSON.stringify(values)}`;
        if (answer.statusCode === 400) {
          // A column that no row takes here: only whoever could change one of them alone is told.
          expect(answer.json().error, place).toBe("not_for_many_rows");
          expect(ones.some(({ statusCode }) => statusCode === 200) || [column.project, column.labels].some((id) => id in values), place).toBe(true);
          continue;
        }
        const { rows } = ok<BulkEditAnswer>(answer);
        const last = rows.at(-1)!;
        expect(last).toEqual({ id: invented, result: "not_found" });
        // Nothing but the ids that were sent.
        expect(Object.keys(answer.json())).toEqual(["rows"]);
        expect(rows.map(({ id }) => id)).toEqual([...ids, invented]);
        for (const [i, one] of ones.entries()) {
          const { id: _, ...row } = rows[i]! as Json;
          const expected =
            one.statusCode === 200
              ? { result: expect.stringMatching(/^(un)?changed$/) }
              : one.statusCode === 404
                ? { result: "not_found" }
                : { result: "refused", reason: one.json().error, message: one.json().message };
          expect(row, `${place} row ${i}`).toEqual(expected);
          if (account !== "T" && hidden.includes(ids[i]!)) expect(row, `${place} hidden ${i}`).toEqual({ result: "not_found" });
        }
      }
    }
  });

  it("finds by each of many keys what it finds alone, and says of a hidden one what it says of an invented one", async () => {
    const { page, column, client, ids } = tracker;
    const sql = app.db.$client;
    // Trashed, and the same numbers in another database.
    const gone = ok(await client.O.post(`/api/databases/${page.items}/rows`, { title: "Gone", values: { [column.project]: [page.a] } })).row.id as string;
    sql.prepare("UPDATE pages SET deleted_at = ? WHERE id = ?").run(Date.now(), gone);
    const settings = JSON.parse(sql.prepare("SELECT config FROM database_properties WHERE id = ?").pluck().get(column.id) as string) as Json;
    const twin = ok(
      await client.O.post("/api/databases", { workspaceId: sql.prepare("SELECT workspace_id FROM pages WHERE id = ?").pluck().get(page.items), title: "Twin" }),
    ).database.id;
    const twinId = ok(await client.O.post(`/api/databases/${twin}/properties`, { name: "ID", type: "unique_id", config: { prefix: "A" } })).property.id;
    for (let n = 0; n < 12; n++) ok(await client.O.post(`/api/databases/${twin}/rows`, { title: `Twin ${n}` }));
    expect(twinId && settings.numberBy).toBeTruthy();

    const stored = sql.prepare("SELECT key, page_id AS pageId, current FROM item_keys WHERE property_id = ? ORDER BY key").all(column.id) as {
      key: string;
      pageId: string;
      current: number;
    }[];
    expect(stored.some(({ current }) => !current)).toBe(true);
    const prefix = String((settings.numberBy as Json)?.prefix ?? settings.prefix);
    const keys = [...new Set(stored.flatMap(({ key }) => (key.includes("-") ? [key, key.toLowerCase()] : [`${prefix}-${key}`])))];
    const invented = ["A-9999", "NONE-1", `${prefix}-9999`];
    const all = [...keys, ...invented];
    expect(all.length).toBeGreaterThan(10);
    let found = 0;
    for (const account of accounts) {
      for (const database of [page.items, twin]) {
        const together = itemsOfKeys(app.db, ids[account], all, { databaseId: database });
        const alone = all.flatMap((key) => {
          const row = rowIdOfKey(app.db, ids[account], database, key);
          return row ? [[key, row]] : [];
        });
        expect([...together], `${account} ${database === twin}`).toEqual(alone);
        found += alone.length;
      }
      const post = (sent: string[]) =>
        client[account].post(`/api/databases/${page.items}/rows/bulk`, { operation: randomUUID(), ids: sent, values: { [column.estimate]: 8 } });
      const answer = await post(all);
      if (answer.statusCode !== 200) continue;
      const named = itemsOfKeys(app.db, ids[account], all, { databaseId: page.items });
      for (const row of ok<BulkEditAnswer>(answer).rows) {
        if (!named.has(row.id)) expect(row, `${account} ${row.id}`).toEqual({ id: row.id, result: "not_found" });
        else {
          const one = await client[account].patch(`/api/databases/${page.items}/rows/${row.id}`, { values: { [column.estimate]: 8 } });
          expect(row.result === "not_found", `${account} ${row.id}`).toBe(one.statusCode === 404);
        }
      }
      // Gone for everybody.
      expect([...named.values()]).not.toContain(gone);
    }
    expect(found).toBeGreaterThan(0);
  });

  it("looks up what somebody can reach once for many keys, not for each", async () => {
    const { page, column, client } = tracker;
    const key = ok(await client.E.get(`/api/databases/${page.items}/rows/${page.inA}`)).row.keys[column.id] as string;
    const prepare = vi.spyOn(app.db.$client, "prepare");
    try {
      const ids = [key, ...Array.from({ length: 199 }, (_, i) => `NONE-${i + 1}`)];
      const { rows } = ok<BulkEditAnswer>(
        await client.E.post(`/api/databases/${page.items}/rows/bulk`, { operation: randomUUID(), ids, values: { [column.estimate]: 55 } }),
      );
      expect(rows[0]).toEqual({ id: key, result: "changed" });
      expect(tally(rows)).toEqual({ changed: 1, not_found: 199 });
      // Each of these reads all the rows that are theirs, while everybody else waits.
      expect(prepare.mock.calls.filter(([sql]) => sql.includes("item_keys_page_idx")).length).toBeLessThanOrEqual(4);
    } finally {
      prepare.mockRestore();
    }
  });

  it("says nothing of it when nothing was theirs, and forgets a row that left them", async () => {
    const { page, column, client } = tracker;
    const E = client.E;
    const url = `/api/databases/${page.items}/rows/bulk`;
    const stored = () => app.db.$client.prepare("SELECT count(*) FROM row_operations").pluck().get();
    const before = stored();
    const values = { [column.estimate]: 34 };
    const nothing = [];
    for (const [databaseId, ids] of [
      [page.items, [page.inB]],
      [page.items, [randomUUID()]],
      [randomUUID(), [randomUUID()]],
      [page.sprints, [page.sprint]],
    ] as const)
      nothing.push((await E.post(`/api/databases/${databaseId}/rows/bulk`, { operation: randomUUID(), ids, values })).body.replace(ids[0]!, "…"));
    expect(new Set(nothing).size).toBe(1);
    expect(stored()).toBe(before);
    if (!on) return;
    const operation = randomUUID();
    expect(ok<BulkEditAnswer>(await E.post(url, { operation, ids: [page.plain], values })).rows).toEqual([{ id: page.plain, result: "changed" }]);
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.plain}`, { values: { [column.project]: [page.b] } }));
    expect(ok<BulkEditAnswer>(await E.post(url, { operation, ids: [page.plain], values })).rows).toEqual([{ id: page.plain, result: "not_found" }]);
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.plain}`, { values: { [column.project]: [page.a] } }));
  });

  it.runIf(on)("tells somebody with a part once, by one of their items, and of no other", async () => {
    const { page, column, client, ids } = tracker;
    const { O, E } = client;
    const status = ok(
      await O.post(`/api/databases/${page.items}/properties`, {
        name: "State",
        type: "status",
        config: { options: [{ id: "done", name: "Done", color: "green", group: "done" }] },
      }),
    ).property.id;
    ok(await O.put(`/api/databases/${page.items}/task-columns`, { status, assignee: column.lead, due: null }));
    for (const row of [page.inA, page.plain, page.moved]) ok(await E.put(`/api/pages/${row}/watch`, { watching: true }));
    ok(
      await O.post(`/api/databases/${page.items}/rows/bulk`, {
        operation: randomUUID(),
        ids: [page.inB, page.none, page.inA, page.plain, page.moved],
        values: { [status]: "done" },
      }),
    );
    await app.eventDelivery.idle();
    await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
    const { groups } = ok<{ groups: NoticeGroup[] }>(await E.get("/api/notices?list=open"));
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      pageId: page.inA,
      kind: "row",
      notices: [{ kind: "status", many: { items: 3, more: 0 }, status: { after: { name: "Done" } } }],
    });
    expect(JSON.stringify(groups)).not.toContain(page.inB);
    expect(ids.E).toBeTruthy();
  });
});
