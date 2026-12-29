import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { idempotencyKeySchema } from "@nibloft/shared";
import { rowEventSchema, type RowEvent } from "@nibloft/shared/row-events";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { currentTokenScope } from "../src/api-tokens.js";
import { buildApp } from "../src/app.js";
import { prepareBackupDatabase } from "../src/backup-database.js";
import { newOperation, withChangeOrigin } from "../src/change-context.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { pages } from "../src/db/schema.js";
import { cleanEvents, DeliveryError, MAX_ATTEMPTS, type Delivery } from "../src/event-delivery.js";
import { announceEvent, giveUpOutsideDeliveries, MAX_EVENT_DEPTH, type EventHandler, type RowOffer } from "../src/event-handlers.js";
import type { PersonalEvent } from "../src/event-readers.js";
import { recordChanges } from "../src/row-changes.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";

const DAY = 86_400_000;
let app: FastifyInstance;
let boris: Client;
let borisId: string;
let space: string;
let items: string;
let title: string;
let status: string;
let note: string;

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const url = (rest = "", id = items) => `/api/databases/${id}${rest}`;
const database = async (name: string) => ok(await boris.post("/api/databases", { workspaceId: space, title: name })).database;
const column = async (name: string, type: string, config = {}, id = items, twoWay = false) =>
  ok(await boris.post(url("/properties", id), { name, type, config, twoWay })).property;
const add = async (name: string, values: Record<string, unknown> = {}, id = items) =>
  ok(await boris.post(url("/rows", id), { title: name, values })).row.id as string;
const edit = async (row: string, values: Record<string, unknown>) => ok(await boris.patch(url(`/rows/${row}`), { values }));
/** As an import or a plugin writes it: more than a cell of the web takes. */
const write = (row: string, values: Record<string, unknown>, context = newOperation("web", borisId)) =>
  recordChanges(app.db, context, () =>
    raw().prepare("UPDATE pages SET props = json_patch(coalesce(props, '{}'), ?) WHERE id = ?").run(JSON.stringify(values), row),
  );
const raw = () => app.db.$client;
const count = (table: "events" | "event_deliveries", where = "1") => raw().prepare(`SELECT count(*) FROM ${table} WHERE ${where}`).pluck().get() as number;
const lines = () => raw().prepare("SELECT * FROM event_deliveries ORDER BY id").all() as Record<string, any>[];
const idle = () => app.eventDelivery.idle();
/** Lets the waits after a failure, or the time of an attempt that a stop left behind, be over. */
const later = () => raw().prepare("UPDATE event_deliveries SET next_at = 0 WHERE state = 'waiting'").run();

type Test = Partial<Omit<EventHandler<any>, "deliver">> & { deliver?: (delivery: Delivery<any>) => unknown };
/** Registers a handler that wants every change of a row unless it says otherwise, and keeps what it was given. */
function handler(name: string, more: Test = {}, on = app) {
  const got: Delivery<any>[] = [];
  on.eventDelivery.register({
    name,
    label: () => `The ${name}`,
    reach: "inside",
    ...(more.others ? {} : { rows: () => () => ({ decision: null }) }),
    ...more,
    deliver: async (delivery) => {
      got.push(delivery);
      await more.deliver?.(delivery);
    },
  });
  return got;
}
const no = (name: string) => handler(name, { rows: () => () => null });
const rowOf = (delivery: Delivery) => rowEventSchema.parse(delivery.unfiltered()) as RowEvent;

