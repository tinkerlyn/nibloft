import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { catalogSpace } from "../../../server/test/fixtures/mobile-catalog.ts";
import { Client, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { ConnectionError, apiError } from "../../src/connection/errors";
import { PageActions } from "../../src/page-actions/edits";
import { mobileCatalogRevisionsSchema } from "../../src/reuse/contracts";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const stop = [];
afterEach(async () => {
  for (const close of stop.splice(0).reverse()) await close();
});

export async function fixture(env = {}) {
  const app = await makeApp(undefined, env);
  const owner = await setupAdmin(app);
  const anon = new Client(app);
  const space = await catalogSpace(owner, "Page controls");
  const root = await mkdtemp(join(tmpdir(), "nibloft-page-actions-"));
  stop.push(async () => {
    await app.close();
    app.db.$client.close();
    await rm(app.config.dataDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });
  const files = nodeFiles(root);
  const manager = new ReplicaManager(nodeSql, files);
  let time = Date.now();

  async function open(browser = owner, independent = false, hooks = {}) {
    const activeFiles = independent ? nodeFiles(join(root, randomUUID())) : files;
    let storage = independent ? new ReplicaManager(nodeSql, activeFiles) : manager;
    let headers = bearer((await signInDevice(anon, browser)).access_token);
    const identity = { canonicalOrigin: "https://localhost:3000", instanceId: "0".repeat(32), accountId: await browser.id() };
    let online = true;
    let loseReply = false;
    let sidebarAvailable = true;
    let pageActionsAvailable = hooks.extended === true;
    const coverUploads = [];
    const prepareCalls = [];
    const storageChecks = [];
    const dispatches = [];
    const replies = [];
    const revisionRequests = [];
    const bulkRequests = [];
    const statuses = [];
    /** One authorized request to a full path, answered as the connection client's `RequestResult`. */
    async function call(method, path, body, extraHeaders) {
      if (!online) throw new ConnectionError("offline");
      const response = await anon.request(method, path, body, { ...headers, ...extraHeaders });
      statuses.push(response.statusCode);
      if (response.statusCode !== 200) throw apiError(response.statusCode, response.json());
      return { status: 200, notModified: false, data: response.json() };
    }
    async function request(method, path, body, extraHeaders) {
      if (!online) throw new ConnectionError("offline");
      const response = await anon.request(method, "/api/mobile/v1" + path, body, { ...headers, ...extraHeaders });
      statuses.push(response.statusCode);
      if (response.statusCode !== 200) throw apiError(response.statusCode, response.json());
      return response.json();
    }
    const services = {
      transport: {
        session: async () => (await request("GET", "/sessions/current")).session.id,
        sidebarProjection: () => true,
        supportsSidebarCommands: () => sidebarAvailable,
        supportsPageAction: () => pageActionsAvailable,
        lifecycleRevisions: () => hooks.extended === true,
        coverRevisions: () => hooks.extended === true,
        async prepareCover(pageId, context, draft, stage, signal, operationId) {
          prepareCalls.push(pageId);
          if (hooks.prepareCover) return hooks.prepareCover(call, pageId, context, draft, stage, signal, operationId);
          const { generation } = context;
          if (hooks.beforePrepare) await hooks.beforePrepare(signal);
          if (hooks.failPrepare) throw hooks.failPrepare;
          if (draft.kind === "photo")
            return request("POST", "/covers/photo?" + new URLSearchParams({ pageId, incarnation: generation }), { source: draft.source, id: draft.id });
          coverUploads.push({ pageId, hash: stage.hash });
          const boundary = "nibloft-test-cover";
          const body = Buffer.concat([
            Buffer.from(
              `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${draft.filename}"\r\nContent-Type: ${draft.contentType}\r\n\r\n`,
            ),
            await readFile(stage.path),
            Buffer.from(`\r\n--${boundary}--\r\n`),
          ]);
          const upload = () =>
            request("POST", "/covers/upload?" + new URLSearchParams({ pageId, incarnation: generation }), body, {
              "content-type": "multipart/form-data; boundary=" + boundary,
            });
          if (hooks.fillCoverDrafts) {
            hooks.fillCoverDrafts = false;
            for (let n = 0; n < 16; n++) await upload();
          }
          const result = await upload();
          await hooks.afterPrepare?.(result, signal);
          return result;
        },
        async checkStorage(workspaceId) {
          storageChecks.push(workspaceId);
          await hooks.checkStorage?.(workspaceId, call);
        },
        snapshot: (cursor, _session, version) =>
          request("GET", "/catalog/snapshot?sidebarVersion=" + version + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")),
        changes: (body) => {
          if (hooks.failPullAfterCover && dispatches.flat().some(({ type }) => type === "page.setCover")) throw new ConnectionError("offline");
          if (hooks.failPullAfterDelete && dispatches.flat().some(({ type }) => type === "page.deletePermanently")) throw new ConnectionError("offline");
          return request("POST", "/catalog/changes", { ...body, ...(hooks.extended && { extendedRevisions: true }) });
        },
        catalogRevisions: async (ids) => {
          bulkRequests.push(ids);
          const reply = await request("POST", "/catalog/revisions", { ids, ...(hooks.extended && { extendedRevisions: true }) });
          return mobileCatalogRevisionsSchema.parse(hooks.bulk ? hooks.bulk(reply) : reply);
        },
        trash: async (cursor) => {
          const reply = await request("GET", "/catalog/trash" + (cursor ? "?cursor=" + encodeURIComponent(JSON.stringify(cursor)) : ""));
          return hooks.trash ? hooks.trash(reply) : reply;
        },
        personal: hooks.personal ? { support: () => ({ stream: false }) } : undefined,
        commands: async (body) => {
          await hooks.beforeCommands?.(body);
          if (hooks.failCommandsOnce) {
            hooks.failCommandsOnce = false;
            throw new ConnectionError("unauthorized", { delivery: "unsent" });
          }
          dispatches.push(body.commands);
          const result = await request("POST", "/commands", body);
          replies.push(result.outcomes);
          if (loseReply) {
            loseReply = false;
            throw new ConnectionError("timeout");
          }
          return hooks.commandReply ? hooks.commandReply(result) : result;
        },
        revisions: async (id, _session, field) => {
          revisionRequests.push({ id, field });
          const read = () => request("GET", "/commands/revisions?id=" + encodeURIComponent(id) + (field ? "&field=" + field : ""));
          return hooks.revision ? hooks.revision(id, field, read) : read();
        },
      },
      digest: async (value) => createHash("sha256").update(value).digest(),
      randomBytes,
      now: () => time,
      jitter: () => 0.5,
      coverPreparationAllowed: () => hooks.coverPreparationAllowed ?? true,
      coverPreparationFinished: hooks.coverPreparationFinished,
    };
    let replica = await storage.open(identity);
    let engine = SyncEngine.open(replica, services);
    stop.push(() => replica.close());
    if (hooks.personal) vi.spyOn(engine.personal, "pull").mockImplementation(hooks.personal);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    return {
      get engine() {
        return engine;
      },
      get replica() {
        return replica;
      },
      get edits() {
        return PageActions.for(engine);
      },
      dispatches,
      coverUploads,
      prepareCalls,
      storageChecks,
      files: activeFiles,
      identity,
      get storage() {
        return storage;
      },
      replies,
      revisionRequests,
      bulkRequests,
      statuses,
      advance(ms) {
        time += ms;
      },
      enablePageActions() {
        pageActionsAvailable = true;
      },
      disablePageActions() {
        pageActionsAvailable = false;
      },
      disableSidebar() {
        sidebarAvailable = false;
      },
      close: () => replica.close(),
      disconnect() {
        online = false;
      },
      reconnect() {
        online = true;
        time += 60_000;
      },
      loseNextReply() {
        loseReply = true;
      },
      async rotateSession() {
        headers = bearer((await signInDevice(anon, browser)).access_token);
        return engine.signedIn();
      },
      async reopen(restored = false) {
        await replica.close();
        if (restored) {
          await activeFiles.remove((await activeFiles.root()) + "/install-id");
          storage = new ReplicaManager(nodeSql, activeFiles);
        }
        replica = await storage.open(identity);
        engine = SyncEngine.open(replica, services);
      },
    };
  }
  const database = app.db.$client;
  return { app, owner, space, open, database };
}
