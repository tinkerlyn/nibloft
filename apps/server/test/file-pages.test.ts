import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http, { type ServerResponse } from "node:http";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanOrphanFiles } from "../src/attachments.js";
import * as documentTools from "../src/document-tools.js";
import { attachments, auditEvents, automationRuns, filePageBodies, pageCreationKeys, pages, publicLinks, rowCreationEvents } from "../src/db/schema.js";
import { newOperation } from "../src/change-context.js";
import { fileStore, uploadsDir } from "../src/files.js";
import { purgeCreationKeys } from "../src/page-creation.js";
import { insertFilePageRecord } from "../src/file-pages.js";
import { patchPolicy } from "../src/policy.js";
import { recordChanges } from "../src/row-changes.js";
import { storageUsage } from "../src/storage-quota.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { snapshot, pull } from "./fixtures/mobile-changes.js";
import { bearer, PATH, signInDevice } from "./mobile-session-helpers.js";
import { fakeS3Env, startFakeS3 } from "./s3-fake.js";

const pdf = await fs.readFile(new URL("fixtures/rent.pdf", import.meta.url));
const protectedPdf = await fs.readFile(new URL("fixtures/protected.pdf", import.meta.url));
// Encrypted with an owner password only (no printing or copying): it opens without a password, like many course PDFs.
const restrictedPdf = await fs.readFile(new URL("fixtures/restricted.pdf", import.meta.url));
const hasTool = (cmd: string) => {
  try {
    execFileSync(cmd, ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const hasPdfInfo = hasTool("pdfinfo");

function gate<T = void>() {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

let app: FastifyInstance;
let admin: Client;
let workspace: string;

async function setup(env: Record<string, string> = {}) {
  app = await makeApp(undefined, { MAX_UPLOAD_MB: "1", ...env });
  admin = await setupAdmin(app);
  workspace = await admin.personalWorkspace();
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
}

function ok(res: LightMyRequestResponse, status = 200) {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
}

function problem(res: LightMyRequestResponse, status: number, error: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.json().error).toBe(error);
  return res.json().message as string;
}

const boundary = "nibloft-test-boundary";
const multipart = (key?: string) => ({
  "content-type": `multipart/form-data; boundary=${boundary}`,
  ...(key === undefined ? {} : { "idempotency-key": key }),
});
const field = (name: string, value: string) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
const fileStart = (filename: string) =>
  Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`);
const end = Buffer.from(`\r\n--${boundary}--\r\n`);

function fileBody(fields: Record<string, string>, bytes: Buffer, filename = "Quittance.pdf") {
  return Buffer.concat([...Object.entries(fields).map(([name, value]) => field(name, value)), fileStart(filename), bytes, end]);
}

const upload = (key: string, fields: Record<string, string> = { workspaceId: workspace }, bytes = pdf, client = admin, headers = {}) =>
  client.post("/api/file-pages", fileBody(fields, bytes), { ...multipart(key), ...headers });

async function clean() {
  await cleanOrphanFiles(app.db, app.config.dataDir);
  const local = await fs.readdir(uploadsDir(app.config.dataDir)).catch(() => []);
  const spools = await fs.readdir(path.join(uploadsDir(app.config.dataDir), ".incoming")).catch(() => []);
  expect(local.filter((name) => name.endsWith(".part"))).toEqual([]);
  expect(spools).toEqual([]);
  const objects: string[] = [];
  for await (const stored of fileStore(app.config.dataDir).list()) objects.push(stored.id);
  return objects.sort();
}

function noCreation() {
  expect(app.db.select().from(pages).where(eq(pages.pageType, "file")).all()).toEqual([]);
  expect(app.db.select().from(filePageBodies).all()).toEqual([]);
  expect(app.db.select().from(pageCreationKeys).all()).toEqual([]);
  expect(app.db.select().from(attachments).all()).toEqual([]);
  expect(app.db.select().from(rowCreationEvents).all()).toEqual([]);
  expect(app.db.select().from(auditEvents).where(eq(auditEvents.action, "page.file_created")).all()).toEqual([]);
}

const database = async (title: string) => ok(await admin.post("/api/databases", { workspaceId: workspace, title })).database.id as string;
const prop = async (db: string, name: string, type: string, config = {}, twoWay = false) =>
  ok(await admin.post(`/api/databases/${db}/properties`, { name, type, config, twoWay })).property;
const rowPath = (db: string, row: string) => `/api/databases/${db}/rows/${row}`;
const pagePath = (id: string) => `/api/pages/${id}`;
const member = () => inviteUser(app, admin, { email: "reader@example.test", name: "Reader", password: "reader-password" });

afterEach(async () => {
  vi.restoreAllMocks();
  if (app) await app.close();
});

describe("File page HTTP creation", () => {
  beforeEach(() => setup());

  it.skipIf(!hasPdfInfo)("refuses a valid PDF when its bytes exceed the instance quota", async () => {
    const scope = { kind: "instance" } as const;
    patchPolicy(app.db, scope, 0, { limits: { storageBytes: pdf.length - 1 } });
    problem(await upload("quota"), 413, "storage_limit");
    noCreation();
    expect(await clean()).toEqual([]);
    expect(storageUsage(app.db, scope)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  });

  it.skipIf(!hasPdfInfo)("accepts an iPad device bearer and replays an ordinary File key", async () => {
    const client = new Client(app);
    const auth = bearer((await signInDevice(client, admin)).access_token);
    const fields = { workspaceId: workspace, parentId: await admin.createPage(workspace, "Notes") };
    const send = () => upload("ipad-file", fields, pdf, client, auth);
    const created = ok(await send(), 201);
    expect(created.page).toMatchObject({ ...fields, pageType: "file" });
    expect(ok(await send())).toMatchObject({ page: { id: created.page.id }, body: created.body });
    problem(await upload("changed", { workspaceId: workspace, parentId: created.page.id }, pdf, client, auth), 409, "page_type_leaf");
  });

  it("rejects a dash-less local File page ID even when it matches the upload key", async () => {
    const client = new Client(app);
    const auth = bearer((await signInDevice(client, admin)).access_token);
    const id = randomUUID().replaceAll("-", "");
    problem(await upload(id, { workspaceId: workspace, localPageId: id }, pdf, client, auth), 400, "validation");
    noCreation();
  });

  it.skipIf(!hasPdfInfo)("keeps a canonical offline File ID separate from its upload key", async () => {
    const client = new Client(app);
    const auth = bearer((await signInDevice(client, admin)).access_token);
    const localPageId = randomUUID();
    const fields = { workspaceId: workspace, localPageId };
    const key = randomUUID().replaceAll("-", "");
    const result = ok(await upload(key, fields, pdf, client, auth), 201);
    expect(result.page.id).toBe(localPageId);
    expect(ok(await upload(key, fields, pdf, client, auth))).toMatchObject({ page: { id: localPageId }, body: result.body });
    problem(await upload(key, { ...fields, title: "Another PDF" }, pdf, client, auth), 409, "idempotency_key_reused");
    problem(await upload("second-key", fields, pdf, client, auth), 409, "page_id_unavailable");
  });

  it.skipIf(!hasPdfInfo)("includes a new iPad File row in the reader's catalog", async () => {
    const client = new Client(app);
    const auth = bearer((await signInDevice(client, admin)).access_token);
    const databaseId = await database("Papers");
    const catalog = await snapshot(client, auth);
    const { page } = ok(await upload("ipad-row", { databaseId }, pdf, client, auth), 201);
    expect(page).toMatchObject({ kind: "row", parentId: databaseId, pageType: "file" });
    const updated = await pull(client, auth, catalog, () => 10);
    expect(updated.entries).toContainEqual(expect.objectContaining({ type: "page", id: page.id, kind: "row", pageType: "file" }));
  });

  it.skipIf(!hasPdfInfo)("leaves the parent Document without a link when asked", async () => {
    const parentId = await admin.createPage(workspace, "Lectures");
    const made = ok(await upload("no-link", { workspaceId: workspace, parentId, linkInParent: "false" }), 201);
    expect(made.page.parentId).toBe(parentId);
    expect(JSON.stringify(ok(await admin.get(`${pagePath(parentId)}/content`)))).not.toContain(made.page.id);
    problem(await upload("bad-link", { workspaceId: workspace, parentId, linkInParent: "no" }), 400, "validation");
  });

  it.skipIf(!hasPdfInfo)("returns the same frame and body on replay, while checking current access and trash", async () => {
    const parentId = await admin.createPage(workspace, "Lectures");
    const fields = { workspaceId: workspace, parentId, icon: "📚" };
    const made = ok(await upload("lost-response", fields), 201);
    const id = made.page.id;
    expect(made.page).toMatchObject({ title: "Quittance", icon: "📚", parentId, pageType: "file", kind: "page" });
    expect(made.page).toEqual(ok(await admin.get(pagePath(id))).page);
    // Like any new subpage, it is linked at the end of its parent Document, once: a replay adds nothing.
    const linksIn = async (page: string) => JSON.stringify(ok(await admin.get(`${pagePath(page)}/content`))).split(`"pageId":"`).length - 1;
    expect(await linksIn(parentId)).toBe(1);
    expect(made.body).toEqual(ok(await admin.get(`${pagePath(id)}/body`)));
    expect(made.body).toMatchObject({ pageCount: 1, mimeType: "application/pdf", size: pdf.length, sha256: createHash("sha256").update(pdf).digest("hex") });
    expect(ok(await upload("lost-response", fields))).toEqual(made);
    expect(await linksIn(parentId)).toBe(1);
    problem(await upload("lost-response", { ...fields, title: "Different" }), 409, "idempotency_key_reused");
    problem(await upload("lost-response", fields, Buffer.concat([pdf, Buffer.from(" ")])), 409, "idempotency_key_reused");
    expect(await clean()).toEqual([made.body.attachmentId]);
    const audited = app.db.select().from(auditEvents).where(eq(auditEvents.action, "page.file_created")).all();
    expect(audited).toMatchObject([{ targetId: id, targetLabel: null, details: null }]);
    ok(await admin.put("/api/admin/settings", { pageTypes: { file: false } }));
    expect(ok(await upload("lost-response", fields))).toEqual(made);
    ok(await admin.delete(pagePath(id)));
    problem(await upload("lost-response", fields), 404, "not_found");
    ok(await admin.delete(`${pagePath(id)}/permanent`));
    problem(await upload("lost-response", fields), 404, "not_found");
    expect(await clean()).toEqual([]);
    expect(app.db.select().from(pageCreationKeys).all()).toHaveLength(1);
    purgeCreationKeys(app.db, Date.now() + 31 * 86400_000);
    expect(app.db.select().from(pageCreationKeys).all()).toHaveLength(0);
  });

  it("rejects malformed or oversized uploads without publishing any rows or bytes", async () => {
    const fields = { workspaceId: workspace };
    const body = fileBody(fields, pdf);
    problem(await admin.post("/api/file-pages", body, multipart()), 400, "validation");
    problem(await admin.post("/api/file-pages", body, multipart("bad key")), 400, "validation");
    problem(await upload("fields", { ...fields, props: "{}" }), 400, "validation");
    problem(
      await admin.post("/api/file-pages", Buffer.concat([body.subarray(0, -end.length), Buffer.from("\r\n"), field("title", "Late"), end]), multipart("late")),
      400,
      "validation",
    );
    const extra = Buffer.concat([body.subarray(0, -end.length), Buffer.from("\r\n"), fileStart("another.pdf"), pdf, end]);
    problem(await admin.post("/api/file-pages", extra, multipart("two")), 400, "validation");
    problem(await upload("too_big", fields, Buffer.alloc(1024 * 1024 + 1)), 413, "file_too_large");
    // Well past the limit, where the parser cuts the file and reads the rest of the request.
    problem(await upload("far_too_big", fields, Buffer.alloc(3 * 1024 * 1024)), 413, "file_too_large");
    problem(await upload("wrong_type", fields, Buffer.from("A claimed PDF.")), 415, "unsupported_file_type");
    expect(problem(await upload("truncated", fields, pdf.subarray(0, -20)), 422, "invalid_pdf")).toMatch(/tronqu/i);
    const fake = Buffer.from("%PDF-1.4\n" + "0".repeat(90) + "\nstartxref\n10\n%%EOF\n");
    if (hasPdfInfo) {
      expect(problem(await upload("broken", fields, fake), 422, "invalid_pdf")).toMatch(/lire/);
      expect(problem(await upload("password", fields, protectedPdf), 422, "invalid_pdf")).toMatch(/chiffr|mot de passe/i);
    }
    noCreation();
    expect(await clean()).toEqual([]);
  });

  it("reports a timed out PDF inspection as retryable on the browser route", async () => {
    const inspect = vi
      .spyOn(documentTools, "inspectPdf")
      .mockRejectedValueOnce(Object.assign(new Error("PDF inspection timed out"), { code: null, signal: "SIGKILL", killed: true }));
    const res = await upload("slow-pdf");
    problem(res, 503, "pdf_validation_unavailable");
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    noCreation();
    expect(await clean()).toEqual([]);
    inspect.mockRestore();
    if (hasPdfInfo) ok(await upload("slow-pdf"), 201);
  });

  it.skipIf(!hasPdfInfo)("accepts a PDF with usage restrictions that opens without a password", async () => {
    const made = ok(await upload("restricted", { workspaceId: workspace }, restrictedPdf), 201);
    expect(made.body).toMatchObject({ pageType: "file", pageCount: 1, size: restrictedPdf.length, actions: ["download", "annotate"] });
  });

  it("rejects missing destination access, viewer/commenter roles and scoped tokens", async () => {
    const parentId = await admin.createPage(workspace, "Private parent");
    const db = await database("Private database");
    const reader = await member();
    const readerId = await reader.id();
    problem(await upload("forbidden", { workspaceId: workspace, parentId }, pdf, reader), 404, "not_found");
    for (const role of ["viewer", "commenter"]) {
      ok(await admin.put(`${pagePath(db)}/shares`, { userId: readerId, role }));
      problem(await upload("forbidden", { databaseId: db }, pdf, reader), 404, "not_found");
    }
    const other = ok(await admin.post("/api/workspaces", { name: "Other space" })).workspace.id;
    for (const readOnly of [true, false]) {
      const token = ok(await admin.post("/api/tokens", { name: "Reader token", workspaceIds: [other], readOnly, expiresInDays: null })).token;
      const result = await upload("scoped", { databaseId: db }, pdf, new Client(app), { authorization: `Bearer ${token}` });
      problem(result, readOnly ? 403 : 404, readOnly ? "token_read_only" : "not_found");
    }
    noCreation();
    expect(await clean()).toEqual([]);
  });

  it.skipIf(!hasPdfInfo)("re-authorizes a token and a share on replay without recording a second creation", async () => {
    const parentId = await admin.createPage(workspace, "Private parent");
    const fields = { workspaceId: workspace, parentId };
    const reader = await member();
    const readerId = await reader.id();
    ok(await admin.put(`${pagePath(parentId)}/shares`, { userId: readerId, role: "editor" }));
    const first = ok(await upload("editor-key", fields, pdf, reader), 201);
    ok(await admin.put(`${pagePath(parentId)}/shares`, { userId: readerId, role: "viewer" }));
    expect(ok(await upload("editor-key", fields, pdf, reader)).body.actions).toEqual(["download"]);
    ok(await admin.delete(`${pagePath(parentId)}/shares/${readerId}`));
    problem(await upload("editor-key", fields, pdf, reader), 404, "not_found");

    const token = ok(await admin.post("/api/tokens", { name: "Writer", workspaceIds: [workspace], readOnly: false, expiresInDays: null })).token;
    const tokenHeaders = { authorization: `Bearer ${token}` };
    const client = new Client(app);
    const made = ok(await upload("token-write", fields, pdf, client, tokenHeaders), 201);
    expect(ok(await upload("token-write", fields, pdf, client, tokenHeaders)).page.id).toBe(made.page.id);
    expect(ok(await admin.get("/api/tokens/activity")).activity).toEqual([expect.objectContaining({ action: "page.create", pageId: made.page.id })]);
    expect(first.page.id).not.toBe(made.page.id);
  });

  it.skipIf(!hasPdfInfo).each(["trash", "switch", "grant", "commit", "device"])("rolls back after a mid-upload %s failure", async (failure) => {
    const parentId = await admin.createPage(workspace, "Upload here");
    const actor = failure === "grant" ? await member() : admin;
    const actorId = await actor.id();
    if (actor !== admin) ok(await admin.put(`${pagePath(parentId)}/shares`, { userId: actorId, role: "editor" }));
    const store = fileStore(app.config.dataDir);
    const actual = store.putFile.bind(store);
    const staged = gate<string>();
    const resume = gate();
    vi.spyOn(store, "putFile").mockImplementation(async (id, file, mime) => {
      const size = await actual(id, file, mime);
      staged.open(id);
      await resume.promise;
      return size;
    });
    const client = new Client(app);
    const auth = failure === "device" ? bearer((await signInDevice(client, admin)).access_token) : undefined;
    const sending = upload("staged", { workspaceId: workspace, parentId }, pdf, auth ? client : actor, auth);
    const id = await staged.promise;
    try {
      expect(await clean()).toEqual([id]);
      expect(await store.size(id)).toBe(pdf.length);
      noCreation();
      if (auth) {
        const session = ok(await client.request("GET", PATH + "/current", undefined, auth)).session;
        expect((await admin.delete(PATH + "/" + session.id)).statusCode).toBe(204);
      }
      if (failure === "trash") ok(await admin.delete(pagePath(parentId)));
      if (failure === "switch") ok(await admin.put("/api/admin/settings", { pageTypes: { file: false } }));
      if (failure === "grant") ok(await admin.delete(`${pagePath(parentId)}/shares/${actorId}`));
      if (failure === "commit") {
        app.db.$client.exec("CREATE TEMP TRIGGER fail_file_commit BEFORE INSERT ON file_page_bodies BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
      }
    } finally {
      resume.open();
    }
    const result = await sending;
    if (failure === "switch") problem(result, 409, "page_type_disabled");
    else if (failure === "device") problem(result, 401, "session_revoked");
    else if (failure === "commit") problem(result, 500, "internal");
    else problem(result, 404, "not_found");
    noCreation();
    expect(await clean()).toEqual([]);
  });

  it.skipIf(!hasPdfInfo)("cleans the stage when the HTTP client cancels before commit", async () => {
    const store = fileStore(app.config.dataDir);
    const actual = store.putFile.bind(store);
    const staged = gate<string>();
    const resume = gate();
    vi.spyOn(store, "putFile").mockImplementation(async (id, file, mime) => {
      const length = await actual(id, file, mime);
      staged.open(id);
      await resume.promise;
      return length;
    });
    const closed = gate();
    app.server.on("request", (_req, reply) => reply.once("close", closed.open));
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const body = fileBody({ workspaceId: workspace }, pdf);
    const request = http.request(`${base}/api/file-pages`, {
      method: "POST",
      headers: { ...multipart("cancel"), cookie: admin.cookie, "content-length": body.length },
    });
    request.on("error", () => {});
    request.end(body);
    const id = await staged.promise;
    request.destroy();
    await closed.promise;
    resume.open();
    await expect.poll(() => store.size(id)).toBeNull();
    noCreation();
    expect(await clean()).toEqual([]);
  });

  it("shares one queued orphan pass between the deletions made during a running pass", async () => {
    const store = fileStore(app.config.dataDir);
    const list = store.list.bind(store);
    const listing = gate();
    const resume = gate();
    let passes = 0;
    vi.spyOn(store, "list").mockImplementation(async function* () {
      if (++passes === 1) {
        listing.open();
        await resume.promise;
      }
      yield* list();
    });
    const running = cleanOrphanFiles(app.db, app.config.dataDir);
    await listing.promise;
    // Deleted while the first pass is under way: the pass queued behind it covers this file, for every caller.
    const orphan = randomUUID();
    await store.putBuffer(orphan, pdf, "application/pdf");
    const queued = [1, 2, 3, 4].map(() => cleanOrphanFiles(app.db, app.config.dataDir));
    resume.open();
    await running;
    await Promise.all(queued);
    expect(passes).toBe(2);
    expect(await store.size(orphan)).toBeNull();
  });

  it("checks access once per database and parent when a batch of Files is added, not once per File", async () => {
    const db = await database("Imported lectures");
    const parentId = await admin.createPage(workspace, "Imported pages");
    const reader = await member();
    ok(await admin.put(`${pagePath(db)}/shares`, { userId: await reader.id(), role: "viewer" }));
    const outsider = await inviteUser(app, admin, { email: "outsider@example.test", name: "Outsider", password: "outsider-password" });
    app.liveEvents.flush();
    const tab = (userId: string) => {
      const events: unknown[] = [];
      const res = { write: (chunk: string) => events.push(JSON.parse(chunk.replace(/^data: /, ""))), end() {} } as unknown as ServerResponse;
      app.liveEvents.connect(userId, res);
      return events;
    };
    const tabs = [tab(await admin.id()), tab(await reader.id()), tab(await outsider.id())];
    const userId = await admin.id();
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    app.db.transaction((tx) => {
      for (let i = 0; i < 30; i++) {
        const attachment = { id: randomUUID(), filename: "a.pdf", mimeType: "application/pdf" as const, size: pdf.length, sha256 };
        const row = { workspaceId: workspace, parentId: db, kind: "row" as const, title: `Row ${i}`, userId, attachment };
        recordChanges(tx, newOperation("web", userId), () => insertFilePageRecord(tx, { ...row, id: randomUUID() }));
        const page = { ...row, parentId, kind: "page" as const, attachment: { ...attachment, id: randomUUID() } };
        insertFilePageRecord(tx, { ...page, id: randomUUID() });
      }
    });
    const prepare = vi.spyOn(app.db.$client, "prepare");
    app.liveEvents.flush();
    const chains = prepare.mock.calls.filter(([source]) => String(source).includes("WITH RECURSIVE chain")).length;
    // One check per open tab for the database, and one per open tab for the parent: not one per File.
    expect(chains).toBeLessThanOrEqual(2 * tabs.length);
    expect(tabs[0]).toEqual(
      expect.arrayContaining([
        { type: "page", pageId: db },
        { type: "pages", workspaceId: workspace },
      ]),
    );
    expect(tabs[0]).toHaveLength(2);
    expect(tabs[1]).toEqual([{ type: "page", pageId: db }]);
    expect(tabs[2]).toEqual([]);
  });

  it("provisions keyed JSON creation, preserving ordinary templates and refusing future types", async () => {
    const db = await database("Notes");
    const template = ok(await admin.post(`/api/databases/${db}/templates`)).template.id;
    ok(await admin.put(`${pagePath(template)}/content`, { markdown: "Template body" }));
    ok(await admin.put(`/api/databases/${db}/default-template`, { templateId: template }));
    const key = { "idempotency-key": "template-copy" };
    const create = () => admin.post(`/api/databases/${db}/rows`, { title: "Copied" }, key);
    const responses = await Promise.all([create(), create()]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 201]);
    const [{ row }, { row: retry }] = responses.map((r) => r.json());
    expect(retry.id).toBe(row.id);
    expect(ok(await admin.get(`${pagePath(row.id)}/content`)).markdown).toContain("Template body");
    const explicit = ok(await admin.post(`/api/databases/${db}/rows`, { pageType: "document" })).row;
    expect(ok(await admin.get(`${pagePath(explicit.id)}/content`)).markdown).toBe("");
    const args = { workspaceId: workspace, title: "Keyed Document", markdown: "Saved at creation" };
    const pageKey = { "idempotency-key": "document-copy" };
    const doc = ok(await admin.post("/api/pages", args, pageKey), 201).page;
    expect(ok(await admin.post("/api/pages", args, pageKey)).page).toEqual(doc);
    expect(ok(await admin.get(`${pagePath(doc.id)}/content`)).markdown).toContain(args.markdown);
    problem(await admin.post("/api/pages", { ...args, markdown: "Changed" }, pageKey), 409, "idempotency_key_reused");
    for (const pageType of ["notebook", "whiteboard"]) {
      problem(await admin.post("/api/pages", { workspaceId: workspace, pageType }), 409, "page_type_disabled");
      problem(await admin.post(`/api/databases/${db}/rows`, { pageType }), 409, "page_type_disabled");
      problem(await admin.post(`/api/databases/${db}/rows`, { pageType, templateId: template }), 400, "validation");
    }
    expect(problem(await admin.post("/api/pages", { workspaceId: workspace, pageType: "file" }), 409, "unsupported_page_type")).toContain("/api/file-pages");
  });
});