const uploads = [] as string[];
beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  borisId = await boris.id();
  space = await boris.personalWorkspace();
  const made = await database("Items");
  items = made.id;
  title = made.properties.find((p: { type: string }) => p.type === "title").id;
  const options = [
    { id: "open", name: "Open" },
    { id: "closed", name: "Closed" },
  ];
  status = (await column("Status", "select", { options })).id;
  note = (await column("Note", "text")).id;
});
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
  for (const dir of uploads.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
vi.setConfig({ testTimeout: 30_000 });

describe("an event only if somebody wants it", () => {
  it("none without a handler, none if all say no, none for what is undone", async () => {
    const row = await add("A");
    for (const name of ["a", "b", "c"]) no(name);
    await edit(row, { [status]: "open" });
    expect(count("events")).toBe(0);
    const got = handler("wants");
    expect(() =>
      app.db.transaction((tx) => {
        recordChanges(tx, newOperation("web", borisId), () => tx.update(pages).set({ title: "B" }).where(eq(pages.id, row)).run());
        expect(count("events")).toBe(1);
        throw new Error("undone");
      }),
    ).toThrow("undone");
    await idle();
    expect([count("events"), got.length]).toEqual([0, 0]);
  });

  it("an import of 5,000 rows is one question a row, and no event", async () => {
    let [operations, questions] = [0, 0];
    handler("counts", { rows: () => (operations++, () => (questions++, null)) });
    const csv = ["Name", ...Array.from({ length: 5000 }, (_, i) => `Row ${i}`)].join("\n");
    ok(await boris.post(url("/import"), { csv, createColumns: false }));
    expect([operations, questions, count("events")]).toEqual([1, 5000, 0]);
  });

  it("a changed status beside a text of 20 KB is under 2 KB, unless a handler asks for the text", async () => {
    const row = await add("A", { [status]: "open" });
    const text = "x".repeat(20_000);
    write(row, { [note]: text });
    const asks = handler("asks", {
      rows:
        () =>
        ({ cells }) =>
          cells?.[note] ? { decision: null } : null,
    });
    const plain = handler("plain");
    await edit(row, { [status]: "closed" });
    const size = () => raw().prepare("SELECT length(content) FROM events ORDER BY id DESC").pluck().get() as number;
    expect(size()).toBeLessThan(2000);
    await idle();
    expect(rowOf(plain[0]!)).toMatchObject({ kind: "row.changed", source: "web", actorId: borisId, rowId: row, databaseId: items, depth: 0, snapshot: null });
    expect(rowOf(plain[0]!).cells).toEqual({ [status]: ["open", "closed", { column: "Status", names: { open: "Open", closed: "Closed" } }] });
    // The text itself changed: in full, where the record has its length.
    write(row, { [note]: `${text}y` });
    await idle();
    expect(rowOf(asks[0]!).cells![note]!.slice(0, 2)).toEqual([text, `${text}y`]);
    expect(raw().prepare("SELECT length(cells) FROM row_changes ORDER BY id DESC").pluck().get()).toBeLessThan(200);
    handler("text", { rows: () => () => ({ decision: null, snapshot: [note, title] }) });
    await edit(row, { [status]: "open" });
    expect(size()).toBeGreaterThan(20_000);
  });

  it("the question has the row before and after, and the answer is kept with the line", async () => {
    const row = await add("A", { [status]: "open" });
    const asked: RowOffer[] = [];
    const decides = handler("decides", {
      rows: () => (change) => (
        asked.push(change),
        { decision: { was: change.before![status], is: change.after[status], title: change.after[title] }, snapshot: [status] }
      ),
    });
    const other = handler("other", { rows: () => () => ({ decision: 2, snapshot: [title] }) });
    await edit(row, { [status]: "closed" });
    // Decided when it was written: later changes make no difference.
    raw().prepare("UPDATE pages SET title = 'Other', props = '{}' WHERE id = ?").run(row);
    await idle();
    expect(decides[0]).toMatchObject({ decision: { was: "open", is: "closed", title: "A" }, attempt: 1 });
    expect(rowOf(decides[0]!).snapshot).toEqual({ [status]: "closed" });
    // Each gets the columns it asked for, and not those of another.
    expect(rowOf(other[0]!).snapshot).toEqual({ [title]: "A" });
    expect(asked).toHaveLength(1);
  });

  it("the other side of a link gives ids and never a snapshot", async () => {
    const projects = (await database("Projects")).id;
    const link = await column("Project", "relation", { databaseId: projects }, items, true);
    const project = await add("Secret name", {}, projects);
    const got = handler("asks", { rows: () => () => ({ decision: null, snapshot: [link.config.twinPropertyId, title] }) });
    const row = await add("A", { [link.id]: [project] });
    await idle();
    const all = got.map(rowOf);
    expect(all.find((event) => event.rowId === project)).toMatchObject({
      source: "other_side",
      snapshot: null,
      cells: { [link.config.twinPropertyId]: [[], [row], { column: "Items", databaseId: items }] },
    });
    expect(all.find((event) => event.rowId === row)).toMatchObject({ kind: "row.created", cells: null });
    expect(raw().prepare("SELECT group_concat(content) FROM events").pluck().get()).not.toContain("Secret name");
  });

  it("a question that fails costs nobody their change, nor the other handlers their event", async () => {
    const error = vi.spyOn(app.log, "error").mockImplementation(() => undefined);
    handler("broken", {
      rows: () => () => {
        throw new Error("broken");
      },
    });
    handler("broken-at-once", {
      rows: () => {
        throw new Error("broken");
      },
    });
    const got = handler("fine");
    const row = await add("A");
    await idle();
    expect(got.map((delivery) => delivery.event.pageId)).toEqual([row]);
    expect(error).toHaveBeenCalledTimes(2);
  });

  it("nor does an answer that can't be stored", async () => {
    const error = vi.spyOn(app.log, "error").mockImplementation(() => undefined);
    const circle: Record<string, unknown> = {};
    circle.itself = circle;
    const decisions = { number: 1n, circle, function: () => 1 };
    for (const [name, decision] of Object.entries(decisions)) handler(name, { rows: () => () => ({ decision }) });
    handler("columns", { rows: () => () => ({ decision: null, snapshot: [1n] as never }) });
    handler("list", { rows: () => () => ({ decision: null, snapshot: 1 as never }) });
    const got = handler("fine");
    const row = await add("A");
    await edit(row, { [status]: "open" });
    expect(app.db.select().from(pages).where(eq(pages.id, row)).get()!.props).toMatchObject({ [status]: "open" });
    await idle();
    expect([got.length, count("event_deliveries"), error.mock.calls.length]).toEqual([2, 2, 10]);
    expect(() => handler("With: a colon")).toThrow();
  });

  it("what isn't a change of a row: on a plain page, and without any", async () => {
    const page = await boris.createPage(space, "Plain");
    const got = handler("others", {
      others:
        () =>
        ({ kind }) =>
          kind === "ignored" ? null : { decision: kind },
    });
    const rows = handler("rows");
    app.db.transaction((tx) => {
      announceEvent(tx, { kind: "comment.created", pageId: page, actorId: borisId, content: { commentId: "c1" } });
      announceEvent(tx, { kind: "github.pushed", order: "repository 1", content: { id: 7 } });
      announceEvent(tx, { kind: "ignored", content: null });
    });
    await idle();
    expect(got.map(({ decision, unfiltered }) => [decision, unfiltered()])).toMatchObject([
      ["comment.created", { pageId: page, actorId: borisId, depth: 0, content: { commentId: "c1" } }],
      ["github.pushed", { pageId: null, actorId: null, content: { id: 7 } }],
    ]);
    expect(rows).toEqual([]);
    expect(count("events")).toBe(2);
    expect(() => announceEvent(app.db, { kind: "row.changed", content: null })).toThrow();
    // A page deleted for good takes its events with it.
    raw().prepare("DELETE FROM pages WHERE id = ?").run(page);
    expect([count("events"), count("event_deliveries")]).toEqual([1, 1]);
  });
});

/** A server on a file, that can be stopped without a goodbye and started again. */
function onFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-events-"));
  uploads.push(dir);
  const file = path.join(dir, "nibloft.db");
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  return { file, start: async (from = file) => buildApp({ db: openDb(from), config }) };
}

