import { afterEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { mobileDatabaseFrameKey, type MobileDatabaseFrame } from "../../src/reuse/database";
import { purgeReplicaDerivedData } from "../../src/storage";
import { replaceCatalog } from "../../src/sync/catalog";
import { testIdentity } from "../storage/storage.corpus";
import { nodeSql } from "../storage/node-driver";
import { amount, at, clock, dataset, device, fakeProjection, follow, generation, price, property, row, selection, session, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function open(...args: Parameters<typeof device>) {
  const replica = await device(...args);
  cleanups.push(replica.close);
  return replica;
}

it("pages windows, updates only affected rows and keeps stable ordering on ties", async () => {
  const frames = dataset(520, 40);
  const server = fakeProjection(frames);
  const { model } = await open(server.transport);
  expect(await follow(model)).toBe("current");
  const view = model.openView(selection);
  expect((await view.read(0, 2))?.rows.map(({ row }) => row.id)).toEqual(["row-519", "row-518"]);
  expect(view.lastWork).toEqual({ evaluatedRows: 520, filterRows: 520, windowRows: 2 });
  const events: unknown[] = [];
  view.subscribe((change) => events.push(change));
  await model.setCells(selection, "row-0", { amount: 900 });
  const edited = await view.read(0, 1);
  expect(edited?.rows[0]?.row).toMatchObject({ id: "row-0", values: { amount: 900, total: { kind: "number", value: 1804 } } });
  expect(view.lastWork).toEqual({ evaluatedRows: 1, filterRows: 1, windowRows: 1 });
  expect(events).toContainEqual({ rows: ["row-0"], layout: true });
  const changed = frames
    .filter((frame) => frame.type === "row")
    .slice(1, 101)
    .map((frame) => ({
      ...frame,
      row: { ...frame.row, values: { ...frame.row.values, amount: 800 } },
    }));
  server.nextFrames(changed);
  await model.refresh(selection);
  expect((await view.read(0, 3))?.rows.map(({ row }) => row.id)).toEqual(["row-0", "row-1", "row-2"]);
  expect(view.lastWork).toEqual({ evaluatedRows: 100, filterRows: 100, windowRows: 3 });
  expect((await view.read(519, 5))?.rows).toHaveLength(1);
  expect(view.lastWork.evaluatedRows).toBe(0);
  await expect(view.read(0, 251)).rejects.toThrow("window");
  view.close();
});

it("uses the last server value and disables ordering for an opaque sort", async () => {
  const frame = row("r", null, { amount: 3 }, { plugin: { value: { kind: "number", value: 73 }, partial: "plugin-function" } });
  const frames: MobileDatabaseFrame[] = [
    { type: "schema", databaseId: "source", role: "full", properties: [amount, property("plugin", "formula", "Plugin", { expression: "privateFunction()" })] },
    { type: "view", view: { id: "plugin", name: "Plugins", type: "table", config: { sorts: [{ propertyId: "plugin", direction: "desc" }] }, position: 0 } },
    frame,
  ];
  const server = fakeProjection(frames);
  const { model } = await open(server.transport);
  await follow(model);
  const view = model.openView(selection);
  expect((await view.read())?.info).toMatchObject({ ordering: "disabled", partial: true, canReorder: false });
  await model.setCells(selection, "r", { amount: 4 });
  expect((await view.read())?.rows[0]).toMatchObject({
    row: { values: { plugin: { kind: "number", value: 73 }, amount: 4 } },
    marks: { plugin: { source: "server", partial: "plugin-function", stale: true } },
  });
});

it("recomputes the related rows affected by a local edit across followed databases", async () => {
  const server = fakeProjection(dataset(4, 5));
  server.snapshot("target", [{ type: "schema", databaseId: "target", properties: [price], role: "full" }, row("target-a", null, { price: 4 })]);
  const { model } = await open(server.transport);
  await follow(model);
  await follow(model, target);
  const view = model.openView(selection);
  expect((await view.read(0, 1))?.rows[0]?.row.values.rollup).toEqual({ kind: "number", value: 4 });
  await model.setCells(target, "target-a", { price: 12 });
  expect((await view.read(0, 1))?.rows[0]?.row.values.rollup).toEqual({ kind: "number", value: 12 });
  expect(view.lastWork.evaluatedRows).toBe(4);
});

it("tells of changed items of one database, once the server has them, and not of their titles and texts", async () => {
  const frames = dataset(2, 5);
  const server = fakeProjection(frames);
  const { model } = await open(server.transport);
  await follow(model);
  const [own, other] = [vi.fn(), vi.fn()];
  const stops = [model.subscribeItems(selection.databaseId, own), model.subscribeItems("another", other)];
  await model.setCells(selection, "row-0", { amount: 900 });
  expect(own).not.toHaveBeenCalled();
  const changed = frames.find((frame) => frame.type === "row")!;
  server.nextFrames([{ ...changed, row: { ...changed.row, values: { ...changed.row.values, amount: 900 } } }]);
  expect(await model.refresh(selection)).toBe("current");
  expect(own).toHaveBeenCalledTimes(1);
  // Somebody types in the title or the text of an item: with each save, the server sends its row again.
  const value = { ...changed.row, values: { ...changed.row.values, amount: 900 } };
  for (const typed of [{ title: "Typed" }, { title: "Typed", updatedAt: "2026-04-01T00:00:00.000Z" }]) {
    server.nextFrames([{ ...changed, row: { ...value, ...typed } }]);
    expect(await model.refresh(selection)).toBe("current");
  }
  expect(own).toHaveBeenCalledTimes(1);
  // Another category for an option counts, and so does an item that goes.
  server.nextFrames([{ ...frames.find((frame) => frame.type === "schema")!, role: "editor" }]);
  expect(await model.refresh(selection)).toBe("current");
  expect(own).toHaveBeenCalledTimes(2);
  server.next([{ op: "remove", key: mobileDatabaseFrameKey(frames.findLast((frame) => frame.type === "row")!) }]);
  expect(await model.refresh(selection)).toBe("current");
  expect(own).toHaveBeenCalledTimes(3);
  expect(other).not.toHaveBeenCalled();
  for (const stop of stops) stop();
});

it("notifies source rows when their related row changes in a delta", async () => {
  const frames = dataset(1, 5);
  const related = frames.find((frame) => frame.type === "relatedRow")!;
  const server = fakeProjection(frames);
  const { model } = await open(server.transport);
  await follow(model);
  const view = model.openView(selection);
  try {
    expect((await view.read())?.related["target-a"]?.title).toBe("Target A");
    const events: unknown[] = [];
    view.subscribe((change) => events.push(change));
    server.nextFrames([{ ...related, label: { ...related.label, title: "Renamed target" } }]);
    expect(await model.refresh(selection)).toBe("current");
    expect(events).toContainEqual({ rows: ["row-0"], layout: true });
    expect((await view.read())?.related["target-a"]?.title).toBe("Renamed target");
  } finally {
    view.close();
  }
});

it("invalidates clock-dependent rows and relative-date filters at Amsterdam midnight", async () => {
  const frames: MobileDatabaseFrame[] = [
    { type: "schema", databaseId: "source", properties: [clock, property("date", "date")], role: "full" },
    {
      type: "view",
      view: { id: "date", type: "table", name: "Today", position: 0, config: { filters: [{ propertyId: "date", operator: "is", value: "today" }] } },
    },
    row("before", null, { date: { start: "2026-03-28" } }, { day: { value: null, clock: true } }),
    row("after", "before", { date: { start: "2026-03-29" } }, { day: { value: null, clock: true } }),
  ];
  const server = fakeProjection(frames);
  const { model } = await open(server.transport);
  await follow(model);
  const view = model.openView(selection);
  expect((await view.read())?.rows[0]?.row.id).toBe("before");
  model.setClock(at + 60 * 60 * 1000);
  expect((await view.read())?.rows[0]?.row).toMatchObject({
    id: "after",
    values: { day: { kind: "date", value: "2026-03-29" } },
  });
});

it("discards interrupted pages, rejects older deltas and restarts a stale cursor with queued edits", async () => {
  const frames = dataset(8, 5);
  const server = fakeProjection(frames, 2);
  const { model, replica } = await open(server.transport);
  await model.follow(selection);
  server.fault((mode, offset) => {
    if (offset > 0) throw new ConnectionError("offline");
  });
  await expect(model.refresh(selection)).rejects.toMatchObject({ code: "offline" });
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
  server.fault();
  await model.refresh(selection);
  const view = model.openView(selection);
  const r = frames.filter((frame) => frame.type === "row")[0]!;
  await model.setCells(selection, r.row.id, { amount: 98 });
  server.nextFrames([r], 0);
  expect(await model.refresh(selection)).toBe("superseded");
  expect((await view.read())?.rows[0]?.row.values.amount).toBe(98);
  server.fault((mode) => {
    if (mode === "changes") throw new ConnectionError("api_error", { status: 409, serverCode: "database_projection_reset", reason: "projection_unavailable" });
  });
  server.nextFrames([], 2);
  expect(await model.refresh(selection)).toBe("current");
  expect((await view.read())?.rows[0]?.row.values.amount).toBe(98);
  await model.unfollow(selection);
  expect(await view.read()).toBeUndefined();
  expect(await replica.read("SELECT state FROM sync_outbox")).toEqual([{ state: "queued" }]);
});

it("rolls back frame writes and their cursor together when any snapshot or delta write fails", async () => {
  const frames = dataset(3, 5);
  const server = fakeProjection(frames);
  let fail = 0;
  let step = 0;
  const driver: typeof nodeSql = {
    ...nodeSql,
    async open(directory) {
      const db = await nodeSql.open(directory);
      return {
        ...db,
        async run(sql, args) {
          if (fail && /^(INSERT INTO database_frames|DELETE FROM database_frames|UPDATE database_selections SET session)/.test(sql) && ++step === fail) {
            throw new Error("Interrupted projection write");
          }
          return db.run(sql, args);
        },
      };
    },
  };
  const { model, replica } = await open(server.transport, driver);
  const first = () => replica.read("SELECT state, position FROM database_selections");
  await model.follow(selection);
  for (const fault of [1, 2]) {
    step = 0;
    fail = fault;
    await expect(model.refresh(selection)).rejects.toThrow("Interrupted projection write");
    expect(await first()).toEqual([{ state: null, position: null }]);
    expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
  }
  fail = 0;
  await model.refresh(selection);
  const before = await first();
  const data = await replica.read("SELECT key, body FROM database_frames ORDER BY key");
  const firstRow = frames.find((entry) => entry.type === "row")!;
  server.nextFrames([{ ...firstRow, row: { ...firstRow.row, values: { amount: 30 } } }]);
  for (const fault of [1, 2]) {
    step = 0;
    fail = fault;
    await expect(model.refresh(selection)).rejects.toThrow("Interrupted projection write");
    expect(await first()).toEqual(before);
    expect(await replica.read("SELECT key, body FROM database_frames ORDER BY key")).toEqual(data);
  }
  fail = 0;
  expect(await model.refresh(selection)).toBe("current");
  expect(await first()).not.toEqual(before);
});

it("scrubs revoked rows and relation labels and fences generation and account changes", async () => {
  const frames = dataset(2, 5);
  const server = fakeProjection(frames);
  const { model, replica, manager } = await open(server.transport);
  await follow(model);
  const view = model.openView(selection);
  expect((await view.read())?.related["target-a"]?.title).toBe("Target A");
  const sourceRows = frames.filter((f) => f.type === "row");
  server.next([
    { op: "remove", key: mobileDatabaseFrameKey(sourceRows[0]!) },
    { op: "remove", key: JSON.stringify(["relatedRow", "target", "target-a"]) },
    {
      op: "upsert",
      key: mobileDatabaseFrameKey(sourceRows[1]!),
      frame: { ...sourceRows[1]!, after: null, row: { ...sourceRows[1]!.row, values: { amount: 2, relation: [] } }, computed: {} },
    },
  ]);
  await model.refresh(selection);
  const next = await view.read();
  expect(next?.rows.map(({ row }) => row.id)).toEqual(["row-1"]);
  expect(next?.related).toEqual({});
  expect(await replica.read("SELECT subject FROM database_frames WHERE subject IN ('row-0', 'target-a')")).toEqual([]);
  const other = await manager.open({ ...testIdentity, accountId: "another" });
  expect(await other.read("SELECT key FROM database_selections")).toEqual([]);
  await other.close();
  const newGeneration = "b".repeat(32);
  await replaceCatalog(
    replica,
    session,
    { incarnation: newGeneration, seq: "0", proof: "0".repeat(43), frameCount: 1 },
    [{ type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }],
    at,
  );
  expect(await view.read()).toBeUndefined();
  server.generation(newGeneration);
  server.nextFrames([], 3);
  await model.refresh(selection);
  expect((await view.read())?.rows).toHaveLength(2);
  await replica.write(purgeReplicaDerivedData);
  expect(await view.read()).toBeUndefined();
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
  expect(generation).not.toBe(newGeneration);
});

it("sorts, groups and summarizes fixed-seed offline edits like the browser view pipeline", async () => {
  const size = 17;
  const frames = dataset(size, 5, true);
  const option = (id: string, name: string) => ({ id, name, color: "gray" as const });
  const status = property("status", "select", "Status", { options: [option("a", "Ready"), option("b", "Later")] });
  const empty = property("empty", "formula", "Empty", { expression: "null" });
  const cycleA = property("cycle-a", "formula", "Cycle A", { expression: 'prop("Cycle B")' });
  const cycleB = property("cycle-b", "formula", "Cycle B", { expression: 'prop("Cycle A")' });
  for (const frame of frames) {
    if (frame.type === "schema") frame.properties.push(status, empty, cycleA, cycleB);
    if (frame.type === "view") frame.view.config.groupBy = "status";
    if (frame.type === "row") frame.row.values.status = frame.row.id.endsWith("0") ? null : "a";
  }
  const server = fakeProjection(frames);
  const { model } = await open(server.transport);
  await follow(model);
  const view = model.openView(selection);
  const actual = frames.filter((frame) => frame.type === "row").map(({ row }) => structuredClone(row));
  const { applyView, groupRows, computeCalc, formulaCalcInput, evaluateDatabaseRows, mobileDatabaseInputs } = await import("../../src/reuse/database");
  const schema = frames.find((entry) => entry.type === "schema")!;
  const config = frames.find((entry) => entry.type === "view")!.view.config;
  let seed = 233;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let turn = 0; turn < 32; turn++) {
    const changed = actual[random() % size]!;
    const edits = { amount: turn % 7 === 0 ? null : random() % 120, status: ([null, "a", "b"] as const)[random() % 3]! };
    Object.assign(changed.values, edits);
    await model.setCells(selection, changed.id, edits);
    const comparison = evaluateDatabaseRows({
      databaseId: "source",
      ...mobileDatabaseInputs(frames),
      rows: actual,
      properties: schema.properties,
      locale: "en",
      timeZone: "Europe/Amsterdam",
      now: () => at,
      functions: () => undefined,
    });
    const ctx = {
      rows: actual.map((row) => ({ ...row, values: { ...row.values, ...comparison.rows.get(row.id)?.values } })),
      related: { "target-a": { title: "Target A", icon: null, databaseId: "target" } },
      people: {},
      rollupTargets: comparison.rollupTargets,
      properties: schema.properties,
    };
    const filtered = applyView(ctx, config, new Date(at));
    const groups = groupRows(status, filtered, ctx).filter((g) => g.rows.length);
    const result = await view.read();
    expect(result?.rows.map(({ row }) => [row.id, row.values])).toEqual(filtered.map((row) => [row.id, row.values]));
    expect(result?.info.groups).toEqual(groups.map((g) => ({ key: g.key, count: g.rows.length, label: g.label })));
    const args = formulaCalcInput(filtered.map((row) => row.values.total ?? null));
    expect(result?.info.summaries.total?.value).toEqual(computeCalc("sum", args.values, args.type));
    for (const group of groups) expect((await view.read(0, 100, group.key))?.rows.map(({ row }) => row.id)).toEqual(group.rows.map(({ id }) => id));
  }
});

it("includes matching sub-items under their filtered parent and reflects local twin changes", async () => {
  const parent = property("parent", "relation", "Parent", { databaseId: "source", twinPropertyId: "children", role: "parent" });
  const children = property("children", "relation", "Children", { databaseId: "source", twinPropertyId: "parent", role: "children" });
  const fake = fakeProjection([
    { type: "schema", databaseId: "source", role: "full", properties: [amount, parent, children] },
    { type: "view", view: { id: "tree", type: "table", name: "Tree", position: 0, config: { filters: [{ propertyId: "amount", operator: "gt", value: 1 }] } } },
    row("root", null, { amount: 0, children: [] }),
    row("leaf", "root", { amount: 2, parent: [] }),
  ]);
  const { model } = await open(fake.transport);
  await follow(model);
  const view = model.openView(selection);
  expect((await view.read())?.rows.map(({ row }) => row.id)).toEqual(["leaf"]);
  await model.setCells(selection, "leaf", { parent: ["root"] });
  expect((await view.read())?.rows).toMatchObject([
    { row: { id: "root", values: { children: ["leaf"] } }, childCount: 1, context: true, depth: 0 },
    { row: { id: "leaf", values: { parent: ["root"] } }, childCount: 0, context: false, depth: 1 },
  ]);
  await model.setCells(selection, "leaf", { parent: null });
  expect((await view.read())?.rows.map(({ row }) => row.id)).toEqual(["leaf"]);
});

it("purges every followed selection on a grant reset even when the fresh request fails", async () => {
  const fake = fakeProjection(dataset(2, 5));
  const independent = { databaseId: "independent" };
  fake.snapshot(independent.databaseId, [{ type: "schema", ...independent, properties: [price], role: "full" }, row("independent-row", null, { price: 4 })]);
  const { model, replica } = await open(fake.transport);
  await follow(model);
  await follow(model, independent);
  const view = model.openView(selection);
  const other = model.openView(independent);
  expect((await view.read())?.related["target-a"]?.title).toBe("Target A");
  expect(await other.readRow("independent-row")).toBeDefined();
  await model.setCells(selection, "row-0", { amount: 99 });
  fake.fault((mode) => {
    if (mode === "changes") throw new ConnectionError("api_error", { status: 409, serverCode: "database_projection_reset", reason: "grants_changed" });
    throw new ConnectionError("offline");
  });
  await expect(model.refresh(selection)).rejects.toMatchObject({ code: "offline" });
  expect(await view.read()).toBeUndefined();
  expect(await other.read()).toBeUndefined();
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
  expect(await replica.read("SELECT state, base_values FROM sync_outbox")).toEqual([{ state: "queued", base_values: '{"p:amount":1}' }]);
  view.close();
  other.close();
});

it("fences an in-flight batch against dropping and refollowing the same selector", async () => {
  const fake = fakeProjection(dataset(2, 5));
  const { model, replica } = await open(fake.transport);
  let requestStarted!: () => void;
  let resumeRequest!: () => void;
  const started = new Promise<void>((resolve) => {
    requestStarted = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    resumeRequest = resolve;
  });
  fake.fault(async () => {
    requestStarted();
    await blocked;
  });
  await model.follow(selection);
  const older = model.refresh(selection);
  await started;
  await model.unfollow(selection);
  await model.follow(selection);
  resumeRequest();
  expect(await older).toBe("superseded");
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
  fake.fault();
  expect(await model.refresh(selection)).toBe("current");
});

it("does not consume or undo edits committed while a delta request is in flight", async () => {
  const frames = dataset(3, 5);
  const fake = fakeProjection(frames);
  const { model } = await open(fake.transport);
  await follow(model);
  const view = model.openView(selection);
  await view.read();
  let started!: () => void;
  let resume!: () => void;
  const request = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    resume = resolve;
  });
  fake.fault(async () => {
    started();
    await wait;
  });
  const update = frames.find((entry) => entry.type === "row" && entry.row.id === "row-0");
  if (update?.type !== "row") throw new Error("Missing row");
  fake.nextFrames([{ ...update, row: { ...update.row, values: { ...update.row.values, amount: 18 } } }]);
  const refreshing = model.refresh(selection);
  await request;
  await model.setCells(selection, "row-0", { amount: 24 });
  resume();
  expect(await refreshing).toBe("current");
  const visible = await view.read(0, 1);
  expect(visible?.rows[0]?.row).toMatchObject({ id: "row-0", values: { amount: 24 } });
});

