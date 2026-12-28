import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { ConnectionClient } from "../../src/connection/client";
import { cellFormat, formatCell } from "../../src/database/cells/core/value";
import { DatabaseModel, type DatabaseSelection, type DatabaseTransport } from "../../src/database/model";
import { selectionKey, readDatabasePage } from "../../src/database/model/selection";
import { databaseTransport } from "../../src/database/model/wire";
import type { MobileCommandTarget } from "../../src/reuse/contracts";
import { mobileDatabaseFrameKey, type MobileDatabaseFrame, type MobileDatabasePage } from "../../src/reuse/database";
import type { Binding, Replica } from "../../src/storage";
import { purgeDatabasePage } from "../../src/database/model/purge";
import { acknowledge, planBatch, readOutbox } from "../../src/sync/outbox";
import { reconcilePendingEdits } from "../../src/policy/pending";
import { markReset, replaceCatalog } from "../../src/sync/catalog";
import type { PageFrame, SyncTransport } from "../../src/sync/types";
import { amount, at, dataset, device, fakeProjection, follow, generation, property, rollup, row, selection, session, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function open(transport: DatabaseTransport) {
  const d = await device(transport);
  cleanups.push(d.close);
  return d;
}

const run = (d: Replica, table: string, sql: string, args?: readonly Binding[]) =>
  d.write(function* (tx) {
    yield* tx.run({ table }, sql, args);
  });

const recover = (d: Replica) => run(d, "sync_recovery", "INSERT INTO sync_recovery VALUES (1, 'session_expired', 'purge')");
const resetCatalog = (d: Replica) => run(d, "sync_catalog", "UPDATE sync_catalog SET reset = 'access_changed'");
const changeSession = (d: Replica) => run(d, "sync_catalog", "UPDATE sync_catalog SET session = 'other-session'");
const changeGeneration = (d: Replica) =>
  run(d, "sync_catalog", "UPDATE sync_catalog SET watermark = json_set(watermark, '$.incarnation', ?)", ["b".repeat(32)]);

it.each([
  ["recovery lock", recover],
  ["catalog reset", resetCatalog],
  ["catalog session", changeSession],
  ["catalog generation", changeGeneration],
] as const)("fences both projection reads and writes across %s", async (_label, fence) => {
  const { model, replica } = await open(fakeProjection(dataset(2, 5)).transport);
  await follow(model);
  const view = model.openView(selection);
  expect(await view.readRow("row-0")).toBeDefined();
  await fence(replica);
  expect(await view.read()).toBeUndefined();
  await expect(model.setCells(selection, "row-0", { amount: 4 })).rejects.toThrow("unavailable offline");
  view.close();
});

it.each([
  ["recovery during apply", recover],
  ["catalog reset during apply", resetCatalog],
  ["catalog session during apply", changeSession],
  ["catalog generation during apply", changeGeneration],
  ["restored backup during apply", (replica: Replica) => Object.defineProperty(replica, "restoredFromBackup", { configurable: true, value: true })],
] as const)("rejects a snapshot if replica access changes during the request (%s)", async (_label, fence) => {
  const server = fakeProjection(dataset(2, 5));
  const { model, replica } = await open(server.transport);
  await model.follow(selection);
  server.fault(async () => {
    await fence(replica);
  });
  expect(await model.refresh(selection)).toBe("superseded");
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it("prevents following or using a replica awaiting recovery", async () => {
  const { model, replica } = await open(fakeProjection(dataset(2, 5)).transport);
  await recover(replica);
  await expect(model.follow(selection)).rejects.toThrow("Finish account recovery");
});

it.each(["session lookup", "page request"])("removes cached frames on terminal session failure in the %s", async (where) => {
  const fake = fakeProjection(dataset(2, 5));
  let revoked = false;
  const fail = () => {
    if (revoked) throw new ConnectionError("session_revoked");
  };
  const transport: DatabaseTransport = {
    session: async () => {
      if (where === "session lookup") fail();
      return session;
    },
    page: (...args) => {
      if (where === "page request") fail();
      return fake.transport.page(...args);
    },
  };
  const { model, replica } = await open(transport);
  await follow(model);
  revoked = true;
  await expect(model.refresh(selection)).rejects.toMatchObject({ code: "session_revoked" });
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it("clears every old projection if the transport establishes a new session", async () => {
  const fake = fakeProjection(dataset(2, 5));
  let active = session;
  const { model, replica } = await open({ ...fake.transport, session: async () => active });
  await follow(model);
  active = "new-session";
  fake.fault((mode) => {
    expect(mode).toBe("projection");
    throw new ConnectionError("offline");
  });
  await expect(model.refresh(selection)).rejects.toMatchObject({ code: "offline" });
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it.each(["grants_changed", "generation_changed"])("catalog reset %s scrubs physical projection frames", async (reason) => {
  const { model, replica } = await open(fakeProjection(dataset(2, 5)).transport);
  await follow(model);
  await replica.write((tx) => markReset(tx, reason));
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
});

const standard = dataset(2, 5);
const sidebar = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null } as const;
const catalogDatabase: PageFrame = {
  type: "page",
  id: selection.databaseId,
  workspaceId: "workspace",
  parentId: null,
  kind: "database",
  pageType: null,
  title: "Source",
  icon: null,
  role: "full",
  position: 0,
  tree: null,
};

async function applyRowEdit({ model, replica }: Awaited<ReturnType<typeof open>>, rowSelection: DatabaseSelection = selection) {
  const id = await model.setCells(rowSelection, "row-0", { amount: 9 });
  await run(
    replica,
    "sync_outbox",
    `UPDATE sync_outbox SET state = 'applied', receipt_visible = 1,
     receipt = json_object('id', id, 'outcome', 'applied', 'target',
       json_object('id', 'row-0', 'fields', json_object('p:amount', json_object('value', 9))))
     WHERE id = ?`,
    [id],
  );
  return id;
}

it("removes applied row receipts when database grants are revoked", async () => {
  const d = await open(fakeProjection(standard).transport);
  const { model, replica, sync } = d;
  await follow(model);
  const applied = await applyRowEdit(d);
  const queued = await model.setCells(selection, "row-1", { amount: 11 });
  expect(await sync.readLocalFields("row-0")).toEqual({ "p:amount": 9 });
  expect(await replica.read("SELECT id, state FROM sync_outbox ORDER BY sequence")).toEqual([
    { id: applied, state: "applied" },
    { id: queued, state: "queued" },
  ]);
  await replica.write((tx) => markReset(tx, "grants_changed"));
  expect(await replica.read("SELECT id, state FROM sync_outbox")).toEqual([{ id: queued, state: "queued" }]);
});

it("shows a row without the edits locked when its database became read-only, and with them again when it may be edited", async () => {
  const { model, replica, sync } = await open(fakeProjection(standard).transport);
  const publish = (role: "full" | "viewer", seq: string) =>
    replaceCatalog(replica, session, { incarnation: generation, seq, proof: "0".repeat(43), frameCount: 2 }, [{ ...catalogDatabase, role }, { ...sidebar, hidden: [] }], at);
  await publish("full", "1");
  await follow(model);
  await model.setCells(selection, "row-0", { amount: 9 });
  const view = model.openView(selection);
  try {
    const shown = async () => (await view.readRow("row-0"))?.row.values.amount;
    expect(await shown()).toBe(9);
    await publish("viewer", "2");
    expect(await shown()).toBe(1);
    expect((await sync.readNotSent()).length).toBe(0);
    expect(await replica.read("SELECT state FROM sync_outbox")).toEqual([{ state: "queued" }]);
    await publish("full", "3");
    await replica.write((tx) => reconcilePendingEdits(tx, replica, session, true, false, new Map([["row-0", "editor"]])));
    expect(await shown()).toBe(9);
  } finally {
    view.close();
  }
});

it("purges a database projection when its page disappears from the catalog", async () => {
  const { model, replica } = await open(fakeProjection(standard).transport);
  const watermark = { incarnation: generation, seq: "1", proof: "0".repeat(43) };
  await replaceCatalog(replica, session, { ...watermark, frameCount: 2 }, [catalogDatabase, { ...sidebar, hidden: [] }], at);
  await follow(model);
  const view = model.openView(selection);
  try {
    expect(await view.readRow("row-0")).toBeDefined();
    await model.setRowPropertiesView(selection, "row-0", "workspace", "hidden");
    await replaceCatalog(replica, session, { ...watermark, seq: "2", frameCount: 1 }, [{ ...sidebar, hidden: [] }], at);
    expect(await view.readRow("row-0")).toBeUndefined();
    expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
    expect(await replica.read("SELECT * FROM database_row_properties")).toEqual([]);
  } finally {
    view.close();
  }
});
const schema = standard.find((f) => f.type === "schema")!;
const related = standard.find((f) => f.type === "relatedRow")!;
const view = standard.find((f) => f.type === "view")!;
const rowOnly = { ...selection, rowId: "row-0" };
const bounded = row("row-0", null, { amount: 1 });
const malformedFrames = [
  ["schema selector", selection, [{ ...schema, databaseId: "other" }, bounded]],
  ["row outside selector", rowOnly, [schema, row("row-1", null, {})]],
  ["view in a shared row selector", rowOnly, [schema, view, bounded]],
  ["related label database", selection, [schema, { ...related, label: { ...related.label, databaseId: "other" } }, bounded]],
  ["row-only snapshot lacks its row", rowOnly, [schema]],
  ["snapshot lacks its schema", selection, [bounded]],
] as const;

it.each(malformedFrames)("rejects an invalid materialized projection (%s)", async (_label, selector, frames) => {
  const { model, replica } = await open(fakeProjection([...frames]).transport);
  await model.follow(selector as DatabaseSelection);
  await expect(model.refresh(selector as DatabaseSelection)).rejects.toMatchObject({ code: "malformed" });
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
});

const alterPage = [
  ["cursor generation", (page: MobileDatabasePage) => ({ ...page, cursor: { ...page.cursor, generation: "b".repeat(32) } })],
  ["page watermark", (page: MobileDatabasePage, i: number) => (i ? { ...page, watermark: { ...page.watermark, seq: "25" } } : page)],
  ["page environment", (page: MobileDatabasePage, i: number) => (i ? { ...page, evaluatedAt: at + 1 } : page)],
  ["cursor loop", (page: MobileDatabasePage) => ({ ...page, cursor: { ...page.cursor, position: "repeat" } })],
  [
    "duplicate frame",
    (page: MobileDatabasePage, i: number) => (i ? { ...page, changes: [{ op: "upsert" as const, key: "schema", frame: schema }, ...page.changes] } : page),
  ],
  ["remove in snapshot", (page: MobileDatabasePage) => ({ ...page, changes: [...page.changes, { op: "remove" as const, key: page.cursor.position }] })],
  ["frame key mismatch", (page: MobileDatabasePage) => ({ ...page, changes: page.changes.map((change) => ({ ...change, key: "wrong-" + change.key })) })],
] as const;

it.each(alterPage)("rejects incomplete or malformed stream (%s)", async (_label, change) => {
  const server = fakeProjection(standard, 3);
  let page = 0;
  let actualCursor: MobileDatabasePage["cursor"] | undefined;
  const { model, replica } = await open({
    ...server.transport,
    async page(selector, mode, session, _cursor, signal) {
      const current = await server.transport.page(selector, mode, session, actualCursor, signal);
      actualCursor = current.cursor;
      return change(current, page++);
    },
  });
  await model.follow(selection);
  await expect(model.refresh(selection)).rejects.toMatchObject({ code: "malformed" });
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it("rejects a row whose frame is filed under another row's key", async () => {
  const server = fakeProjection([schema, bounded]);
  const { model, replica } = await open({
    ...server.transport,
    async page(...args) {
      const page = await server.transport.page(...args);
      return {
        ...page,
        changes: page.changes.map((change) => (change.key === mobileDatabaseFrameKey(bounded) ? { ...change, key: '["row","row-1"]' } : change)),
      };
    },
  });
  await model.follow(selection);
  await expect(model.refresh(selection)).rejects.toMatchObject({ code: "malformed" });
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it.each([true, false])("rejects pages that disagree on replacement (first page replaces: %s)", async (firstReplaces) => {
  const fake = fakeProjection(standard);
  const { model, replica } = await open({
    ...fake.transport,
    async page(selector, mode, session, cursor, signal) {
      const current = await fake.transport.page(selector, mode, session, cursor, signal);
      if (mode === "projection") return current;
      const replaces = current.more ? firstReplaces : !firstReplaces;
      return replaces ? { ...current, replace: true } : current;
    },
  });
  await follow(model);
  const readState = () => replica.read("SELECT position, state FROM database_selections");
  const baseline = await readState();
  const original = await replica.read("SELECT key, body FROM database_frames ORDER BY key");
  fake.pageLength(3);
  fake.nextFrames([...standard.filter((frame) => frame.type !== "row"), row("row-0", null, { amount: 10 }), row("row-1", "row-0", { amount: 2 })]);
  await expect(model.refresh(selection)).rejects.toMatchObject({ code: "malformed" });
  expect(await readState()).toEqual(baseline);
  expect(await replica.read("SELECT key, body FROM database_frames ORDER BY key")).toEqual(original);
});

it("limits unfinished pagination even when every cursor is new", async () => {
  const fake = fakeProjection([schema]);
  let requests = 0;
  const { model, replica } = await open({
    ...fake.transport,
    async page(...args) {
      const page = await fake.transport.page(...args);
      return { ...page, cursor: { ...page.cursor, position: "page-" + requests }, changes: requests++ ? [] : page.changes, more: true };
    },
  });
  await model.follow(selection);
  await expect(model.refresh(selection)).rejects.toMatchObject({ code: "malformed" });
  expect(requests).toBe(256);
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it("rejects a burst of frames before a transaction when it exceeds the staged byte limit", async () => {
  const long = { type: "person" as const, id: "long", name: "x".repeat(16 * 1024 * 1024) };
  const { model, replica } = await open(fakeProjection([schema, long]).transport);
  await model.follow(selection);
  await expect(model.refresh(selection)).rejects.toThrow("projection exceeds the device limit");
  expect(await replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it.each(["selection", "account"])("rolls back a delta that exceeds the %s storage budget", async (bound) => {
  const fake = fakeProjection(standard);
  const { model, replica } = await open(fake.transport);
  await follow(model);
  if (bound === "account") await model.follow(target);
  await run(replica, "database_selections", "UPDATE database_selections SET bytes = ? WHERE database_id = ?", [
    bound === "account" ? 64 * 1024 * 1024 : 16 * 1024 * 1024,
    bound === "account" ? target.databaseId : selection.databaseId,
  ]);
  fake.nextFrames([row("row-0", null, { amount: 88, text: "x".repeat(1024) })]);
  await expect(model.refresh(selection)).rejects.toThrow("storage limit exceeded");
  const handle = model.openView(selection);
  expect((await handle.readRow("row-0"))?.row.values.amount).toBe(1);
  handle.close();
});

it("checks account readability and backup state before exposing any row data", async () => {
  const fake = fakeProjection(standard);
  const { replica, sync } = await open(fake.transport);
  let allowed = true;
  const model = new DatabaseModel(replica, { accountId: "account", sync, transport: fake.transport, canRead: () => allowed });
  await follow(model);
  const handle = model.openView(selection);
  expect(await handle.readRow("row-0")).toBeDefined();
  allowed = false;
  expect(await handle.readRow("row-0")).toBeUndefined();
  expect(await model.readWriteFailures(selection)).toEqual([]);
  await expect(model.setCells(selection, "row-0", { amount: 2 })).rejects.toThrow("database is unavailable offline");
  allowed = true;
  Object.defineProperty(replica, "restoredFromBackup", { configurable: true, value: true });
  expect(await handle.readRow("row-0")).toBeUndefined();
  expect(await model.refresh(selection)).toBe("superseded");
  await expect(model.setCells(selection, "row-0", { amount: 2 })).rejects.toThrow("database is unavailable offline");
  handle.close();
});

it.each(["role", "computed", "single option", "multiple option"])("rejects a local write with an invalid %s", async (guard) => {
  const col = property("choice", guard === "multiple option" ? "multi_select" : "select", "Choice", { options: [] });
  const formula = property("calc", "formula", "Calc", { expression: "1" });
  const fake = fakeProjection([
    {
      ...schema,
      role: guard === "role" ? "viewer" : "full",
      properties: [amount, col, formula],
    },
    bounded,
  ]);
  const { model, replica } = await open(fake.transport);
  await follow(model);
  if (guard === "computed") await expect(model.setCells(selection, "row-0", { calc: 1 })).rejects.toThrow("cannot be edited");
  else if (guard.endsWith("option"))
    await expect(model.setCells(selection, "row-0", { choice: guard === "multiple option" ? ["missing"] : "missing" })).rejects.toThrow(
      "option is no longer available",
    );
  else await expect(model.setCells(selection, "row-0", { amount: 9 })).rejects.toThrow("does not permit edits");
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it.each(["unfollow", "grant fence", "properties", "missing row", "account"])("checks %s again inside the enqueue transaction", async (change) => {
  const fake = fakeProjection(standard);
  const { replica, sync } = await open(fake.transport);
  let canRead = true;
  const model = new DatabaseModel(replica, {
    accountId: "account",
    transport: fake.transport,
    canRead: () => canRead,
    sync: {
      readNotSent: sync.readNotSent,
      async enqueue(...args) {
        if (change === "unfollow") await model.unfollow(selection);
        if (change === "grant fence") {
          await run(replica, "database_selections", "UPDATE database_selections SET fence = fence + 1");
        }
        if (change === "properties") {
          fake.nextFrames([{ ...schema, properties: [amount] }]);
          await model.refresh(selection);
        }
        if (change === "missing row") {
          fake.next([
            { op: "remove", key: mobileDatabaseFrameKey(bounded) },
            { op: "upsert", key: '["row","row-1"]', frame: row("row-1", null, {}) },
          ]);
          await model.refresh(selection);
        }
        if (change === "account") canRead = false;
        return sync.enqueue(...args);
      },
    },
  });
  await follow(model);
  await expect(model.setCells(selection, "row-0", { amount: 7 })).rejects.toThrow(/access changed|properties changed|row is unavailable/);
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("does not write another row or create a row from a row-only selector", async () => {
  const { model } = await open(fakeProjection([schema, bounded]).transport);
  await follow(model, rowOnly);
  await expect(model.setCells(rowOnly, "other", { amount: 2 })).rejects.toThrow("outside the database selection");
  await expect(model.createRow(rowOnly, { id: "32fbbdab-46d3-4fdb-b234-d077de446732" })).rejects.toThrow("Open the database");
});

const validWire = {
  evaluatorRevision: 4,
  locale: "en",
  timeZone: "UTC",
  evaluatedAt: at,
  watermark: { incarnation: generation, seq: "1" },
  cursor: { stream: "database", generation, position: "p." + "a".repeat(22) + ".1." + "b".repeat(43) },
  staleDependencies: [],
  changes: [],
  more: false,
};

it("checks wire time zone, selector shape and per-page operation count", () => {
  expect(readDatabasePage(validWire)).toMatchObject({ timeZone: "UTC" });
  expect(() => readDatabasePage({ ...validWire, timeZone: "Moon/Base" })).toThrow("invalid response");
  expect(() => readDatabasePage({ ...validWire, changes: Array.from({ length: 501 }, (_, i) => ({ op: "remove", key: String(i) })) })).toThrow(
    "invalid response",
  );
  expect(() => selectionKey({ databaseId: "" })).toThrow("Invalid database selection");
});

it("pins the wire transport to the verified user and current session", async () => {
  let user = "different";
  const request = async (path: string) => ({
    status: 200,
    notModified: false,
    data: path.endsWith("sessions/current") ? { session: { id: session }, user: { id: user } } : validWire,
  });
  const connection = { pinAccount: async () => ({ request }) } as unknown as ConnectionClient;
  const transport = databaseTransport(connection, { userId: "account", issuer: "https://example.test", instanceId: "instance" });
  await expect(transport.session()).rejects.toMatchObject({ code: "identity_mismatch" });
  user = "account";
  expect(await transport.session()).toBe(session);
  await expect(transport.page(selection, "projection", "another-session")).rejects.toMatchObject({ code: "cancelled" });
});

it.each(["birth", "value", "missing target"])("validates the offline %s before dispatching", async (guard) => {
  const { model, replica } = await open(fakeProjection(standard).transport);
  await follow(model);
  await model.setCells(selection, "row-0", { amount: 9 });
  const [stored] = await replica.read<{ base_values: string; effect: string }>("SELECT base_values, effect FROM sync_outbox");
  expect(JSON.parse(stored!.base_values)).toEqual({ "p:amount": 1 });
  expect(JSON.parse(stored!.effect)).toEqual({ rowBase: { createdAt: at }, twinProperties: {} });
  const revision = [at + 1_000, at + (guard === "birth" ? 1 : 0), "0".repeat(64), "0".repeat(64)].join(".");
  const services = { now: () => at, randomBytes };
  const observed = guard === "missing target" ? undefined : { id: "row-0", revision, fields: { "p:amount": { revision, value: guard === "value" ? 11 : 1 } } };
  expect(
    await planBatch(
      replica,
      { generation, session },
      async () => true,
      new Set(),
      services,
      async () => observed,
    ),
  ).toEqual([]);
  expect(await replica.read("SELECT state, reason FROM sync_outbox")).toEqual([
    { state: "not_sent", reason: guard === "missing target" ? "access_changed" : "conflicted" },
  ]);
});

it("persists the command dependency when editing the same row cell twice", async () => {
  const { model, replica } = await open(fakeProjection(standard).transport);
  await follow(model);
  const first = await model.setCells(selection, "row-0", { amount: 9 });
  const second = await model.setCells(selection, "row-0", { amount: 10 });
  const [command] = await replica.read<{ command: string }>("SELECT command FROM sync_outbox WHERE id = ?", [second]);
  expect(JSON.parse(command!.command)).toMatchObject({ dependsOn: [first], base: { "p:amount": { commandId: first } } });
});

it.each([
  ["catalog reset", resetCatalog],
  ["catalog session", changeSession],
  ["catalog generation", changeGeneration],
] as const)("hides row overlays from readLocalFields across %s", async (_label, fence) => {
  const { model, replica, sync } = await open(fakeProjection(standard).transport);
  await follow(model);
  await model.setCells(selection, "row-0", { amount: 9 });
  expect(await sync.readLocalFields("row-0")).toEqual({ "p:amount": 9 });
  await fence(replica);
  expect(await sync.readLocalFields("row-0")).toEqual({});
});

it("purges related frames when their row grant is revoked", async () => {
  const { model, replica } = await open(fakeProjection(standard).transport);
  await follow(model);
  expect(await replica.read("SELECT subject FROM database_frames WHERE kind = 'relatedRow'")).toEqual([{ subject: "target-a" }]);
  await replica.write((tx) => purgeDatabasePage(tx, "target-a"));
  expect(await replica.read("SELECT subject FROM database_frames")).toEqual([]);
});

it("purges only the server values of rows an authoritative replacement no longer contains", async () => {
  const fake = fakeProjection(standard);
  const { model, replica } = await open(fake.transport);
  await follow(model);
  await model.setCells(selection, "row-0", { amount: 10 });
  await model.setCells(selection, "row-1", { amount: 20 });
  fake.snapshot("source", [schema, bounded]);
  fake.next([], 2);
  fake.fault((mode) => {
    if (mode === "changes") throw new ConnectionError("api_error", { status: 409, serverCode: "database_projection_reset", reason: "grants_changed" });
  });
  expect(await model.refresh(selection)).toBe("current");
  const entries = await replica.read("SELECT state, base_values FROM sync_outbox ORDER BY sequence");
  expect(entries).toEqual([
    { state: "queued", base_values: '{"p:amount":1}' },
    { state: "queued", base_values: "{}" },
  ]);
});

it.each(["applied", "conflicted"])("keeps a row receipt (%s) visible until every loaded selector has covered it", async (outcome) => {
  const full = fakeProjection(standard);
  const shared = fakeProjection([schema, bounded]);
  const transport: DatabaseTransport = { ...full.transport, page: (query, ...args) => (query.rowId ? shared : full).transport.page(query, ...args) };
  const { model, replica, sync } = await open(transport);
  await follow(model);
  await follow(model, rowOnly);
  await model.setCells(selection, "row-0", { amount: 9 });
  await run(
    replica,
    "sync_outbox",
    `UPDATE sync_outbox SET state = ?, reason = ?, receipt_visible = 1,
    receipt = json_object('id', id, 'outcome', ?, ?,
      json_object('id', 'row-0', 'fields', json_object('p:amount', json_object('value', 9))))`,
    [outcome === "applied" ? "applied" : "not_sent", outcome === "applied" ? null : "conflicted", outcome, outcome === "applied" ? "target" : "current"],
  );
  let mode = "";
  full.fault((value) => {
    mode = value;
  });
  full.snapshot("source", [schema, row("row-0", null, { amount: 9 }), row("row-1", "row-0", { amount: 2 })]);
  await model.refresh(selection);
  expect(mode).toBe("projection");
  expect(await sync.readLocalFields("row-0")).toEqual({ "p:amount": 9 });
  shared.snapshot("source", [schema, row("row-0", null, { amount: 9 })]);
  await model.refresh(rowOnly);
  expect(await sync.readLocalFields("row-0")).toEqual({});
});

it("clears the visible conflict receipt after authoritative refresh while preserving its failure record", async () => {
  const fake = fakeProjection(standard);
  const { model, replica, sync } = await open(fake.transport);
  await follow(model);
  await model.setCells(selection, "row-0", { amount: 9 });
  await run(
    replica,
    "sync_outbox",
    `UPDATE sync_outbox SET state = 'not_sent', reason = 'conflicted', receipt_visible = 1,
    receipt = json_object('id', id, 'outcome', 'conflicted', 'current',
      json_object('id', 'row-0', 'fields', json_object('p:amount', json_object('value', 7))))`,
  );
  expect(await sync.readLocalFields("row-0")).toEqual({ "p:amount": 7 });
  await model.refresh(selection);
  expect(await sync.readLocalFields("row-0")).toEqual({});
  expect(await model.readWriteFailures(selection)).toMatchObject([{ reason: "conflicted", propertyNames: { "p:amount": "Amount" } }]);
});

it("keeps a shared row's write failures separate from other rows in the database", async () => {
  const fake = fakeProjection(standard);
  const { model, replica } = await open(fake.transport);
  await follow(model);
  await model.setCells(selection, "row-0", { amount: 9 });
  await model.setCells(selection, "row-1", { amount: 9 });
  await run(replica, "sync_outbox", "UPDATE sync_outbox SET state = 'not_sent', reason = 'locked'");
  expect(await model.readWriteFailures(rowOnly)).toMatchObject([{ command: { payload: { id: "row-0" } } }]);
});

it("returns no database write failures after account access ends and the replica closes", async () => {
  const { transport } = fakeProjection(standard);
  const { replica, sync } = await open(transport);
  let allowed = true;
  const model = new DatabaseModel(replica, {
    accountId: "account",
    sync,
    transport,
    canRead: () => allowed,
  });
  await follow(model);
  await model.setCells(selection, "row-0", { amount: 9 });
  await run(replica, "sync_outbox", "UPDATE sync_outbox SET state = 'not_sent', reason = 'locked'");
  expect(await model.readWriteFailures(selection)).toMatchObject([{ reason: "locked" }]);
  allowed = false;
  await replica.close();
  await expect(model.readWriteFailures(selection)).resolves.toEqual([]);
});

it.each(["evaluator revision", "stale dependency", "server partial"])("uses a marked cached value for %s", async (guard) => {
  const frames = dataset(3, 5, true);
  const first = frames.find((entry) => entry.type === "row")!;
  first.computed.total = { value: { kind: "number", value: 999 }, ...(guard === "server partial" ? { partial: "different-result" } : {}) };
  const fake = fakeProjection(frames);
  const { model } = await open({
    ...fake.transport,
    async page(...input) {
      const current = await fake.transport.page(...input);
      return {
        ...current,
        evaluatorRevision: current.evaluatorRevision + (guard === "evaluator revision" ? 1 : 0),
        staleDependencies: guard === "stale dependency" ? ["target"] : [],
      };
    },
  });
  await follow(model);
  const handle = model.openView(selection);
  const window = await handle.read();
  expect(window?.info).toMatchObject({ ordering: "disabled", partial: true, summaries: { total: { partial: true } } });
  expect(window?.rows.map(({ row }) => row.id)).toEqual(["row-0", "row-1", "row-2"]);
  expect(window?.rows[0]).toMatchObject({
    row: { values: { total: { kind: "number", value: 999 } } },
    marks: {
      total: {
        source: "server",
        partial: { "evaluator revision": "revision", "stale dependency": "unavailable", "server partial": "different-result" }[guard],
      },
    },
  });
  handle.close();
});

it("shows the server's result of a rollup that doesn't say which column it shows", async () => {
  // As sent to somebody who doesn't get that column: neither its id nor the column itself.
  const frames = dataset(1, 5).map((frame): MobileDatabaseFrame => {
    if (frame.type === "schema") {
      const { targetPropertyId: _hidden, ...config } = rollup.config;
      return { ...frame, properties: frame.properties.map((p) => (p.id === rollup.id ? { ...p, config: { ...config, rollupFunction: "count_all" } } : p)) };
    }
    if (frame.type === "relatedSchema") return { ...frame, properties: [] };
    if (frame.type === "relatedRow") return { ...frame, raw: { ...frame.raw, values: {} } };
    if (frame.type !== "row") return frame;
    return { ...frame, computed: { ...frame.computed, rollup: { value: { kind: "count", value: 3 }, partial: "different-result" } } };
  });
  const { model } = await open(fakeProjection(frames).transport);
  await follow(model);
  const view = model.openView(selection);
  const window = (await view.readRowWindow("row-0"))!;
  const [shown] = window.rows;
  expect(shown).toMatchObject({
    row: { values: { rollup: { kind: "count", value: 3 }, double: { kind: "number", value: 2 } } },
    marks: { rollup: { source: "server", partial: "different-result", stale: false } },
  });
  expect(window.info.rollupTargets.rollup).toBeNull();
  const format = cellFormat("en", "mdy", { people: window.people, related: window.related, rollupTargets: window.info.rollupTargets });
  const column = window.info.schema.properties.find(({ id }) => id === rollup.id)!;
  expect(formatCell(column, shown!.row.values.rollup!, format)).toBe("3");
  view.close();
});

it.each(["unfollowed", "linked placement", "another session"])("does not use unauthorized relation rows from an %s target", async (caseName) => {
  const source = fakeProjection(standard);
  const owner = { pageId: "page", blockId: "block" };
  const selected: DatabaseSelection = caseName === "linked placement" ? { ...target, owner } : target;
  source.snapshot("target", [
    {
      type: "schema",
      databaseId: "target",
      properties: [property("price", "number", "Price")],
      role: "full",
      ...(caseName === "linked placement" && { linked: { ...owner, canEditViews: false, inherited: true } }),
    },
    row("target-b", null, { price: 99 }),
  ]);
  const { model, replica } = await open(source.transport);
  await follow(model);
  if (caseName !== "unfollowed") await follow(model, selected);
  if (caseName === "another session") await run(replica, "database_selections", "UPDATE database_selections SET session = 'old' WHERE database_id = 'target'");
  const handle = model.openView(selection);
  await model.setCells(selection, "row-0", { relation: ["target-a", "target-b"] });
  const result = await handle.readRow("row-0");
  expect(result).toMatchObject({
    row: { values: { relation: ["target-a"], rollup: { kind: "number", value: 4 } } },
    marks: { relation: { source: "missing", stale: true }, rollup: { source: "server", stale: true } },
  });
  handle.close();
});

it.each(["old result", "old denial"])("a concurrent model cannot publish an %s over a replaced registration", async (result) => {
  const slow = fakeProjection(standard);
  const good = fakeProjection(standard);
  const { model, replica, sync } = await open(slow.transport);
  const current = new DatabaseModel(replica, { accountId: "account", sync, transport: good.transport });
  await model.follow(selection);
  let onRequest!: () => void;
  let unblock!: () => void;
  const started = new Promise<void>((done) => {
    onRequest = done;
  });
  const blocked = new Promise<void>((done) => {
    unblock = done;
  });
  slow.fault(async () => {
    onRequest();
    await blocked;
    if (result === "old denial") throw new ConnectionError("api_error", { status: 404 });
  });
  const pending = model.refresh(selection);
  await started;
  await current.unfollow(selection);
  await follow(current);
  unblock();
  expect(await pending).toBe(result === "old denial" ? "unavailable" : "superseded");
  expect((await replica.read("SELECT key FROM database_frames WHERE kind = 'row'")).length).toBe(2);
});

it("checks account authorization again after entering the view transaction", async () => {
  const fake = fakeProjection(standard);
  const { replica, sync } = await open(fake.transport);
  let reads = 0;
  let race = false;
  const model = new DatabaseModel(replica, {
    accountId: "account",
    sync,
    transport: fake.transport,
    canRead: () => !race || reads++ === 0,
  });
  await follow(model);
  const handle = model.openView(selection);
  expect(await handle.readRow("row-0")).toBeDefined();
  race = true;
  expect(await handle.readRow("row-0")).toBeUndefined();
  handle.close();
});

it("does not apply a delta whose cursor changes generation even if its watermark agrees", async () => {
  const fake = fakeProjection(standard);
  const { model, replica } = await open(fake.transport);
  await follow(model);
  const baseline = await replica.read("SELECT generation, position FROM database_selections");
  fake.nextFrames([row("row-0", null, { amount: 99 })]);
  fake.generation("b".repeat(32));
  await expect(model.refresh(selection)).rejects.toMatchObject({ code: "malformed" });
  expect(await replica.read("SELECT generation, position FROM database_selections")).toEqual(baseline);
});

it("clears old-generation projections when a new snapshot arrives before catalog sync", async () => {
  const fake = fakeProjection(standard);
  fake.snapshot(target.databaseId, [{ ...schema, ...target }, row("old-target", null, {})]);
  const { model, replica } = await open(fake.transport);
  await run(replica, "sync_catalog", "DELETE FROM sync_catalog");
  await follow(model);
  await follow(model, target);
  const rows = () => replica.read("SELECT subject FROM database_frames WHERE kind = 'row' ORDER BY subject");
  expect(await rows()).toEqual([{ subject: "old-target" }, { subject: "row-0" }, { subject: "row-1" }]);

  const newGeneration = "b".repeat(32);
  fake.generation(newGeneration);
  fake.snapshot(selection.databaseId, [schema, row("new-source", null, { amount: 1 })]);
  fake.fault((mode) => {
    if (mode === "changes") throw new ConnectionError("api_error", { status: 400 });
  });
  expect(await model.refresh(selection)).toBe("current");
  expect(await rows()).toEqual([{ subject: "new-source" }]);
  expect(await replica.read("SELECT database_id, generation FROM database_selections ORDER BY database_id")).toEqual([
    { database_id: selection.databaseId, generation: newGeneration },
    { database_id: target.databaseId, generation: null },
  ]);
});

it("purges the shared-row snapshot and old command bases when the stream removes that row", async () => {
  const full = fakeProjection(standard);
  const shared = fakeProjection([schema, bounded]);
  const transport: DatabaseTransport = {
    ...full.transport,
    page: (query, ...args) => (query.rowId ? shared : full).transport.page(query, ...args),
  };
  const { model, replica } = await open(transport);
  await follow(model);
  await follow(model, rowOnly);
  await model.setCells(rowOnly, "row-0", { amount: 20 });
  full.next([
    { op: "remove", key: mobileDatabaseFrameKey(bounded) },
    { op: "upsert", key: '["row","row-1"]', frame: row("row-1", null, { amount: 2 }) },
  ]);
  expect(await model.refresh(selection)).toBe("current");
  const sharedView = model.openView(rowOnly);
  expect(await sharedView.readRow("row-0")).toBeUndefined();
  expect(await replica.read("SELECT state, base_values FROM sync_outbox")).toEqual([{ state: "queued", base_values: "{}" }]);
  sharedView.close();
});

it("purges cached copies of a row and its edit base when that row selection is denied", async () => {
  const full = fakeProjection(standard);
  const shared = fakeProjection([schema, bounded]);
  const transport: DatabaseTransport = { ...full.transport, page: (query, ...args) => (query.rowId ? shared : full).transport.page(query, ...args) };
  const { model, replica } = await open(transport);
  await follow(model);
  await follow(model, rowOnly);
  await model.setCells(rowOnly, "row-0", { amount: 20 });
  expect(await replica.read("SELECT subject FROM database_frames WHERE kind = 'row' AND subject = 'row-0'")).toHaveLength(2);
  expect(await replica.read("SELECT base_values FROM sync_outbox")).toEqual([{ base_values: '{"p:amount":1}' }]);

  shared.fault(() => {
    throw new ConnectionError("api_error", { status: 404 });
  });
  expect(await model.refresh(rowOnly)).toBe("unavailable");
  expect(await replica.read("SELECT subject FROM database_frames WHERE kind = 'row' AND subject = 'row-0'")).toEqual([]);
  expect(await replica.read("SELECT state, base_values FROM sync_outbox")).toEqual([{ state: "queued", base_values: "{}" }]);
});

it("removes its applied row receipt when access to a shared database row is lost", async () => {
  const full = fakeProjection(standard);
  const shared = fakeProjection([schema, bounded]);
  const d = await open({
    ...full.transport,
    page: (query, ...args) => (query.rowId ? shared : full).transport.page(query, ...args),
  });
  const { model, replica, sync } = d;
  await follow(model);
  await follow(model, rowOnly);
  const applied = await applyRowEdit(d, rowOnly);
  const queued = await model.setCells(selection, "row-1", { amount: 11 });
  expect(await sync.readLocalFields("row-0")).toEqual({ "p:amount": 9 });
  expect(await replica.read("SELECT id, state FROM sync_outbox ORDER BY sequence")).toEqual([
    { id: applied, state: "applied" },
    { id: queued, state: "queued" },
  ]);
  shared.fault(() => {
    throw new ConnectionError("api_error", { status: 404 });
  });
  expect(await model.refresh(rowOnly)).toBe("unavailable");
  expect(await replica.read("SELECT id, state FROM sync_outbox")).toEqual([{ id: queued, state: "queued" }]);
});

it("keeps the create dependency and no frame base when editing an offline-created row", async () => {
  const { model, replica } = await open(fakeProjection(dataset(1, 5)).transport);
  await follow(model);
  const rowId = "c9d01a5a-de00-4f37-8bf2-4c064ab4e466";
  const first = await model.createRow(selection, { id: rowId, title: "New" });
  const second = await model.setCells(selection, rowId, { amount: 4 });
  const [entry] = await replica.read<{ command: string; effect: string }>("SELECT command, effect FROM sync_outbox WHERE id = ?", [second]);
  expect(JSON.parse(entry!.command)).toMatchObject({ dependsOn: [first], base: { "p:amount": { commandId: first } } });
  expect(JSON.parse(entry!.effect)).not.toHaveProperty("rowBase");
});

it("rejects a related-row ID absent from the draft relation", async () => {
  const source = fakeProjection(dataset(1, 5));
  source.snapshot(target.databaseId, [{ type: "schema", ...target, properties: [], role: "full" }, row("target-b", null, {})]);
  const { model, replica } = await open(source.transport);
  await follow(model);
  await follow(model, target);
  const rowId = "c9d01a5a-de00-4f37-8bf2-4c064ab4e466";
  await expect(
    model.setCells(
      selection,
      "row-0",
      { relation: ["target-a", "target-b"] },
      {
        checkAdvancedChoices: true,
        relatedRows: { propertyId: "relation", rows: [{ id: rowId, title: "Wrong row" }] },
      },
    ),
  ).rejects.toThrow("The new rows must belong to this relation edit.");
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("refuses to combine a projected write with creating related rows, which could not run it", async () => {
  const source = fakeProjection(dataset(1, 5));
  source.snapshot(target.databaseId, [{ type: "schema", ...target, properties: [], role: "full" }, row("target-b", null, {})]);
  const { model, replica } = await open(source.transport);
  await follow(model);
  await follow(model, target);
  const rowId = "c9d01a5a-de00-4f37-8bf2-4c064ab4e466";
  const project = vi.fn(function* () {});
  await expect(
    model.setCells(
      selection,
      "row-0",
      { relation: ["target-a", rowId] },
      { checkAdvancedChoices: true, relatedRows: { propertyId: "relation", rows: [{ id: rowId, title: "New row" }] }, project },
    ),
  ).rejects.toThrow("Creating related rows cannot be combined with another write.");
  expect(project).not.toHaveBeenCalled();
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it.each(["frozen", "restored"] as const)("conceals related rows when the replica is %s", async (mode) => {
  const source = fakeProjection(dataset(1, 5));
  const { replica, sync } = await open(source.transport);
  let frozen = false;
  const model = new DatabaseModel(replica, { accountId: "account", sync, transport: source.transport, canRead: () => !frozen });
  await follow(model);
  expect((await model.readRelationChoices(selection, "relation"))?.rows).toMatchObject([{ id: "target-a" }]);
  const read = vi.spyOn(replica, "readSnapshot");
  if (mode === "frozen") frozen = true;
  else Object.defineProperty(replica, "restoredFromBackup", { configurable: true, value: true });
  expect(await model.readRelationChoices(selection, "relation")).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  read.mockRestore();
});

it("holds an offline edit when the live row no longer supplies the edited field", async () => {
  const { model, replica } = await open(fakeProjection(standard).transport);
  await follow(model);
  const id = await model.setCells(selection, "row-0", { amount: 4 });
  const target = { id: "row-0", revision: [at, at, "a".repeat(64), "b".repeat(64)].join("."), fields: {} };
  expect(
    await planBatch(
      replica,
      { session, generation },
      async () => true,
      new Set(),
      { now: () => at, randomBytes },
      async () => target,
    ),
  ).toEqual([]);
  expect(await model.readWriteFailures(selection)).toMatchObject([{ command: { id }, reason: "conflicted" }]);
});

it("checks an adopted receipt against the live field before binding it", async () => {
  const { model, replica } = await open(fakeProjection(standard).transport);
  await follow(model);
  const first = await model.setCells(selection, "row-0", { amount: 4 });
  const second = await model.setCells(selection, "row-0", { amount: 6 });
  const field = "p:amount";
  const revision = [at, at, "a".repeat(64), "b".repeat(64)].join(".");
  const live = [at + 1, at, "c".repeat(64), "b".repeat(64)].join(".");
  await run(replica, "sync_outbox", "DELETE FROM sync_outbox WHERE id = ?", [first]);
  await run(
    replica,
    "sync_command_proofs",
    "INSERT INTO sync_command_proofs (id, wire_id, generation, session, target_id, adopted_bases, expires_at) VALUES (?, ?, ?, ?, 'row-0', ?, ?)",
    [first, first, generation, session, JSON.stringify({ [field]: revision }), at + 10_000],
  );
  expect(
    await planBatch(
      replica,
      { generation, session },
      async () => true,
      new Set(),
      {
        now: () => at,
        randomBytes,
        transport: { supportsExactCellDependencies: () => true } as SyncTransport,
      },
      async () => ({ id: "row-0", revision: live, fields: { [field]: { revision: live, value: 5 } } }),
    ),
  ).toEqual([]);
  expect(await model.readWriteFailures(selection)).toMatchObject([
    { command: { id: second }, reason: "conflicted", values: { [field]: { intent: 6, current: 5 } } },
  ]);
});

it("requires a cached base value even when an incomplete live observation also lacks a value", async () => {
  const { model, replica } = await open(fakeProjection(standard).transport);
  await follow(model);
  const id = await model.setCells(selection, "row-0", { amount: 4 });
  await run(replica, "sync_outbox", "UPDATE sync_outbox SET base_values = '{}' WHERE id = ?", [id]);
  const revision = [at, at, "a".repeat(64), "b".repeat(64)].join(".");
  const incomplete = { id: "row-0", revision, fields: { "p:amount": { revision } } } as unknown as MobileCommandTarget;
  expect(
    await planBatch(
      replica,
      { generation, session },
      async () => true,
      new Set(),
      { now: () => at, randomBytes },
      async () => incomplete,
    ),
  ).toEqual([]);
  expect(await model.readWriteFailures(selection)).toMatchObject([{ command: { id }, reason: "conflicted" }]);
});

it.each(["applied", "already_created"] as const)("marks related links only in the creation scope after a %s receipt", async (mode) => {
  const { model, replica } = await open(fakeProjection(standard).transport);
  await follow(model);
  const rowId = "c9d01a5a-de00-4f37-8bf2-4c064ab4e466";
  const creation = await model.createRow(selection, { id: rowId, title: "New" });
  const [entry] = await replica.readSnapshot((tx) => readOutbox(tx));
  const effect = JSON.stringify({ relatedRowCreates: [creation] });
  for (const [id, entryGeneration, entrySession, state] of [
    ["current", generation, session, "not_sent"],
    ["older-generation", "b".repeat(32), session, "not_sent"],
    ["other-session", generation, "other-session", "not_sent"],
    ["already-applied", generation, session, "applied"],
  ]) {
    await run(replica, "sync_outbox", "INSERT INTO sync_outbox (id, command, effect, generation, session, state) VALUES (?, ?, ?, ?, ?, ?)", [
      id!,
      JSON.stringify({
        id,
        type: "row.setCells",
        payload: { id: "row-0", databaseId: selection.databaseId, values: { amount: 4 } },
        base: {},
        dependsOn: [creation],
      }),
      effect,
      entryGeneration!,
      entrySession!,
      state!,
    ]);
  }
  const created = { id: rowId, revision: "revision", fields: {} };
  const outcome =
    mode === "applied"
      ? { id: creation, outcome: "applied" as const, target: created }
      : { id: creation, outcome: "refused" as const, reason: "already_created" as const, current: created, message: "Already created" };
  await acknowledge(
    replica,
    [{ entry: entry!, command: entry!.command }],
    { generation, session },
    { incarnation: generation, outcomes: [outcome] },
    new Set(),
    at,
  );
  expect(await replica.read("SELECT id FROM sync_outbox WHERE effect->>'relatedRowCreated' = 1")).toEqual(mode === "applied" ? [{ id: "current" }] : []);
});

it("keeps a legacy dependent for review when its original receipt revision is unavailable", async () => {
  const { model, replica } = await open(fakeProjection(standard).transport);
  await follow(model);
  const first = await model.setCells(selection, "row-0", { amount: 4 });
  const second = await model.setCells(selection, "row-0", { amount: 6 });
  const field = "p:amount";
  const revision = [at, at, "a".repeat(64), "b".repeat(64)].join(".");
  await run(replica, "sync_outbox", "DELETE FROM sync_outbox WHERE id = ?", [first]);
  await run(
    replica,
    "sync_command_proofs",
    "INSERT INTO sync_command_proofs (id, wire_id, generation, session, target_id, expires_at) VALUES (?, ?, ?, ?, 'row-0', ?)",
    [first, first, generation, session, at + 10_000],
  );
  expect(
    await planBatch(
      replica,
      { generation, session },
      async () => true,
      new Set(),
      { now: () => at, randomBytes },
      async () => ({ id: "row-0", revision, fields: { [field]: { revision, value: 4 } } }),
    ),
  ).toEqual([]);
  expect(await model.readWriteFailures(selection)).toMatchObject([
    { command: { id: second }, reason: "edit_base_requires_review", values: { [field]: { intent: 6, current: 4 } } },
  ]);
});

it("recognizes the queued intent with an ahead-of-row field clock and keeps a signed base for the next edit", async () => {
  const { model, replica } = await open(fakeProjection(standard).transport);
  await follow(model);
  const first = await model.setCells(selection, "row-0", { amount: 9 });
  const second = await model.setCells(selection, "row-0", { amount: 10 });
  const revision = [at + 1_000, at, "a".repeat(64), "b".repeat(64)].join(".");
  const observed = { id: "row-0", revision, fields: { "p:amount": { revision, value: 9 } } };
  const batch = await planBatch(
    replica,
    { generation, session },
    async () => true,
    new Set(),
    { now: () => at, randomBytes, transport: { supportsExactCellBases: () => true } as SyncTransport },
    async () => observed,
  );
  expect(await model.readWriteFailures(selection)).toEqual([]);
  expect(batch).toMatchObject([{ entry: { id: second }, command: { dependsOn: [], base: { "p:amount": revision }, payload: { exactBases: true } } }]);
  expect(await replica.read("SELECT id FROM sync_command_proofs WHERE id = ?", [first])).toEqual([{ id: first }]);
});

it.each(["matching row", "recreated row"])("keeps an equal server value visible while checking identity (%s)", async (mode) => {
  const { model, replica, sync } = await open(fakeProjection(standard).transport);
  await follow(model);
  const id = await model.setCells(selection, "row-0", { amount: 9 });
  const revision = [at + 1_000, mode === "matching row" ? at : at + 1, "a".repeat(64), "b".repeat(64)].join(".");
  const observed = { id: "row-0", revision, fields: { "p:amount": { revision, value: 9 } } };
  const batch = await planBatch(
    replica,
    { generation, session },
    async () => true,
    new Set(),
    { now: () => at, randomBytes },
    async () => observed,
  );
  expect(batch).toEqual([]);
  expect(await sync.readLocalFields("row-0")).toEqual({ "p:amount": 9 });
  expect(await model.readWriteFailures(selection)).toMatchObject(mode === "matching row" ? [] : [{ command: { id }, reason: "conflicted" }]);
});