describe("a stop loses nothing and repeats nothing inside Nibloft", () => {
  /**
   * Where the server stops. Between the change and its event there is no step: they are one transaction. After "effect
   * stored" the handler may have ended or not: on the disk that is the same.
   */
  const steps = ["written", "taken", "handler began", "effect stored", "marked done"] as const;

  it.each(steps)("after: %s", async (step) => {
    await app.close();
    const server = onFile();
    app = await server.start();
    boris = await setupAdmin(app);
    borisId = await boris.id();
    space = await boris.personalWorkspace();
    items = (await database("Items")).id;
    const target = await boris.createPage(space, "0");
    const [first, second] = [await add("A"), await add("B")];
    let effects = 0;
    const deliver = (stopAt?: string) => async (delivery: Delivery) => {
      if (stopAt === "handler began") return new Promise<void>(() => undefined);
      delivery.once("count", (tx) => {
        effects++;
        const page = tx.select().from(pages).where(eq(pages.id, target)).get()!;
        tx.update(pages)
          .set({ title: String(Number(page.title) + 1) })
          .where(eq(pages.id, target))
          .run();
      });
      if (stopAt === "effect stored") return new Promise<void>(() => undefined);
    };
    // The stop: nothing after this step reaches the file, as the copy is made of what is on the disk at that moment.
    handler("counts", { deliver: deliver(step === "written" || step === "taken" ? "handler began" : step) as never });
    const change = (row: string) => write(row, { any: row });
    change(first);
    change(second);
    if (step === "taken") {
      raw()
        .prepare("UPDATE event_deliveries SET attempts = 1, next_at = ?")
        .run(Date.now() + 60_000);
    } else if (step !== "written") {
      for (let i = 0; i < 50 && count("event_deliveries", "attempts = 1") < 2; i++) await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    }
    const copy = path.join(path.dirname(server.file), "after.db");
    raw().exec(`VACUUM INTO '${copy}'`);
    const stopped = lines().map(({ state, attempts, effects }) => [state, attempts, effects]);
    const effect = step === "effect stored" || step === "marked done" ? '{"count":null}' : "{}";
    expect(stopped).toEqual(Array(2).fill([step === "marked done" ? "done" : "waiting", step === "written" ? 0 : 1, effect]));
    vi.spyOn(app.eventDelivery, "stop").mockResolvedValue(undefined);
    await app.close();

    effects = 0;
    app = await server.start(copy);
    const got = handler("counts", { deliver: deliver() as never });
    if (step !== "written") {
      await idle();
      // Another process may still be at it: not before its time is over.
      expect(got).toHaveLength(0);
      later();
    }
    await idle();
    const again = step === "marked done" ? 0 : 2;
    expect(got).toHaveLength(again);
    expect(effects).toBe(effect === "{}" ? 2 : 0);
    expect(app.db.select().from(pages).where(eq(pages.id, target)).get()!.title).toBe("2");
    expect(lines().map(({ state }) => state)).toEqual(["done", "done"]);
    // Nothing is left to do.
    later();
    await idle();
    expect(got).toHaveLength(again);
  });

  it("a change and the note that it was made are one: both or neither", async () => {
    const row = await add("A");
    let fail = true;
    const got = handler("changes", {
      deliver: ({ once }) =>
        once("title", (tx) => {
          tx.update(pages).set({ title: "changed" }).where(eq(pages.id, row)).run();
          if (fail) throw new DeliveryError("not yet");
        }),
    });
    const titleNow = () => app.db.select().from(pages).where(eq(pages.id, row)).get()!.title;
    await edit(row, { [status]: "open" });
    await idle();
    expect([titleNow(), lines()[0]]).toMatchObject(["A", { state: "waiting", effects: "{}", error: "not yet", attempts: 1 }]);
    fail = false;
    later();
    await idle();
    expect([titleNow(), lines()[0]]).toMatchObject(["changed", { state: "done", effects: '{"title":null}', error: null, attempts: 2 }]);
    expect(got.map(({ attempt }) => attempt)).toEqual([1, 2]);
    expect(got[0]!.key).toBe(got[1]!.key);
    // An attempt that is over has nothing to say any more.
    expect(() => got[0]!.once("late", () => undefined)).toThrow("too_late");
    expect(() => app.db.transaction((tx) => got[0]!.claim(tx, "late"))).toThrow("too_late");
  });

  it("the note for a change in a transaction of somebody else goes with that transaction, and needs one", async () => {
    const claimed: unknown[] = [];
    handler("claims", {
      deliver: ({ claim }) => {
        expect(() => claim(app.db, "step 1")).toThrow("transaction");
        const step = (fail: boolean) =>
          app.db.transaction((tx) => {
            claimed.push(claim(tx, "step 1"));
            if (fail) throw new Error("undone");
          });
        expect(() => step(true)).toThrow("undone");
        step(false);
        step(false);
      },
    });
    await add("A");
    await idle();
    expect(claimed).toEqual([true, true, false]);
    expect(lines()[0]).toMatchObject({ state: "done", effects: '{"step 1":null}' });
  });

  it("a later attempt gets what the first one's change gave", async () => {
    vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
    const gave: unknown[] = [];
    let writes = 0;
    const got = handler("steps", {
      deliver: ({ once, attempt }) => {
        // What JSON makes of it, also the first time.
        gave.push(once("row", () => (writes++, { id: "new-row", at: new Date(0), none: undefined })));
        gave.push(once("nothing", () => undefined));
        if (attempt === 1) throw new Error("stopped before step 2");
        expect(() => once("function", () => () => 1)).toThrow("ids");
        expect(() => once("too much", () => "x".repeat(3000))).toThrow("ids");
        expect(() => once("promise", async () => 1)).toThrow("wait");
      },
    });
    await add("A");
    await idle();
    later();
    await idle();
    const row = { id: "new-row", at: "1970-01-01T00:00:00.000Z" };
    expect([gave, writes]).toEqual([[row, null, row, null], 1]);
    expect(lines()[0]).toMatchObject({ state: "done", attempts: 2, effects: JSON.stringify({ row, nothing: null }) });
    // Fit for the header of the API.
    expect(idempotencyKeySchema.parse(`${got[0]!.key}-1`)).toBeTruthy();
  });

  it("a server that is closed lets what is under way end first, with an API that still answers", async () => {
    await app.listen({ port: 0, host: "127.0.0.1" });
    let go = () => undefined as void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    let answer = 0;
    handler("asks", {
      deliver: async () => {
        await gate;
        answer = (await boris.get("/api/auth/me")).statusCode;
      },
    });
    await add("A");
    for (let i = 0; i < 50 && !count("event_deliveries", "attempts = 1"); i++) await new Promise((resolve) => setImmediate(resolve));
    // As index.ts does it.
    setTimeout(go, 20);
    await app.eventDelivery.stop();
    expect([answer, lines()[0]!.state]).toEqual([200, "done"]);
  });
});

