import { randomUUID } from "node:crypto";
import { mobileCommandResultsSchema, type MobileDeviceCommand } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { cleanOrphanFiles } from "../src/attachments.js";
import { fileStore } from "../src/files.js";
import { expireCoverDrafts, MAX_COVER_DRAFTS_PER_DEVICE } from "../src/mobile/assets/covers.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { catalogMember, catalogSpace } from "./fixtures/mobile-catalog.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const mobile = "/api/mobile/v1";
const webPage = (id: string) => "/api/pages/" + id;
type Auth = Record<string, string>;
type NewCommand = Extract<MobileDeviceCommand, { type: "page.deletePermanently" | "page.setIcon" | "page.setCover" | "row.duplicate" | "page.trash" }>;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a15sAAAAASUVORK5CYII=", "base64");

let app: FastifyInstance;
let admin: Client;
let anon: Client;
let auth: Auth;
let space: string;
let generation: string;

function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}
const value = <T>(query: string, ...args: string[]) =>
  app.db.$client
    .prepare<string[], T>(query)
    .pluck()
    .get(...args);
const device = async (browser = admin) => bearer((await signInDevice(anon, browser)).access_token);
const page = (title: string, parentId: string | null = null) => admin.createPage(space, title, parentId);
const single = (id: string, field: string, headers = auth) => anon.request("GET", `${mobile}/commands/revisions?id=${id}&field=${field}`, undefined, headers);
const proof = async (id: string, field: string, headers = auth) => ok(await single(id, field, headers)).fields[field].revision as string;
function command(type: NewCommand["type"], payload: object, base: Record<string, unknown> = {}, dependsOn: string[] = []) {
  return { id: timeOrderedId(), type, payload, base, dependsOn } as unknown as NewCommand;
}
const submitAll = (commands: NewCommand[], headers = auth) => anon.post(mobile + "/commands", { incarnation: generation, commands }, headers);
const outcome = async (queued: NewCommand, headers = auth) => mobileCommandResultsSchema.parse(ok(await submitAll([queued], headers))).outcomes[0];

function multipart(bytes: Buffer) {
  const boundary = "nibloft-cover-test";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cover.png"\r\nContent-Type: image/png\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, type: `multipart/form-data; boundary=${boundary}` };
}
const upload = (id: string, bytes = png, headers = auth) => {
  const { payload, type } = multipart(bytes);
  return anon.request("POST", `${mobile}/covers/upload?pageId=${id}&incarnation=${generation}`, payload, { ...headers, "content-type": type });
};
const browserUpload = (id: string, bytes = png) => {
  const { payload, type } = multipart(bytes);
  return admin.request("POST", webPage(id) + "/attachments", payload, { "content-type": type });
};