describe.skipIf(!hasPdfInfo)("storage, row creation and access to a valid File", () => {
  it.each(["folder", "s3"])("replays concurrently and cleans ambiguous failed puts and abandoned stages in %s", async (kind) => {
    const s3 = kind === "s3" ? await startFakeS3() : null;
    try {
      await setup(s3 ? fakeS3Env(s3) : {});
      const store = fileStore(app.config.dataDir);
      expect(store.kind).toBe(kind);
      const actual = store.putFile.bind(store);
      const put = vi.spyOn(store, "putFile").mockImplementationOnce(async (id, file, mime) => {
        await actual(id, file, mime);
        throw new Error("Storage interrupted after write");
      });
      problem(await upload("failed-put"), 500, "internal");
      noCreation();
      expect(await clean()).toEqual([]);
      const resume = gate();
      let ready = 0;
      put.mockImplementation(async (id, file, mime) => {
        const size = await actual(id, file, mime);
        if (++ready === 2) resume.open();
        await resume.promise;
        return size;
      });
      const results = await Promise.all([upload("concurrent"), upload("concurrent")]);
      expect(results.map((result) => result.statusCode).sort()).toEqual([200, 201]);
      const first = results[0]!.json();
      expect(results[1]!.json()).toEqual(first);
      expect(app.db.select().from(filePageBodies).all()).toHaveLength(1);
      expect(app.db.select().from(pageCreationKeys).all()).toHaveLength(1);
      const abandonedId = randomUUID();
      await fs.writeFile(store.tempPath(abandonedId), pdf);
      await store.putBuffer(randomUUID(), pdf, "application/pdf");
      expect(await clean()).toEqual([first.body.attachmentId]);
    } finally {
      await app?.extractor.drain();
      await s3?.close();
    }
  });

  it("sends a database refresh only for the committed File row and only to eligible tabs", async () => {
    await setup();
    const db = await database("Live lectures");
    const reader = await member();
    app.liveEvents.flush();
    const tab = (userId: string) => {
      const events: unknown[] = [];
      const res = { write: (chunk: string) => events.push(JSON.parse(chunk.replace(/^data: /, ""))), end() {} } as unknown as ServerResponse;
      app.liveEvents.connect(userId, res);
      return events;
    };
    const observer = tab(await admin.id());
    const excluded = tab(await reader.id());
    ok(await upload("live", { databaseId: db }), 201);
    app.liveEvents.flush();
    ok(await upload("live", { databaseId: db }));
    app.liveEvents.flush();
    expect(observer).toEqual([{ type: "page", pageId: db }]);
    expect(excluded).toEqual([]);
  });

  it("uses row validation, relation twins, unique IDs, formulas, and a recoverable row-created event", async () => {
    await setup();
    const db = await database("Lectures");
    const courses = await database("Courses");
    const course = ok(await admin.post(`/api/databases/${courses}/rows`, { title: "Private course name" })).row.id;
    const {
      id: relation,
      config: { twinPropertyId: twin },
    } = await prop(db, "Course", "relation", { databaseId: courses }, true);
    const { id: hours } = await prop(db, "Hours", "number");
    const { id: uid } = await prop(db, "Serial", "unique_id", { prefix: "L" });
    const { id: formula } = await prop(db, "Double", "formula", { expression: 'prop("Hours") * 2' });
    const { id: processed } = await prop(db, "Processed", "checkbox");
    const tpl = ok(await admin.post(`/api/databases/${db}/templates`)).template.id;
    ok(await admin.put(`${pagePath(tpl)}/content`, { markdown: "Default template" }));
    ok(await admin.put(`/api/databases/${db}/default-template`, { templateId: tpl }));
    ok(
      await admin.post(`/api/databases/${db}/automations`, {
        trigger: { type: "row_added" },
        steps: [{ type: "update_row", values: { [processed]: "true" } }],
      }),
    );
    ok(await admin.patch(pagePath(db), { locked: true }));
    problem(await upload("bad-cell", { databaseId: db, props: JSON.stringify({ [hours]: "bogus" }) }), 400, "validation");
    noCreation();
    expect(await clean()).toEqual([]);
    // Simulate a process that committed, but did not dispatch the event.
    const dispatch = vi.spyOn(app.automations, "drainRowCreations").mockResolvedValue(undefined);
    const fields = { databaseId: db, title: "File lecture", props: JSON.stringify({ [hours]: 2, [relation]: [course] }) };
    const made = ok(await upload("file-row", fields), 201);
    const id = made.page.id;
    const event = app.db.select().from(rowCreationEvents).get()!;
    expect(event).toMatchObject({ rowId: id, databaseId: db });
    expect(made.page).toMatchObject({ parentId: db, kind: "row", pageType: "file" });
    expect(app.db.select().from(pages).where(eq(pages.id, id)).get()).toMatchObject({ contentJson: null, contentState: null });
    expect(ok(await admin.get(rowPath(courses, course))).row.values[twin]).toEqual([id]);
    const stored = ok(await admin.get(rowPath(db, id))).row.values;
    expect(stored).toMatchObject({ [hours]: 2, [uid]: 1, [formula]: { kind: "number", value: 4 } });
    expect(ok(await upload("file-row", { ...fields, props: JSON.stringify({ [relation]: [course], [hours]: 2 }) })).page.id).toBe(id);
    dispatch.mockRestore();
    await app.automations.drainRowCreations();
    expect(ok(await admin.get(rowPath(db, id))).row.values[processed]).toBe(true);
    expect(app.db.select().from(rowCreationEvents).all()).toEqual([]);
    // Delivery retried after the stable run key had been claimed.
    app.db.insert(rowCreationEvents).values(event).run();
    await app.automations.drainRowCreations();
    expect(app.db.select().from(automationRuns).all()).toMatchObject([{ rowId: id, key: `row-added:${id}`, error: null }]);
    expect(ok(await admin.get(`/api/databases/${db}`)).database.rows.map((r: { id: string }) => r.id)).toEqual([id]);

    const { link } = ok(await admin.put(`${pagePath(db)}/public-link`, { includeSubpages: false }));
    const publicPage = ok(await new Client(app).get(`/api/public/${link.token}/pages/${id}`)).page;
    expect(publicPage.row.values[relation]).toBeNull();
    expect(JSON.stringify(publicPage)).not.toContain("Private course name");
  });

  it("does not offer a public visitor a PDF whose stored bytes are gone", async () => {
    await setup();
    const made = ok(await upload("lost"), 201);
    const { link } = ok(await admin.put(`${pagePath(made.page.id)}/public-link`, { includeSubpages: false }));
    const visitor = new Client(app);
    const pageUrl = `/api/public/${link.token}/pages/${made.page.id}`;
    expect(ok(await visitor.get(pageUrl)).page.body).toMatchObject({ pageType: "file", url: `${pageUrl}/file` });
    await fileStore(app.config.dataDir).remove(made.body.attachmentId);
    const page = ok(await visitor.get(pageUrl)).page;
    expect(page).toMatchObject({ id: made.page.id, pageType: "file" });
    expect(page.body).toBeUndefined();
    expect((await visitor.get(`${pageUrl}/file`)).statusCode).toBe(404);
  });

  it("serves only the original PDF to an authorized public link, with ranges and no reader data", async () => {
    await setup();
    const db = await database("Published database");
    const made = ok(await upload("published", { databaseId: db }), 201);
    const { id } = made.page;
    const attachmentId = made.body.attachmentId;
    const file = `/api/attachments/${attachmentId}`;
    const annotationId = randomUUID();
    ok(await admin.put(`${file}/annotations/${annotationId}`, note));
    const extra = await admin.post(`${pagePath(id)}/attachments`, fileBody({}, Buffer.from("Other file"), "secondary.txt"), multipart());
    const otherId = ok(extra).attachment.id;
    const { id: files } = await prop(db, "Private materials", "file");
    ok(await admin.patch(rowPath(db, id), { values: { [files]: [{ id: otherId, name: "Private file label" }] } }));
    const otherPage = await admin.createPage(workspace, "Unrelated");
    const outside = ok(await upload("outside", { workspaceId: workspace, parentId: otherPage }), 201);
    const { link } = ok(await admin.put(`${pagePath(db)}/public-link`, { password: "private-page", includeSubpages: false }));
    const visitor = new Client(app);
    const prefix = `/api/public/${link.token}`;
    const pageUrl = `${prefix}/pages/${id}`;
    const url = `${pageUrl}/file`;
    problem(await visitor.get(url), 401, "password_required");
    problem(await visitor.get(pageUrl), 401, "password_required");
    const unlock = await visitor.post(`${prefix}/unlock`, { password: "private-page" });
    expect(unlock.statusCode).toBe(200);
    const cookie = unlock.cookies.find((c) => c.name === "nibloft_unlock")!;
    const headers = { cookie: `${cookie.name}=${cookie.value}` };
    const get = (url: string, range?: string) => visitor.request("GET", url, undefined, { ...headers, ...(range && { range }) });
    const publicPage = ok(await get(pageUrl)).page;
    expect(publicPage.body).toEqual({ pageType: "file", filename: "Quittance.pdf", mimeType: "application/pdf", size: pdf.length, pageCount: 1, url });
    expect(publicPage.row.values[files]).toBeNull();
    expect(JSON.stringify(publicPage)).not.toMatch(new RegExp(`${attachmentId}|${annotationId}|${otherId}|Private annotation`));
    const publishedDatabase = ok(await get(`${prefix}/databases/${db}`)).database;
    expect(publishedDatabase.rows.find((row: { id: string }) => row.id === id).values[files]).toBeNull();
    expect(JSON.stringify(publishedDatabase)).not.toContain("Private file label");
    const part = await get(url, "bytes=0-7");
    expect(part.statusCode).toBe(206);
    expect(part.headers).toMatchObject({ "cache-control": "private, no-store", "content-type": "application/pdf", "content-range": `bytes 0-7/${pdf.length}` });
    expect(part.rawPayload).toEqual(pdf.subarray(0, 8));
    expect((await get(url)).rawPayload).toEqual(pdf);
    for (const route of [
      `${prefix}/attachments/${attachmentId}`,
      `${prefix}/attachments/${otherId}`,
      `${prefix}/attachments/${outside.body.attachmentId}`,
      `${prefix}/pages/${outside.page.id}/file`,
      `${prefix}/attachments/${attachmentId}/annotations`,
      `${prefix}/attachments/${attachmentId}/info`,
    ])
      expect((await get(route)).statusCode, route).toBe(404);
    for (const route of ["info", "annotations", "reading-state"]) expect((await get(`${file}/${route}`)).statusCode).toBe(401);
    app.db
      .update(publicLinks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(publicLinks.token, link.token))
      .run();
    problem(await get(url), 410, "link_expired");
  });

  it("opens a File row directly for a guest and enforces annotation roles and the File lock", async () => {
    await setup();
    const db = await database("Private lectures");
    const { id: subject } = await prop(db, "Subject", "text");
    const made = ok(await upload("guest-row", { databaseId: db, props: JSON.stringify({ [subject]: "Physics" }) }), 201);
    const id = made.page.id;
    const file = `/api/attachments/${made.body.attachmentId}`;
    const sibling = ok(await admin.post(`/api/databases/${db}/rows`, { title: "Secret sibling" })).row.id;
    const authorAnnotation = randomUUID();
    ok(await admin.put(`${file}/annotations/${authorAnnotation}`, note));
    const invited = ok(await admin.post(`${pagePath(id)}/guests`, { email: "guest@example.test", role: "commenter" }));
    const guest = new Client(app);
    ok(
      await guest.post(`/api/invitations/${invited.url.split("/invite/")[1]}/accept`, {
        name: "Guest",
        email: "guest@example.test",
        password: "guest-password",
      }),
    );
    expect((await guest.get(`/api/databases/${db}`)).statusCode).toBe(404);
    expect((await guest.get(rowPath(db, sibling))).statusCode).toBe(404);
    expect(ok(await guest.get(pagePath(id))).page).toMatchObject({ role: "commenter", breadcrumb: [] });
    expect(ok(await guest.get(`${pagePath(id)}/body`)).actions).toEqual(["download", "annotate"]);
    expect(ok(await guest.get(rowPath(db, id))).row.values[subject]).toBe("Physics");
    expect((await guest.get(file)).rawPayload).toEqual(pdf);
    expect(ok(await guest.get(`${file}/info`)).permissions).toMatchObject({ canAnnotate: true, canEditAll: false });
    expect(ok(await guest.get("/api/me/reader-settings")).settings).toBeDefined();
    ok(await guest.put(`${file}/reading-state`, { page: 0, offset: 0 }));
    expect(ok(await guest.get(`${file}/annotations`)).annotations[0].id).toBe(authorAnnotation);
    expect((await guest.patch(`${file}/annotations/${authorAnnotation}`, { comment: "Edit" })).statusCode).toBe(403);
    const own = randomUUID();
    ok(await guest.put(`${file}/annotations/${own}`, note));
    ok(await guest.patch(`${file}/annotations/${own}`, { comment: "Own note" }));
    const guestId = await guest.id();
    ok(await admin.put(`${pagePath(id)}/shares`, { role: "viewer", userId: guestId }));
    expect(ok(await guest.get(`${file}/annotations`)).annotations).toHaveLength(2);
    expect((await guest.patch(`${file}/annotations/${own}`, { comment: "Edit" })).statusCode).toBe(403);
    ok(await admin.put(`${pagePath(id)}/shares`, { role: "editor", userId: guestId }));
    ok(await guest.patch(`${file}/annotations/${authorAnnotation}`, { comment: "Editor changed author note" }));
    ok(await admin.patch(pagePath(id), { locked: true }));
    expect(ok(await guest.get(`${pagePath(id)}/body`)).actions).toEqual(["download"]);
    expect(ok(await guest.get(`${file}/info`)).permissions).toMatchObject({ canAnnotate: false, canEditAll: false });
    problem(await guest.patch(`${file}/annotations/${own}`, { comment: "Edit" }), 423, "locked");
    problem(await admin.delete(`${file}/annotations/${own}`), 423, "locked");
    problem(await guest.post(`${file}/annotations/batch`, { operations: [{ op: "delete", id: own }] }), 423, "locked");
    ok(await guest.put(`${file}/reading-state`, { page: 0, offset: 0.1 }));
  });

  it("indexes a File under its title, filename, and text when Poppler text extraction is installed", async () => {
    await setup();
    const made = ok(await upload("find-me", { workspaceId: workspace, title: "My Study Receipt" }), 201);
    await app.extractor.drain();
    const checks = ["Study Receipt", "Quittance.pdf"];
    if (hasTool("pdftotext")) checks.push("quittance loyer");
    for (const q of checks) {
      const { results } = ok(await admin.get(`/api/search?q=${encodeURIComponent(q)}`));
      expect(results).toContainEqual(
        expect.objectContaining({
          id: made.page.id,
          pageType: "file",
          ...(q === checks[0] ? { match: "title" } : { file: { id: made.body.attachmentId, name: "Quittance.pdf" } }),
        }),
      );
    }
    const attachmentId = made.body.attachmentId;
    const annotationId = randomUUID();
    ok(await admin.put(`/api/attachments/${attachmentId}/annotations/${annotationId}`, note));
    const result = ok(await admin.get("/api/search?q=Private%20annotation")).results;
    expect(result).toContainEqual(
      expect.objectContaining({
        id: made.page.id,
        pageType: "file",
        file: { id: attachmentId, name: "Quittance.pdf" },
        annotation: expect.objectContaining({ id: annotationId, page: 0 }),
      }),
    );
  });
});

const note = {
  kind: "note",
  color: "blue",
  anchor: { v: 1, pages: [{ page: 0, point: [0.2, 0.3] }] },
  comment: "Private annotation",
};