describe("handlers don't stand in each other's way", () => {
  it("one that always fails is given up after ten attempts, shown to administrators, and delays no other", async () => {
    vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
    const secret = "text of the cell";
    const fails = handler("fails", { deliver: () => Promise.reject(new TypeError(`Can't read ${secret}`)) });
    const fine = handler("fine");
    const row = await add("A");
    await edit(row, { [status]: "open" });
    await idle();
    expect([fine.length, fails.length]).toEqual([2, 1]);
    const waits: number[] = [];
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      waits.push(lines().find(({ handler }) => handler === "fails")!.next_at - Date.now());
      later();
      await idle();
    }
    expect(waits.map((wait) => Math.round(wait / 10_000))).toEqual([1, 6, 30, 180, 360, 720, 1440, 2880, 2880]);
    // The first is over, so the next change of the row has its turn.
    expect(fails.map(({ event, attempt }) => [event.id, attempt])).toEqual([...Array.from({ length: 10 }, (_, i) => [1, i + 1]), [2, 1]]);
    expect(
      lines()
        .filter(({ handler }) => handler === "fails")
        .map(({ state, attempts }) => [state, attempts]),
    ).toEqual([
      ["given_up", 10],
      ["waiting", 1],
    ]);

    const answer = await boris.get("/api/admin/event-deliveries");
    expect(ok(answer).deliveries).toEqual([
      { id: expect.any(Number), handler: "The fails", at: expect.any(String), givenUpAt: expect.any(String), attempts: 10, error: "TypeError" },
    ]);
    for (const hidden of [secret, row, items]) expect(answer.body).not.toContain(hidden);
  });

  it("the list, trying again and dismissing are for administrators only", async () => {
    vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
    let fail = true;
    const got = handler("fails", {
      deliver: () => {
        if (fail) throw new Error("no");
      },
    });
    await add("A");
    await add("B");
    await idle();
    raw().exec("UPDATE event_deliveries SET state = 'given_up', attempts = 10, finished_at = 1");
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "password-alice" });
    const [a, b] = lines().map(({ id }) => `/api/admin/event-deliveries/${id}`) as [string, string];
    expect((await alice.get("/api/admin/event-deliveries")).statusCode).toBe(403);
    expect((await alice.post(`${a}/retry`)).statusCode).toBe(403);
    expect((await alice.delete(a)).statusCode).toBe(403);
    expect((await new Client(app).get("/api/admin/event-deliveries")).statusCode).toBe(401);
    fail = false;
    ok(await boris.post(`${a}/retry`));
    await idle();
    expect(got).toHaveLength(3);
    ok(await boris.delete(b));
    expect(ok(await boris.get("/api/admin/event-deliveries")).deliveries).toEqual([]);
    expect([count("events"), count("event_deliveries", "state = 'done'")]).toEqual([1, 1]);
    for (const gone of [a, b, "/api/admin/event-deliveries/x"]) {
      expect((await boris.delete(gone)).statusCode).toBe(404);
      expect((await boris.post(`${gone}/retry`)).statusCode).toBe(404);
    }
  });

  it("a row whose handler waits doesn't hold up other rows, and its own changes keep their order", async () => {
    const [slow, quick] = [await add("Slow"), await add("Quick")];
    let release = () => undefined as void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const order: [string, unknown][] = [];
    handler("waits", {
      rows: () => (change) => ({ decision: change.after[status] }),
      deliver: async ({ event, decision }) => {
        if (event.pageId === slow) await gate;
        order.push([event.pageId!, decision]);
      },
    });
    for (const value of ["open", "closed", "open"]) {
      await edit(slow, { [status]: value });
      await edit(quick, { [status]: value });
    }
    for (let i = 0; i < 200 && order.length < 3; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(["open", "closed", "open"].map((value) => [quick, value]));
    // Nothing is locked while a handler waits.
    await edit(quick, { [note]: "free" });
    release();
    await idle();
    expect(order.filter(([row]) => row === slow)).toEqual(["open", "closed", "open"].map((value) => [slow, value]));
  });

  it("after a failure the later changes of the same row wait, those of others don't", async () => {
    vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
    const [a, b] = [await add("A"), await add("B")];
    let fail = true;
    const seen: unknown[] = [];
    handler("once", {
      rows:
        () =>
        ({ rowId, after }) => ({ decision: [rowId, after[status]] }),
      deliver: ({ decision }) => {
        if (fail && decision[0] === a) throw new Error("no");
        seen.push(decision);
      },
    });
    await edit(a, { [status]: "open" });
    await edit(a, { [status]: "closed" });
    await edit(b, { [status]: "open" });
    await idle();
    expect(seen).toEqual([[b, "open"]]);
    fail = false;
    later();
    await idle();
    expect(seen.slice(1)).toEqual([
      [a, "open"],
      [a, "closed"],
    ]);
  });

  it("an attempt that takes too long is over, and says so to what it waits for", async () => {
    vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
    const got = handler("hangs", { seconds: 0.05, deliver: () => new Promise<void>(() => undefined) });
    await add("A");
    await idle();
    expect(got[0]!.signal.aborted).toBe(true);
    expect(lines()[0]).toMatchObject({ state: "waiting", attempts: 1, error: "timeout" });
    // Ten times without an answer at all: the server stopped each time, perhaps because of it.
    raw().exec("UPDATE event_deliveries SET attempts = 10, next_at = 0");
    await idle();
    expect(got).toHaveLength(1);
    expect(lines()[0]).toMatchObject({ state: "given_up", error: "interrupted" });
  });

  it("one line at a time for all of them together, and only the changes wait for the disk", async () => {
    let turn = 0;
    let over = false;
    const tick = () => {
      turn++;
      if (!over) setImmediate(tick);
    };
    const turns: number[] = [];
    const waits = new Set<unknown>();
    const synchronous = () => raw().pragma("synchronous", { simple: true });
    const usual = synchronous();
    const rows: string[] = [];
    for (let i = 0; i < 10; i++) rows.push(await add(`${i}`));
    for (const name of ["a", "b", "c", "d", "e"])
      handler(name, { deliver: ({ once }) => (turns.push(turn), once("noted", () => void waits.add(synchronous()))) });
    for (const row of rows) write(row, { n: 1 });
    tick();
    await idle();
    over = true;
    expect([turns.length, new Set(turns).size]).toEqual([50, 50]);
    expect([usual, ...waits, synchronous()]).toEqual([2, 2, 2]);
  });

  it("ten thousand events", async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => `row-${i}`);
    app.db.transaction((tx) =>
      tx
        .insert(pages)
        .values(rows.map((id) => ({ id, workspaceId: space, parentId: items, kind: "row" as const, title: "" })))
        .run(),
    );
    const last = new Map<string, number>();
    let disorder = 0;
    const got = handler("all", {
      deliver: ({ event, once }) => {
        if ((last.get(event.pageId!) ?? 0) >= event.id) disorder++;
        last.set(event.pageId!, event.id);
        once("noted", () => undefined);
      },
    });
    const set = raw().prepare("UPDATE pages SET props = json_object('n', ?) WHERE id = ?");
    const started = performance.now();
    raw().transaction(() => {
      for (let i = 0; i < 10_000; i++) recordChanges(app.db, newOperation("web", borisId), () => set.run(i, rows[i % 1000]));
    })();
    const written = performance.now();
    await idle();
    const ended = performance.now();
    console.info(`10,000 events: written in ${Math.round(written - started)} ms, delivered in ${Math.round(ended - written)} ms`);
    expect([got.length, disorder, count("event_deliveries", "state = 'done'")]).toEqual([10_000, 0, 10_000]);
    expect(ended - written).toBeLessThan(60_000);
  }, 120_000);
});

