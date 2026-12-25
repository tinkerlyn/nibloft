import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import yazl from "yazl";
import { timeOrderedId } from "../src/audit.js";
import { readContent, setProsemirrorJSON, writeInitialContent } from "../src/collab.js";
import { attachments, databaseViews, pages, pageSnapshots, workspaceMembers } from "../src/db/schema.js";
import * as fileAssets from "../src/file-page-assets.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { recordSnapshot } from "../src/history.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { commandReceipts } from "../src/mobile/commands/store.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { nextImportCompletion, upload } from "./mobile-content-admin-fixtures.js";
import { bearer, PATH, signInDevice } from "./mobile-session-helpers.js";

const content = "/api/mobile/v1/content";
const doc = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let auth: Record<string, string>;
let space: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  auth = bearer((await signInDevice(anon, admin)).access_token);
  space = await admin.personalWorkspace();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response;
}
function json(response: LightMyRequestResponse) {
  return ok(response).json();
}
function error(response: LightMyRequestResponse, status: number, code: string) {
  expect(response.statusCode, response.body).toBe(status);
  expect(response.json().error).toBe(code);
}
function headers(token = auth) {
  return { ...token, "x-nibloft-generation": mobileGeneration(app.db), "idempotency-key": timeOrderedId() };
}
function get(url: string, token = auth) {
  return anon.request("GET", url, undefined, token);
}
function deviceAttachment(id: string) {
  return `/api/mobile/v1/assets/download?id=${id}&incarnation=${mobileGeneration(app.db)}`;
}
async function member() {
  const browser = await inviteUser(app, admin, { name: "Reader", email: "reader@example.test", password: "example-reader-password" });
  return { browser, userId: await browser.id(), token: bearer((await signInDevice(anon, browser)).access_token) };
}

async function share(pageId: string, userId: string, role: "editor" | "viewer") {
  ok(await admin.put(`/api/pages/${pageId}/shares`, { userId, role }));
}
const page = (id: string) => app.db.select().from(pages).where(eq(pages.id, id)).get()!;
const database = async () => json(await admin.post("/api/databases", { workspaceId: space, title: "Test database" })).database.id as string;
const rowTemplate = async (id: string) => json(await admin.post(`/api/databases/${id}/templates`, {})).template.id as string;
async function pageTemplate() {
  const id = await admin.createPage(space, "Template");
  ok(await admin.patch(`/api/pages/${id}`, { template: true }));
  return id;
}
function oldVersion(id: string) {
  recordSnapshot(app.db, id, { content: doc("Earlier version"), force: true });
  return app.db.select({ id: pageSnapshots.id }).from(pageSnapshots).where(eq(pageSnapshots.pageId, id)).get()!.id;
}

async function interleaveAtFileCopy(templateId: string) {
  const fileId = randomUUID();
  const store = fileStore(app.config.dataDir);
  await store.putBuffer(fileId, Buffer.from("body"), "text/plain");
  app.db.insert(attachments).values({ id: fileId, pageId: templateId, filename: "note.txt", size: 4, mimeType: "text/plain" }).run();

  const targets: string[] = [];
  let release!: () => void;
  const bothCopying = new Promise<void>((resolve) => {
    release = resolve;
  });
  const copy = store.copy.bind(store);
  vi.spyOn(store, "copy").mockImplementation(async (source, target) => {
    targets.push(target);
    if (targets.length === 2) release();
    // Both requests must pass the initial receipt lookup before either can finish copying.
    await bothCopying;
    return copy(source, target);
  });
  return async () => {
    expect(targets).toHaveLength(2);
    const sizes = await Promise.all(targets.map((target) => store.size(target)));
    expect(sizes.filter((size) => size === 4)).toHaveLength(1);
    expect(sizes.filter((size) => size === null)).toHaveLength(1);
  };
}