it("replaces a broken predecessor chain without publishing the invalid delta", async () => {
  const frames = dataset(3, 5);
  const fake = fakeProjection(frames);
  const { model, replica } = await open(fake.transport);
  await follow(model);
  const first = frames.find((entry) => entry.type === "row");
  if (first?.type !== "row") throw new Error("Missing row");
  fake.nextFrames([{ ...first, after: "missing" }]);
  expect(await model.refresh(selection)).toBe("current");
  expect(await replica.read("SELECT predecessor FROM database_frames WHERE subject = 'row-0'")).toEqual([{ predecessor: null }]);
  const view = model.openView(selection);
  expect((await view.read())?.rows).toHaveLength(3);
  view.close();
});

it("hides a denied database and prunes the bounded selection registry on unfollow", async () => {
  const fake = fakeProjection(dataset(2, 5));
  const { model, replica } = await open(fake.transport);
  await follow(model);
  const view = model.openView(selection);
  expect((await view.read())?.rows).toHaveLength(2);
  fake.fault(() => {
    throw new ConnectionError("api_error", { status: 404 });
  });
  expect(await model.refresh(selection)).toBe("unavailable");
  expect(await view.read()).toBeUndefined();
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
  const other = Array.from({ length: 15 }, (_, i) => ({ databaseId: "database-" + i }));
  for (const selection of other) await model.follow(selection);
  await expect(model.follow({ databaseId: "one-too-many" })).rejects.toThrow("Too many databases");
  await model.unfollow(other[0]!);
  await expect(model.follow({ databaseId: "one-too-many" })).resolves.toBeUndefined();
  view.close();
});

