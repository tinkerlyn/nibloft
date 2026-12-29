import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { recentWindow } from "../../src/downloads/model";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { readRecoveredText, recoveryUpdate } from "../../src/document/edit/access";
import { appendDocumentUpdate } from "../../src/storage";
import { replicaMigrations } from "../../src/storage/migrations";
import { ReplicaManager } from "../../src/storage/manager";
import { finishFilePurges } from "../../src/sync/catalog";
import { databaseName } from "../../src/storage/layout";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { catalog, content, fixture, generation, hash, identity, now, page, readCatalog, space } from "./fixtures";
import type { DownloadWire } from "../../src/downloads/wire";

vi.setConfig({ testTimeout: 25_000 });

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function root() {
  const path = await mkdtemp(join(tmpdir(), "nibloft-r04-"));
  cleanup.push(() => removeTestTempDir(path));
  return path;
}
async function open(path: string, options?: Parameters<typeof fixture>[1]) {
  const f = await fixture(path, options);
  cleanup.push(f.close);
  return f;
}
async function ready(f: Awaited<ReturnType<typeof fixture>>, id: string) {
  await f.queue.pin({ kind: "page", id }, true);
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get(id)?.readiness).toEqual({ status: "ready" });
}
const readiness = (f: Awaited<ReturnType<typeof fixture>>, id: string) => f.queue.getSnapshot().pages.get(id)?.readiness;

it("space pins follow moves and new pages, without evicting any catalog frames", async () => {
  const f = await open(await root());
  await catalog(f.replica, [space(), space("outside"), page("stay"), page("leave"), page("join", "outside")]);
  await f.queue.pin({ kind: "space", id: "w" }, true);
  await f.queue.settled();
  expect(readiness(f, "leave")).toEqual({ status: "ready" });
  expect(readiness(f, "join")).toBeUndefined();
  await catalog(f.replica, [space(), space("outside"), page("stay"), page("leave", "outside"), page("join"), page("new")], "2");
  await f.queue.settled();
  expect(f.queue.getSnapshot().account).toMatchObject({ ready: 3, pages: 3 });
  expect(readiness(f, "leave")).toBeUndefined();
  expect(await f.replica.read("SELECT page_id FROM download_pages ORDER BY page_id")).toEqual(["join", "new", "stay"].map((page_id) => ({ page_id })));
  expect((await readCatalog(f.replica)).filter((entry) => entry.type === "page").map(({ id }) => id)).toEqual(["join", "leave", "new", "stay"]);
});

it("visits do not extend temporary copies while pins and unsent work survive reader cleanup on a full disk", async () => {
  const f = await open(await root());
  await catalog(f.replica, [
    space(),
    ...["old", "new", "pinned", "draft", "command", "authored"].map((id) => page(id)),
    { type: "recent", pageId: "old", order: 0, visitedAt: new Date(now - 1).toISOString() },
  ]);
  await f.queue.pin({ kind: "page", id: "pinned" }, true);
  const panes = ["old", "new", "draft", "command", "authored"].map((id) => f.queue.openReader(id));
  panes.forEach((pane) => pane.load());
  await f.queue.settled();
  expect(f.queue.getSnapshot().account.ready).toBe(6);
  await f.replica.write(function* (tx) {
    yield* appendDocumentUpdate(tx, { pageId: "draft", operationId: "edit", origin: "local", bytes: Uint8Array.of(0, 0) });
    yield* tx.run(
      { table: "sync_outbox" },
      `INSERT INTO sync_outbox(id, command, effect, generation, session, state)
      VALUES ('queued', '{"payload":{"id":"command"}}', '{}', ?, 'session', 'not_sent')`,
      [generation],
    );
  });
  const stage = await f.replica.createStaging({ authored: true });
  const authored = Uint8Array.of(8);
  await f.replica.appendStaging(stage, authored);
  await f.replica.publishBlob(stage, { hash: hash(authored), size: authored.length, owner: "authored", pendingUploadId: "upload" });
  f.tick(recentWindow - 1);
  await f.queue.recordOpen("new");
  f.disk(0);
  await f.queue.settings({ budget: 0 });
  panes.forEach((pane) => pane.close());
  f.tick(1);
  await f.queue.settled();
  expect(readiness(f, "old")).toBeUndefined();
  expect(readiness(f, "new")).toBeUndefined();
  for (const id of ["pinned", "draft", "command", "authored"]) expect((await f.queue.readDocument(id))?.body).toHaveLength(2);
  expect(await f.replica.originalPath(hash(authored))).toBeTruthy();
  expect((await readCatalog(f.replica)).filter((entry) => entry.type === "page")).toHaveLength(6);
});