it.each(["create page", "apply page", "create row"] as const)("replays overlapping template requests that %s with one effect", async (operation) => {
  const target = operation === "create row" ? await database() : await admin.createPage(space, "Destination");
  const templateId = operation === "create row" ? await rowTemplate(target) : await pageTemplate();
  const files = await interleaveAtFileCopy(templateId);
  let request: () => Promise<LightMyRequestResponse>;
  const key = headers();
  if (operation === "create page") {
    request = () => anon.post(content + "/templates/pages", { workspaceId: space, parentId: target, templateId, linkInParent: false }, key);
  } else if (operation === "apply page") {
    await admin.createPage(space, "Template child", templateId);
    request = () => anon.post(content + "/templates/apply", { id: target, templateId }, key);
  } else {
    request = () => anon.post(`${content}/templates/rows?databaseId=${target}`, { templateId, title: "New row" }, key);
  }
  const [first, second] = (await Promise.all([request(), request()])).map(json);
  expect(first).toEqual(second);
  const copies = app.db
    .select()
    .from(pages)
    .where(eq(pages.parentId, target))
    .all()
    .filter((p) => p.id !== templateId);
  expect(copies).toHaveLength(1);
  await files();
});

it("inserts an online receipt without replacing an earlier result", async () => {
  const { session } = json(await get(PATH + "/current"));
  const actor = { userId: await admin.id(), sessionId: session.id, incarnation: mobileGeneration(app.db) };
  const id = timeOrderedId();
  const store = commandReceipts(app.db, actor);
  const first = { online: { ok: true } };
  store.insert(id, Date.now(), "first", first);
  expect(() => store.insert(id, Date.now(), "second", { online: { ok: false } })).toThrow();
  expect(store.read(id)).toEqual({ payloadHash: "first", outcome: JSON.stringify(first) });
});

it("keeps a history revision through a browser save of observed content and detects a real edit", async () => {
  const id = await admin.createPage(space, "Document");
  const versionId = oldVersion(id);
  const editor = await app.collab.openDirectConnection(id);
  try {
    await editor.transact((live) => setProsemirrorJSON(live, doc("Observed browser edit")));
    const { revision } = json(await get(`${content}/history?id=${id}`));
    const updatedAt = page(id).updatedAt.getTime();
    await editor.disconnect();
    expect(page(id).updatedAt.getTime()).toBeGreaterThan(updatedAt);
    expect(readContent(null, app.db, id)).toEqual(doc("Observed browser edit"));
    expect(json(await get(`${content}/history?id=${id}`)).revision).toBe(revision);
    const restore = (base: string) => anon.post(content + "/history/restore", { id, versionId, revision: base }, headers());
    const restored = json(await restore(revision));
    writeInitialContent(app.db, id, doc("Later content edit"));
    error(await restore(restored.revision), 409, "history_revision_changed");
    expect(readContent(null, app.db, id)).toEqual(doc("Later content edit"));
  } finally {
    await editor.disconnect();
  }
});

it.each(["restore", "create page", "apply page", "create row"] as const)("replays %s after a lock and rechecks access after unsharing", async (operation) => {
  const { userId, token } = await member();
  const destination = operation === "create row" ? await database() : await admin.createPage(space, "Destination");
  await share(destination, userId, "editor");
  let url: string;
  let input: object;
  if (operation === "restore") {
    const versionId = oldVersion(destination);
    const { revision } = json(await get(`${content}/history?id=${destination}`, token));
    url = content + "/history/restore";
    input = { id: destination, versionId, revision };
  } else if (operation === "create row") {
    url = `${content}/templates/rows?databaseId=${destination}`;
    input = { templateId: await rowTemplate(destination) };
  } else {
    const templateId = await pageTemplate();
    await share(templateId, userId, "viewer");
    if (operation === "create page") {
      url = content + "/templates/pages";
      input = { workspaceId: space, parentId: destination, templateId, linkInParent: false };
    } else {
      url = content + "/templates/apply";
      input = { id: destination, templateId };
    }
  }

  const key = headers(token);
  const submit = () => anon.post(url, input, key);
  const result = json(await submit());
  const lockedId = result.page?.id ?? result.row?.id ?? destination;
  ok(await admin.patch(`/api/pages/${lockedId}`, { locked: true }));
  const replay = json(await submit());
  // Row retries reproject the live row under current access, including its current edit timestamp.
  if (operation === "create row") expect(replay.row.id).toBe(result.row.id);
  else expect(replay).toEqual(result);
  expect((await admin.delete(`/api/pages/${destination}/shares/${userId}`)).statusCode).toBe(200);
  error(await submit(), 404, "not_found");
});