it.each(["asc", "desc"] as const)("puts a new row without a number behind the others of a view sorted by it, which stays sorted and filtered (%s)", async (direction) => {
  const uid = property("uid", "unique_id", "Number");
  const done = property("done", "checkbox", "Done");
  const config = { sorts: [{ propertyId: uid.id, direction }], filters: [{ propertyId: done.id, operator: "unchecked" as const }] };
  const rows = [row("two", null, { uid: 2 }), row("hidden", "two", { uid: 4, done: true }), row("three", "hidden", { uid: 3 }), row("one", "three", { uid: 1 })];
  const schema = { type: "schema" as const, databaseId: "source", role: "full" as const, properties: [uid, done] };
  const shown = { type: "view" as const, view: { id: "number", type: "table" as const, name: "Number", position: 0, config } };
  const fake = fakeProjection([schema, shown, ...rows]);
  const { model } = await open(fake.transport);
  await follow(model);
  const view = model.openView(selection);
  const order = async () => (await view.read(0, 10))!.rows.map(({ row }) => row.id);
  const sorted = direction === "asc" ? ["one", "two", "three"] : ["three", "two", "one"];
  expect(await order()).toEqual(sorted);
  const id = "32fbbdab-46d3-4fdb-b234-d077de446732";
  await model.createRow(selection, { id, title: "Pending", after: null });
  expect(await order()).toEqual([...sorted, id]);
  const result = await view.read(0, 10);
  expect(result?.info.ordering).toBe("local");
  expect(result?.rows.at(-1)).toMatchObject({
    row: { id, values: { uid: null } },
    marks: { uid: { source: "missing", partial: "unavailable", stale: true } },
  });
  view.close();
});