it("readiness requires a verified body, manifest, every embedded file and every source page", async () => {
  const f = await open(await root());
  await catalog(f.replica, [space(), ...["quote", "source", "bad", "embedded", "file"].map((id) => page(id))]);
  const observed: string[] = [];
  const readyFileSizes: number[] = [];
  const detach = f.queue.subscribe(() => {
    const source = readiness(f, "source")?.status;
    const quote = readiness(f, "quote")?.status;
    if (quote === "ready") observed.push(source ?? "missing");
    const file = f.queue.getSnapshot().pages.get("file");
    if (file?.readiness.status === "ready") readyFileSizes.push(file.used);
  });
  await ready(f, "quote");
  await ready(f, "file");
  detach();
  expect(readyFileSizes.length).toBeGreaterThan(0);
  expect(new Set(readyFileSizes)).toEqual(new Set([content.length + 2]));
  expect(observed.length).toBeGreaterThan(0);
  expect(new Set(observed)).toEqual(new Set(["ready"]));
  await f.queue.pin({ kind: "page", id: "embedded" }, true);
  await f.queue.pin({ kind: "page", id: "bad" }, true);
  await f.queue.settled();
  expect(readiness(f, "embedded")).toEqual({ status: "incomplete", reason: "dependency_unavailable" });
  expect(readiness(f, "bad")).toEqual({ status: "incomplete", reason: "object_unavailable" });
  expect(await f.queue.readAsset("bad", "missing")).toBeNull();
  expect(f.calls.chunks).toHaveLength(3);
  await catalog(f.replica, [space(), ...["quote", "bad", "embedded"].map((id) => page(id))], "2");
  await f.queue.settled();
  expect(readiness(f, "quote")).toEqual({ status: "incomplete", reason: "dependency_unavailable" });
});

it("a corrupt original or download is rejected, and a verified replacement is fetched", async () => {
  const path = await root();
  let corrupt = true;
  let attempts = 0;
  let truncated = true;
  const wire: Partial<DownloadWire> = {
    async chunk(_request, _item, offset, length) {
      attempts++;
      if (offset === 0 && truncated) {
        truncated = false;
        return { bytes: content.subarray(0, length - 1), restart: false };
      }
      const bytes = Buffer.from(content.subarray(offset, offset + length));
      if (offset === 0 && corrupt) bytes[0] = 0;
      return { bytes, restart: false };
    },
  };
  const f = await open(path, { wire });
  await catalog(f.replica, [space(), page("file")]);
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  expect(readiness(f, "file")).toEqual({ status: "incomplete", reason: "integrity" });
  expect(await f.replica.originalPath(hash(content))).toBeNull();
  f.tick(1_000);
  await f.queue.settled();
  expect(readiness(f, "file")).toEqual({ status: "incomplete", reason: "integrity" });
  expect(await f.replica.originalPath(hash(content))).toBeNull();
  corrupt = false;
  f.tick(2_000);
  await f.queue.settled();
  expect(readiness(f, "file")).toEqual({ status: "ready" });
  const file = (await f.queue.readAsset("file", "file"))!;
  await writeFile(file, content.subarray(0, 100));
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  await f.queue.settled();
  expect((await f.files.digest(file)).hash).toBe(hash(content));
  expect(attempts).toBeGreaterThan(6);
});

it("a durable backoff observes Retry-After, while a known server change is stale until fetched", async () => {
  const f = await open(await root());
  await catalog(f.replica, [space(), page("file")]);
  const base = f.wire.manifest;
  let refuse = true;
  f.wire.manifest = async (input) => {
    if (refuse) throw new ConnectionError("throttled", { retryAfterMs: 8_000 });
    return base(input);
  };
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  // Waiting for the server's next turn is part of a download, not a problem to report.
  expect(readiness(f, "file")).toEqual({ status: "queued" });
  refuse = false;
  f.tick(7999);
  await f.queue.settled();
  expect(f.calls.manifests).toHaveLength(0);
  f.tick(1);
  await f.queue.settled();
  expect(readiness(f, "file")?.status).toBe("ready");
  const statuses: string[] = [];
  const detach = f.queue.subscribe(() => statuses.push(readiness(f, "file")?.status ?? ""));
  f.setVersion("2");
  f.tick(300_000);
  await f.queue.settled();
  detach();
  expect(statuses).toContain("stale");
  expect(readiness(f, "file")).toEqual({ status: "ready" });
  expect(await f.queue.readDocument("file")).toMatchObject({ version: "2" });
});