beforeEach(async () => {
  app = await makeApp(undefined, { MAX_UPLOAD_MB: "1" });
  admin = await setupAdmin(app);
  anon = new Client(app);
  auth = await device();
  space = await catalogSpace(admin, "Review S19");
  generation = value<string>("SELECT incarnation FROM sync_instance")!;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (!app) return;
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

it("a Trash proof does not delete a page restored in the browser", async () => {
  const id = await page("Restored");
  ok(await admin.delete(webPage(id)));
  const trashed = await proof(id, "lifecycle");
  ok(await admin.post(webPage(id) + "/restore", {}));
  const result = await outcome(command("page.deletePermanently", { id }, { lifecycle: trashed }));
  expect(result).toMatchObject({ outcome: "conflicted" });
  expect(value("SELECT id FROM pages WHERE id = ?", id)).toBe(id);
});

it("an old Trash proof does not delete a page trashed again later by someone else", async () => {
  const id = await page("Re-trashed");
  const other = await catalogMember(app, admin, "Other");
  ok(await admin.put(`/api/workspaces/${space}/members`, { userId: await other.id(), role: "editor" }));
  ok(await admin.delete(webPage(id)));
  const trashed = await proof(id, "lifecycle");
  ok(await admin.post(webPage(id) + "/restore", {}));
  ok(await other.delete(webPage(id)));
  const result = await outcome(command("page.deletePermanently", { id }, { lifecycle: trashed }));
  expect(result).toMatchObject({ outcome: "conflicted" });
  expect(value("SELECT id FROM pages WHERE id = ?", id)).toBe(id);
  // The conflict carries only the lifecycle, not the title.
  expect(JSON.stringify(result)).not.toContain("Re-trashed");
});

it("uses the queued Trash receipt as a base and conflicts if the browser restored the page", async () => {
  const id = await page("Queued");
  const trash = command("page.trash", { id }, { lifecycle: await proof(id, "lifecycle") });
  const del = command("page.deletePermanently", { id }, { lifecycle: { commandId: trash.id } }, [trash.id]);
  const res = mobileCommandResultsSchema.parse(ok(await submitAll([trash, del])));
  expect(res.outcomes.map((o) => o.outcome)).toEqual(["applied", "applied"]);
  expect(value("SELECT id FROM pages WHERE id = ?", id)).toBeUndefined();
  // Restored in the browser between trash and delete: the queued delete must not apply.
  const id2 = await page("Queued 2");
  const trash2 = command("page.trash", { id: id2 }, { lifecycle: await proof(id2, "lifecycle") });
  ok(await submitAll([trash2]));
  ok(await admin.post(webPage(id2) + "/restore", {}));
  const del2 = command("page.deletePermanently", { id: id2 }, { lifecycle: { commandId: trash2.id } }, [trash2.id]);
  const res2 = mobileCommandResultsSchema.parse(ok(await submitAll([trash2, del2])));
  expect(res2.outcomes[1]).toMatchObject({ outcome: "conflicted", current: { fields: { lifecycle: { value: null } } } });
  expect(value("SELECT id FROM pages WHERE id = ?", id2)).toBe(id2);
});

it("a viewer cannot get a lifecycle proof for a trashed page, nor delete it", async () => {
  const id = await page("Viewer trash");
  const viewer = await catalogMember(app, admin, "Viewer");
  ok(await admin.put(webPage(id) + "/shares", { userId: await viewer.id(), role: "viewer" }));
  const viewerAuth = await device(viewer);
  const live = ok(await single(id, "lifecycle", viewerAuth), 404);
  expect(live).toBeTruthy();
  ok(await admin.delete(webPage(id)));
  const bulk = ok(await anon.post(mobile + "/catalog/revisions", { ids: [id], extendedRevisions: true }, viewerAuth));
  expect(bulk.pages).toEqual([]);
  expect(await outcome(command("page.deletePermanently", { id }, { lifecycle: await proof(id, "lifecycle") }), viewerAuth)).toMatchObject({
    outcome: "refused",
    reason: "no_permission",
  });
});

it("cleans orphaned bytes after browser deletion even when a surviving page contains the old link", async () => {
  const owner = await page("Owner");
  const survivor = await page("Survivor");
  const { attachment } = ok(await browserUpload(owner));
  const url = `/api/attachments/${attachment.id}`;
  // The survivor references the file in its body (e.g. pasted image block).
  app.db.$client
    .prepare("UPDATE pages SET content_json = ? WHERE id = ?")
    .run(JSON.stringify({ type: "doc", content: [{ type: "image", attrs: { src: url } }] }), survivor);
  expect((await admin.get(url)).statusCode).toBe(200);
  ok(await admin.delete(webPage(owner)));
  ok(await admin.delete(webPage(owner) + "/permanent"));
  await cleanOrphanFiles(app.db, app.config.dataDir);
  const store = fileStore(app.config.dataDir);
  expect((await admin.get(url)).statusCode).toBe(404);
  expect(await store.size(attachment.id)).toBeNull();
});

it("retains serveable uploads used in the body and as the current cover through draft expiry", async () => {
  const id = await page("Draft");
  const { cover } = ok(await upload(id));
  const fileId = cover.split("/").at(-1)!;
  const { cover: inline } = ok(await upload(id));
  app.db.$client.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(
    JSON.stringify({
      type: "doc",
      content: [{ type: "image", attrs: { src: inline } }],
    }),
    id,
  );
  ok(await admin.patch(webPage(id), { cover }));
  expect(value("SELECT attachment_id FROM mobile_cover_drafts WHERE attachment_id = ?", fileId)).toBeUndefined();
  await expireCoverDrafts(app, Date.now() + 31 * 86400_000);
  expect((await admin.get(cover)).rawPayload).toEqual(png);
  expect((await admin.get(inline)).rawPayload).toEqual(png);
});

it("device cover values follow the browser PATCH validation exactly", async () => {
  const id = await page("Links");
  const values = [
    "javascript:alert(1)",
    "http://127.0.0.1/x.png",
    "https://example.test/a b.png",
    "/api/attachments/../../etc/passwd",
    `/api/attachments/${randomUUID()}`,
    "gradient:nope",
    "data:image/png;base64,AAAA",
    "https://" + "a".repeat(2050),
  ];
  for (const cover of values) {
    const browser = (await admin.patch(webPage(id), { cover })).statusCode;
    const res = await submitAll([command("page.setCover", { id, cover }, { cover: await proof(id, "cover") })]);
    if (browser === 200) {
      expect(ok(res).outcomes[0]).toMatchObject({ outcome: "applied" });
    } else {
      expect(browser).toBe(400);
      if (res.statusCode === 200) expect(ok(res).outcomes[0]).toMatchObject({ outcome: "refused", reason: "validation" });
      else expect(res.statusCode).toBe(400);
    }
  }
});

it("row.duplicate refuses malformed, uppercase and occupied copy IDs", async () => {
  const db = ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "DB" })).database.id as string;
  const src = ok(await admin.post(`/api/databases/${db}/rows`, { title: "Row" })).row.id as string;
  for (const copyId of ["not-a-uuid", randomUUID().toUpperCase()]) {
    expect((await submitAll([command("row.duplicate", { id: src, databaseId: db, copyId })])).statusCode).toBe(400);
  }
  for (const copyId of [src, db]) {
    expect(await outcome(command("row.duplicate", { id: src, databaseId: db, copyId }))).toMatchObject({ outcome: "refused", reason: "validation" });
  }
});