it("keeps the keys of rows in its copy, and filters by them", async () => {
  const uid = property("uid", "unique_id", "Number", { numberBy: { relationPropertyId: "project", keyPropertyId: "short" } });
  const keyed = (id: string, after: string | null, key: string) => {
    const frame = row(id, after, { uid: 3 });
    return { ...frame, row: { ...frame.row, keys: { uid: key } } };
  };
  const fake = fakeProjection([
    { type: "schema", databaseId: "source", role: "full", properties: [uid] },
    {
      type: "view",
      view: { id: "number", type: "table", name: "Number", position: 0, config: { filters: [{ propertyId: uid.id, operator: "is", value: "WEB-3" }] } },
    },
    keyed("web", null, "WEB-3"),
    keyed("app", "web", "APP-3"),
  ]);
  const { model } = await open(fake.transport);
  await follow(model);
  const view = model.openView(selection);
  const shown = (await view.read(0, 5))!.rows;
  expect(shown.map(({ row }) => [row.id, row.keys])).toEqual([["web", { uid: "WEB-3" }]]);
  view.close();
});

it("reports the row position, reads a filtered row directly and exposes both evaluation clocks", async () => {
  const fake = fakeProjection(dataset(3, 5));
  const { model } = await open(fake.transport);
  await follow(model);
  const view = model.openView(selection);
  expect(await view.indexOf("row-0")).toBe(2);
  expect(await view.indexOf("missing")).toBe(-1);
  await model.setCells(selection, "row-0", { amount: 0 });
  expect(await view.indexOf("row-0")).toBe(-1);
  expect((await view.readRow("row-0"))?.row.values.amount).toBe(0);
  expect(await view.readRow("missing")).toBeUndefined();
  model.setClock(at + 20_000);
  expect((await view.read(0, 0))?.info).toMatchObject({ evaluatedAt: at + 20_000, serverEvaluatedAt: at });
  view.close();
});