async function zip(entries: Record<string, string>) {
  const archive = new yazl.ZipFile();
  for (const [name, text] of Object.entries(entries)) archive.addBuffer(Buffer.from(text), name);
  archive.end();
  const buffers: Buffer[] = [];
  for await (const chunk of archive.outputStream) buffers.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(buffers);
}
it.each(["synced block", "page title"] as const)("rechecks an exported %s outside the archive after the PDF is staged", async (kind) => {
  const { browser, userId, token } = await member();
  const source = await admin.createPage(space, "Source for block");
  const root = await admin.createPage(space, "Exported page");
  if (kind === "synced block") {
    const { id: block } = json(await admin.post(`/api/pages/${source}/synced-blocks`, { content: doc("Referenced text").content }));
    writeInitialContent(app.db, root, { type: "doc", content: [{ type: "syncedBlock", attrs: { sourceId: block } }] });
  } else {
    writeInitialContent(app.db, root, { type: "doc", content: [{ type: "paragraph", content: [
      { type: "text", text: "Before" },
      { type: "pageLink", attrs: { pageId: source, title: "Source for block" } },
      { type: "text", text: "after" },
    ] }] });
  }
  await share(root, userId, "viewer");
  await share(source, userId, "viewer");
  const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
  const attachment = {
    id: randomUUID(),
    filename: "staged.pdf",
    mimeType: "application/pdf" as const,
    size: pdf.length,
    sha256: createHash("sha256").update(pdf).digest("hex"),
  };
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
  await fileStore(app.config.dataDir).putBuffer(attachment.id, pdf);
  await createFilePage(app.db, app.config.dataDir, {
    id: randomUUID(),
    workspaceId: space,
    parentId: root,
    kind: "page",
    title: "PDF",
    userId: await admin.id(),
    attachment,
  });
  ok(await browser.get(`/api/pages/${source}`));
  const verify = fileAssets.verifyOriginalPdf;
  const revoke = vi.spyOn(fileAssets, "verifyOriginalPdf").mockImplementation(async (...args) => {
    await verify(...args);
    if (kind === "synced block") ok(await admin.delete(`/api/pages/${source}/shares/${userId}`));
    else ok(await admin.delete(`/api/pages/${source}`));
  });
  const result = await get(`/api/pages/${root}/export`, token);
  if (kind === "synced block") error(result, 404, "not_found");
  else {
    const archive = await yauzl.fromBufferPromise(ok(result).rawPayload, { lazyEntries: true });
    const markdown: Buffer[] = [];
    for await (const entry of archive.eachEntry()) {
      if (entry.fileName === "Exported page.md") {
        for await (const chunk of await archive.openReadStreamPromise(entry)) markdown.push(chunk);
      }
    }
    expect(Buffer.concat(markdown).toString()).toContain("Before after");
    expect(Buffer.concat(markdown).toString()).not.toContain("Source for block");
  }
  expect(revoke).toHaveBeenCalledOnce();
  ok(await browser.get(`/api/pages/${root}`));
});

