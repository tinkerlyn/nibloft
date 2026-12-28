import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createFilePage } from "../../../server/src/file-pages.ts";
import { fileStore } from "../../../server/src/files.ts";
import { patchPolicy } from "../../../server/src/policy.ts";
import { storageUsage } from "../../../server/src/storage-quota.ts";
import { stageSurfaceArchive } from "../../../server/src/surface-export.ts";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { accountKey } from "../../src/connection/types";
import { DatabaseReplica } from "../../src/database/model/replica";
import { databaseTransport } from "../../src/database/model/wire";
import { checkKeys, databaseSchema, importApi } from "../../src/import/api";
import { mapCsv, readCsv } from "../../src/import/csv";
import { ImportJobs, fileUndoAvailable, uuid7 } from "../../src/import/jobs";
import { ImportJournal } from "../../src/import/journal";
import { SurfaceInkSync, strokeItems } from "../../src/ink/sync/surface";
import { inkTransports } from "../../src/ink/sync/transport";
import { ReplicaManager } from "../../src/storage/manager";
import { replaceCatalog } from "../../src/sync/catalog";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const cleanup = [];
vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture() {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const tokens = new Map();
  let catalog = { profiles: [], accounts: [] };
  let loseReply = false;
  const hooks = {};
  const sent = [];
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
    transport: (request) => (hooks.request ? hooks.request(request, () => local.transport(request)) : local.transport(request)),
    async assetTransport(request) {
      if (request.asset.kind === "binary") {
        const url = new URL(request.url);
        expect(url.origin).toBe(instance.issuer);
        const response = await instance.app.inject({ method: "GET", url: url.pathname + url.search, headers: request.headers });
        const ok = response.statusCode >= 200 && response.statusCode < 300;
        return {
          status: response.statusCode,
          headers: response.headers,
          body: ok ? "" : response.body,
          asset: ok ? { base64: response.rawPayload.toString("base64"), contentType: response.headers["content-type"] } : undefined,
        };
      }
      const { directory, workspaceId, parentId, files, dispatch } = request.asset.upload;
      const boundary = "import-server-test";
      const field = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
      const parts = [Buffer.from(field("workspaceId", workspaceId) + (parentId ? field("parentId", parentId) : ""))];
      for (const [index, { name, size, hash }] of files.entries()) {
        parts.push(
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        );
        const copy = await readFile(join(directory, String(index)));
        if (copy.length !== size || createHash("sha256").update(copy).digest("hex") !== hash) {
          throw new ConnectionError("storage", { delivery: "unsent", serverCode: "import_copy_changed" });
        }
        parts.push(copy, Buffer.from("\r\n"));
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      const body = Buffer.concat(parts);
      await dispatch();
      const forward = (bytes = body) =>
        local.transport({
          ...request,
          headers: { ...request.headers, "content-type": "multipart/form-data; boundary=" + boundary, "content-length": String(bytes.length) },
          body: bytes,
        });
      const response = hooks.upload ? await hooks.upload(body, forward) : await forward();
      sent.push({ key: request.headers["idempotency-key"], generation: request.headers["x-nibloft-generation"], result: JSON.parse(response.body) });
      if (loseReply && response.status === 200) {
        loseReply = false;
        throw new ConnectionError("timeout", { delivery: "unknown" });
      }
      return response;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "import-test" }),
  });
  const profile = await connection.connectServer(instance.issuer);
  const root = await mkdtemp(join(tmpdir(), "nibloft-import-server-"));
  cleanup.push(() => removeTestTempDir(root));
  let now = Date.now();

  async function signIn(cookie) {
    const { handle, authorizeUrl } = await connection.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
    const identity = await connection.completeAuthorization(handle, await instance.approve(authorizeUrl, cookie));
    const remote = connection.forAccount(identity);
    const {
      data: { session },
    } = await remote.request(mobileApiPrefix + "/sessions/current");
    const {
      data: { watermark },
    } = await remote.request(mobileApiPrefix + "/catalog/snapshot");
    const context = { generation: watermark.incarnation, session: session.id };
    const journal = () => new ImportJournal(nodeFiles(root), join(root, identity.userId), accountKey(identity));
    const api = importApi(connection, identity, {
      directory: (id) => journal().directory(id),
      readCsv: async (id) => nodeFiles(root).readText(join(journal().directory(id), "0")),
    });
    const ops = { ...api, context: async () => context, refresh: async () => {}, now: () => now, key: (time) => uuid7(randomUUID(), time), id: randomUUID };
    return {
      context,
      api,
      remote,
      identity,
      journal,
      async open(driver = journal(), writeContext = context) {
        const jobs = new ImportJobs(accountKey(identity), driver, { ...ops, context: async () => writeContext });
        jobs.connected(true);
        await jobs.load();
        return jobs;
      },
      async surfaceReader(databaseId) {
        const manager = new ReplicaManager(nodeSql, nodeFiles(join(root, "surface-replica")));
        const replica = await manager.open({ canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId });
        cleanup.push(() => replica.close());
        const { data: snapshot } = await remote.request(mobileApiPrefix + "/catalog/snapshot");
        expect(snapshot.nextCursor).toBeNull();
        await replaceCatalog(replica, session.id, snapshot.watermark, snapshot.entries, Date.now());
        const databases = new DatabaseReplica(replica, databaseTransport(connection, identity));
        const selection = { databaseId };
        await databases.follow(selection);
        expect(await databases.refresh(selection)).toBe("current");
        const { surfaces } = inkTransports(connection, identity, async () => context.generation);
        return async (id) => {
          const ink = new SurfaceInkSync(replica, id, surfaces);
          await ink.sync();
          return ink.getSnapshot();
        };
      },
      async stage(sources) {
        const id = randomUUID();
        const stage = await journal().prepare(id);
        const files = [];
        for (const [index, [name, content]] of sources.entries()) {
          await writeFile(join(stage, String(index)), content);
          files.push({ name, size: Buffer.byteLength(content), hash: createHash("sha256").update(content).digest("hex") });
        }
        return { id, files, stage };
      },
    };
  }
  return {
    browser,
    instance,
    source: local.instances[1],
    root,
    sent,
    hooks,
    signIn,
    turn: () => {
      now += 5_000;
    },
    dropReply: () => {
      loseReply = true;
    },
    pageCounts(parent) {
      return instance.app.db.$client
        .prepare("SELECT title, count(*) AS count FROM pages WHERE parent_id = ? AND deleted_at IS NULL GROUP BY title ORDER BY title")
        .all(parent);
    },
  };
}