it("limits outbox notifications to the relevant view and reports whether an edit can affect its layout", async () => {
  const fake = fakeProjection(dataset(3, 6));
  fake.snapshot("target", [{ type: "schema", databaseId: "target", properties: [price], role: "full" }, row("unrelated", null, { price: 4 })]);
  const { model } = await open(fake.transport);
  await follow(model);
  await follow(model, target);
  const source = model.openView(selection);
  const other = model.openView(target);
  await source.read();
  await other.read();
  const events: unknown[] = [];
  const unrelated: unknown[] = [];
  source.subscribe((event) => events.push(event));
  other.subscribe((event) => unrelated.push(event));
  await model.setCells(selection, "row-0", { p0: 42 });
  expect(events).toEqual([{ rows: ["row-0"], layout: false }]);
  await model.setCells(selection, "row-0", { amount: 42 });
  expect(events.at(-1)).toEqual({ rows: ["row-0"], layout: true });
  expect(unrelated).toEqual([]);
  await model.setCells(target, "unrelated", { price: 42 });
  expect(events).toHaveLength(2);
  expect(unrelated).toEqual([{ rows: ["unrelated"], layout: false }]);
  source.close();
  other.close();
});

it("cancels a staged pull and admits a new fetch without publishing the cancelled pages", async () => {
  const fake = fakeProjection(dataset(3, 5), 3);
  let requestsAfterCancel = 0;
  const { model, replica } = await open({
    ...fake.transport,
    async page(...input) {
      if (input[4]?.aborted) requestsAfterCancel++;
      return fake.transport.page(...input);
    },
  });
  await model.follow(selection);
  let onRequest!: () => void;
  let unblock!: () => void;
  const started = new Promise<void>((done) => {
    onRequest = done;
  });
  const blocked = new Promise<void>((done) => {
    unblock = done;
  });
  fake.fault(async (_mode, offset) => {
    if (offset > 0) {
      onRequest();
      await blocked;
    }
  });
  const first = model.refresh(selection);
  await started;
  model.cancelRefresh(selection);
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
  fake.fault();
  expect(await model.refresh(selection)).toBe("current");
  unblock();
  expect(await first).toBe("superseded");
  expect(requestsAfterCancel).toBe(0);
});

