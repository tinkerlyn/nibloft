import { afterEach, expect, it, vi } from "vitest";
import { cellDraftRetention } from "../../src/database/draftRetention";
import { DatabaseModel, type DatabaseTransport } from "../../src/database/model";
import { putSearchEntry } from "../../src/storage";
import { markReset } from "../../src/sync/catalog";
import { page, space } from "../downloads/fixtures";
import { nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";
import type { DatabaseSchema } from "../../src/database/model/types";
import { amount, device, fakeProjection, follow, generation, row, selection, session, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const shared = { ...selection, rowId: "a" };
const sibling = { ...selection, rowId: "b" };
const linked = { ...selection, owner: { pageId: "host", blockId: "block" } };
const otherBlock = { ...selection, owner: { ...linked.owner, blockId: "other" } };
const schema: DatabaseSchema = { type: "schema", ...selection, role: "full", properties: [amount] };
const database = { ...page(selection.databaseId), kind: "database" as const };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setup(driver = nodeSql) {
  const full = fakeProjection([schema, row("a", null, { amount: 1 }), row("b", "a", {})]);
  full.snapshot(target.databaseId, [{ ...schema, ...target }]);
  const sessions = vi.fn(full.transport.session);
  const pages = vi.fn<DatabaseTransport["page"]>(async (query, ...args) => {
    const { owner, rowId } = query;
    if (!rowId && !owner) return full.transport.page(query, ...args);
    const scoped = fakeProjection([
      { ...schema, ...(owner && { linked: { ...owner, inherited: false, canEditViews: true } }) },
      row(rowId ?? "a", null, { amount: 1 }),
    ]);
    const result = await scoped.transport.page(query, ...args);
    return args[4]?.length ? { ...result, settledCommands: [...args[4]] } : result;
  });
  const transport = { session: sessions, page: pages, supportsViews: () => true };
  const d = await device(transport, driver, {
    catalog: [space(), database, { ...page(target.databaseId, "outside"), kind: "database" }, page("host", "outside")],
  });
  cleanup.push(d.close);
  const pin = (kind: "page" | "space", id: string) =>
    d.replica.write((tx) => tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES (?,?)", [kind, id]));
  const unpin = () => d.replica.write((tx) => tx.run({ table: "download_pins" }, "DELETE FROM download_pins"));
  const pass = async (model = d.model) => {
    pages.mockClear();
    sessions.mockClear();
    await model.refreshFollowed();
    return pages.mock.calls.map(([query]) => query);
  };
  return { ...d, transport, full, sessions, pages, pin, unpin, pass };
}

it("resumes only pinned audiences after reopening SQLite and never promotes a row pin to the source", async () => {
  const d = await setup();
  await follow(d.model);
  for (const scope of [target, shared, sibling, linked]) await d.model.follow(scope);
  await d.pin("page", shared.rowId);
  await d.replica.close();
  const replica = await d.manager.open(testIdentity);
  cleanup.push(() => replica.close());
  const model = new DatabaseModel(replica, { accountId: testIdentity.accountId, sync: d.sync, transport: d.transport });
  expect(await d.pass(model)).toEqual([shared]);
  expect(d.sessions).toHaveBeenCalledTimes(1);
  await replica.write((tx) => tx.run({ table: "download_pins" }, "DELETE FROM download_pins"));
  expect(await d.pass(model)).toEqual([]);
  expect(d.sessions).not.toHaveBeenCalled();
  expect(await replica.read("SELECT key FROM database_selections WHERE state IS NOT NULL")).toHaveLength(2);
});

it("uses the current space or host pin and ignores a missing grant, wrong parent, and projection-only rows of a pinned space", async () => {
  const d = await setup();
  await follow(d.model);
  for (const scope of [shared, { ...target, rowId: "a" }, linked, target, { databaseId: "missing" }]) await d.model.follow(scope);
  await d.pin("space", "w");
  await d.pin("page", "missing");
  expect(await d.pass()).toEqual([selection]);
  await d.unpin();
  await d.pin("page", "host");
  await d.pin("page", "a");
  expect(await d.pass()).toEqual([shared, linked]);
});

it.each(["applied", "not_sent"])("covers a visible %s receipt once per loaded audience and leaves drafts and held failures local", async (state) => {
  const d = await setup();
  for (const scope of [selection, shared, sibling, linked, target]) await follow(d.model, scope);
  await d.model.follow(otherBlock);
  cellDraftRetention(d.replica).update("draft", { ...target, rowId: "a" });
  await d.model.setCells(selection, "a", { amount: 3 });
  expect(await d.pass()).toEqual([]);
  await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = ?, receipt_visible = 1", [state]));
  expect(await d.pass()).toEqual([selection, shared, linked]);
  expect(d.pages.mock.calls.map(([, mode]) => mode)).toEqual(["projection", "projection", "projection"]);
  expect(await d.replica.read("SELECT state, receipt_visible FROM sync_outbox")).toEqual(state === "applied" ? [] : [{ state, receipt_visible: 0 }]);
  expect(await d.pass()).toEqual([]);
  expect(d.sessions).not.toHaveBeenCalled();
});

it("reconciles an uncertain sent view only in the exact session, generation and linked block", async () => {
  const d = await setup();
  for (const scope of [selection, linked, otherBlock]) await follow(d.model, scope);
  const command = JSON.stringify({ type: "view.update", id: "019d0000-0000-7000-a000-000000000001", payload: { ...linked, id: "view" } });
  await d.replica.write((tx) =>
    tx.run(
      { table: "sync_outbox" },
      `INSERT INTO sync_outbox(id, command, wire_command, effect, generation, session, state)
     VALUES ('local', ?, ?, '{}', 'old', 'old', 'sent')`,
      [command, command],
    ),
  );
  for (const lineage of [
    [generation, "old"],
    ["old", session],
    [generation, session],
  ]) {
    await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET generation = ?, session = ?", lineage));
    expect(await d.pass()).toEqual(lineage.includes("old") ? [] : [linked]);
  }
  expect(await d.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  expect(await d.pass()).toEqual([]);
});

it.each(["unpin", "move", "revoke", "account"] as const)("rechecks before the next page and publication after %s", async (change) => {
  const d = await setup();
  await d.pin("space", "w");
  await d.model.follow(selection);
  let allowed = true;
  const model = new DatabaseModel(d.replica, {
    accountId: testIdentity.accountId,
    sync: d.sync,
    transport: d.transport,
    canRead: () => allowed,
  });
  if (change === "unpin" || change === "revoke") d.full.pageLength(1);
  d.full.fault(async () => {
    if (change === "unpin") await d.unpin();
    if (change === "revoke") await d.replica.write((tx) => markReset(tx, "grants_changed"));
    if (change === "move")
      await d.replica.write((tx) =>
        tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = json_set(frame, '$.workspaceId', 'outside') WHERE key = 'page:source'"),
      );
    if (change === "account") allowed = false;
  });
  expect(await d.pass(model)).toEqual([selection]);
  expect(await d.replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it("rechecks a pin after the session request and after a previous registration finishes", async () => {
  const d = await setup();
  await d.model.follow(selection);
  await d.model.follow(target);
  await d.pin("page", selection.databaseId);
  await d.pin("page", target.databaseId);
  d.sessions.mockImplementationOnce(async () => {
    await d.unpin();
    return session;
  });
  expect(await d.pass()).toEqual([]);
  expect(d.sessions).toHaveBeenCalledTimes(1);
});

it.each([
  ["unpin", "immediate"],
  ["unpin", "delayed"],
  ["revoke", "delayed"],
  ["search", "delayed"],
])("checks a retry when %s commits during the snapshot (%s native acknowledgement)", async (change, ack) => {
  let connections = 0;
  let onSnapshot: (() => Promise<void>) | undefined;
  let onCommit: (() => void) | undefined;
  let release!: () => void;
  const acknowledged = new Promise<void>((resolve) => {
    release = resolve;
  });
  const d = await setup({
    ...nodeSql,
    async open(directory) {
      const db = await nodeSql.open(directory);
      const writer = ++connections === 1;
      return {
        ...db,
        async exec(sql) {
          if (!writer && sql === "COMMIT") await onSnapshot?.();
          await db.exec(sql);
          if (writer && sql === "COMMIT" && onCommit) {
            onCommit();
            // SQLite has committed, but the JS writer can still be waiting on execAsync.
            if (ack === "delayed") await acknowledged;
          }
        },
      };
    },
  });
  await d.model.follow(selection);
  await d.pin("page", selection.databaseId);
  const dispatch = vi.fn();
  let write: Promise<unknown> | undefined;
  d.sessions.mockImplementationOnce(async (_signal, beforeSend) => {
    await d.pin("page", target.databaseId); // Invalidate the cached eligibility decision.
    onSnapshot = () => {
      onSnapshot = undefined;
      if (change === "search") write = d.replica.write((tx) => putSearchEntry(tx, "host", "title", "Unrelated"));
      else if (change === "revoke") write = d.replica.write((tx) => markReset(tx, "grants_changed"));
      else write = d.unpin();
      return new Promise<void>((resolve) => {
        onCommit = resolve;
      });
    };
    try {
      await beforeSend!();
      dispatch();
      return session;
    } finally {
      release();
    }
  });
  await d.pass();
  expect(write).toBeDefined();
  await write;
  expect(dispatch).toHaveBeenCalledTimes(change === "search" ? 1 : 0);
});

it.each(["close account", "cancel refresh"])("rolls back a pinned projection at the synchronous commit check on %s", async (action) => {
  let allowed = true;
  const cancel = vi.fn(() => model.cancelRefresh(selection));
  const d = await setup({
    ...nodeSql,
    async open(directory) {
      const db = await nodeSql.open(directory);
      return {
        ...db,
        async commitGuarded(check) {
          if (action === "close account") allowed = false;
          else cancel();
          await db.commitGuarded(check);
        },
      };
    },
  });
  await d.model.follow(selection);
  await d.pin("page", selection.databaseId);
  const model = new DatabaseModel(d.replica, {
    accountId: testIdentity.accountId,
    sync: d.sync,
    transport: d.transport,
    canRead: () => allowed,
  });
  expect(await d.pass(model)).toEqual([selection]);
  if (action === "close account") expect(allowed).toBe(false);
  else expect(cancel).toHaveBeenCalledOnce();
  expect(await d.replica.read("SELECT state FROM database_selections")).toEqual([{ state: null }]);
  expect(await d.replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it.each(["session", "generation"])("stops a pinned pull on a different server %s", async (change) => {
  const d = await setup();
  await d.model.follow(selection);
  await d.pin("page", selection.databaseId);
  d.full.pageLength(1);
  if (change === "session") d.sessions.mockResolvedValueOnce("other");
  else d.full.generation("c".repeat(32));
  expect(await d.pass()).toEqual(change === "session" ? [] : [selection]);
  expect(await d.replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it.each(["close", "unpin", "share", "close follower"] as const)("keeps independent foreground and pinned requests live on %s", async (action) => {
  const d = await setup();
  const allowed = vi.fn(() => true);
  const model = new DatabaseModel(d.replica, {
    accountId: testIdentity.accountId,
    sync: d.sync,
    transport: d.transport,
    refreshWhileOnline: allowed,
  });
  const explicit = vi.spyOn(model, "refreshForViewing");
  const release = await model.retainForViewing(selection);
  await d.pin("page", selection.databaseId);
  const pane = new AbortController();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  d.full.fault(async () => {
    entered.resolve();
    await resume.promise;
  });
  const tap = () => model.loadForViewing(selection, pane, () => true);
  const first = action === "close" ? tap() : model.refreshFollowed();
  await entered.promise;
  const second = action === "close" ? model.refreshFollowed() : tap();
  try {
    await vi.waitFor(() => expect(action === "close" ? allowed : explicit).toHaveBeenCalled());
    expect(d.sessions).toHaveBeenCalledOnce();
    if (action === "unpin") await d.unpin();
    if (action === "close" || action === "close follower") {
      pane.abort();
      release();
    }
  } finally {
    resume.resolve();
  }
  const results = await Promise.all([first, second]);
  release();
  const closed = action === "close" || action === "close follower";
  expect(results[action === "close" ? 0 : 1]).toBe(closed ? "superseded" : "current");
  const retry = action === "close" || action === "unpin";
  expect(d.pages.mock.calls.map(([scope]) => scope)).toEqual(retry ? [selection, selection] : [selection]);
  expect(d.sessions).toHaveBeenCalledTimes(retry ? 2 : 1);
  expect(await d.replica.read("SELECT key FROM database_selections WHERE state IS NOT NULL")).toHaveLength(1);
});

it("checks foreground authorization again at transport dispatch for the session and every page", async () => {
  const d = await setup();
  const pane = new AbortController();
  let active = true;
  d.full.pageLength(1);
  const dispatch = vi.fn();
  d.sessions.mockImplementationOnce(async (signal, beforeSend) => {
    expect(signal).toBe(pane.signal);
    await beforeSend!();
    beforeSend!.checkAtDispatch!();
    dispatch("session");
    return session;
  });
  d.pages.mockImplementation(async (...args) => {
    const [, , , cursor, signal, , beforeSend] = args;
    expect(signal).toBe(pane.signal);
    await beforeSend!();
    if (cursor) active = false;
    beforeSend!.checkAtDispatch!();
    dispatch("page");
    return d.full.transport.page(...args);
  });
  await expect(d.model.loadForViewing(selection, pane, () => active)).rejects.toMatchObject({ code: "cancelled" });
  expect(dispatch.mock.calls).toEqual([["session"], ["page"]]);
  expect(await d.replica.read("SELECT key FROM database_frames")).toEqual([]);
});

it("rolls back foreground publication, receipt coverage and row retirement together when the pane closes at commit", async () => {
  const pane = new AbortController();
  let cancel = false;
  const d = await setup({
    ...nodeSql,
    async open(directory) {
      const db = await nodeSql.open(directory);
      return {
        ...db,
        async commitGuarded(check) {
          if (cancel) pane.abort();
          await db.commitGuarded(check);
        },
      };
    },
  });
  await follow(d.model);
  await follow(d.model, shared);
  await d.model.setCells(selection, "b", { amount: 3 });
  await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied', receipt_visible = 1"));
  const state = async () => [
    await d.replica.read("SELECT key, fence, state, position FROM database_selections ORDER BY key"),
    await d.replica.read("SELECT selection, key, body FROM database_frames ORDER BY selection, key"),
    await d.replica.read("SELECT * FROM database_receipt_coverage"),
    await d.replica.read("SELECT * FROM sync_outbox"),
  ];
  const before = await state();
  d.full.snapshot(selection.databaseId, [schema, row("b", null, { amount: 3 })]);
  d.full.nextFrames([], 2);
  cancel = true;
  expect(await d.model.loadForViewing(selection, pane, () => true)).toBe("superseded");
  expect(pane.signal.aborted).toBe(true);
  expect(await state()).toEqual(before);
  cancel = false;
  expect(await d.pass()).toEqual([selection]);
  expect(await d.replica.read("SELECT row_scope FROM database_selections WHERE state IS NULL")).toEqual([{ row_scope: "a" }]);
  expect(await d.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it.each(["advance", "session", "generation"])("rechecks the catalog before a foreground continuation after a %s change", async (change) => {
  const d = await setup();
  d.full.pageLength(1);
  d.full.fault(async (_, offset) => {
    if (offset) return;
    await d.replica.write((tx) =>
      tx.run(
        { table: "sync_catalog" },
        "UPDATE sync_catalog SET session = ?, watermark = json_set(watermark, '$.incarnation', ?, '$.seq', '2')",
        [change === "session" ? "replacement" : session, change === "generation" ? "f".repeat(32) : generation],
      ),
    );
  });
  const result = d.model.loadForViewing(selection, new AbortController(), () => true);
  if (change === "advance") {
    expect(await result).toBe("current");
    expect(d.pages).toHaveBeenCalledTimes(3);
  } else {
    await expect(result).rejects.toMatchObject({ code: "cancelled" });
    expect(d.pages).toHaveBeenCalledOnce();
    expect(await d.replica.read("SELECT key FROM database_frames")).toEqual([]);
  }
});