describe("what follows from a reaction", () => {
  it("is one step further from the person, and a loop ends", async () => {
    const depths: number[] = [];
    handler("loops", {
      rows:
        () =>
        ({ depth }) => (depths.push(depth), { decision: null }),
      deliver: ({ event, once, context }) =>
        once("again", (tx) =>
          recordChanges(tx, context("automation", borisId, { type: "automation", id: "a1" }), () =>
            tx
              .update(pages)
              .set({ title: `${event.depth + 1}` })
              .where(eq(pages.id, event.pageId!))
              .run(),
          ),
        ),
    });
    const row = await add("0");
    await idle();
    expect(depths).toEqual([0, 1, 2, 3, 4]);
    const recorded = raw().prepare("SELECT depth, cause, id FROM row_changes WHERE row_id = ? ORDER BY id").all(row) as {
      depth: number;
      cause: number;
      id: number;
    }[];
    expect(recorded.map(({ depth }) => depth)).toEqual([0, 1, 2, 3, 4, MAX_EVENT_DEPTH]);
    expect(recorded.slice(1).map(({ cause }) => cause)).toEqual(recorded.slice(0, -1).map(({ id }) => id));
  });

  /** Ways to forget it. Each writes a new title in the row, or announces the same again. */
  const forgets: Record<string, (delivery: Delivery, n: number) => unknown> = {
    "a context of its own": ({ event, once }, n) =>
      once("again", (tx) =>
        recordChanges(tx, newOperation("automation", borisId), () =>
          tx
            .update(pages)
            .set({ title: `${n}` })
            .where(eq(pages.id, event.pageId!))
            .run(),
        ),
      ),
    "a request to the server's own API": async ({ event }, n) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      ok(await boris.patch(url(`/rows/${event.pageId}`), { title: `${n}`, values: {} }));
    },
    "a request that says only what it is": ({ event }, n) =>
      withChangeOrigin({ source: "automation", executor: null }, async () =>
        ok(await boris.patch(url(`/rows/${event.pageId}`), { title: `${n}`, values: {} })),
      ),
    "an announcement": ({ event, once }) => once("again", (tx) => announceEvent(tx, { kind: "again", pageId: event.pageId, content: null })),
  };
  it.each(Object.keys(forgets))("ends too if the handler doesn't say that it is a reaction: %s", async (how) => {
    const depths: number[] = [];
    const wants = ({ depth }: { depth: number }) => (depths.push(depth), depths.length > 30 ? null : { decision: null });
    let n = 0;
    handler("forgets", { rows: () => wants, others: () => wants, deliver: (delivery) => forgets[how]!(delivery, ++n) });
    const row = await add("0");
    await idle();
    expect(depths).toEqual([0, 1, 2, 3, 4]);
    if (how !== "an announcement") {
      const recorded = raw().prepare("SELECT depth, cause, id FROM row_changes WHERE row_id = ? ORDER BY id").all(row) as Record<string, number>[];
      expect(recorded.map(({ depth }) => depth)).toEqual([0, 1, 2, 3, 4, 5]);
      expect(recorded.slice(1).map(({ cause }) => cause)).toEqual(recorded.slice(0, -1).map(({ id }) => id));
    }
    // A person's next change is one of a person.
    depths.length = 0;
    await edit(row, { [status]: "open" });
    expect(depths).toEqual([0]);
  });

  it("a handler doesn't run with the token of the request that caused the event", async () => {
    const scopes: unknown[] = [];
    handler("looks", { rows: () => () => ({ decision: !!currentTokenScope() }), deliver: ({ decision }) => void scopes.push([decision, currentTokenScope()]) });
    const { token } = ok(await boris.post("/api/tokens", { name: "Script", workspaceIds: [space], readOnly: false, expiresInDays: null }));
    const anon = new Client(app);
    ok(await anon.post(url("/rows"), { title: "A", values: {} }, { authorization: `Bearer ${token}` }));
    // Not idle(), which would look for it from here: it is the request that wakes the worker.
    for (let i = 0; i < 200 && !scopes.length; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(scopes).toEqual([[true, undefined]]);
  });
});