it("disconnecting interrupts file work, then reconnecting resumes from the staged byte offset", async () => {
  const f = await open(await root());
  await catalog(f.replica, [space(), page("file")]);
  const base = f.wire.chunk;
  let cut = true;
  f.wire.chunk = async (input, asset, offset, length) => {
    if (offset > 0 && cut) {
      cut = false;
      f.network("offline");
    }
    return base(input, asset, offset, length);
  };
  f.network("offline");
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  expect(f.calls.bodies).toHaveLength(0);
  expect(readiness(f, "file")).toEqual({ status: "queued", paused: "offline" });
  expect(await f.replica.originalPath(hash(content))).toBeNull();
  f.network("online");
  await f.queue.settled();
  expect(readiness(f, "file")).toEqual({ status: "queued", paused: "offline" });
  f.network("online");
  await f.queue.settled();
  expect(readiness(f, "file")?.status).toBe("ready");
  expect(f.calls.chunks).toEqual([0, 1024 ** 2, 1024 ** 2, 2 * 1024 ** 2]);
});

it("a full disk gives incomplete instead of publishing, and a clean removal leaves the catalog", async () => {
  const f = await open(await root());
  await catalog(f.replica, [space(), page("file")]);
  f.disk(1024 ** 3 + 4);
  await f.queue.settings({ budget: 1024 ** 3 });
  await f.queue.pin({ kind: "page", id: "file" }, true);
  await f.queue.settled();
  expect(readiness(f, "file")).toEqual({ status: "incomplete", reason: "free_space" });
  expect(f.calls.chunks).toEqual([]);
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  f.disk(2 * 1024 ** 3);
  f.tick(1_000);
  await f.queue.settled();
  expect(readiness(f, "file")?.status).toBe("ready");
  await f.queue.removeDownloads({ kind: "page", id: "file" });
  await f.queue.settled();
  expect(f.queue.getSnapshot().account.used).toBe(0);
  expect((await readCatalog(f.replica)).find((p) => p.type === "page" && p.id === "file")).toBeTruthy();
});

it("grant loss clears downloaded bytes and queued rows, and same-ID accounts and instances stay isolated", async () => {
  const path = await root();
  const a = await open(path);
  const b = await open(path, { accountId: "second" });
  await catalog(a.replica, [space(), page("file"), page("pending")]);
  await catalog(b.replica, [space(), page("file")]);
  await ready(a, "file");
  const uri = (await a.queue.readAsset("file", "file"))!;
  a.network("offline");
  await a.queue.pin({ kind: "page", id: "pending" }, true);
  b.queue.wake();
  await b.queue.settled();
  expect(b.queue.getSnapshot().account.used).toBe(0);
  expect(await b.queue.readAsset("file", "file")).toBeNull();
  a.queue.stop();
  await a.queue.settled();
  await catalog(a.replica, [space()], "2");
  await finishFilePurges(a.replica);
  expect(await a.files.exists(uri)).toBe(false);
  expect(await a.replica.read("SELECT * FROM download_pages")).toEqual([]);
  expect(await a.replica.read("SELECT * FROM download_assets")).toEqual([]);
  expect(await a.replica.read("SELECT id FROM download_pins WHERE dormant_at IS NOT NULL ORDER BY id")).toEqual([{ id: "file" }, { id: "pending" }]);
  const otherInstance = await a.manager.open({ ...identity, instanceId: "c".repeat(32) });
  expect(await otherInstance.read("SELECT * FROM download_pages")).toEqual([]);
  await otherInstance.close();
});