function ok(response) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

async function enableTypedPages(browser) {
  ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true, file: true } }));
}

async function exportedWorkspace(f) {
  const { app, cookie } = f.source;
  const browser = new Client(app);
  browser.cookie = cookie;
  await enableTypedPages(browser);
  const workspaceId = await browser.personalWorkspace();
  const userId = await browser.id();
  const root = await browser.createPage(workspaceId, "Course");
  const { page: notebook } = ok(await browser.post("/api/pages", { workspaceId, parentId: root, pageType: "notebook", title: "Lecture", linkInParent: false }));
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: root, title: "Materials" }));
  const { row: whiteboard } = ok(await browser.post(`/api/databases/${database.id}/rows`, { title: "Board", pageType: "whiteboard" }));
  const surfaces = JSON.parse(await readFile(new URL("../fixtures/page-types/surfaces.json", import.meta.url), "utf8"));
  const ink = surfaces.notebook.fullLastPage.items.find(({ type }) => type === "stroke").payload.data;
  const transform = [1, 0, 0, 1, 12, 4];
  const notebookManifest = ok(await browser.get(`/api/pages/${notebook.id}/surface`));
  const firstSheet = notebookManifest.scopes[0].id;
  const secondSheet = randomUUID();
  const strokeId = randomUUID();
  async function mutate(manifest, mutations) {
    const response = await browser.post(`/api/pages/${manifest.pageId}/surface/ops`, {
      operations: [{ ...manifest.epoch, opId: randomUUID(), baseSeq: manifest.seq, mutations }],
    });
    expect(ok(response).results).toMatchObject([{ outcome: "applied" }]);
  }
  await mutate(notebookManifest, [
    { op: "addScope", scope: { id: secondSheet, kind: "sheet", order: "a1", height: 1414.25, paper: { kind: "grid", spacing: 20 } } },
    {
      op: "create",
      item: { id: randomUUID(), scopeId: firstSheet, type: "text", order: "a1", payload: { x: 1, y: 2, text: "Lecture", size: 15, color: "default" } },
    },
    { op: "create", item: { id: strokeId, scopeId: firstSheet, type: "stroke", order: "a0", payload: { data: ink, transform } } },
    {
      op: "create",
      item: { id: randomUUID(), scopeId: secondSheet, type: "sticky", order: "a0", payload: { rect: [1, 2, 64, 64], text: "Second sheet", color: "yellow" } },
    },
  ]);
  await mutate(ok(await browser.get(`/api/pages/${whiteboard.id}/surface`)), [
    {
      op: "create",
      item: {
        id: randomUUID(),
        scopeId: whiteboard.id,
        type: "shape",
        order: "a0",
        payload: { shape: "rect", rect: [1, 2, 3, 4], stroke: { width: 2, color: "red" } },
      },
    },
  ]);
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
  const attachment = {
    id: randomUUID(),
    filename: "Source.pdf",
    size: pdf.length,
    mimeType: "application/pdf",
    sha256: createHash("sha256").update(pdf).digest("hex"),
  };
  await fileStore(app.config.dataDir).putBuffer(attachment.id, pdf, attachment.mimeType);
  const file = await createFilePage(app.db, app.config.dataDir, {
    workspaceId,
    parentId: database.id,
    kind: "row",
    id: randomUUID(),
    title: "PDF",
    attachment,
    userId,
  });
  const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZEAAAAASUVORK5CYII=", "base64");
  const boundary = "import-source-image";
  const form = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="Illustration.png"\r\nContent-Type: image/png\r\n\r\n`),
    picture,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const { attachment: image } = ok(await browser.post(`/api/pages/${root}/attachments`, form, { "content-type": "multipart/form-data; boundary=" + boundary }));
  ok(
    await browser.put(`/api/pages/${root}/content`, {
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "pageLink", attrs: { pageId: notebook.id, title: notebook.title } },
              { type: "text", text: " and " },
              { type: "pageLink", attrs: { pageId: whiteboard.id, title: whiteboard.title } },
              { type: "text", text: " and " },
              { type: "pageLink", attrs: { pageId: file.id, title: "PDF" } },
            ],
          },
          { type: "image", attrs: { src: image.url, alt: "Illustration" } },
          { type: "fileQuote", attrs: { attachmentId: attachment.id, page: 0, quote: "PDF excerpt" } },
        ],
      },
    }),
  );
  const zip = await browser.get(`/api/workspaces/${workspaceId}/export`);
  expect(zip.statusCode).toBe(200);
  const standalone = join(f.root, "Lecture.nibloft-surface.json");
  stageSurfaceArchive(app.db, userId, notebook.id, standalone);
  return {
    zip: zip.rawPayload,
    standalone: await readFile(standalone),
    ids: [root, notebook.id, database.id, whiteboard.id, file.id, attachment.id, image.id, firstSheet, secondSheet, strokeId],
    pdf,
    picture,
    ink,
    transform,
  };
}

async function terminalJob(f, jobs, id) {
  let row;
  await expect
    .poll(async () => {
      f.turn();
      await jobs.tick();
      row = jobs.getSnapshot().find((record) => record.id === id);
      return row?.state;
    }, { timeout: 30_000 })
    .toMatch(/^(done|failed)$/);
  return row;
}

it("imports a mixed export through the device session and reopens its pages, rows, ink, and assets", async () => {
  const f = await fixture();
  const source = await exportedWorkspace(f);
  await enableTypedPages(f.browser);
  const workspaceId = await f.browser.personalWorkspace();
  const owner = await f.signIn(f.instance.cookie);
  const jobs = await owner.open();
  const mixed = await owner.stage([["Course.zip", source.zip]]);
  f.dropReply();
  await jobs.start(mixed.id, { workspaceId, parentId: null }, mixed.files);
  const restarted = await owner.open();
  expect(await terminalJob(f, restarted, mixed.id)).toMatchObject({ state: "done", job: { report: { pages: 2, databases: 1, rows: 2, files: 2, links: 3 } } });
  expect(f.sent).toHaveLength(2);
  expect(f.sent[1]).toEqual(f.sent[0]);

  const standalone = await owner.stage([["Lecture.nibloft-surface.json", source.standalone]]);
  const db = f.instance.app.db.$client;
  const find = (title) =>
    db
      .prepare("SELECT id, parent_id AS parentId, page_type AS pageType FROM pages WHERE workspace_id = ? AND title = ? AND deleted_at IS NULL")
      .all(workspaceId, title);
  const [course] = find("Course");
  const [database] = find("Materials");
  expect(database.parentId).toBe(course.id);
  await restarted.start(standalone.id, { workspaceId, parentId: database.id }, standalone.files);
  const row = await terminalJob(f, restarted, standalone.id);
  expect(row).toMatchObject({ state: "done", job: { report: { pages: 0, databases: 0, rows: 1 } } });
  expect(fileUndoAvailable(row.job)).toBe(true);

  const lectures = find("Lecture");
  expect(lectures).toHaveLength(2);
  const lecture = lectures.find(({ parentId }) => parentId === course.id);
  const importedRow = lectures.find(({ parentId }) => parentId === database.id);
  const [board] = find("Board");
  const [pdf] = find("PDF");
  expect(board).toMatchObject({ parentId: database.id, pageType: "whiteboard" });
  expect(pdf).toMatchObject({ parentId: database.id, pageType: "file" });
  const readSurface = await owner.surfaceReader(database.id);
  for (const notebook of [lecture, importedRow]) {
    const { manifest, scopes, items } = await readSurface(notebook.id);
    expect(manifest, `Notebook under ${notebook.parentId}`).toMatchObject({ pageId: notebook.id, pageType: "notebook" });
    expect(scopes).toMatchObject([
      { kind: "sheet", order: "a0" },
      { kind: "sheet", order: "a1", paper: { kind: "grid", spacing: 20 }, height: 1414.25 },
    ]);
    expect(items.filter(({ scopeId }) => scopeId === scopes[0].id)).toMatchObject([
      { type: "stroke", payload: { data: source.ink, transform: source.transform } },
      { type: "text", payload: { text: "Lecture" } },
    ]);
    expect(items.filter(({ scopeId }) => scopeId === scopes[1].id)).toMatchObject([{ type: "sticky", payload: { text: "Second sheet" } }]);
    expect([...items, ...scopes].every(({ id }) => !source.ids.includes(id))).toBe(true);
    expect(strokeItems(items, scopes[0].id)).toMatchObject([{ payload: { data: source.ink, transform: source.transform } }]);
  }
  const boardBody = await readSurface(board.id);
  expect(boardBody.scopes).toMatchObject([{ id: board.id, kind: "board" }]);
  expect(boardBody.items).toMatchObject([{ scopeId: board.id, type: "shape", payload: { rect: [1, 2, 3, 4] } }]);

  const content = JSON.stringify(ok(await f.browser.get(`/api/pages/${course.id}/content`)).content);
  for (const id of [lecture.id, board.id, pdf.id]) expect(content).toContain(id);
  for (const [pageId, mediaType, bytes] of [
    [pdf.id, "application/pdf", source.pdf],
    [course.id, "image/png", source.picture],
  ]) {
    const query = new URLSearchParams({ pageId, incarnation: owner.context.generation });
    const { data: manifest } = await owner.remote.request(mobileApiPrefix + "/assets/manifest?" + query);
    const asset = manifest.pages[0].assets.find((value) => value.mediaType === mediaType);
    expect(asset).toMatchObject({ size: bytes.length });
    const copied = await owner.remote.getSmallAsset(asset.downloadUrl);
    expect(Buffer.from(copied.base64, "base64")).toEqual(bytes);
    expect(content).toContain(asset.id);
  }
  for (const id of source.ids) expect(content).not.toContain(id);

  await restarted.undo(standalone.id);
  expect(restarted.getSnapshot().find(({ id }) => id === standalone.id)).toMatchObject({ job: { undone: true }, undoCounts: { trashed: 1 } });
  expect(find("Lecture")).toEqual([lecture]);
}, 120_000);

it("refuses a stale generation, an unsupported surface version, a viewer, and quota without publishing anything", async () => {
  const f = await fixture();
  const source = await exportedWorkspace(f);
  await enableTypedPages(f.browser);
  const workspaceId = await f.browser.personalWorkspace();
  const parentId = await f.browser.createPage(workspaceId, "Import destination");
  const destination = { workspaceId, parentId };
  const pageCount = () => f.instance.app.db.$client.prepare("SELECT count(*) FROM pages").pluck().get();
  const owner = await f.signIn(f.instance.cookie);
  const jobs = await owner.open();
  const staleJobs = await owner.open(owner.journal(), { ...owner.context, generation: randomBytes(16).toString("hex") });
  const stale = await owner.stage([["Lecture.nibloft-surface.json", source.standalone]]);
  await staleJobs.start(stale.id, destination, stale.files);
  const attempt = staleJobs.getSnapshot()[0];
  expect(attempt).toMatchObject({ state: "review", reason: "generationChanged" });
  expect(f.pageCounts(parentId)).toEqual([]);

  const viewer = await inviteUser(f.instance.app, f.browser, { name: "Reader", email: "reader@import.test", password: "A fixture password" });
  ok(await f.browser.put(`/api/pages/${parentId}/shares`, { userId: await viewer.id(), role: "viewer" }));
  const readOnly = await f.signIn(viewer.cookie);
  await expect(readOnly.api.submit(attempt, new AbortController().signal, () => {})).rejects.toMatchObject({
    code: "identity_mismatch",
    details: { delivery: "unsent" },
  });
  const denied = await readOnly.open();
  const upload = await readOnly.stage([["Course.zip", source.zip]]);
  await denied.start(upload.id, destination, upload.files);
  expect(denied.getSnapshot()[0]).toMatchObject({ state: "failed", reason: "permission" });
  expect(await readOnly.api.status(workspaceId, new AbortController().signal)).toBeNull();
  expect(f.pageCounts(parentId)).toEqual([]);
  const before = pageCount();

  const archive = JSON.parse(source.standalone);
  const unsupported = await owner.stage([["Lecture.nibloft-surface.json", JSON.stringify({ ...archive, version: 42 })]]);
  await jobs.start(unsupported.id, destination, unsupported.files);
  expect(await terminalJob(f, jobs, unsupported.id)).toMatchObject({
    state: "failed",
    job: { errorCode: "unsupported_surface_version", report: { pages: 0, rows: 0 } },
  });
  expect(f.pageCounts(parentId)).toEqual([]);
  expect(pageCount()).toBe(before);

  const quota = { kind: "instance" };
  patchPolicy(f.instance.app.db, quota, 0, { limits: { storageBytes: source.pdf.length - 1 } });
  const mixed = await owner.stage([["Course.zip", source.zip]]);
  await jobs.start(mixed.id, destination, mixed.files);
  expect(await terminalJob(f, jobs, mixed.id)).toMatchObject({
    state: "failed",
    job: { errorCode: "storage_limit", report: { pages: 0, databases: 0, rows: 0, files: 0 } },
  });
  expect(f.pageCounts(parentId)).toEqual([]);
  expect(pageCount()).toBe(before);
  expect(f.instance.app.db.$client.prepare("SELECT count(*) FROM attachments").pluck().get()).toBe(0);
  expect(storageUsage(f.instance.app.db, quota)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  for await (const stored of fileStore(f.instance.dataDir).list()) expect(stored).toBeUndefined();
}, 120_000);

it("replays a lost reply once, rejects a viewer and a different session, reports a partial error, and undoes both pages", async () => {
  const f = await fixture();
  const space = await f.browser.personalWorkspace();
  const parent = await f.browser.createPage(space, "Import destination");
  const owner = await f.signIn(f.instance.cookie);
  const jobs = await owner.open();
  const stage = await owner.stage([
    ["first.md", "First import"],
    ["broken.docx", "This is not a Word document"],
  ]);
  f.dropReply();
  await jobs.start(stage.id, { workspaceId: space, parentId: parent }, stage.files);
  const request = jobs.getSnapshot()[0];
  expect(request).toMatchObject({ state: "sending", reason: "offline" });
  f.turn();
  const restarted = await owner.open();
  await restarted.tick();
  expect(f.sent).toHaveLength(2);
  expect(f.sent[0]).toEqual(f.sent[1]);
  await expect
    .poll(async () => {
      f.turn();
      await restarted.tick();
      return restarted.getSnapshot()[0]?.state;
    }, { timeout: 30_000 })
    .toBe("done");
  const finished = restarted.getSnapshot()[0];
  expect(finished.job.report.details.unreadable).toEqual([expect.objectContaining({ where: "broken.docx" })]);
  expect(f.pageCounts(parent).map(({ count }) => count)).toEqual([1, 1]);

  const viewer = await inviteUser(f.instance.app, f.browser, { name: "Reader", email: "reader@import.test", password: "A fixture password" });
  const viewerId = (await viewer.get("/api/auth/me")).json().user.id;
  const grant = await f.browser.put(`/api/pages/${parent}/shares`, { userId: viewerId, role: "viewer" });
  expect(grant.statusCode, grant.body).toBe(200);
  const readOnly = await f.signIn(viewer.cookie);
  const denied = await readOnly.open();
  const source = await readOnly.stage([["forbidden.md", "No write access"]]);
  await denied.start(source.id, { workspaceId: space, parentId: parent }, source.files);
  expect(denied.getSnapshot()[0]).toMatchObject({ state: "failed", reason: "permission" });
  expect(await readOnly.api.status(space, new AbortController().signal)).toBeNull();

  // A new authorization for the same user cannot replay the previous session's receipt.
  const second = await f.signIn(f.instance.cookie);
  expect(second.context.session).not.toBe(owner.context.session);
  await expect(second.api.submit(request, new AbortController().signal, () => {})).rejects.toMatchObject({ details: { serverCode: "import_session_changed" } });
  // Keep the accepted job via the new session and undo it with a new receipt.
  const refreshed = await second.open();
  await refreshed.undo(stage.id);
  expect(refreshed.getSnapshot()[0]).toMatchObject({ job: { undone: true }, undoCounts: { trashed: 2 } });
  expect(f.pageCounts(parent)).toEqual([]);
}, 120_000);

it("previews CSV columns with the authorized metadata and creates the same rows and columns as the web importer", async () => {
  const f = await fixture();
  const space = await f.browser.personalWorkspace();
  const result = await f.browser.post("/api/databases", { workspaceId: space, title: "Tasks" });
  expect(result.statusCode, result.body).toBe(200);
  const id = result.json().database.id;
  const owner = await f.signIn(f.instance.cookie);
  const jobs = await owner.open();
  const schema = await databaseSchema(owner.remote, id, false, new AbortController().signal);
  const title = schema.properties.find(({ type }) => type === "title").name;
  const csv = `Done;${title};Cost;Note;Note\nYes;First;€3,50;Hello;Duplicate\nNo;Second;€2;World;Duplicate`;
  const parsed = readCsv(csv);
  expect(mapCsv(parsed.rows, schema.properties, true).map(({ target }) => target?.type)).toEqual(["checkbox", "title", "currency", "text", undefined]);
  const source = await owner.stage([["tasks.csv", csv]]);
  await jobs.start(source.id, { workspaceId: space, parentId: id, databaseId: id }, source.files, true);
  expect(jobs.getSnapshot()[0]).toMatchObject({ state: "done", csv: { imported: 2, createdColumns: ["Done", "Cost", "Note"], ignoredColumns: ["Note"] } });
  expect(f.pageCounts(id).map(({ title }) => title)).toEqual(["First", "Second"]);
  const updated = await databaseSchema(owner.remote, id, false, new AbortController().signal);
  expect(updated.properties).toEqual(
    expect.arrayContaining([
      { name: "Done", type: "checkbox" },
      { name: "Cost", type: "currency" },
      { name: "Note", type: "text" },
    ]),
  );

  const second = await owner.stage([["more.csv", `${title};Skip\nThird;spare`]]);
  await jobs.start(second.id, { workspaceId: space, parentId: id, databaseId: id }, second.files, false);
  expect(jobs.getSnapshot().find(({ id }) => id === second.id)).toMatchObject({ csv: { imported: 1, createdColumns: [], ignoredColumns: ["Skip"] } });
  await f.browser.patch("/api/pages/" + id, { locked: true });
  const locked = await owner.stage([["locked.csv", `${title}\nLocked`]]);
  await jobs.start(locked.id, { workspaceId: space, parentId: id, databaseId: id }, locked.files, true);
  expect(jobs.getSnapshot().find(({ id }) => id === locked.id)).toMatchObject({ state: "failed", reason: "permission" });
}, 120_000);

it("replays cut uploads at three byte offsets and imports each page exactly once", async () => {
  const f = await fixture();
  const space = await f.browser.personalWorkspace();
  const parent = await f.browser.createPage(space, "Import destination");
  const owner = await f.signIn(f.instance.cookie);
  const jobs = await owner.open();
  const stage = await owner.stage([
    ["first.md", "# First\n" + "a".repeat(20_000)],
    ["second.md", "# Second\n" + "b".repeat(20_000)],
  ]);
  const destination = { workspaceId: space, parentId: parent };
  for (const [index, fraction] of [0.01, 0.5, 0.999].entries()) {
    f.hooks.upload = async (bytes, forward) => {
      await forward(bytes.subarray(0, Math.floor(fraction * bytes.length))).catch(() => undefined);
      throw new ConnectionError("offline", { delivery: "unknown" });
    };
    if (index === 0) await jobs.start(stage.id, destination, stage.files);
    else {
      f.turn();
      await jobs.tick();
    }
    expect(jobs.getSnapshot()[0]).toMatchObject({ state: "sending", possiblySent: true });
  }
  delete f.hooks.upload;
  const restarted = await owner.open();
  await expect
    .poll(async () => {
      f.turn();
      await restarted.tick();
      return restarted.getSnapshot()[0]?.state;
    }, { timeout: 30_000 })
    .toBe("done");
  expect(f.pageCounts(parent)).toEqual([
    { title: "First", count: 1 },
    { title: "Second", count: 1 },
  ]);
}, 180_000);

it.each(["shorter", "same size"])(
  "refuses a %s staged copy before upload",
  async (damage) => {
    const f = await fixture();
    const space = await f.browser.personalWorkspace();
    const parent = await f.browser.createPage(space, "Import destination");
    const owner = await f.signIn(f.instance.cookie);
    const jobs = await owner.open();
    const staged = await owner.stage([["note.md", "Original"]]);
    const copy = join(staged.stage, "0");
    if (damage === "shorter") await truncate(copy, 4);
    else await writeFile(copy, "Modified");
    await jobs.start(staged.id, { workspaceId: space, parentId: parent }, staged.files);
    expect(jobs.getSnapshot()[0]).toMatchObject({ state: "failed", reason: "damagedCopy", possiblySent: false });
    expect(f.sent).toEqual([]);
    expect(f.pageCounts(parent)).toEqual([]);
  },
  30_000,
);

it("reports an unknown outcome when a stopped CSV upload already created rows", async () => {
  const f = await fixture();
  const space = await f.browser.personalWorkspace();
  const created = await f.browser.post("/api/databases", { workspaceId: space, title: "Rows" });
  const databaseId = created.json().database.id;
  const owner = await f.signIn(f.instance.cookie);
  const jobs = await owner.open();
  const title = (await databaseSchema(owner.remote, databaseId, false, new AbortController().signal)).properties.find((p) => p.type === "title").name;
  const source = await owner.stage([["records.csv", `${title}\nAda`]]);
  let accepted;
  let reply;
  const applied = new Promise((resolve) => {
    accepted = resolve;
  });
  const hold = new Promise((resolve) => {
    reply = resolve;
  });
  f.hooks.request = async (request, forward) => {
    const response = await forward();
    if (request.method === "POST" && request.url.endsWith("/import")) {
      accepted();
      await hold;
    }
    return response;
  };
  const submit = jobs.start(source.id, { workspaceId: space, parentId: databaseId, databaseId }, source.files);
  await applied;
  try {
    await jobs.cancel(source.id);
  } finally {
    reply();
    await submit;
  }
  expect(jobs.getSnapshot()[0]).toMatchObject({ state: "unknown", reason: "cancelledUnknown" });
  expect(f.pageCounts(databaseId)).toEqual([{ title: "Ada", count: 1 }]);
}, 120_000);

it("replays an accepted upload after the write recording the reply is interrupted", async () => {
  const f = await fixture();
  const space = await f.browser.personalWorkspace();
  const parent = await f.browser.createPage(space, "Import destination");
  const owner = await f.signIn(f.instance.cookie);
  const journal = owner.journal();
  const save = journal.save.bind(journal);
  journal.save = async (row) => {
    if (row.state === "processing") throw new Error("Stopped before writing the reply.");
    await save(row);
  };
  const jobs = await owner.open(journal);
  const stage = await owner.stage([
    ["first.md", "# First"],
    ["second.md", "# Second"],
  ]);
  await expect(jobs.start(stage.id, { workspaceId: space, parentId: parent }, stage.files)).rejects.toThrow("Could not save an import.");
  const restarted = await owner.open();
  expect(restarted.getSnapshot()[0]).toMatchObject({ state: "sending", possiblySent: true });
  await expect
    .poll(async () => {
      f.turn();
      await restarted.tick();
      return restarted.getSnapshot()[0]?.state;
    }, { timeout: 30_000 })
    .toBe("done");
  expect(f.sent).toHaveLength(2);
  expect(f.sent[0]).toEqual(f.sent[1]);
  expect(f.pageCounts(parent)).toEqual([
    { title: "First", count: 1 },
    { title: "Second", count: 1 },
  ]);
}, 120_000);

it("keeps the keys of a CSV file, once, and refuses one with a key that is used, with its line", async () => {
  const f = await fixture();
  const { browser } = f;
  const space = await browser.personalWorkspace();
  const database = async (title) => ok(await browser.post("/api/databases", { workspaceId: space, parentId: null, title })).database.id;
  const column = async (id, body) => ok(await browser.post(`/api/databases/${id}/properties`, body)).property.id;
  const [projects, tasks] = [await database("Projects"), await database("Tasks")];
  const key = await column(projects, { name: "Key", type: "text" });
  const ref = await column(tasks, { name: "ID", type: "unique_id" });
  const project = await column(tasks, { name: "Project", type: "relation", config: { databaseId: projects } });
  ok(await browser.post(`/api/databases/${projects}/rows`, { title: "Website", values: { [key]: "WEB" } }));
  ok(await browser.put(`/api/databases/${tasks}/properties/${ref}/meaning`, { numberBy: { relationPropertyId: project, keyPropertyId: key } }));
  const owner = await f.signIn(f.instance.cookie);
  const { signal } = new AbortController();
  const kept = async () =>
    ok(await browser.get(`/api/databases/${tasks}`))
      .database.rows.map((row) => [row.title, row.keys?.[ref] ?? null])
      .sort();
  const schema = await databaseSchema(owner.remote, tasks, true, signal);
  expect(schema.role).toBe("full");

  const csv = "ID,Project,Summary\nWEB-7,Website,Header\n,Website,Footer";
  expect(await checkKeys(owner.remote, tasks, csv, signal)).toEqual({ columns: ["ID"], kept: 1, without: 1, problems: [] });
  expect(await kept()).toEqual([]);
  const jobs = await owner.open();
  const file = await owner.stage([["tasks.csv", csv]]);
  const destination = { workspaceId: space, parentId: tasks, databaseId: tasks };
  // The answer is lost: the same job goes out again and nothing is imported twice.
  let lose = true;
  f.hooks.request = async (request, send) => {
    const response = await send();
    if (lose && request.url.endsWith("/import")) {
      lose = false;
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    return response;
  };
  await jobs.start(file.id, destination, file.files, true, true);
  expect(jobs.getSnapshot()[0]).toMatchObject({ state: "sending", keepKeys: true });
  f.turn();
  await jobs.tick();
  expect(jobs.getSnapshot()[0]).toMatchObject({ state: "done", csv: { imported: 2, keptKeys: 1, createdColumns: [] } });
  expect(await kept()).toEqual([
    ["Footer", "WEB-8"],
    ["Header", "WEB-7"],
  ]);
  // The preview names the columns as the server used them.
  expect(mapCsv(readCsv(csv).rows, schema.properties, true, true).map(({ target }) => target?.name)).toEqual(["ID", "Project", schema.properties.find((p) => p.type === "title").name]);

  const again = "ID,Project,Summary\nWEB-20,Website,New\nWEB-7,Website,Copy\nAPP-1,Website,Foreign";
  const { problems } = await checkKeys(owner.remote, tasks, again, signal);
  expect(problems).toEqual([
    { key: "WEB-7", problem: "taken", column: "ID", line: 3 },
    { key: "APP-1", problem: "project", column: "ID", line: 4 },
  ]);
  const refused = await owner.stage([["more.csv", again]]);
  await jobs.start(refused.id, destination, refused.files, true, true);
  const failed = jobs.getSnapshot().find(({ id }) => id === refused.id);
  expect(failed).toMatchObject({ state: "failed", errorCode: "keys_refused", refusedKeys: { total: 2, rows: problems } });
  expect(await kept()).toHaveLength(2);

  // Somebody who may only edit isn't asked, and can't keep keys: a changed app gets the browser's refusal.
  const editor = await inviteUser(f.instance.app, browser, { name: "Editor", email: "editor@example.test", password: "editor-password" });
  ok(await browser.put(`/api/pages/${tasks}/shares`, { userId: await editor.id(), role: "editor" }));
  const device = await f.signIn(editor.cookie);
  expect((await databaseSchema(device.remote, tasks, true, signal)).role).toBe("editor");
  await expect(checkKeys(device.remote, tasks, csv, signal)).rejects.toMatchObject({ details: { status: 403, serverCode: "keys_need_full" } });
});
