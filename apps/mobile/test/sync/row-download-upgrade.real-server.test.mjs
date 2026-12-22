import { createHash, randomBytes } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { DownloadQueue } from "../../src/downloads/queue";
import { downloadWire } from "../../src/downloads/wire";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { SyncEngine } from "../../src/sync";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { cells, follow, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

it("retains a pinned row and its offline edit through upgrade, pane closure and a lost reply, then releases the unpinned copy", async () => {
  const { f, credentials, transport, selection, workspaceId, row, route, kinds } = await cells(cleanup);
  const { client, identity } = credentials;
  const amount = kinds.number[0].id;
  const root = makeTestTempDir("nibloft-row-upgrade-");
  cleanup.push(() => removeTestTempDir(root));
  const files = nodeFiles(root);
  const start = replicaMigrations.findIndex(({ id }) => id === 502);
  expect(replicaMigrations.slice(start, start + 3).map(({ id }) => id)).toEqual([502, 1002, 302]);
  const old = await new ReplicaManager(nodeSql, files, replicaMigrations.slice(0, start)).open({
    canonicalOrigin: identity.issuer,
    accountId: identity.userId,
    instanceId: identity.instanceId,
  });
  cleanup.push(() => old.close());
  const sync = SyncEngine.open(old, {
    transport,
    now: Date.now,
    randomBytes,
    digest: async (bytes) => createHash("sha256").update(bytes).digest(),
  });
  const model = new DatabaseModel(old, { accountId: identity.userId, sync, transport: databaseTransport(client, identity) });
  expect(await sync.sync()).toEqual({ phase: "idle" });
  await follow(model, selection);
  f.instance.setOffline(true);
  const id = await model.setCells(selection, row.id, { [amount]: 17 });
  await old.write(function* (tx) {
    // The released client did not record relation metadata on cell edits.
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET effect = json_remove(effect, '$.twinProperties') WHERE id = ?", [id]);
    yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins VALUES ('page', ?, NULL)", [row.id]);
    yield* tx.run(
      { table: "download_pages" },
      `INSERT INTO download_pages(page_id,kind,generation,version,body,bytes,manifest,checked_at)
       SELECT ?, 'document', generation, '1', x'0000', 2, 1, ? FROM sync_outbox WHERE id = ?`,
      [row.id, Date.now(), id],
    );
  });
  const pending = await old.read("SELECT * FROM sync_outbox");
  expect(pending).toMatchObject([{ id, state: "queued" }]);
  await old.close();

  const upgraded = await f.open(credentials, root);
  const { replica } = upgraded;
  function offlineQueue(replica) {
    const queue = new DownloadQueue(replica, {
      wire: downloadWire(client, identity),
      now: Date.now,
      freeBytes: async () => 8 * 1024 ** 3,
      randomId: files.randomId,
      network: () => "offline",
      account: () => true,
      digest: files.digest,
    });
    const close = async () => {
      queue.stop();
      await queue.settled();
    };
    cleanup.push(close);
    queue.wake();
    return { queue, close };
  }
  const { queue: downloads, close } = offlineQueue(replica);
  const pin = { kind: "page", id: row.id };
  const release = await upgraded.model.retainForViewing(selection);
  const reader = downloads.openReader(row.id);
  const pane = upgraded.model.openView(selection, { rowPageId: row.id });
  try {
    expect((await pane.readRowWindow(row.id)).rowProperties.view).toBe("all");
    await upgraded.model.setRowPropertiesView(selection, row.id, workspaceId, "filled");
    await downloads.settled();
    expect(downloads.getSnapshot().pins).toMatchObject([pin]);
    await downloads.pin(pin, false);
  } finally {
    pane.close();
    reader.close();
    release();
  }
  await downloads.settled();
  await expect(downloads.removeDownloads(pin)).rejects.toMatchObject({ reason: "unsent" });
  const kept = (store) => store.read("SELECT body FROM download_pages WHERE page_id = ?", [row.id]);
  expect(await downloads.readDocument(row.id)).toBeNull();
  expect(await kept(replica)).toEqual([{ body: Uint8Array.of(0, 0) }]);
  expect(await replica.read("SELECT * FROM sync_outbox")).toEqual(pending);
  f.instance.setOffline(false);
  f.dropReply();
  expect(await upgraded.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(f.calls[0].request.commands).toMatchObject([{ id, payload: { values: { [amount]: 17 } } }]);
  await downloads.settled();
  expect((await downloads.readDocument(row.id))?.body).toEqual(Uint8Array.of(0, 0));
  await close();
  await replica.close();

  f.skew(30_000);
  const restored = await f.open(credentials, root);
  const { queue: resumed } = offlineQueue(restored.replica);
  await resumed.settled();
  expect(await resumed.readDocument(row.id)).toBeNull();
  expect(await kept(restored.replica)).toEqual([{ body: Uint8Array.of(0, 0) }]);
  const view = restored.model.openView(selection, { rowPageId: row.id });
  try {
    const window = await view.readRowWindow(row.id);
    expect(window.rowProperties.view).toBe("filled");
    expect(window.rows[0].row.values[amount]).toBe(17);
  } finally {
    view.close();
  }
  expect(await restored.engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toEqual([f.calls[0], f.calls[0]]);
  expect(await restored.engine.readNotSent()).toEqual([]);
  await resumed.settled();
  expect(await resumed.readDocument(row.id)).toBeNull();
  expect(ok(await f.browser.get(route)).row.values[amount]).toBe(17);
}, 60_000);
