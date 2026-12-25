import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { DatabaseReplica } from "../../src/database/model/replica";
import { databaseTransport } from "../../src/database/model/wire";
import { refreshAfter } from "../../src/downloads/model";
import { DownloadQueue } from "../../src/downloads/queue";
import { downloadWire } from "../../src/downloads/wire";
import { replicaMigrations } from "../../src/storage/migrations";
import { follow, fixture, ok, upload } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it("downloads a never-opened favorite's properties, keeps them offline, and replays its authored edit once", async () => {
  const f = await fixture(cleanup);
  const workspaceId = await f.browser.personalWorkspace();
  const { database } = ok(await f.browser.post("/api/databases", { workspaceId, parentId: null, title: "Reports" }));
  const db = "/api/databases/" + database.id;
  const { property: amount } = ok(await f.browser.post(db + "/properties", { type: "number", name: "Amount", config: {} }));
  const { row } = ok(await f.browser.post(db + "/rows", { title: "Favorite report", values: { [amount.id]: 2 } }));
  const { row: sibling } = ok(await f.browser.post(db + "/rows", { title: "Unselected report" }));
  ok(await f.browser.put("/api/favorites/" + row.id, {}));
  const credentials = await f.connect();
  const { client, identity } = credentials;
  const first = await f.open(credentials);
  expect(await first.engine.sync()).toEqual({ phase: "idle" });
  expect(await first.replica.read("SELECT * FROM database_selections")).toEqual([]);

  const requests = [];
  const connection = {
    getSnapshot: () => client.getSnapshot(),
    async pinAccount(id) {
      const account = await client.pinAccount(id);
      return {
        ...account,
        request(path, options) {
          requests.push(new URL(path, identity.issuer));
          return account.request(path, options);
        },
      };
    },
  };
  let elapsed = 0;
  const makeQueue = (replica, wire, network) => {
    const queue = new DownloadQueue(replica, {
      wire,
      now: () => Date.now() + elapsed,
      freeBytes: async () => 8 * 1024 ** 3,
      randomId: () => crypto.randomUUID(),
      network,
      account: () => true,
      digest: async () => {
        throw new Error("No attachment expected");
      },
    });
    cleanup.push(async () => {
      queue.stop();
      await queue.settled();
    });
    return queue;
  };
  const wire = downloadWire(connection, identity);
  const queue = makeQueue(first.replica, wire, () => "online");
  const pin = { kind: "page", id: row.id };
  const source = { databaseId: database.id };
  const selected = { ...source, rowId: row.id };
  await queue.pin(pin, true);
  await queue.settled();
  expect(await queue.readDocument(row.id)).toBeTruthy();
  expect(queue.getSnapshot().pages.get(row.id).readiness).toEqual({ status: "incomplete", reason: "dependency_unavailable" });

  wire.bodies = new Map(wire.bodies).set("database", new DatabaseReplica(first.replica, databaseTransport(connection, identity)).downloadAdapter());
  queue.wake();
  await queue.settled();
  expect(queue.getSnapshot().pages.get(row.id).readiness).toEqual({ status: "ready" });
  expect(queue.getSnapshot().pins.map(({ kind, id }) => ({ kind, id }))).toEqual([pin]);
  const projections = requests.filter(({ pathname }) => pathname.includes("/database/"));
  expect(projections.map(({ searchParams }) => Object.fromEntries(searchParams))).toEqual([{ databaseId: database.id, rowId: row.id }]);
  expect(requests.some(({ search }) => search.includes(sibling.id))).toBe(false);
  expect(await first.replica.read("SELECT database_id, row_scope FROM database_selections")).toEqual([{ database_id: database.id, row_scope: row.id }]);
  expect(await first.replica.read("SELECT subject FROM database_frames WHERE kind = 'row'")).toEqual([{ subject: row.id }]);
  const window = (opened) => opened.model.openView(source, { rowPageId: row.id });
  const firstView = window(first);
  expect((await firstView.readRowWindow(row.id)).rows[0].row.values[amount.id]).toBe(2);
  firstView.close();

  f.instance.setOffline(true);
  const id = await first.model.setCells(selected, row.id, { [amount.id]: 17 });
  const pending = await first.replica.read("SELECT * FROM sync_outbox");
  expect(pending).toMatchObject([{ id, state: "queued" }]);
  const kept = (replica) => replica.read("SELECT body FROM download_pages WHERE page_id = ?", [row.id]);
  const cachedBody = await kept(first.replica);
  expect(cachedBody).toHaveLength(1);
  queue.stop();
  await queue.settled();
  await first.replica.close();

  const reopened = await f.open(credentials);
  const reopenedWire = downloadWire(connection, identity, [new DatabaseReplica(reopened.replica, databaseTransport(connection, identity)).downloadAdapter()]);
  let network = "offline";
  const offline = makeQueue(reopened.replica, reopenedWire, () => network);
  offline.wake();
  await offline.settled();
  expect(await offline.readDocument(row.id)).toBeNull();
  expect(await kept(reopened.replica)).toEqual(cachedBody);
  expect(offline.getSnapshot().pages.get(row.id).readiness).toEqual({ status: "ready" });
  expect(await reopened.replica.read("SELECT * FROM sync_outbox")).toEqual(pending);
  const view = window(reopened);
  try {
    expect((await view.readRowWindow(row.id)).rows[0].row.values[amount.id]).toBe(17);
    f.instance.setOffline(false);
    const { property: notes } = ok(await f.browser.post(db + "/properties", { type: "text", name: "Notes", config: {} }));
    ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [notes.id]: "Added while offline" } }));
    elapsed += refreshAfter;
    network = "online";
    offline.environmentChanged();
    await offline.settled();
    expect((await view.readRowWindow(row.id)).rows[0].row.values).toMatchObject({
      [amount.id]: 17,
      [notes.id]: "Added while offline",
    });
    expect(await reopened.replica.read("SELECT * FROM sync_outbox")).toEqual(pending);
    expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
    expect(await offline.readDocument(row.id)).toBeTruthy();
    expect(f.calls.flatMap(({ request }) => request.commands)).toMatchObject([{ id, payload: { values: { [amount.id]: 17 } } }]);
    expect((await view.readRowWindow(row.id)).rows[0].row.values[amount.id]).toBe(17);
    expect(ok(await f.browser.get(db + "/rows/" + row.id)).row.values).toMatchObject({
      [amount.id]: 17,
      [notes.id]: "Added while offline",
    });
    expect(
      requests
        .filter(({ pathname }) => pathname.includes("/database/"))
        .every(({ searchParams }) => searchParams.get("databaseId") === database.id && searchParams.get("rowId") === row.id),
    ).toBe(true);
    expect(requests.some(({ search }) => search.includes(sibling.id))).toBe(false);
  } finally {
    view.close();
  }
}, 60_000);