it("keeps titles of mention targets outside the iPad export page budget", async () => {
  const root = await admin.createPage(space, "Exported page");
  app.db.$client.prepare(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5001)
    INSERT INTO pages (id, workspace_id, title)
    SELECT 'mention-limit-' || i, ?, 'Linked ' || i FROM n
  `).run(space);
  writeInitialContent(app.db, root, { type: "doc", content: [{ type: "paragraph", content:
    Array.from({ length: 5001 }, (_, index) => ({
      type: "pageLink", attrs: { pageId: `mention-limit-${index + 1}`, title: `Linked ${index + 1}` },
    })),
  }] });
  const result = ok(await get(`/api/pages/${root}/export`));
  const archive = await yauzl.fromBufferPromise(result.rawPayload, { lazyEntries: true });
  const markdown: Buffer[] = [];
  for await (const entry of archive.eachEntry()) {
    expect(entry.fileName).toBe("Exported page.md");
    for await (const chunk of await archive.openReadStreamPromise(entry)) markdown.push(chunk);
  }
  expect(Buffer.concat(markdown).toString()).toContain("Linked 5001");
});

it("rejects publication when the imported page loses edit access during attachment staging", async () => {
  const { browser, userId, token } = await member();
  const original = await admin.createPage(space, "Import destination");
  const movedTo = await admin.createPage(space, "Viewer-only destination");
  await share(original, userId, "editor");
  await share(movedTo, userId, "viewer");

  const store = fileStore(app.config.dataDir);
  const put = store.putFile.bind(store);
  let stagedId: string | undefined;
  let moveStatus: number | undefined;
  const move = vi.spyOn(store, "putFile").mockImplementationOnce(async (id, ...args) => {
    const size = await put(id, ...args);
    stagedId = id;
    const imported = app.db.select({ id: pages.id }).from(pages).where(eq(pages.title, "Imported")).get()!;
    moveStatus = (await admin.post(`/api/pages/${imported.id}/move`, { parentId: movedTo })).statusCode;
    return size;
  });
  const source = upload(
    space,
    await zip({ "Imported.md": "# Imported\n\nBody to guard ![alt](Imported/asset.png)", "Imported/asset.png": "sample PNG bytes" }),
    original,
    false,
    "source.zip",
  );
  const completion = nextImportCompletion(app);
  const { job } = json(await anon.post("/api/import/files", source.body, { ...headers(token), ...source.headers }));
  expect(job.status).toBe("running");
  await completion;
  expect(move).toHaveBeenCalledOnce();
  expect(moveStatus).toBe(200);
  expect(json(await get(`/api/import/files?workspaceId=${space}`, token)).job).toMatchObject({
    id: job.id,
    status: "failed",
    errorCode: "not_found",
    report: { pages: 1, files: 0 },
  });
  const imported = app.db.select().from(pages).where(eq(pages.title, "Imported")).get()!;
  expect(imported.parentId).toBe(movedTo);
  expect(imported.contentJson).toBeNull();
  expect(json(await browser.get(`/api/pages/${imported.id}/content`)).markdown).not.toContain("Body to guard");
  expect(app.db.select().from(attachments).where(eq(attachments.pageId, imported.id)).all()).toEqual([]);
  expect(await store.size(stagedId!)).toBeNull();
  error(await get(deviceAttachment(stagedId!), token), 404, "not_found");
  expect(json(await browser.post(`/api/import/files/${job.id}/undo`)).trashed).toBe(0);
  expect(page(imported.id).deletedAt).toBeNull();
});

it.each(["browser", "device"] as const)("withholds a completed %s import after its destination share is removed", async (client) => {
  const { browser, userId, token } = await member();
  const destination = await admin.createPage(space, "Shared import destination");
  await share(destination, userId, "editor");

  const body = "Body from the completed import";
  const archive = await zip({ "Complete.md": `# Complete\n\n${body} ![alt](Complete/asset.png)`, "Complete/asset.png": "sample PNG bytes" });
  const source = upload(space, archive, destination, false, "complete.zip");
  const key = headers(token);
  const submit = () =>
    client === "browser"
      ? browser.post("/api/import/files", source.body, source.headers)
      : anon.post("/api/import/files", source.body, { ...key, ...source.headers });
  const completion = nextImportCompletion(app);
  const { job } = json(await submit());
  await completion;

  const status = `/api/import/files?workspaceId=${space}`;
  expect(json(await browser.get(status)).job).toMatchObject({ id: job.id, status: "done", errorCode: null, report: { pages: 1, files: 1 } });
  expect(json(await get(status, token)).job.id).toBe(job.id);
  const imported = app.db.select().from(pages).where(eq(pages.parentId, destination)).get()!;
  const asset = app.db.select().from(attachments).where(eq(attachments.pageId, imported.id)).get()!;
  expect(json(await browser.get(`/api/pages/${imported.id}/content`)).markdown).toContain(body);
  ok(await browser.get(`/api/attachments/${asset.id}`));
  ok(await get(deviceAttachment(asset.id), token));

  await share(destination, userId, "viewer");
  expect(json(await get(status, token)).job.status).toBe("done");
  ok(await admin.delete(`/api/pages/${destination}/shares/${userId}`));

  const undo = `/api/import/files/${job.id}/undo`;
  error(await browser.get(status), 404, "not_found");
  error(await get(status, token), 404, "not_found");
  error(await submit(), 404, "not_found");
  error(await browser.post(undo), 404, "not_found");
  error(await anon.post(undo, {}, headers(token)), 404, "not_found");
  error(await browser.get(`/api/pages/${imported.id}/content`), 404, "not_found");
  error(await browser.get(`/api/attachments/${asset.id}`), 404, "not_found");
  error(await get(deviceAttachment(asset.id), token), 404, "not_found");
  expect(page(imported.id).deletedAt).toBeNull();
  expect(json(await admin.get(`/api/pages/${imported.id}/content`)).markdown).toContain(body);
});