it("replay of an applied permanent delete by the same device after losing access returns the content-free receipt", async () => {
  const id = await page("SECRET_TITLE_9");
  const member = await catalogMember(app, admin, "Full");
  const userId = await member.id();
  ok(await admin.put(webPage(id) + "/shares", { userId, role: "full" }));
  const memberAuth = await device(member);
  ok(await admin.delete(webPage(id)));
  const queued = command("page.deletePermanently", { id }, { lifecycle: await proof(id, "lifecycle", memberAuth) });
  const first = await submitAll([queued], memberAuth);
  expect(ok(first).outcomes[0]).toMatchObject({ outcome: "applied" });
  const again = await submitAll([queued], memberAuth);
  expect(again.body).toBe(first.body);
  expect(again.body).not.toContain("SECRET_TITLE_9");
  // Another device of the same account with the same command ID gets a fresh evaluation, not the receipt.
  const otherDevice = await device(member);
  const other = await submitAll([queued], otherDevice);
  expect(ok(other).outcomes[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(other.body).not.toContain("SECRET_TITLE_9");
});

it("invalidates a staged extended delta after permanent deletion changes its Trash list", async () => {
  const { MOBILE_CATALOG_FINGERPRINT_VERSION, mobileCatalogSnapshotSchema } = await import("@nibloft/shared");
  const { baselineOf } = await import("./fixtures/mobile-changes.js");
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) ids.push(await page("Batch " + i));
  const before = mobileCatalogSnapshotSchema.parse(ok(await anon.request("GET", `${mobile}/catalog/snapshot?sidebarVersion=2`, undefined, auth)));
  for (const id of ids) ok(await admin.patch(webPage(id), { title: "Renamed " + id.slice(0, 4) }));
  const doomed = ids[0]!;
  ok(await admin.delete(webPage(doomed)));
  const first = await anon.post(
    mobile + "/catalog/changes",
    {
      watermark: before.watermark,
      baseline: baselineOf(before.entries),
      fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
      sidebarVersion: 2,
      extendedRevisions: true,
      limit: 1,
    },
    auth,
  );
  const page1 = ok(first);
  expect(page1.more).toBe(true);
  ok(await admin.delete(webPage(doomed) + "/permanent"));
  const next = await anon.post(
    mobile + "/catalog/changes",
    {
      cursor: page1.cursor,
      fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
      sidebarVersion: 2,
      extendedRevisions: true,
      limit: 1,
    },
    auth,
  );
  expect(ok(next, 409)).toMatchObject({ error: "catalog_changes_retry", reason: "batch_changed" });
});

it("withholds a stored delete conflict after a full grant is removed", async () => {
  const parent = await page("Shared");
  const id = await page("Shared Trash", parent);
  const member = await catalogMember(app, admin, "Full");
  const userId = await member.id();
  ok(await admin.put(webPage(parent) + "/shares", { userId, role: "full" }));
  const headers = await device(member);
  const lifecycle = await proof(id, "lifecycle", headers);
  ok(await admin.delete(webPage(id)));
  const queued = command("page.deletePermanently", { id }, { lifecycle });
  const first = await outcome(queued, headers);
  expect(first).toMatchObject({ outcome: "conflicted", current: { fields: { lifecycle: { value: expect.any(Number) } } } });
  expect(await outcome(queued, headers)).toEqual(first);
  ok(await admin.delete(webPage(parent) + "/shares/" + userId));
  const replay = await outcome(queued, headers);
  expect(replay).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(replay).not.toHaveProperty("current");
});

it("refuses a cover upload to a locked page before creating a draft", async () => {
  const id = await page("Locked");
  ok(await admin.patch(webPage(id), { locked: true }));
  expect(ok(await upload(id), 423)).toMatchObject({ error: "locked" });
  expect(value<number>("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

it("keeps a replaced cover serveable when another page body uses its attachment", async () => {
  const id = await page("Owner");
  const other = await page("Other");
  const { attachment } = ok(await browserUpload(id));
  ok(await admin.patch(webPage(id), { cover: attachment.url }));
  app.db.$client.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(
    JSON.stringify({
      type: "doc",
      content: [{ type: "image", attrs: { src: attachment.url } }],
    }),
    other,
  );
  ok(await admin.patch(webPage(id), { cover: null }));
  expect((await admin.get(attachment.url)).rawPayload).toEqual(png);
});

it("refuses to duplicate a template row on both browser and device", async () => {
  const db = ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "DB" })).database.id;
  const { template } = ok(await admin.post(`/api/databases/${db}/templates`));
  const copyId = randomUUID();
  expect((await admin.post(`/api/databases/${db}/rows/${template.id}/duplicate`)).statusCode).toBe(404);
  expect(await outcome(command("row.duplicate", { id: template.id, databaseId: db, copyId }))).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(value("SELECT id FROM pages WHERE id = ?", copyId)).toBeUndefined();
});

it("replays an applied row copy for a viewer and withholds its receipt after revocation", async () => {
  const db = ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "DB" })).database.id;
  const source = ok(await admin.post(`/api/databases/${db}/rows`, { title: "Row" })).row.id;
  const copyId = randomUUID();
  const member = await catalogMember(app, admin, "Member");
  const userId = await member.id();
  const shares = webPage(db) + "/shares";
  ok(await admin.put(shares, { userId, role: "editor" }));
  const headers = await device(member);
  const queued = command("row.duplicate", { id: source, databaseId: db, copyId });
  const first = await outcome(queued, headers);
  expect(first).toMatchObject({ outcome: "applied", target: { id: copyId, fields: {} } });
  ok(await admin.put(shares, { userId, role: "viewer" }));
  expect(await outcome(queued, headers)).toEqual(first);
  ok(await admin.delete(shares + "/" + userId));
  expect(await outcome(queued, headers)).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(value("SELECT count(*) FROM pages WHERE id = ?", copyId)).toBe(1);
});

it("caps pending uploads per device and frees a slot when a draft is attached", async () => {
  const id = await page("Pending");
  const covers: string[] = [];
  for (let i = 0; i < MAX_COVER_DRAFTS_PER_DEVICE - 1; i++) covers.push(ok(await upload(id)).cover);
  const store = fileStore(app.config.dataDir);
  const put = store.putFile.bind(store);
  let discarded: string | undefined;
  vi.spyOn(store, "putFile").mockImplementationOnce(async (fileId, path, mime) => {
    discarded = fileId;
    const size = await put(fileId, path, mime);
    ok(await upload(id));
    return size;
  });
  expect(ok(await upload(id), 429)).toMatchObject({ error: "cover_draft_limit" });
  expect(discarded).toBeDefined();
  expect(await store.size(discarded!)).toBeNull();
  expect(ok(await upload(id), 429)).toMatchObject({ error: "cover_draft_limit" });
  const second = await device();
  ok(await upload(id, png, second));
  ok(await admin.patch(webPage(id), { cover: covers[0] }));
  ok(await upload(id));
  expect(value<number>("SELECT count(*) FROM mobile_cover_drafts")).toBe(MAX_COVER_DRAFTS_PER_DEVICE + 1);
});