it.each(["unfollowed", "denied"])("drops applied row receipts when the last selection is %s", async (reason) => {
  const fake = fakeProjection(dataset(3, 5));
  const { model, replica, sync } = await open(fake.transport);
  await follow(model);
  await model.setCells(selection, "row-1", { amount: 50 });
  await replica.write(function* (tx) {
    yield* tx.run(
      { table: "sync_outbox" },
      `UPDATE sync_outbox SET state = 'applied', receipt_visible = 1,
      receipt = json_object('id', id, 'outcome', 'applied', 'target',
         json_object('id', 'row-1', 'fields', json_object('p:amount', json_object('value', 50))))`,
    );
  });
  expect(await sync.readLocalFields("row-1")).toEqual({ "p:amount": 50 });
  if (reason === "unfollowed") {
    await model.unfollow(selection);
  } else {
    fake.fault(() => {
      throw new ConnectionError("api_error", { status: 404 });
    });
    expect(await model.refresh(selection)).toBe("unavailable");
  }
  expect(await sync.readLocalFields("row-1")).toEqual({});
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("reports a layout reload when a delta changes only the evaluation environment or the selection is dropped", async () => {
  const fake = fakeProjection(dataset(2, 5));
  let timeZone = "Europe/Amsterdam";
  const { model } = await open({
    ...fake.transport,
    async page(...input) {
      return { ...(await fake.transport.page(...input)), timeZone };
    },
  });
  await follow(model);
  const handle = model.openView(selection);
  await handle.read();
  const events: unknown[] = [];
  handle.subscribe((event) => events.push(event));
  timeZone = "UTC";
  fake.next([]);
  await model.refresh(selection);
  expect(events).toEqual([{ rows: null, layout: true }]);
  await handle.read();
  await model.unfollow(selection);
  expect(events.at(-1)).toEqual({ rows: null, layout: true, unavailable: true });
  handle.close();
});
