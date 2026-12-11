import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  mobileCatalogChangeSchema,
  mobileCatalogChangesSchema,
  mobileCatalogPageRevisionsSchema,
  mobileCatalogRevisionsSchema,
  mobileCatalogSnapshotSchema,
  mobileCommandResultsSchema,
  subItemProps,
  type MobileDeviceCommand,
} from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { expireCoverDrafts } from "../src/mobile/assets/covers.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { catalogGuest, catalogMember, catalogSpace } from "./fixtures/mobile-catalog.js";
import { applyChanges, baselineOf } from "./fixtures/mobile-changes.js";
import { collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const mobile = "/api/mobile/v1";
const webPage = (id: string) => "/api/pages/" + id;
const rowsPath = (db: string) => `/api/databases/${db}/rows`;
type Auth = Record<string, string>;
type NewCommand = Extract<MobileDeviceCommand, { type: "page.deletePermanently" | "page.setIcon" | "page.setCover" | "row.duplicate" }>;
type Field = "lifecycle" | "icon" | "cover";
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
const database = async (parentId: string | null = null) =>
  ok(await admin.post("/api/databases", { workspaceId: space, parentId, title: "Test database" })).database.id as string;
const row = async (db: string, extra: object = {}) => ok(await admin.post(rowsPath(db), { title: "Source row", ...extra })).row.id as string;
const bulk = (ids: string[], headers = auth, extended = true) =>
  anon.post(mobile + "/catalog/revisions", { ids, ...(extended && { extendedRevisions: true }) }, headers);
const single = (id: string, field: Field, headers = auth) => anon.request("GET", `${mobile}/commands/revisions?id=${id}&field=${field}`, undefined, headers);
const proof = async (id: string, field: Field, headers = auth) => ok(await single(id, field, headers)).fields[field].revision as string;

function command<T extends NewCommand["type"]>(type: T, payload: Extract<NewCommand, { type: T }>["payload"], base: NewCommand["base"] = {}) {
  return { id: timeOrderedId(), type, payload, base, dependsOn: [] } as NewCommand as Extract<NewCommand, { type: T }>;
}

const submit = (queued: NewCommand, headers = auth) => anon.post(mobile + "/commands", { incarnation: generation, commands: [queued] }, headers);
const outcome = async (queued: NewCommand, headers = auth) => mobileCommandResultsSchema.parse(ok(await submit(queued, headers))).outcomes[0];
const snapshot = async (headers = auth, version = 2) =>
  mobileCatalogSnapshotSchema.parse(ok(await anon.request("GET", `${mobile}/catalog/snapshot?sidebarVersion=${version}`, undefined, headers)));
const changes = (before: Awaited<ReturnType<typeof snapshot>>, headers = auth, extended = true, sidebarVersion = 2) =>
  anon.post(
    mobile + "/catalog/changes",
    {
      watermark: before.watermark,
      baseline: baselineOf(before.entries),
      fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
      sidebarVersion,
      ...(extended && { extendedRevisions: true }),
    },
    headers,
  );

function multipart(bytes: Buffer) {
  const boundary = "nibloft-cover-test";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cover.png"\r\nContent-Type: image/png\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, type: `multipart/form-data; boundary=${boundary}` };
}

function upload(id: string, bytes = png, headers = auth, browser?: Client) {
  const { payload, type } = multipart(bytes);
  const target = browser ? webPage(id) + "/attachments" : `${mobile}/covers/upload?pageId=${id}&incarnation=${generation}`;
  return (browser ?? anon).request("POST", target, payload, { ...headers, "content-type": type });
}

beforeEach(async () => {
  app = await makeApp(undefined, { MAX_UPLOAD_MB: "1" });
  admin = await setupAdmin(app);
  anon = new Client(app);
  auth = await device();
  space = await catalogSpace(admin, "Page commands");
  generation = value<string>("SELECT incarnation FROM sync_instance")!;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (!app) return;
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

it.each(["owner", "full", "editor", "commenter", "viewer", "group editor", "guest editor", "removed grant"] as const)(
  "matches browser permissions for %s on all four commands and upload",
  async (role) => {
    const parent = await page("Grant root");
    const a = await page("Browser page", parent);
    const b = await page("Device page", parent);
    const db = await database(parent);
    const source = await row(db);
    const actor = role === "owner" ? admin : role === "guest editor" ? await catalogGuest(app, admin, parent) : await catalogMember(app, admin, "Collaborator");
    const headers = role === "owner" ? auth : await device(actor);
    const userId = await actor.id();
    const grant = webPage(parent) + "/shares";
    if (role === "group editor") {
      const { group } = ok(await admin.post("/api/admin/groups", { name: "Editors" }));
      ok(await admin.put(`/api/admin/groups/${group.id}/members`, { userId }));
      ok(await admin.put(webPage(parent) + "/group-shares", { groupId: group.id, role: "editor" }));
    } else if (role !== "owner") {
      const assigned = role === "guest editor" ? "editor" : role === "removed grant" ? "full" : role;
      ok(await admin.put(grant, { userId, role: assigned }));
    }

    const readBase = async (field: Field) => {
      const result = await single(b, field, headers);
      return result.statusCode === 200 ? { [field]: result.json().fields[field].revision } : {};
    };
    const icon = await readBase("icon");
    const cover = await readBase("cover");
    if (role === "removed grant") ok(await admin.delete(`${grant}/${userId}`));

    const canEdit = role === "owner" || role === "full" || role.endsWith("editor");
    const canDelete = role === "owner" || role === "full";
    const expected = (allowed: boolean) => (allowed ? { outcome: "applied" } : { outcome: "refused", reason: "no_permission" });
    ok(await actor.patch(webPage(a), { icon: "🌊" }), canEdit ? 200 : 404);
    expect(await outcome(command("page.setIcon", { id: b, icon: "🌊" }, icon), headers)).toMatchObject(expected(canEdit));
    ok(await actor.patch(webPage(a), { cover: "gradient:ocean" }), canEdit ? 200 : 404);
    expect(await outcome(command("page.setCover", { id: b, cover: "gradient:ocean" }, cover), headers)).toMatchObject(expected(canEdit));
    ok(await upload(a, png, {}, actor), canEdit ? 200 : 404);
    ok(await upload(b, png, headers), canEdit ? 200 : 404);
    ok(await actor.post(`${rowsPath(db)}/${source}/duplicate`), canEdit ? 200 : 404);
    expect(await outcome(command("row.duplicate", { id: source, databaseId: db, copyId: randomUUID() }), headers)).toMatchObject(expected(canEdit));

    for (const id of [a, b]) ok(await admin.delete(webPage(id)));
    if (role === "removed grant") ok(await admin.put(grant, { userId, role: "full" }));
    const lifecycle = await readBase("lifecycle");
    if (role === "removed grant") ok(await admin.delete(`${grant}/${userId}`));
    ok(await actor.delete(webPage(a) + "/permanent"), canDelete ? 200 : 404);
    expect(await outcome(command("page.deletePermanently", { id: b }, lifecycle), headers)).toMatchObject(expected(canDelete));
  },
);

it("uses exact icon and cover bases and returns a stable, field-only receipt", async () => {
  const id = await page("Title must stay out of receipt");
  const oldIcon = await proof(id, "icon");
  const oldCover = await proof(id, "cover");
  expect((await submit(command("page.setIcon", { id, icon: "a".repeat(65) }, { icon: oldIcon }))).statusCode).toBe(400);
  expect((await submit(command("page.setCover", { id, coverPosition: 101 }, { cover: oldCover }))).statusCode).toBe(400);
  ok(await admin.patch(webPage(id), { icon: "🌲", cover: "gradient:forest", coverPosition: 35 }));
  const cases = [command("page.setIcon", { id, icon: "💧" }, { icon: oldIcon }), command("page.setCover", { id, coverPosition: 80 }, { cover: oldCover })];
  for (const queued of cases) {
    const first = await submit(queued);
    expect(ok(first).outcomes[0]).toMatchObject({ outcome: "conflicted" });
    expect((await submit(queued)).body).toBe(first.body);
    expect(first.body).not.toContain("Title must stay out");
  }

  for (const field of ["icon", "cover"] as const) {
    const before = await proof(id, field);
    const queued =
      field === "icon" ? command("page.setIcon", { id, icon: null }, { icon: before }) : command("page.setCover", { id, coverPosition: 80 }, { cover: before });
    const first = await submit(queued);
    expect(ok(first).outcomes[0]).toMatchObject({ outcome: "applied" });
    expect((await submit(queued)).body).toBe(first.body);
    const changed = { ...queued, payload: { id, ...(field === "icon" ? { icon: "x" } : { coverPosition: 10 }) } } as NewCommand;
    expect(await outcome(changed)).toMatchObject({ outcome: "refused", reason: "id_reused" });
  }

  expect(ok(await admin.get(webPage(id))).page).toMatchObject({ icon: null, cover: "gradient:forest", coverPosition: 80 });
  const queued = command("page.setIcon", { id, icon: "locked" }, { icon: await proof(id, "icon") });
  ok(await admin.patch(webPage(id), { locked: true }));
  expect((await admin.patch(webPage(id), { icon: "locked" })).statusCode).toBe(423);
  expect(await outcome(queued)).toMatchObject({ outcome: "refused", reason: "locked" });
  const cover = await proof(id, "cover");
  expect(await outcome(command("page.setCover", { id, cover: null }, { cover }))).toMatchObject({ outcome: "refused", reason: "locked" });
});

it("binds a metadata proof to its field, page, device and creation", async () => {
  const id = await page("Original");
  const other = await page("Other page");
  const icon = await proof(id, "icon");
  const cover = await proof(id, "cover");
  const foreignDevice = await device();
  for (const [target, revision, headers] of [
    [id, cover, auth],
    [other, icon, auth],
    [id, icon, foreignDevice],
  ] as const) {
    expect(await outcome(command("page.setIcon", { id: target, icon: "x" }, { icon: revision }), headers)).toMatchObject({
      outcome: "refused",
      reason: "validation",
    });
  }
  ok(await admin.delete(webPage(id)));
  ok(await admin.delete(webPage(id) + "/permanent"));
  app.db.$client.prepare("DELETE FROM surface_retired_pages WHERE id = ?").run(id); // Model a replacement from before IDs were reserved.
  app.db.$client.prepare("INSERT INTO pages(id, workspace_id, title, created_at, updated_at) VALUES (?, ?, 'Replacement', 1, 1)").run(id, space);
  expect(await outcome(command("page.setIcon", { id, icon: "x" }, { icon }))).toMatchObject({ outcome: "refused", reason: "target_deleted" });
});

it("checks cover upload type, size, ownership and current read access, and expires unattached files", async () => {
  const id = await page("Cover");
  const other = await page("Different page");
  const reader = await catalogMember(app, admin, "CoverReader");
  ok(await admin.put(webPage(id) + "/shares", { userId: await reader.id(), role: "viewer" }));
  const readerAuth = await device(reader);
  const store = fileStore(app.config.dataDir);

  expect(ok(await upload(id, Buffer.from("not an image")), 415)).toMatchObject({ error: "cover_not_image" });
  expect(ok(await upload(id, Buffer.alloc(1024 * 1024 + 8)), 413)).toMatchObject({ error: "too_large" });
  const { payload, type } = multipart(png);
  expect(
    (
      await anon.request("POST", `${mobile}/covers/upload?pageId=${id}&incarnation=${"0".repeat(32)}`, payload, {
        ...auth,
        "content-type": type,
      })
    ).statusCode,
  ).toBe(409);
  expect(ok(await anon.request("GET", mobile + "/covers/sources", undefined, auth)).gradients).toContain("ocean");

  const { cover } = ok(await upload(id));
  const fileId = cover.split("/").at(-1);
  const { cover: abandoned } = ok(await upload(id));
  const expiredId = abandoned.split("/").at(-1);
  expect(await store.size(expiredId)).toBe(png.length);

  const unrelated = command("page.setCover", { id: other, cover }, { cover: await proof(other, "cover") });
  expect(await outcome(unrelated)).toMatchObject({ outcome: "refused", reason: "validation" });
  const apply = command("page.setCover", { id, cover, coverPosition: 50 }, { cover: await proof(id, "cover") });
  const result = await outcome(apply);
  expect(result).toMatchObject({ outcome: "applied", target: { fields: { cover: { value: { cover, coverPosition: 50 } } } } });
  expect(await outcome(apply)).toEqual(result);
  const download = (headers: Auth) => anon.request("GET", `${mobile}/assets/download?id=${fileId}&incarnation=${generation}`, undefined, headers);
  expect((await download(readerAuth)).rawPayload).toEqual(png);
  ok(await admin.delete(webPage(id) + "/shares/" + (await reader.id())));
  expect((await download(readerAuth)).statusCode).toBe(404);

  await expireCoverDrafts(app, Date.now() + 31 * 86400_000);
  expect(await store.size(expiredId)).toBeNull();
  expect(await store.size(fileId)).toBe(png.length);
  const remove = command("page.setCover", { id, cover: null }, { cover: await proof(id, "cover") });
  expect(await outcome(remove)).toMatchObject({ outcome: "applied" });
  expect(await store.size(fileId)).toBeNull();
});

it("uses the browser gallery choice and keeps the attribution when repositioning", async () => {
  const id = await page("Photo");
  const credit = { source: "unsplash" as const, author: "Photo author", authorUrl: null, url: "https://example.test/credits" };
  const cover = "https://example.test/cover.jpg";
  const lookup = vi.spyOn(app.coverSearch, "photo").mockResolvedValue({
    source: "unsplash",
    id: "sample",
    thumb: cover,
    full: cover,
    alt: "",
    width: null,
    height: null,
    credit,
  });
  const input = { source: "unsplash", id: "sample" };
  const browser = ok(await admin.post(webPage(id) + "/cover/photo", input));
  const chosen = ok(await anon.post(`${mobile}/covers/photo?pageId=${id}&incarnation=${generation}`, input, auth));
  expect(chosen).toEqual(browser);
  expect(chosen).toEqual({ cover, credit, copied: false });
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(await outcome(command("page.setCover", { id, cover, coverCredit: credit }, { cover: await proof(id, "cover") }))).toMatchObject({
    outcome: "applied",
  });
  const move = command("page.setCover", { id, coverPosition: 10 }, { cover: await proof(id, "cover") });
  expect(await outcome(move)).toMatchObject({
    outcome: "applied",
    target: { fields: { cover: { value: { cover, coverCredit: credit, coverPosition: 10 } } } },
  });
});

it("requires the page itself to be in Trash and conflicts on a previously signed lifecycle", async () => {
  const id = await page("Trash parent");
  const child = await page("Only the parent goes to Trash", id);
  const live = await proof(id, "lifecycle");
  const commandFor = (id: string, lifecycle: string) => command("page.deletePermanently", { id }, { lifecycle });
  expect(await outcome(commandFor(id, live))).toMatchObject({ outcome: "refused", reason: "validation" });
  ok(await admin.delete(webPage(id)));
  expect(await outcome(commandFor(id, live))).toMatchObject({ outcome: "conflicted" });
  expect(await outcome(commandFor(child, await proof(child, "lifecycle")))).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(value("SELECT id FROM pages WHERE id = ?", child)).toBe(child);
});

it("rechecks the cover grant after the file reaches storage and discards an uncommitted upload", async () => {
  const id = await page("Staged cover");
  const actor = await catalogMember(app, admin, "Staging");
  const userId = await actor.id();
  const share = webPage(id) + "/shares";
  ok(await admin.put(share, { userId, role: "editor" }));
  const actorAuth = await device(actor);
  const store = fileStore(app.config.dataDir);
  const putFile = store.putFile.bind(store);
  let staged: string | undefined;
  vi.spyOn(store, "putFile").mockImplementationOnce(async (fileId, tmp, mime) => {
    staged = fileId;
    const bytes = await putFile(fileId, tmp, mime);
    ok(await admin.delete(share + "/" + userId));
    return bytes;
  });
  expect((await upload(id, png, actorAuth)).statusCode).toBe(404);
  expect(staged).toBeDefined();
  expect(await store.size(staged!)).toBeNull();
  expect(value("SELECT id FROM attachments WHERE id = ?", staged!)).toBeUndefined();
});

it("removes a whole subtree once, keeps other serveable attachments and sends a content-free delete", async () => {
  const id = await page("PERMANENT_PRIVATE_TITLE");
  const child = await page("PERMANENT_PRIVATE_CHILD", id);
  const survivor = await page("Surviving page");
  const store = fileStore(app.config.dataDir);
  const { cover: shared } = ok(await upload(id));
  const sharedId = shared.split("/").at(-1);
  const { cover: unshared } = ok(await upload(child));
  const unsharedId = unshared.split("/").at(-1);
  const { cover: ownCover } = ok(await upload(survivor));
  // A legacy import may have linked an attachment URL across pages.
  app.db.$client.prepare("UPDATE pages SET cover = ? WHERE id = ?").run(shared, survivor);
  const member = await catalogMember(app, admin, "OtherDevice");
  ok(await admin.put(`/api/workspaces/${space}/members`, { userId: await member.id(), role: "editor" }));
  const peer = await device(member);
  ok(await admin.delete(webPage(id)));
  const from = await snapshot(peer);
  expect(from.entries.find((entry) => entry.type === "sidebar")).toMatchObject({ trash: { pages: [{ id }] } });

  const remove = vi.spyOn(store, "remove");
  const queued = command("page.deletePermanently", { id }, { lifecycle: await proof(id, "lifecycle") });
  const first = await submit(queued);
  expect(ok(first).outcomes[0]).toMatchObject({ outcome: "applied", target: { id, fields: {} } });
  expect(first.body).not.toContain("PERMANENT_PRIVATE");
  expect(value<string>("SELECT outcome FROM mobile_command_receipts WHERE command_id = ?", queued.id)).not.toContain("PERMANENT_PRIVATE");
  expect(value<number>("SELECT count(*) FROM pages WHERE id IN (?, ?)", child, id)).toBe(0);
  expect(value<number>("SELECT count(*) FROM audit_events WHERE target_id = ? AND action = 'page.deleted'", id)).toBe(1);
  expect(value<string>("SELECT actor_id FROM audit_events WHERE target_id = ? AND action = 'page.deleted'", id)).toBe(await admin.id());
  expect(await store.size(sharedId)).toBeNull();
  expect((await admin.get(shared)).statusCode).toBe(404);
  expect((await admin.get(ownCover)).rawPayload).toEqual(png);
  expect(await store.size(unsharedId)).toBeNull();
  expect(remove.mock.calls.filter(([fileId]) => fileId === unsharedId)).toHaveLength(1);
  expect((await submit(queued)).body).toBe(first.body);
  expect(remove.mock.calls.filter(([fileId]) => fileId === unsharedId)).toHaveLength(1);
  expect(await outcome({ ...queued, payload: { id: survivor } })).toMatchObject({ outcome: "refused", reason: "id_reused" });

  const delta = mobileCatalogChangesSchema.parse(ok(await changes(from, peer)));
  expect(JSON.stringify(delta)).not.toContain("PERMANENT_PRIVATE");
  expect(applyChanges(from.entries, delta.changes).find((entry) => entry.type === "sidebar")).toMatchObject({ trash: { pages: [] } });
});

it("returns lifecycle and cover bases in bulk and deltas while the old strict parser accepts the old replies", async () => {
  const id = await page("Visible");
  const locked = await page("Locked");
  const trashed = await page("In Trash");
  const afterTrash = await page("Newly trashed");
  ok(await admin.delete(webPage(trashed)));
  ok(await admin.patch(webPage(locked), { locked: true }));

  const before = await snapshot();
  const ids = [id, locked, trashed, afterTrash, "missing"];
  const bases = mobileCatalogRevisionsSchema.parse(ok(await bulk(ids)));
  expect(bases.pages.map((item) => item.id)).toEqual(ids.slice(0, -1));
  for (const item of bases.pages) expect(item.fields.lifecycle?.revision).toBe(await proof(item.id, "lifecycle"));
  expect(bases.pages.find((item) => item.id === trashed)?.fields).toEqual({ lifecycle: expect.objectContaining({ value: expect.any(Number) }) });
  expect(bases.pages.find((item) => item.id === locked)?.fields).toMatchObject({ location: expect.anything(), cover: expect.anything() });
  const legacyFields = mobileCatalogPageRevisionsSchema.pick({ title: true, icon: true, location: true }).required({ title: true, icon: true });
  const legacyBulk = mobileCatalogRevisionsSchema.extend({ pages: z.array(z.strictObject({ id: z.string(), fields: legacyFields })) });
  expect(legacyBulk.parse(ok(await bulk(ids, auth, false))).pages.map((item) => item.id)).toEqual([id, afterTrash]);

  ok(await admin.patch(webPage(id), { cover: "gradient:dusk" }));
  ok(await admin.delete(webPage(afterTrash)));
  const result = mobileCatalogChangesSchema.parse(ok(await changes(before)));
  const update = result.changes.find((item) => item.type === "upsert" && item.entry.type === "page" && item.entry.id === id);
  expect(update).toMatchObject({ revisions: { cover: await proof(id, "cover"), lifecycle: await proof(id, "lifecycle") } });
  expect(result.changes.find((item) => item.type === "upsert" && item.entry.type === "sidebar")).toMatchObject({
    trashRevisions: { [afterTrash]: await proof(afterTrash, "lifecycle"), [trashed]: await proof(trashed, "lifecycle") },
  });

  // These are the strict objects used by the installed app's sync/wire parser.
  const [remove, upsert] = mobileCatalogChangeSchema.options;
  const legacyRevisions = upsert.shape.revisions.unwrap().pick({ title: true, icon: true, location: true }).required({ title: true, icon: true });
  const legacyChanges = mobileCatalogChangesSchema.extend({
    changes: z.array(z.discriminatedUnion("type", [remove, upsert.omit({ trashRevisions: true }).extend({ revisions: legacyRevisions.optional() })])),
  });
  expect(legacyChanges.parse(ok(await changes(before, auth, false))).changes).not.toHaveLength(0);
  expect((await bulk(Array.from({ length: 501 }, () => id))).statusCode).toBe(400);
  const maxBatch = await bulk([...ids, ...Array.from({ length: 495 }, () => id)]);
  expect(ok(maxBatch).pages).toHaveLength(4);
});

it("redacts replayed edits and bulk and delta frames after the actor loses the grant", async () => {
  const id = await page("UNREADABLE_PAGE_TITLE");
  const reader = await catalogMember(app, admin, "Reader");
  const userId = await reader.id();
  ok(await admin.put(webPage(id) + "/shares", { userId, role: "editor" }));
  const readerAuth = await device(reader);
  const old = await snapshot(readerAuth);
  const queued = command("page.setCover", { id, cover: "https://example.test/UNREADABLE_COVER" }, { cover: await proof(id, "cover", readerAuth) });
  expect(await outcome(queued, readerAuth)).toMatchObject({ outcome: "applied" });
  ok(await admin.delete(webPage(id) + "/shares/" + userId));
  expect(ok(await bulk([id], readerAuth)).pages).toEqual([]);
  const replay = await submit(queued, readerAuth);
  expect(ok(replay).outcomes[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(replay.body).not.toContain("UNREADABLE");
  const delta = await changes(old, readerAuth);
  ok(delta);
  expect(delta.body).not.toContain("UNREADABLE");
  expect(delta.body).not.toContain(id);
});

it("removes a guest's directly shared descendant without exposing its deleted title or its hidden parent", async () => {
  const parent = await page("HIDDEN_ROOT_SENTINEL");
  const child = await page("DELETED_SHARE_SENTINEL", parent);
  const guest = await catalogGuest(app, admin, child);
  const guestAuth = await device(guest);
  const before = await snapshot(guestAuth);
  expect(before.entries.some((entry) => entry.type === "page" && entry.id === child)).toBe(true);
  ok(await admin.delete(webPage(parent)));
  const queued = command("page.deletePermanently", { id: parent }, { lifecycle: await proof(parent, "lifecycle") });
  expect(await outcome(queued)).toMatchObject({ outcome: "applied" });
  const result = await changes(before, guestAuth);
  const delta = mobileCatalogChangesSchema.parse(ok(result));
  expect(result.body).not.toContain("SENTINEL");
  expect(result.body).not.toContain(parent);
  expect(applyChanges(before.entries, delta.changes).some((entry) => entry.type === "page" && entry.id === child)).toBe(false);
});

it.each(["document", "file", "notebook", "whiteboard"] as const)("duplicates a %s row with the browser's copy rules", async (pageType) => {
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true, notebook: true, whiteboard: true } }));
  const db = await database();
  const column = ok(await admin.post(`/api/databases/${db}/properties`, { name: "Text", type: "text" })).property.id;
  const number = ok(await admin.post(`/api/databases/${db}/properties`, { name: "Sequence", type: "unique_id" })).property.id;
  const properties = { [column]: "Copied value" };
  let id: string;
  if (pageType === "file") {
    const bytes = Buffer.from("%PDF-1.4\n% File-row fixture\n%%EOF\n");
    const attachment = {
      id: randomUUID(),
      filename: "Source.pdf",
      mimeType: "application/pdf" as const,
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      pageCount: 1,
    };
    await fileStore(app.config.dataDir).putBuffer(attachment.id, bytes, attachment.mimeType);
    const created = await createFilePage(app.db, app.config.dataDir, {
      id: randomUUID(),
      workspaceId: space,
      parentId: db,
      kind: "row",
      title: "Source row",
      userId: await admin.id(),
      attachment,
    });
    id = created.id;
    ok(await admin.patch(`${rowsPath(db)}/${id}`, { values: properties }));
  } else {
    id = await row(db, { pageType, values: properties });
  }
  if (pageType === "document") await page("Child page", id);
  const browserCopy = ok(await admin.post(`${rowsPath(db)}/${id}/duplicate`)).row;
  const peer = deviceDatabase(app, await device());
  const before = await collect(peer, { databaseId: db });
  const copyId = randomUUID();
  const queued = command("row.duplicate", { id, databaseId: db, copyId });
  const first = await submit(queued);
  expect(ok(first).outcomes[0]).toMatchObject({ outcome: "applied", target: { id: copyId, fields: {} } });
  expect((await submit(queued)).body).toBe(first.body);
  expect(await outcome({ ...queued, payload: { ...queued.payload, copyId: randomUUID() } })).toMatchObject({ outcome: "refused", reason: "id_reused" });
  expect(await outcome(command("row.duplicate", { id, databaseId: db, copyId }))).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(await outcome(command("row.duplicate", { id, databaseId: db, copyId: randomUUID() }, { icon: await proof(id, "icon") }))).toMatchObject({
    outcome: "refused",
    reason: "validation",
  });
  const copy = ok(await admin.get(`${rowsPath(db)}/${copyId}`)).row;
  expect(copy).toMatchObject({ pageType, title: browserCopy.title, values: properties });
  expect(copy.values[number]).toBeGreaterThan(browserCopy.values[number]);
  expect(ok(await admin.get(webPage(copyId) + "/body")).pageType).toBe(pageType);
  if (pageType === "document") expect(value("SELECT title FROM pages WHERE parent_id = ?", copyId)).toBe("Child page");
  if (pageType === "file") expect(ok(await admin.get(webPage(copyId) + "/body")).sha256).toBe(ok(await admin.get(webPage(id) + "/body")).sha256);
  const delta = responsePage(await peer("changes", { databaseId: db, pendingCommands: queued.id }, before.page.cursor));
  expect(delta.changes).toContainEqual(
    expect.objectContaining({ frame: expect.objectContaining({ type: "row", row: expect.objectContaining({ id: copyId }) }) }),
  );
  expect(delta.settledCommands).toEqual([]);
});

it("keeps a copied row under its sub-item parent, leaves its children behind, and settles only the sender's command", async () => {
  const db = await database();
  const { parent, children } = subItemProps(ok(await admin.put(`/api/databases/${db}/structure`, { subItems: true })).properties)!;
  const root = await row(db);
  const id = await row(db, { values: { [parent.id]: [root] } });
  const child = await row(db, { values: { [parent.id]: [id] } });
  const other = await database();
  const wrongDb = command("row.duplicate", { id, databaseId: other, copyId: randomUUID() });
  expect(await outcome(wrongDb)).toMatchObject({ outcome: "refused", reason: "no_permission" });
  const read = deviceDatabase(app, auth);
  const selector = { databaseId: db };
  const before = await collect(read, selector);
  const copyId = randomUUID();
  const queued = command("row.duplicate", { id, databaseId: db, copyId });
  expect(await outcome(queued)).toMatchObject({ outcome: "applied" });
  const stored = async (id: string) => ok(await admin.get(`${rowsPath(db)}/${id}`)).row.values;
  expect((await stored(copyId))[parent.id]).toEqual([root]);
  expect((await stored(copyId))[children.id] ?? null).toBeNull();
  expect((await stored(id))[children.id]).toEqual([child]);
  expect((await stored(root))[children.id]).toEqual([id, copyId]);
  const delta = responsePage(await read("changes", { ...selector, pendingCommands: queued.id }, before.page.cursor));
  expect(delta.settledCommands).toEqual([queued.id]);
});