describe("a person is told what they may know when it is delivered", () => {
  let alice: Client;
  let aliceId: string;
  const told: (PersonalEvent | null)[] = [];
  beforeEach(async () => {
    told.length = 0;
    alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "password-alice" });
    aliceId = await alice.id();
  });
  const tells = () =>
    handler("tells", {
      rows: () => () => ({ decision: aliceId, snapshot: [status, title] }),
      deliver: ({ forPerson, decision }) => void told.push(forPerson(decision)),
    });
  const share = (page: string, role = "viewer") => boris.put(`/api/pages/${page}/shares`, { userId: aliceId, role }).then((res) => ok(res));
  /** Changes the row, then does something else before the worker comes to it. */
  const changeThen = async (row: string, then: () => unknown) => {
    write(row, { [status]: "closed" });
    then();
    await idle();
    return told.at(-1);
  };

  it("nothing about a row they can't read, also if they could when it changed", async () => {
    const row = await add("A", { [status]: "open" });
    tells();
    expect(await changeThen(row, () => undefined)).toBeNull();
    write(row, { [status]: "open" });
    await idle();
    await share(row);
    expect(await changeThen(row, () => undefined)).toMatchObject({
      userId: aliceId,
      pageId: row,
      role: "viewer",
      snapshot: { [status]: "closed", [title]: "A" },
    });
    write(row, { [status]: "open" });
    await idle();
    expect(await changeThen(row, () => raw().prepare("DELETE FROM page_permissions WHERE user_id = ?").run(aliceId))).toBeNull();
    write(row, { [status]: "open" });
    await idle();
    await share(row);
    expect(await changeThen(row, () => raw().prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(aliceId))).toBeNull();
  });

  it("nothing about a row in the trash, except that it went there", async () => {
    const row = await add("A", { [status]: "open" });
    await share(row);
    tells();
    const trash = () => raw().prepare("UPDATE pages SET deleted_at = 1 WHERE id = ?").run(row);
    expect(await changeThen(row, trash)).toBeNull();
    raw().prepare("UPDATE pages SET deleted_at = NULL WHERE id = ?").run(row);
    recordChanges(app.db, newOperation("web", borisId), trash);
    await idle();
    expect(told.at(-1)).toMatchObject({ kind: "row.trashed", cells: null });
  });

  it("no hidden rows in relations, and nothing if that was all", async () => {
    const other = (await database("Other")).id;
    const link = (await column("Link", "relation", { databaseId: other })).id;
    const [hidden, seen, row] = [await add("Hidden", {}, other), await add("Seen", {}, other), await add("A")];
    await share(row);
    await share(seen);
    handler("tells", { rows: () => () => ({ decision: null, snapshot: [link] }), deliver: ({ forPerson }) => void told.push(forPerson(aliceId)) });
    write(row, { [link]: [hidden, seen] });
    await idle();
    expect(told[0]).toMatchObject({ cells: { [link]: [[], [seen], { column: "Link" }] }, snapshot: { [link]: [seen] } });
    write(row, { [link]: [seen] });
    await idle();
    expect(told[1]).toBeNull();
    expect(JSON.stringify(told)).not.toContain(hidden);
  });

  it("nothing from before the item came to a project of theirs, nor where it came from", async () => {
    usePartialDatabases();
    const projects = (await database("Projects")).id;
    const link = (await column("Project", "relation", { databaseId: projects })).id;
    ok(await boris.put(url(`/properties/${link}/meaning`), { single: true }));
    const [secret, shared] = [await add("Secret", {}, projects), await add("Shared", {}, projects)];
    app.db.transaction((tx) => setAccessColumn(tx, borisId, items, link));
    const row = await add("A", { [link]: [secret], [status]: "open" });
    await share(shared);
    tells();
    // Changed while it was in the secret project, and delivered when it is in theirs.
    await new Promise((resolve) => setTimeout(resolve, 5));
    write(row, { [status]: "closed" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    write(row, { [link]: [shared] });
    await idle();
    expect(told).toHaveLength(2);
    expect(told[0]).toBeNull();
    expect(told[1]).toMatchObject({ cells: { [link]: [[], [shared], { column: "Project" }] } });
    expect(JSON.stringify(told)).not.toContain(secret);
  });

  it("of something else only where and by whom: its content is read with their own rights", async () => {
    const page = await boris.createPage(space, "Plain");
    handler("others", { others: () => () => ({ decision: null }), deliver: ({ forPerson }) => void told.push(forPerson(aliceId)) });
    const say = () => announceEvent(app.db, { kind: "comment.created", pageId: page, actorId: borisId, content: { text: "secret" } });
    say();
    await idle();
    await share(page);
    say();
    await idle();
    expect(told).toEqual([null, expect.objectContaining({ kind: "comment.created", pageId: page, actorId: borisId, cells: null })]);
    expect(JSON.stringify(told)).not.toContain("secret");
  });
});