it("lock and sign-out fence downloads, and recovery purges them while preserving local work", async () => {
  const f = await open(await root());
  await catalog(f.replica, [space(), { ...space("personal"), kind: "account" }, page("file"), page("pending", "personal")]);
  await ready(f, "file");
  const uri = (await f.queue.readAsset("file", "file"))!;
  await f.replica.write(function* (tx) {
    yield* appendDocumentUpdate(tx, { pageId: "pending", operationId: "edit", origin: "local", bytes: recoveryUpdate("Typed offline") });
  });
  let intent = null as import("../../src/account/recovery/flow").RecoveryIntent | null;
  const recovery = new AccountRecovery(f.manager, f.account, {
    load: async () => intent,
    save: async (value) => {
      intent = value;
    },
    remove: async () => {
      intent = null;
    },
  });
  await recovery.begin("sign_out", f.replica);
  await f.queue.settled();
  expect(f.queue.getSnapshot().paused).toBe("account");
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  await expect(f.queue.pin({ kind: "page", id: "pending" }, true)).rejects.toThrow();
  f.session(false);
  expect(await recovery.finish()).toBe(false);
  expect(await f.replica.read("SELECT * FROM download_pages")).toEqual([]);
  expect(await f.files.exists(uri)).toBe(false);
  // The unsent edit is kept as the text it typed.
  expect(await f.replica.read("SELECT * FROM document_updates")).toEqual([]);
  expect(await f.replica.readSnapshot((tx) => readRecoveredText(tx, "pending"))).toBe("Typed offline");
  expect(f.calls.bodies).toEqual(["file"]);
});

it("R04 migration upgrades a live replica and its reverse leaves the pre-R04 catalog intact", async () => {
  const path = await root();
  const files = nodeFiles(path);
  const first = replicaMigrations.findIndex((migration) => migration.id === 300);
  const last = replicaMigrations.findIndex((migration) => migration.id === 301);
  expect(first).toBeGreaterThan(0);
  expect(last).toBeGreaterThan(first);
  const preceding = replicaMigrations.slice(0, first);
  const old = await new ReplicaManager(nodeSql, files, preceding).open(identity);
  // Seed the historical schema without the current catalog writer, which also writes the R05 index.
  await old.write(function* (tx) {
    for (const frame of [space(), page("existing")]) {
      yield* tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES (?, ?)", [frame.type + ":" + frame.id, JSON.stringify(frame)]);
    }
  });
  await old.close();
  const upgraded = await new ReplicaManager(nodeSql, files, replicaMigrations.slice(0, last + 1)).open(identity);
  expect(await upgraded.read("SELECT automatic, wifi, budget FROM download_settings")).toEqual([{ automatic: 1, wifi: 1, budget: null }]);
  const accounts = join(path, "accounts");
  const [partition] = await readdir(accounts);
  const dir = join(accounts, partition!);
  expect(await files.exists(join(dir, databaseName))).toBe(true);
  await upgraded.close();
  const raw = await nodeSql.open(dir);
  await raw.exec(`BEGIN;
    DROP TABLE download_fingerprints; DROP TABLE download_gc; DROP TABLE download_assets; DROP TABLE download_pages;
    DROP TABLE download_visits; DROP TABLE download_pins; DROP TABLE download_settings;
    DELETE FROM replica_migrations WHERE version > ${preceding.length};
    PRAGMA user_version = ${preceding.length}; COMMIT;`);
  await raw.close();
  const rolledBack = await new ReplicaManager(nodeSql, files, preceding).open(identity);
  expect((await readCatalog(rolledBack)).find((entry) => entry.type === "page")).toEqual(page("existing"));
  await rolledBack.close();
});

it("unpinning retains a page kept by a separate pin and a new visit cannot restart a download", async () => {
  const f = await open(await root());
  await catalog(f.replica, [space(), page("retain"), page("new")]);
  await f.queue.pin({ kind: "page", id: "retain" }, true);
  await f.queue.pin({ kind: "space", id: "w" }, true);
  await f.queue.settled();
  await f.queue.pin({ kind: "space", id: "w" }, false);
  await f.queue.settings({ budget: 0 });
  await f.queue.settled();
  expect(await f.queue.readDocument("retain")).toBeTruthy();
  expect(await f.queue.readDocument("new")).toBeNull();
  const previous = f.calls.bodies.length;
  await f.queue.recordOpen("new");
  await f.queue.settled();
  expect(f.calls.bodies).toHaveLength(previous);
  expect(readiness(f, "new")).toBeUndefined();
});

it("a signed-out account neither downloads nor exposes existing bytes", async () => {
  const f = await open(await root());
  await catalog(f.replica, [space(), page("file"), page("pending")]);
  await ready(f, "file");
  f.network("offline");
  await f.queue.pin({ kind: "page", id: "pending" }, true);
  await f.queue.settled();
  f.session(false);
  f.network("online");
  await f.queue.settled();
  expect(await f.queue.readAsset("file", "file")).toBeNull();
  expect(f.queue.getSnapshot().account.used).toBe(0);
  expect(f.calls.bodies).toEqual(["file"]);
});
