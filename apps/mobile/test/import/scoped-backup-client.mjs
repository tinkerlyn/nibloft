import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { accountKey } from "../../src/connection/types";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { pdfDownloader } from "../../src/downloads/pdf";
import { DownloadQueue } from "../../src/downloads/queue";
import { surfaceDownloaders } from "../../src/downloads/surfaces";
import { downloadWire } from "../../src/downloads/wire";
import { importApi } from "../../src/import/api";
import { ImportJobs, uuid7 } from "../../src/import/jobs";
import { ImportJournal } from "../../src/import/journal";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { readCatalogState, readFrames } from "../../src/sync/catalog";
import { connectionTransport } from "../../src/sync/wire";
import { nodeFiles, nodeSql } from "../storage/node-driver";

export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function connectDevice(local, instance, cookie, root, cleanup) {
  let catalog = { profiles: [], accounts: [] };
  const tokens = new Map();
  const requests = [];
  const connection = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => structuredClone(tokens.get(key) ?? null),
      write: async (key, value) => tokens.set(key, structuredClone(value)),
      remove: async (key) => tokens.delete(key),
    },
    transport(request) {
      const url = new URL(request.url);
      expect(url.origin).toBe(instance.issuer);
      requests.push({ method: request.method, path: url.pathname });
      return local.transport(request);
    },
    async assetTransport(request) {
      const url = new URL(request.url);
      expect(url.origin).toBe(instance.issuer);
      requests.push({ method: request.method, path: url.pathname });
      if (request.asset.kind === "binary") {
        const response = await instance.app.inject({ method: "GET", url: url.pathname + url.search, headers: request.headers });
        const ok = response.statusCode >= 200 && response.statusCode < 300;
        return {
          status: response.statusCode,
          headers: response.headers,
          body: ok ? "" : response.body,
          asset: ok
            ? {
                base64: response.rawPayload.toString("base64"),
                contentType: response.headers["content-type"],
                contentRange: response.headers["content-range"],
              }
            : undefined,
        };
      }
      if (request.asset.kind !== "import") throw new ConnectionError("invalid_request");
      const { directory, workspaceId, parentId, files, dispatch } = request.asset.upload;
      const form = new FormData();
      form.append("workspaceId", workspaceId);
      if (parentId) form.append("parentId", parentId);
      for (const [index, { name, size, hash }] of files.entries()) {
        const bytes = await readFile(join(directory, String(index)));
        expect([bytes.length, digest(bytes)]).toEqual([size, hash]);
        form.append("files", new Blob([bytes]), name);
      }
      const multipart = new Response(form);
      const body = Buffer.from(await multipart.arrayBuffer());
      await dispatch();
      return local.transport({
        ...request,
        headers: { ...request.headers, "content-type": multipart.headers.get("content-type") },
        body,
      });
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "scoped-backup-test" }),
  });
  const profile = await connection.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await connection.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await connection.completeAuthorization(handle, await instance.approve(authorizeUrl, cookie));
  const remote = connection.forAccount(identity);
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  const replica = await manager.open({ canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId });
  cleanup.push(() => replica.close());
  const engine = SyncEngine.open(replica, {
    transport: connectionTransport(connection, identity),
    randomBytes,
    now: Date.now,
    digest: async (value) => createHash("sha256").update(value).digest(),
    jitter: () => 0.5,
  });
  const database = new DatabaseModel(replica, {
    accountId: identity.userId,
    sync: engine,
    transport: databaseTransport(connection, identity),
  });
  const wire = downloadWire(connection, identity, [
    database.downloadAdapter(),
    pdfDownloader(replica, connection, identity),
    ...surfaceDownloaders(replica, connection, identity),
  ]);
  const files = nodeFiles(replica.accountDirectory);
  const downloads = new DownloadQueue(replica, {
    wire,
    now: Date.now,
    freeBytes: async () => 8 * 1024 ** 3,
    network: () => "online",
    account: () => true,
    randomId: files.randomId,
    digest: files.digest,
  });
  cleanup.push(async () => {
    downloads.stop();
    await downloads.settled();
  });
  const sync = async () => expect(await engine.sync()).toEqual({ phase: "idle" });
  await sync();
  downloads.wake();
  await downloads.settled();
  return {
    connection,
    identity,
    remote,
    replica,
    requests,
    database,
    downloads,
    sync,
    pages: async () => (await replica.readSnapshot(readFrames)).filter(({ type }) => type === "page"),
    generation: async () => (await replica.readSnapshot(readCatalogState)).watermark.incarnation,
    async importZip(archive, destination) {
      const key = accountKey(identity);
      const journal = new ImportJournal(nodeFiles(root), join(root, "imports"), key);
      const api = importApi(connection, identity, { directory: (id) => journal.directory(id) });
      const {
        data: { session },
      } = await remote.request(mobileApiPrefix + "/sessions/current");
      const context = { generation: await this.generation(), session: session.id };
      let now = Date.now();
      const jobs = new ImportJobs(key, journal, {
        ...api,
        context: async () => context,
        refresh: sync,
        now: () => now,
        key: (time) => uuid7(randomUUID(), time),
        id: randomUUID,
      });
      jobs.connected(true);
      await jobs.load();
      const id = randomUUID();
      const dir = await journal.prepare(id);
      await writeFile(join(dir, "0"), archive.bytes);
      await jobs.start(id, destination, [{ name: archive.name, size: archive.bytes.length, hash: digest(archive.bytes) }]);
      let record;
      await expect
        .poll(async () => {
          now += 5_000;
          await jobs.tick();
          record = jobs.getSnapshot().find((entry) => entry.id === id);
          return record;
        })
        .toMatchObject({ state: expect.stringMatching(/^(done|failed|review|unknown)$/) });
      return record;
    },
  };
}