it.each([303, 304])("upgrades from R04/%i with a pinned row, a verified original and an unsent cell edit", async (last) => {
  const f = await fixture(cleanup);
  const workspaceId = await f.browser.personalWorkspace();
  const { database } = ok(await f.browser.post("/api/databases", { workspaceId, parentId: null, title: "Reports" }));
  const db = "/api/databases/" + database.id;
  const { property: amount } = ok(await f.browser.post(db + "/properties", { type: "number", name: "Amount", config: {} }));
  const { property: files } = ok(await f.browser.post(db + "/properties", { type: "file", name: "Evidence", config: {} }));
  const { row } = ok(await f.browser.post(db + "/rows", { title: "Pinned report", values: { [amount.id]: 2 } }));
  const attachment = await upload(f.browser, row.id, "evidence.txt");
  ok(await f.browser.patch(db + "/rows/" + row.id, { values: { [files.id]: [attachment] } }));
  ok(await f.browser.put("/api/favorites/" + row.id, {}));
  const credentials = await f.connect();
  const old = await f.open(credentials, undefined, replicaMigrations.slice(0, replicaMigrations.findIndex(({ id }) => id === last) + 1));
  expect(await old.engine.sync()).toEqual({ phase: "idle" });
  const selected = { databaseId: database.id, rowId: row.id };
  await follow(old.model, selected);

  const { client, identity } = credentials;
  const wire = downloadWire(client, identity);
  const [{ generation }] = await old.replica.read("SELECT watermark->>'incarnation' AS generation FROM sync_catalog");
  const request = { pageId: row.id, generation, signal: new AbortController().signal };
  const body = await wire.bodies.get("document").fetch(request);
  const [original] = await wire.manifest(request);
  expect(original).toMatchObject({ id: attachment.id, size: Buffer.byteLength(attachment.name) });
  const bytes = Buffer.from(attachment.name);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(original.hash);
  const stage = await old.replica.createStaging();
  await old.replica.appendStaging(stage, bytes);
  const completed = Date.now() - 10_000;
  await old.replica.publishBlob(stage, { hash: original.hash, size: original.size, owner: "download:" + row.id }, function* (tx) {
    yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('page',?)", [row.id]);
    yield* tx.run(
      { table: "download_pages" },
      `INSERT INTO download_pages(page_id,kind,generation,version,body,bytes,required_assets,manifest,checked_at)
       VALUES (?,'document',?,?,?,?,?,1,?)`,
      [row.id, generation, body.version, body.bytes, body.bytes.length, JSON.stringify(body.requiredAssets), completed],
    );
    yield* tx.run({ table: "download_assets" }, "INSERT INTO download_assets(page_id,asset_id,hash,size,verified) VALUES (?,?,?,?,1)", [
      row.id, attachment.id, original.hash, original.size,
    ]);
    if (last === 304) yield* tx.run({ table: "download_pages" }, "UPDATE download_pages SET completed_at = ? WHERE page_id = ?", [completed, row.id]);
  });
  f.instance.setOffline(true);
  const commandId = await old.model.setCells(selected, row.id, { [amount.id]: 17 });
  const readPending = (replica) => replica.read("SELECT * FROM sync_outbox WHERE id = ?", [commandId]);
  const pending = await readPending(old.replica);
  expect(pending).toMatchObject([{ id: commandId, state: "queued" }]);
  await old.replica.close();

  const current = await f.open(credentials);
  const currentWire = downloadWire(client, identity, [current.model.downloadAdapter()]);
  const chunks = vi.spyOn(currentWire, "chunk");
  let online = false;
  const queue = new DownloadQueue(current.replica, {
    wire: currentWire,
    now: Date.now,
    freeBytes: async () => 8 * 1024 ** 3,
    randomId: () => crypto.randomUUID(),
    network: () => online ? "online" : "offline",
    account: () => true,
    digest: async (path) => {
      const bytes = await readFile(path);
      return { hash: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
    },
  });
  cleanup.push(async () => {
    queue.stop();
    await queue.settled();
  });
  queue.wake();
  await queue.settled();
  expect(await current.replica.read("SELECT id FROM replica_migrations WHERE id BETWEEN 303 AND 305 ORDER BY version")).toEqual([
    { id: 303 }, { id: 304 }, { id: 305 },
  ]);
  expect(await readPending(current.replica)).toEqual(pending);
  expect(queue.getSnapshot().pins.map(({ kind, id }) => ({ kind, id }))).toEqual([{ kind: "page", id: row.id }]);
  expect(queue.getSnapshot().pages.get(row.id)).toMatchObject({
    protectedWork: true,
    copy: { updatedAt: last === 304 ? completed : null, readiness: { status: "ready" } },
  });
  expect(await queue.readAsset(row.id, attachment.id)).toBeNull();
  expect(await readFile(await current.replica.originalPath(original.hash))).toEqual(bytes);

  const view = current.model.openView({ databaseId: database.id }, { rowPageId: row.id });
  try {
    expect((await view.readRowWindow(row.id)).rows[0].row.values[amount.id]).toBe(17);
    f.instance.setOffline(false);
    online = true;
    queue.environmentChanged();
    expect(await current.engine.sync()).toEqual({ phase: "idle" });
    expect(await current.engine.sync()).toEqual({ phase: "idle" });
    await queue.settled();
    expect(f.calls.flatMap(({ request }) => request.commands)).toMatchObject([{ id: commandId, payload: { values: { [amount.id]: 17 } } }]);
    expect(ok(await f.browser.get(db + "/rows/" + row.id)).row.values).toMatchObject({ [amount.id]: 17, [files.id]: [attachment] });
    expect((await view.readRowWindow(row.id)).rows[0].row.values[amount.id]).toBe(17);
    expect(await readFile(await queue.readAsset(row.id, attachment.id))).toEqual(bytes);
    expect(chunks).not.toHaveBeenCalled();
    expect(await current.replica.read("SELECT owner, hash FROM replica_blob_owners WHERE hash = ?", [original.hash])).toEqual([
      { owner: "download:" + row.id, hash: original.hash },
    ]);
    expect(await current.replica.read("SELECT count(*) AS count FROM sync_outbox WHERE id = ? AND state IN ('queued','sent')", [commandId])).toEqual([{ count: 0 }]);
  } finally {
    view.close();
  }
}, 120_000);