describe("the whole event", () => {
  /**
   * Whoever reads it goes around the rights of a person. Each file here needs a reason why nobody is shown it: a handler that
   * tells people something takes `forPerson`.
   */
  const MAY_READ_IT: Record<string, string> = {
    "event-delivery.ts": "gives it",
  };

  it("is read by nobody who isn't in the list", () => {
    const src = path.join(import.meta.dirname, "../src");
    const files = fs.readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file));
    const readers = files.filter((file) => /\bunfiltered\b/.test(fs.readFileSync(path.join(src, file), "utf8")));
    expect(readers.map((file) => file.replaceAll(path.sep, "/")).sort()).toEqual(Object.keys(MAY_READ_IT).sort());
  });
});

describe("after a backup is restored", () => {
  it("what waits to go outside is given up and listed, what happens inside goes on", async () => {
    await app.close();
    const server = onFile();
    app = await server.start();
    boris = await setupAdmin(app);
    borisId = await boris.id();
    space = await boris.personalWorkspace();
    items = (await database("Items")).id;
    const hang = { deliver: () => new Promise<void>(() => undefined) };
    handler("mail", { ...hang, reach: "outside" });
    handler("notes", hang);
    await add("A");
    const copy = path.join(path.dirname(server.file), "restored.db");
    raw().exec(`VACUUM INTO '${copy}'`);
    vi.spyOn(app.eventDelivery, "stop").mockResolvedValue(undefined);
    // An ordinary start is no restore.
    await app.close();
    app = await server.start();
    expect(lines().map(({ state }) => state)).toEqual(["waiting", "waiting"]);
    await app.close();

    const db = openDb(copy);
    prepareBackupDatabase(db.$client);
    db.$client.close();
    app = await server.start(copy);
    boris = new Client(app);
    ok(await boris.post("/api/auth/login", { email: "boris@example.com", password: "motdepasse-admin" }));
    const [mail, notes] = [handler("mail", { reach: "outside" }), handler("notes")];
    later();
    await idle();
    expect([mail.length, notes.length]).toEqual([0, 1]);
    const [given] = ok(await boris.get("/api/admin/event-deliveries")).deliveries;
    expect(given).toMatchObject({ handler: "The mail", error: "restored" });
    // An administrator who knows better.
    ok(await boris.post(`/api/admin/event-deliveries/${given.id}/retry`));
    await idle();
    expect(mail).toHaveLength(1);
    expect(giveUpOutsideDeliveries(raw())).toBe(0);
  });
});

