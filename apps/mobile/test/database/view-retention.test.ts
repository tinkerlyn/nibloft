import { expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { cellDraftRetention } from "../../src/database/draftRetention";
import { commitDatabaseCell } from "../../src/database/writes";
import { amount, device, fakeProjection, row } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const selections = Array.from({ length: 17 }, (_, i) => ({ databaseId: "db-" + i }));
const first = selections[0]!;
const next = selections[16]!;

function fixture() {
  const server = fakeProjection([]);
  for (const { databaseId } of selections) {
    server.snapshot(databaseId, [{ type: "schema", databaseId, role: "full", properties: [amount] }, row(databaseId + "-row", null, { amount: 1 })]);
  }
  return server;
}

async function fill(model: Awaited<ReturnType<typeof device>>["model"], keepFirst = false) {
  let releaseFirst: (() => void) | undefined;
  for (const selection of selections.slice(0, 16)) {
    const release = await model.retainForViewing(selection);
    expect(await model.refreshForViewing(selection)).toBe("current");
    if (selection === first && keepFirst) releaseFirst = release;
    else release();
  }
  return releaseFirst;
}

type Store = Awaited<ReturnType<typeof device>>["replica"];
async function ids(replica: Store) {
  return (await replica.read<{ database_id: string }>("SELECT database_id FROM database_selections ORDER BY registration")).map(({ database_id }) => database_id);
}

it.each(["offline", "denied", "network error"] as const)("keeps all cached rows after opening an uncached database %s", async (failure) => {
  const server = fixture();
  const { model, replica, close } = await device(server.transport);
  try {
    await fill(model);
    const before = await ids(replica);
    for (const databaseId of ["never-cached", "also-uncached"]) {
      const release = await model.retainForViewing({ databaseId });
      expect(await ids(replica)).toEqual([...before, databaseId]);
      if (failure === "denied") {
        server.fault(() => { throw new ConnectionError("api_error", { status: 404 }); });
        expect(await model.refreshForViewing({ databaseId })).toBe("unavailable");
      } else if (failure === "network error") {
        server.fault(() => { throw new ConnectionError("offline"); });
        await expect(model.refreshForViewing({ databaseId })).rejects.toMatchObject({ code: "offline" });
      }
      const old = model.openView(first);
      expect((await old.readRowWindow("db-0-row"))?.rows[0]?.row.values.amount).toBe(1);
      old.close();
      release();
      await vi.waitFor(async () => expect(await ids(replica)).toEqual(before));
    }
  } finally {
    await close();
  }
});

it("trims only after the new projection arrives and protects the oldest database while it is on screen", async () => {
  const { model, replica, close } = await device(fixture().transport);
  try {
    const releaseFirst = await fill(model, true);
    const releaseNext = await model.retainForViewing(next);
    expect(await ids(replica)).toHaveLength(17);
    expect(await model.refreshForViewing(next)).toBe("current");
    const cached = await ids(replica);
    expect(cached).toHaveLength(16);
    expect(cached).toContain(first.databaseId);
    expect(cached).not.toContain("db-1");
    releaseNext();
    releaseFirst?.();
  } finally {
    await close();
  }
});

it("does not trim previously protected projections on an unavailable first refresh", async () => {
  const server = fixture();
  const { model, replica, close } = await device(server.transport);
  try {
    await fill(model);
    await replica.write(function* (tx) {
      for (const { databaseId } of selections) {
        yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('page',?)", [databaseId]);
      }
    });
    const releaseNext = await model.retainForViewing(next);
    expect(await model.refreshForViewing(next)).toBe("current");
    releaseNext();
    const before = await ids(replica);
    expect(before).toHaveLength(17);
    await replica.write(function* (tx) {
      yield* tx.run({ table: "download_pins" }, "DELETE FROM download_pins");
    });
    const denied = { databaseId: "uncached-denied" };
    const releaseDenied = await model.retainForViewing(denied);
    server.fault(() => { throw new ConnectionError("api_error", { status: 404 }); });
    expect(await model.refreshForViewing(denied)).toBe("unavailable");
    expect(await ids(replica)).toEqual([...before, denied.databaseId]);
    releaseDenied();
    await vi.waitFor(async () => expect(await ids(replica)).toEqual(before));
  } finally {
    await close();
  }
});

it("skips closed caches, legacy follows, abandoned slots and open empty views without a pin", async () => {
  const server = fixture();
  const calls = vi.fn(server.transport.page);
  const sessions = vi.fn(server.transport.session);
  const { model, replica, close } = await device({ ...server.transport, page: calls, session: sessions });
  try {
    const abandoned = { databaseId: "abandoned" };
    server.snapshot(abandoned.databaseId, [{ type: "schema", ...abandoned, role: "full", properties: [amount] }]);
    await model.follow({ databaseId: "legacy" });
    await fill(model);
    await replica.write(function* (tx) {
      yield* tx.run({ table: "database_selections" },
        "INSERT INTO database_selections(key, database_id, viewed_order) VALUES (?, ?, 17)",
        [JSON.stringify([abandoned.databaseId, null, null, null]), abandoned.databaseId]);
    });
    const release = await model.retainForViewing(next);
    const before = await ids(replica);
    calls.mockClear();
    sessions.mockClear();
    model.setClock();
    await model.refreshFollowed();
    expect([sessions.mock.calls.length, calls.mock.calls.length]).toEqual([0, 0]);
    expect(await ids(replica)).toEqual(before);
    release();
  } finally {
    await close();
  }
});

it.each(["space", "row"])("protects the oldest offline projection through its %s download pin", async (kind) => {
  const { model, replica, close } = await device(fixture().transport);
  try {
    await fill(model);
    await replica.write(function* (tx) {
      const pin = kind === "space" ? ["space", "space"] : ["page", "db-0-row"];
      yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES (?,?)", pin);
      yield* tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES ('page:db-0', ?)", [JSON.stringify({ workspaceId: "space" })]);
    });
    const release = await model.retainForViewing(next);
    expect(await model.refreshForViewing(next)).toBe("current");
    expect(await ids(replica)).toEqual(["db-0", ...selections.slice(2).map(({ databaseId }) => databaseId)]);
    release();
  } finally {
    await close();
  }
});

it("keeps the only cached projection of a checkpointed row and a row with failed ink", async () => {
  const { model, replica, close } = await device(fixture().transport);
  try {
    await fill(model);
    cellDraftRetention(replica).update("checkpoint", { databaseId: "db-0", rowId: "db-0-row" });
    await replica.write((tx) => tx.run(
      { table: "file_ink_commands" },
      `INSERT INTO file_ink_commands(id, page_id, annotation_id, type, state, created_at)
       VALUES ('erase', 'db-1-row', 'stroke', 'delete', 'failed', 1)`,
    ));
    const release = await model.retainForViewing(next);
    expect(await model.refreshForViewing(next)).toBe("current");
    expect(await ids(replica)).toEqual(["db-0", "db-1", ...selections.slice(3).map(({ databaseId }) => databaseId)]);
    release();
  } finally {
    await close();
  }
});

it("aborts an in-flight refresh when its cached database is evicted", async () => {
  const server = fixture();
  let blocked = false;
  let entered!: (signal: AbortSignal) => void;
  let resume!: () => void;
  const started = new Promise<AbortSignal>((resolve) => { entered = resolve; });
  const wait = new Promise<void>((resolve) => { resume = resolve; });
  const { model, replica, close } = await device({
    ...server.transport,
    async page(...args) {
      if (blocked && args[0].databaseId === first.databaseId) {
        entered(args[4]!);
        await wait;
      }
      return server.transport.page(...args);
    },
  });
  let refresh: ReturnType<typeof model.refresh> | undefined;
  try {
    await fill(model);
    blocked = true;
    refresh = model.refresh(first);
    const signal = await started;
    const release = await model.retainForViewing(next);
    expect(await model.refreshForViewing(next)).toBe("current");
    expect(signal.aborted).toBe(true);
    expect(await ids(replica)).not.toContain(first.databaseId);
    resume();
    expect(await refresh).toBe("superseded");
    release();
  } finally {
    resume();
    await refresh?.catch(() => undefined);
    await close();
  }
});

it("keeps a database cached until an in-flight cell save reaches the outbox", async () => {
  const { model, replica, close } = await device(fixture().transport);
  let resume!: () => void;
  const wait = new Promise<void>((resolve) => { resume = resolve; });
  try {
    await fill(model);
    const view = model.openView(first);
    const info = (await view.read(0, 0))!.info;
    view.close();
    const save = commitDatabaseCell({
      protectViewing: model.protectViewing.bind(model),
      async setCells(...args) {
        await wait;
        return model.setCells(...args);
      },
    }, first, info, true, "db-0-row", amount, 2);
    const release = await model.retainForViewing(next);
    expect(await model.refreshForViewing(next)).toBe("current");
    expect(await ids(replica)).toContain(first.databaseId);
    resume();
    await save;
    expect(await replica.read("SELECT state FROM sync_outbox")).toEqual([{ state: "queued" }]);
    release();
  } finally {
    resume();
    await close();
  }
});