it("counts the pages in a workspace archive and rejects a 5,001-page visible tree", async () => {
  const { userId, token } = await member();
  app.db.insert(workspaceMembers).values({ workspaceId: space, userId, role: "viewer" }).run();
  const root = await admin.createPage(space, "Visible");
  // A cross-space descendant is outside the viewer’s grants.
  const outsider = await inviteUser(app, admin, { name: "Other", email: "other@example.test", password: "example-other-password" });
  const hiddenSpace = await outsider.personalWorkspace();
  const hidden = randomUUID();
  app.db.insert(pages).values({ id: hidden, workspaceId: hiddenSpace, parentId: root, title: "Unreadable" }).run();
  app.db.insert(pages).values({ id: randomUUID(), workspaceId: space, kind: "row", title: "Orphan row" }).run();
  app.db.$client
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000)
    INSERT INTO pages (id, workspace_id, parent_id, title, deleted_at)
    SELECT 'workspace-limit-' || i, ?, ?, 'Child ' || i, ? FROM n
  `,
    )
    .run(space, root, Date.now());

  const url = `/api/workspaces/${space}/export`;
  const allowed = ok(await get(url, token));
  const archive = await yauzl.fromBufferPromise(allowed.rawPayload, { lazyEntries: true });
  const names: string[] = [];
  for await (const entry of archive.eachEntry()) names.push(entry.fileName);
  expect(names).toEqual(["Visible.md"]);

  app.db.$client.prepare("UPDATE pages SET deleted_at = NULL WHERE parent_id = ? AND id LIKE 'workspace-limit-%'").run(root);
  error(await get(url, token), 413, "export_too_large");
});

it("keeps the import job and its pages intact if saving the undo receipt fails", async () => {
  const source = upload(space);
  const completion = nextImportCompletion(app);
  const first = json(await anon.post("/api/import/files", source.body, { ...headers(), ...source.headers })).job;
  await completion;
  const status = async () => json(await get(`/api/import/files?workspaceId=${space}`)).job;
  expect((await status()).status).toBe("done");
  const key = headers();
  const route = `/api/import/files/${first.id}/undo`;
  app.db.$client.exec(`
    CREATE TEMP TRIGGER fail_undo_receipt BEFORE INSERT ON mobile_command_receipts
    BEGIN SELECT RAISE(ABORT, 'fixture receipt write failed'); END
  `);
  try {
    expect((await anon.post(route, {}, key)).statusCode).toBe(500);
    expect((await status()).undone).toBe(false);
    expect(app.db.select().from(pages).where(eq(pages.title, "Imported note")).get()!.deletedAt).toBeNull();
  } finally {
    app.db.$client.exec("DROP TRIGGER fail_undo_receipt");
  }
  const result = json(await anon.post(route, {}, key));
  expect(result).toMatchObject({ job: { undone: true }, trashed: 1 });
  expect((await status()).undone).toBe(true);
  expect(json(await anon.post(route, {}, key))).toEqual(result);
});

it("requires a row template on the device while the browser can create a blank row", async () => {
  const id = await database();
  error(await anon.post(`${content}/templates/rows?databaseId=${id}`, { title: "Blank" }, headers()), 404, "not_found");
  ok(await admin.post(`/api/databases/${id}/rows`, { title: "Blank" }));
});

it("requires access to the page that owns an exported linked view", async () => {
  const { browser, userId, token } = await member();
  const source = await admin.createPage(space, "Private owner");
  const id = await database();
  await share(id, userId, "viewer");
  const first = app.db.select().from(databaseViews).where(eq(databaseViews.databaseId, id)).get()!;
  const viewId = randomUUID();
  app.db
    .insert(databaseViews)
    .values({ ...first, id: viewId, ownerPageId: source, ownerBlockId: randomUUID() })
    .run();
  const route = `/api/databases/${id}/export?viewId=${viewId}`;
  const hidden = [await browser.get(route), await get(route, token)];
  // The same answer as a view that does not exist.
  const missing = `/api/databases/${id}/export?viewId=${randomUUID()}`;
  for (const [response, unknown] of [
    [hidden[0]!, await browser.get(missing)],
    [hidden[1]!, await get(missing, token)],
  ]) {
    expect([response.statusCode, response.body]).toEqual([unknown.statusCode, unknown.body]);
    error(response, 404, "not_found");
  }
  // Once the page is shared, both export it.
  await share(source, userId, "viewer");
  ok(await browser.get(route));
  ok(await get(route, token));
});

it("requires the import destination edit grant when undoing on a device", async () => {
  const { browser, userId, token } = await member();
  const destination = await admin.createPage(space, "Undo destination");
  await share(destination, userId, "editor");
  const source = upload(space, "# Imported", destination);
  const completion = nextImportCompletion(app);
  const { job } = json(await anon.post("/api/import/files", source.body, { ...headers(token), ...source.headers }));
  await completion;
  expect(json(await get(`/api/import/files?workspaceId=${space}`, token)).job.status).toBe("done");
  await share(destination, userId, "viewer");
  const route = `/api/import/files/${job.id}/undo`;
  error(await anon.post(route, {}, headers(token)), 404, "not_found");
  expect(json(await browser.post(route)).trashed).toBe(1);
});

it("rechecks the destination before replaying a completed device import undo", async () => {
  const { userId, token } = await member();
  const destination = await admin.createPage(space, "Undo destination");
  await share(destination, userId, "editor");
  const source = upload(space, "# Imported", destination);
  const completion = nextImportCompletion(app);
  const { job } = json(await anon.post("/api/import/files", source.body, { ...headers(token), ...source.headers }));
  await completion;
  const route = `/api/import/files/${job.id}/undo`;
  const key = headers(token);
  expect(json(await anon.post(route, {}, key))).toMatchObject({ job: { id: job.id, status: "done", undone: true }, trashed: 1 });
  await share(destination, userId, "viewer");
  error(await anon.post(route, {}, key), 404, "not_found");
});