describe("cleaning up", () => {
  it("done after 14 days, given up after 90, waiting never while there is a handler", async () => {
    vi.spyOn(app.log, "warn").mockImplementation(() => undefined);
    handler("a");
    handler("b", {
      deliver: () => {
        throw new Error("no");
      },
    });
    await add("A");
    await idle();
    const now = Date.now();
    const clean = (days: number) => cleanEvents(app.db, app.eventDelivery.handlers, now + days * DAY + 1000);
    expect([await clean(13), await clean(15)]).toEqual([0, 1]);
    // The event stays as long as anybody waits for it.
    expect([count("events"), count("event_deliveries")]).toEqual([1, 1]);
    expect([await clean(400), count("events")]).toEqual([0, 1]);
    raw().prepare("UPDATE event_deliveries SET state = 'given_up', finished_at = ?").run(now);
    expect([await clean(89), count("events"), await clean(91), count("events")]).toEqual([0, 1, 1, 0]);
  });

  it("lines of a handler that is gone are given up after a day", async () => {
    handler("a");
    await add("A");
    await idle();
    raw().exec("UPDATE event_deliveries SET handler = 'gone', state = 'waiting', finished_at = NULL");
    await cleanEvents(app.db, app.eventDelivery.handlers);
    expect(lines()[0]).toMatchObject({ state: "waiting" });
    await cleanEvents(app.db, app.eventDelivery.handlers, Date.now() + 2 * DAY);
    expect(lines()[0]).toMatchObject({ state: "given_up", error: "no_handler" });
    expect(ok(await boris.get("/api/admin/event-deliveries")).deliveries).toMatchObject([{ handler: "gone" }]);
  });
});
