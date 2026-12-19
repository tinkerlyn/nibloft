import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { createHash, randomUUID } from "node:crypto";
import {
  MOBILE_COMMAND_REORDER_IDS_MAX,
  mobileCommandResultsSchema,
  mobileCommandRevisionSchema,
  mobileDeviceCommandBatchSchema,
  type MobileCommand,
  type MobileDeviceCommand,
  type MobileSidebarCommand,
} from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { timeOrderedId } from "../src/audit.js";
import { hasLinkLine, readContent } from "../src/collab.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { HttpError } from "../src/http.js";
import { PrepareSidebarCommand, prepareSidebarCommand } from "../src/mobile/commands/sidebar.js";
import { listDescendants } from "../src/pages.js";
import { linkDuplicate } from "../src/sidebar-actions.js";
import { catalogGuest, catalogMember, catalogSpace } from "./fixtures/mobile-catalog.js";
import { advanceCatalogDigestWindow, ordered, pull, snapshot } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const path = "/api/mobile/v1/commands";
const api = (id: string) => "/api/pages/" + id;
const star = (id: string) => "/api/favorites/" + id;
const replayed = { outcome: "applied" };
type Auth = Record<string, string>;
type Operation = MobileSidebarCommand["type"];
const operations = [
  "favorite.add",
  "favorite.remove",
  "favorites.reorder",
  "spaces.reorder",
  "page.trash",
  "page.restore",
  "page.duplicate",
] as const satisfies readonly Operation[];

let app: FastifyInstance;
let admin: Client;
let anon: Client;
let auth: Auth;
let userId: string;
let space: string;
let generation: string;

function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}
const query = <T>(sql: string, ...args: unknown[]) => app.db.$client.prepare<unknown[], T>(sql).all(...args);
const value = <T>(sql: string, ...args: unknown[]) =>
  app.db.$client
    .prepare<unknown[], T>(sql)
    .pluck()
    .get(...args);
const journal = () => value<number>("SELECT coalesce(max(seq), 0) FROM mobile_catalog_changes")!;
const device = async (browser = admin) => bearer((await signInDevice(anon, browser)).access_token);
const submit = (commands: MobileDeviceCommand[], headers = auth, incarnation = generation) => anon.post(path, { incarnation, commands }, headers);
const send = async (commands: MobileDeviceCommand[], headers = auth) => mobileCommandResultsSchema.parse(ok(await submit(commands, headers))).outcomes;
const revision = async (id: string, field: "location" | "lifecycle", headers = auth) => {
  const response = await anon.request("GET", `${path}/revisions?id=${id}&field=${field}`, undefined, headers);
  return mobileCommandRevisionSchema.parse(ok(response)).fields[field]!.revision;
};

function command<T extends MobileDeviceCommand["type"]>(
  type: T,
  payload: Extract<MobileDeviceCommand, { type: T }>["payload"],
  base: MobileCommand["base"] = {},
  dependsOn: string[] = [],
) {
  const [parsed] = mobileDeviceCommandBatchSchema.parse({
    incarnation: generation,
    commands: [{ id: timeOrderedId(), type, payload, base, dependsOn }],
  }).commands;
  return parsed! as Extract<MobileDeviceCommand, { type: T }>;
}

async function makeFile(parentId: string | null, kind: "page" | "row" = "page") {
  const bytes = Buffer.from("%PDF-1.4\n% Sidebar fixture\n%%EOF\n");
  const attachment = {
    id: randomUUID(),
    filename: "Notes.pdf",
    mimeType: "application/pdf" as const,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    pageCount: 1,
  };
  await fileStore(app.config.dataDir).putBuffer(attachment.id, bytes, attachment.mimeType);
  const page = await createFilePage(app.db, app.config.dataDir, { id: randomUUID(), workspaceId: space, parentId, kind, title: "PDF", userId, attachment });
  return { id: page.id, attachment, bytes };
}

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  userId = await admin.id();
  space = await catalogSpace(admin, "Sidebar");
  auth = await device();
  generation = value<string>("SELECT incarnation FROM sync_instance")!;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

it("creates an offline Notebook under its queued parent with the first sheet identity intact on replay", async () => {
  ok(await admin.put("/api/admin/settings", { pageTypes: { notebook: true } }));
  const parentId = randomUUID();
  const id = randomUUID();
  const parent = command("page.create", { id: parentId, workspaceId: space, parentId: null, title: "Parent", linkInParent: false });
  const notebook = command("page.create", { id, workspaceId: space, parentId, title: "Notebook", pageType: "notebook",
    initialSheetId: id, linkInParent: false }, {}, [parent.id]);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await send([parent, notebook])).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
  }
  expect(value<string>("SELECT parent_id FROM pages WHERE id = ?", id)).toBe(parentId);
  expect(value<string>(
    "SELECT s.id FROM surface_scopes s JOIN surface_heads h ON h.pk = s.head WHERE h.page_id = ?", id,
  )).toBe(id);
});


const favorites = async (browser = admin) => ok(await browser.get("/api/favorites")).pages.map((page: { id: string }) => page.id);
const spaces = async (browser = admin) => ok(await browser.get("/api/workspaces")).workspaces.map((workspace: { id: string }) => workspace.id);
const starPositions = (actor = userId) =>
  query<{ page_id: string; position: number }>("SELECT page_id, position FROM favorites WHERE user_id = ? ORDER BY page_id", actor);
const spaceOrder = (actor = userId) => value<string>("SELECT space_order FROM users WHERE id = ?", actor);
const pageState = (id: string) => query("SELECT parent_id, deleted_at IS NOT NULL AS trashed, deleted_by, locked FROM pages WHERE id = ?", id)[0];
const auditCount = (id: string) => value<number>("SELECT count(*) FROM audit_events WHERE target_id = ? AND action IN ('page.trashed','page.restored')", id);
const receiptCount = (id: string) => value<number>("SELECT count(*) FROM mobile_command_receipts WHERE command_id = ?", id);

async function fixtureCommand(type: Operation, ids: string[], workspaceIds: string[], headers = auth, full = true) {
  const id = ids[0]!;
  if (type === "favorites.reorder") return command(type, { pageIds: [...ids].reverse() });
  if (type === "spaces.reorder") return command(type, { workspaceIds: [...workspaceIds].reverse() });
  if (type === "page.duplicate") return command(type, { id, copyId: randomUUID() });
  const base: MobileCommand["base"] = (type === "page.trash" || type === "page.restore") && full ? { lifecycle: await revision(id, "lifecycle", headers) } : {};
  return command(type, { id }, base);
}

async function browserCommand(browser: Client, type: Operation, ids: string[], workspaceIds: string[]) {
  const id = ids[0]!;
  switch (type) {
    case "favorite.add":
      return browser.put(star(id), {});
    case "favorite.remove":
      return browser.delete(star(id));
    case "favorites.reorder":
      return browser.post("/api/favorites/order", { pageIds: [...ids].reverse() });
    case "spaces.reorder":
      return browser.post("/api/workspaces/order", { workspaceIds: [...workspaceIds].reverse() });
    case "page.trash":
      return browser.delete(api(id));
    case "page.restore":
      return browser.post(api(id) + "/restore");
    case "page.duplicate":
      return browser.post(api(id) + "/duplicate");
  }
}

it.each(operations)("%s applies and replays once, journals, and matches the browser on a second device", async (type) => {
  const parent = await admin.createPage(space, "Parent");
  const id = await admin.createPage(space, "One", parent);
  const peer = await admin.createPage(space, "Two", parent);
  const child = await admin.createPage(space, "Nested", id);
  const otherSpace = await catalogSpace(admin, "Other");
  const ids = [id, peer];
  const workspaceIds = [space, otherSpace];
  if (type === "favorite.remove" || type === "favorites.reorder") {
    for (const page of ids) ok(await admin.put(star(page), {}));
  }
  if (type === "spaces.reorder") ok(await admin.post("/api/workspaces/order", { workspaceIds }));
  if (type === "page.trash" || type === "page.restore") {
    ok(await admin.patch(api(id), { locked: true }));
    ok(await admin.patch(api(peer), { locked: true }));
    ok(await admin.put(star(id), {}));
    if (type === "page.restore") for (const page of ids) ok(await admin.delete(api(page)));
  }
  if (type === "page.duplicate") {
    ok(await admin.patch(api(id), { locked: true }));
    ok(
      await admin.put(api(parent) + "/content", {
        content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: id, title: "One" } }] }] },
      }),
    );
  }

  const otherAuth = await device();
  const baseline = await snapshot(anon, otherAuth);
  const queued = await fixtureCommand(type, ids, workspaceIds);
  const close = vi.spyOn(app.collab, "closePages");
  const before = journal();
  const first = await submit([queued]);
  const [outcome] = mobileCommandResultsSchema.parse(ok(first)).outcomes;
  expect(outcome).toMatchObject(replayed);
  const after = journal();
  expect(after).toBeGreaterThan(before);
  expect((await submit([queued])).body).toBe(first.body);
  expect(journal()).toBe(after);
  expect(value<number>("SELECT count(*) FROM mobile_command_receipts WHERE command_id = ?", queued.id)).toBe(1);

  const delta = await pull(anon, otherAuth, baseline, () => 50);
  expect(delta.changes.length).toBeGreaterThan(0);
  expect(ordered(delta.entries)).toEqual(ordered((await snapshot(anon, otherAuth)).entries));
  const visible = new Set(delta.entries.flatMap((entry) => (entry.type === "page" ? [entry.id] : [])));
  if (type.startsWith("favorite")) {
    const saved = starPositions();
    const browserIds = await favorites();
    expect(
      delta.entries
        .filter((entry) => entry.type === "favorite")
        .sort((a, b) => a.order - b.order)
        .map((entry) => entry.pageId),
    ).toEqual(browserIds);
    app.db.$client.prepare("DELETE FROM favorites WHERE user_id = ?").run(userId);
    if (type !== "favorite.add") for (const page of ids) ok(await admin.put(star(page), {}));
    ok(await browserCommand(admin, type, ids, workspaceIds));
    expect(starPositions()).toEqual(saved);
    expect(await favorites()).toEqual(browserIds);
  } else if (type === "spaces.reorder") {
    const saved = spaceOrder();
    const browserIds = await spaces();
    expect(
      delta.entries
        .filter((entry) => entry.type === "space")
        .sort((a, b) => a.order - b.order)
        .map((entry) => entry.id),
    ).toEqual(browserIds);
    ok(await admin.post("/api/workspaces/order", { workspaceIds }));
    ok(await browserCommand(admin, type, ids, workspaceIds));
    expect(spaceOrder()).toBe(saved);
    expect(await spaces()).toEqual(browserIds);
  } else if (type === "page.trash" || type === "page.restore") {
    expect(visible.has(id)).toBe(type === "page.restore");
    expect(visible.has(child)).toBe(type === "page.restore");
    expect((await favorites()).includes(id)).toBe(type === "page.restore");
    expect(starPositions().some((row) => row.page_id === id)).toBe(true);
    expect(auditCount(id)).toBe(type === "page.trash" ? 1 : 2);
    expect(close).toHaveBeenCalledTimes(type === "page.trash" ? 1 : 0);
    if (type === "page.trash") expect(close).toHaveBeenCalledWith([id]);
    ok(await browserCommand(admin, type, [peer], workspaceIds));
    expect(pageState(id)).toEqual(pageState(peer));
    expect(auditCount(peer)).toBe(auditCount(id));
  } else {
    if (outcome?.outcome !== "applied" || queued.type !== "page.duplicate") throw new Error("Missing copy receipt");
    const idOfCopy = outcome.target.id;
    expect(idOfCopy).toBe(queued.payload.copyId);
    expect(visible.has(idOfCopy)).toBe(true);
    expect(hasLinkLine(app.collab, app.db, parent, idOfCopy)).toBe(true);
    const copy = ok(await browserCommand(admin, type, ids, workspaceIds)).page;
    expect(hasLinkLine(app.collab, app.db, parent, copy.id)).toBe(true);
    expect(pageState(idOfCopy)).toEqual(pageState(copy.id));
    expect(listDescendants(app.db, idOfCopy).map((page) => page.title)).toEqual(["Nested"]);
    expect(listDescendants(app.db, copy.id).map((page) => page.title)).toEqual(["Nested"]);
  }
});

describe("browser permissions", () => {
  it.each(["owner", "space editor", "page editor", "commenter", "viewer", "guest", "no access"] as const)(
    "matches %s on every sidebar action and move",
    async (role) => {
      const parent = await admin.createPage(space, "Grant parent");
      const peer = await admin.createPage(space, "Peer", parent);
      const destination = await admin.createPage(space, "Destination", parent);
      const browser = role === "owner" ? admin : role === "guest" ? await catalogGuest(app, admin, parent) : await catalogMember(app, admin, "Member");
      const memberId = await browser.id();
      if (role === "space editor" || role === "commenter" || role === "viewer") {
        ok(await admin.put(`/api/workspaces/${space}/members`, { userId: memberId, role: role === "space editor" ? "editor" : role }));
      }
      if (role === "page editor") ok(await admin.put(api(parent) + "/shares", { userId: memberId, role: "editor" }));
      const headers = role === "owner" ? auth : await device(browser);
      const full = role === "owner" || role === "space editor";
      const otherSpace = await admin.personalWorkspace();
      for (const type of operations) {
        const webPage = await admin.createPage(space, "Equal fixture", parent);
        const devicePage = await admin.createPage(space, "Equal fixture", parent);
        if (type === "page.restore") for (const page of [webPage, devicePage]) ok(await admin.delete(api(page)));
        const expected =
          type === "favorite.add"
            ? role !== "no access"
            : type === "page.duplicate"
              ? full || role === "page editor"
              : type === "page.trash" || type === "page.restore"
                ? full
                : true;
        const queued = await fixtureCommand(type, [devicePage, peer], [space, otherSpace], headers, full);
        ok(await browserCommand(browser, type, [webPage, peer], [space, otherSpace]), expected ? 200 : 404);
        expect((await send([queued], headers))[0]).toMatchObject(expected ? replayed : { outcome: "refused", reason: "no_permission" });
      }
      const webPage = await admin.createPage(space, "Move web", parent);
      const devicePage = await admin.createPage(space, "Move device", parent);
      // The route lets full-access users organise locked pages.
      for (const page of [webPage, devicePage]) ok(await admin.patch(api(page), { locked: true }));
      const base: MobileCommand["base"] = full ? { location: await revision(devicePage, "location", headers) } : {};
      ok(await browser.post(api(webPage) + "/move", { parentId: destination }), full ? 200 : 404);
      expect((await send([command("page.move", { id: devicePage, parentId: destination }, base)], headers))[0]).toMatchObject(
        full ? replayed : { outcome: "refused", reason: "no_permission" },
      );
      if (full) expect(pageState(devicePage)).toEqual(pageState(webPage));
    },
  );
});

it.each(operations)("%s rejects an earlier generation without a receipt or a write", async (type) => {
  const id = await admin.createPage(space, "Previous generation");
  if (type === "page.restore") ok(await admin.delete(api(id)));
  const queued = await fixtureCommand(type, [id], [space]);
  const before = journal();
  expect(ok(await submit([queued], auth, "f".repeat(32)), 409)).toMatchObject({ error: "commands_reset" });
  expect(value<number>("SELECT count(*) FROM mobile_command_receipts WHERE command_id = ?", queued.id)).toBe(0);
  expect(journal()).toBe(before);
});

it.each(operations)("%s rechecks the grant after an offline command was queued", async (type) => {
  const member = await catalogMember(app, admin, "Offline");
  const memberId = await member.id();
  const grant = `/api/workspaces/${space}/members`;
  ok(await admin.put(grant, { userId: memberId, role: "editor" }));
  const headers = await device(member);
  const id = await admin.createPage(space, "Accessible before removal");
  const peer = await admin.createPage(space, "Another page");
  for (const page of [id, peer]) ok(await member.put(star(page), {}));
  if (type === "page.restore") ok(await admin.delete(api(id)));
  const queued = await fixtureCommand(type, [id, peer], [space, await member.personalWorkspace()], headers);
  const prerequisite = command("favorite.remove", { id: randomUUID() });
  queued.dependsOn = [prerequisite.id];
  expect((await send([queued], headers))[0]).toMatchObject({ outcome: "blocked", reason: "dependency_missing" });
  ok(await admin.delete(`${grant}/${memberId}`));
  const before = journal();
  const accountOnly = type === "favorite.remove" || type === "favorites.reorder" || type === "spaces.reorder";
  expect((await send([queued, prerequisite], headers))[0]).toMatchObject(accountOnly ? replayed : { outcome: "refused", reason: "no_permission" });
  if (!accountOnly) expect(journal()).toBe(before);
  expect(starPositions()).toEqual([]);
});

it.each(["favorites.reorder", "spaces.reorder"] as const)(
  "%s serializes two devices with a concurrent browser addition and never drops items",
  async (type) => {
    const first = type === "spaces.reorder" ? space : await admin.createPage(space, "First");
    const second = type === "spaces.reorder" ? await catalogSpace(admin, "Second") : await admin.createPage(space, "Second");
    if (type === "favorites.reorder") for (const id of [first, second]) ok(await admin.put(star(id), {}));
    const third = type === "spaces.reorder" ? await catalogSpace(admin, "Added on web") : await admin.createPage(space, "Added on web");
    const other = await device();
    const baseline = await snapshot(anon, other);
    const a = await fixtureCommand(type, [first, second], [first, second]);
    const b = await fixtureCommand(type, [second, first], [second, first]);
    app.db.$client.exec(`
    CREATE TEMP TABLE sidebar_receipt_order (seq INTEGER PRIMARY KEY, id TEXT);
    CREATE TEMP TRIGGER trace_sidebar_receipt AFTER INSERT ON main.mobile_command_receipts
    BEGIN INSERT INTO sidebar_receipt_order (id) VALUES (NEW.command_id); END;
  `);
    const browser = type === "favorites.reorder" ? admin.put(star(third), {}) : admin.post("/api/workspaces/order", { workspaceIds: [first, third, second] });
    ok(await browser);
    const outcomes = await Promise.all([send([a]), send([b], other)]);
    expect(outcomes.flat()).toMatchObject([replayed, replayed]);
    const result = type === "spaces.reorder" ? await spaces() : await favorites();
    expect(result).toEqual(expect.arrayContaining([first, second, third]));
    expect(new Set(result).size).toBe(result.length);
    const last = value<string>("SELECT id FROM sidebar_receipt_order ORDER BY seq DESC LIMIT 1");
    expect(result.slice(0, 2)).toEqual(last === a.id ? [second, first] : [first, second]);
    expect((await send([a]))[0]).toEqual(outcomes[0]![0]);
    expect((await send([b], other))[0]).toEqual(outcomes[1]![0]);
    expect(type === "spaces.reorder" ? await spaces() : await favorites()).toEqual(result);
    const delta = await pull(anon, other, baseline, () => 50);
    const deviceIds =
      type === "spaces.reorder"
        ? delta.entries
            .filter((entry) => entry.type === "space")
            .sort((left, right) => left.order - right.order)
            .map((entry) => entry.id)
        : delta.entries
            .filter((entry) => entry.type === "favorite")
            .sort((left, right) => left.order - right.order)
            .map((entry) => entry.pageId);
    expect(deviceIds).toEqual(result);
  },
);

it("copies nested pages, File pages and rows, a Notebook, database data, links, search text and reminders like the browser", async () => {
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true, notebook: true } }));
  const root = await admin.createPage(space, "Nested source");
  const child = await admin.createPage(space, "Child", root);
  const trashed = await admin.createPage(space, "Excluded", root);
  ok(await admin.delete(api(trashed)));
  const notebook = ok(await admin.post("/api/pages", { workspaceId: space, parentId: child, pageType: "notebook", title: "Notebook" })).page;
  const standalone = await makeFile(child);
  const database = ok(await admin.post("/api/databases", { workspaceId: space, parentId: root, title: "Database" })).database;
  const column = ok(await admin.post(`/api/databases/${database.id}/properties`, { name: "Course", type: "text" })).property;
  const fileRow = await makeFile(database.id, "row");
  const row = ok(await admin.post(`/api/databases/${database.id}/rows`, { title: "Document row", values: { [column.id]: "Physics" } })).row;
  const content = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "CopyPaperTrail" },
          { type: "pageLink", attrs: { pageId: child, title: "Child" } },
        ],
      },
      {
        type: "paragraph",
        content: [
          {
            type: "dateMention",
            attrs: {
              id: randomUUID(),
              date: "2099-12-05",
              remindAt: "2099-12-05T00:00:00Z",
              remindUser: userId,
              reminder: 0,
            },
          },
        ],
      },
    ],
  };
  ok(await admin.put(api(root) + "/content", { content }));
  expect(value<number>("SELECT count(*) FROM reminders WHERE page_id = ?", root)).toBe(1);
  const browserId = ok(await admin.post(api(root) + "/duplicate")).page.id;
  const live = vi.spyOn(app.liveEvents, "rowCreated");
  const extractor = vi.spyOn(app.extractor, "wake");
  const storage = fileStore(app.config.dataDir);
  const copies = vi.spyOn(storage, "copy");
  const copyId = randomUUID();
  const queued = command("page.duplicate", { id: root, copyId });
  const result = await send([queued]);
  expect(result[0]).toMatchObject({ outcome: "applied", target: { id: copyId } });
  expect(await send([queued])).toEqual(result);
  expect(copies).toHaveBeenCalledTimes(2);
  expect(extractor).toHaveBeenCalledTimes(1);

  async function normalizedTree(id: string) {
    const descendants = listDescendants(app.db, id);
    const byId = new Map(descendants.map((page) => [page.id, page.title]));
    byId.set(id, "Root");
    expect(descendants).toHaveLength(6);
    const filePages = descendants.filter((page) => page.pageType === "file");
    expect(filePages).toHaveLength(2);
    for (const page of filePages) {
      const file = ok(await admin.get(api(page.id) + "/body"));
      expect(file.sha256).toBe(standalone.attachment.sha256);
      expect(file.attachmentId).not.toBe(standalone.attachment.id);
      expect(file.attachmentId).not.toBe(fileRow.attachment.id);
      expect((await admin.get("/api/attachments/" + file.attachmentId)).rawPayload).toEqual(standalone.bytes);
      const annotationCount = value<number>("SELECT count(*) FROM file_annotations WHERE attachment_id = ?", file.attachmentId);
      expect(annotationCount).toBe(0);
    }
    const notebookCopy = descendants.find((page) => page.title === notebook.title)!;
    expect(ok(await admin.get(api(notebookCopy.id) + "/body"))).toMatchObject({ pageType: "notebook" });
    expect(value<number>("SELECT count(*) FROM surface_heads WHERE page_id = ?", notebookCopy.id)).toBe(1);
    const relationPage = descendants.find((page) => page.title === "Child")!;
    expect(hasLinkLine(app.collab, app.db, id, relationPage.id)).toBe(false);
    expect(ok(await admin.get(api(relationPage.id) + "/backlinks")).pages.some((page: { id: string }) => page.id === id)).toBe(true);
    expect(ok(await admin.get(api(id) + "/content")).markdown).toContain("CopyPaperTrail");
    const results = ok(await admin.get("/api/search?q=CopyPaperTrail")).results;
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
    expect(value<number>("SELECT count(*) FROM reminders WHERE page_id = ?", id)).toBe(0);
    const copiedDb = descendants.find((page) => page.kind === "database")!;
    const readDb = ok(await admin.get("/api/databases/" + copiedDb.id)).database;
    const copiedColumn = readDb.properties.find((property: { name: string }) => property.name === column.name);
    expect(copiedColumn.id).not.toBe(column.id);
    expect(readDb.rows.find((entry: { title: string }) => entry.title === row.title).values[copiedColumn.id]).toBe("Physics");
    return descendants
      .map(({ parentId, pageType, title, kind, position }) => ({ title, kind, pageType, position, parent: byId.get(parentId!) }))
      .sort((a, b) => a.title.localeCompare(b.title) || a.kind.localeCompare(b.kind));
  }
  expect(await normalizedTree(copyId)).toEqual(await normalizedTree(browserId));
  const [copiedFileRow] = listDescendants(app.db, copyId).filter((page) => page.kind === "row" && page.pageType === "file");
  expect(live).toHaveBeenCalledExactlyOnceWith(copiedFileRow!.id);
  expect(app.db.$client.prepare("SELECT count(*) FROM mobile_command_effects").pluck().get()).toBe(0);
});

it("commits async prerequisites and their dependents with the same receipt and base rules", async () => {
  const parent = randomUUID();
  const create = command("page.create", { id: parent, workspaceId: space, parentId: null, title: "Offline source", linkInParent: false, pageType: "document" });
  const copyId = randomUUID();
  const copy = command("page.duplicate", { id: parent, copyId }, {}, [create.id]);
  const trash = command("page.trash", { id: copyId }, { lifecycle: { commandId: copy.id } }, [copy.id]);
  const restore = command("page.restore", { id: copyId }, { lifecycle: { commandId: trash.id } }, [trash.id]);
  const commands = [restore, trash, copy, create];
  const result = await send(commands);
  expect(result.map((outcome) => outcome.outcome)).toEqual(["applied", "applied", "applied", "applied"]);
  expect(await send(commands)).toEqual(result);
  expect(pageState(copyId)).toMatchObject({ trashed: 0 });
  expect(auditCount(copyId)).toBe(2);
});

it("restores shared descendants, preserves other people's favourites, and moves a separately trashed child to the root", async () => {
  const parent = await admin.createPage(space, "Parent for guest");
  const child = await admin.createPage(space, "Shared child", parent);
  const guest = await catalogGuest(app, admin, parent);
  ok(await guest.put(star(child), {}));
  const guestDevice = await device(guest);
  let replica = await snapshot(anon, guestDevice);
  const shared = () =>
    expect(replica.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "page", id: child }), expect.objectContaining({ type: "favorite", pageId: child })]),
    );
  shared();
  await send([await fixtureCommand("page.trash", [parent], [space])]);
  replica = await pull(anon, guestDevice, replica, () => 50);
  expect(replica.entries).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: "page", id: child })]));
  expect(starPositions(await guest.id())).toHaveLength(1);
  await send([await fixtureCommand("page.restore", [parent], [space])]);
  advanceCatalogDigestWindow();
  replica = await pull(anon, guestDevice, replica, () => 50);
  shared();

  const webChild = await admin.createPage(space, "Web child", parent);
  ok(await admin.delete(api(child)));
  ok(await admin.delete(api(webChild)));
  ok(await admin.delete(api(parent)));
  ok(await admin.post(api(webChild) + "/restore"));
  expect((await send([await fixtureCommand("page.restore", [child], [space])]))[0]).toMatchObject(replayed);
  expect(pageState(child)).toEqual(pageState(webChild));
  expect(pageState(child)).toMatchObject({ parent_id: null, trashed: 0 });
  expect(value<number>("SELECT position FROM pages WHERE id = ?", child)).toBe(value<number>("SELECT position FROM pages WHERE id = ?", webChild)! + 1);
});

it("does not restore a row out of a trashed database, or duplicate a row or Home", async () => {
  const database = ok(await admin.post("/api/databases", { workspaceId: space, title: "Data" })).database;
  const row = ok(await admin.post(`/api/databases/${database.id}/rows`, { title: "Record" })).row;
  const home = ok(await admin.get("/api/home")).pageId;
  ok(await admin.post(api(row.id) + "/duplicate"), 400);
  ok(await admin.post(api(home) + "/duplicate"), 400);
  ok(await admin.delete(api(home)), 400);
  const denied = await send([
    command("page.duplicate", { id: row.id, copyId: randomUUID() }),
    command("page.duplicate", { id: home, copyId: randomUUID() }),
    await fixtureCommand("page.trash", [home], [space]),
  ]);
  expect(denied).toMatchObject(Array.from({ length: 3 }, () => ({ outcome: "refused", reason: "validation" })));
  const legacyRowTrash = await fixtureCommand("page.trash", [row.id], [space]);
  expect((await send([legacyRowTrash]))[0]).toMatchObject(replayed);
  ok(await admin.delete(api(database.id)));
  ok(await admin.post(api(row.id) + "/restore"), 409);
  expect((await send([await fixtureCommand("page.restore", [row.id], [space])]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(pageState(row.id)).toMatchObject({ parent_id: database.id, trashed: 1 });
});

it("refuses unreadable trashed targets while removing and reordering personal favourites remains possible", async () => {
  const id = await admin.createPage(space, "Starred in Trash");
  const other = await admin.createPage(space, "Visible");
  for (const page of [id, other]) ok(await admin.put(star(page), {}));
  ok(await admin.delete(api(id)));
  const result = await send([
    command("favorite.add", { id }),
    command("page.duplicate", { id, copyId: randomUUID() }),
    await fixtureCommand("page.trash", [id], [space]),
    command("favorites.reorder", { pageIds: [other, id] }),
    command("favorite.remove", { id }),
  ]);
  const denied = { outcome: "refused", reason: "no_permission" };
  expect(result).toMatchObject([denied, denied, { outcome: "refused", reason: "target_trashed" }, replayed, replayed]);
  expect(await favorites()).toEqual([other]);
  expect(starPositions()).toEqual([{ page_id: other, position: 0 }]);
});

it("treats add and remove as idempotent and keeps later browser choices after a lost reply", async () => {
  const id = await admin.createPage(space, "Locked favourite");
  ok(await admin.patch(api(id), { locked: true }));
  const add = command("favorite.add", { id });
  ok(await admin.put(star(id), {}));
  const before = journal();
  const added = await send([add]);
  expect(added[0]).toMatchObject(replayed);
  expect(journal()).toBe(before);
  ok(await admin.delete(star(id)));
  expect(await send([add])).toEqual(added);
  expect(await favorites()).not.toContain(id);

  const remove = command("favorite.remove", { id });
  const after = journal();
  const removed = await send([remove]);
  expect(removed[0]).toMatchObject(replayed);
  expect(journal()).toBe(after);
  ok(await admin.put(star(id), {}));
  expect(await send([remove])).toEqual(removed);
  expect(await favorites()).toContain(id);
});

it("rejects stale lifecycle edits after browser trash and restore cycles, while unrelated browser edits can proceed", async () => {
  const id = await admin.createPage(space, "Original");
  const trash = await fixtureCommand("page.trash", [id], [space]);
  ok(await admin.delete(api(id)));
  const restore = await fixtureCommand("page.restore", [id], [space]);
  ok(await admin.post(api(id) + "/restore"));
  expect((await send([trash]))[0]).toMatchObject({ outcome: "conflicted", current: { fields: { lifecycle: { value: null } } } });
  ok(await admin.delete(api(id)));
  expect((await send([restore]))[0]).toMatchObject({ outcome: "conflicted" });
  const fresh = await fixtureCommand("page.restore", [id], [space]);
  expect((await send([fresh]))[0]).toMatchObject(replayed);
  const recent = await fixtureCommand("page.trash", [id], [space]);
  ok(await admin.patch(api(id), { title: "Renamed in browser" }));
  expect((await send([recent]))[0]).toMatchObject(replayed);
  expect(value<string>("SELECT title FROM pages WHERE id = ?", id)).toBe("Renamed in browser");
});

it("rejects unsigned, foreign and expired-target lifecycle bases and surplus bases on sidebar commands", async () => {
  const id = await admin.createPage(space, "Bases");
  const current = await revision(id, "lifecycle");
  const other = await device();
  expect((await send([command("page.trash", { id })]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  expect((await send([command("page.trash", { id }, { lifecycle: current })], other))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  expect((await send([command("favorite.add", { id }, { lifecycle: current })]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  ok(await admin.delete(api(id)));
  const restore = await fixtureCommand("page.restore", [id], [space]);
  ok(await admin.delete(api(id) + "/permanent"));
  expect((await send([restore]))[0]).toMatchObject({ outcome: "refused", reason: "target_deleted" });
});

it("copies the browser's latest committed content and refuses taken or reserved IDs and disabled page types", async () => {
  const id = await admin.createPage(space, "Before");
  const queued = command("page.duplicate", { id, copyId: randomUUID() });
  ok(await admin.patch(api(id), { title: "After" }));
  const browserCopy = ok(await admin.post(api(id) + "/duplicate")).page;
  expect((await send([queued]))[0]).toMatchObject({ outcome: "applied", target: { fields: { title: { value: browserCopy.title } } } });
  expect((await send([command("page.duplicate", { id, copyId: queued.payload.copyId })]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });

  ok(await admin.put("/api/admin/settings", { pageTypes: { notebook: true } }));
  const notebook = ok(await admin.post("/api/pages", { workspaceId: space, pageType: "notebook" })).page;
  ok(await admin.delete(api(notebook.id)));
  ok(await admin.delete(api(notebook.id) + "/permanent"));
  expect((await send([command("page.duplicate", { id, copyId: notebook.id })]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });

  const other = ok(await admin.post("/api/pages", { workspaceId: space, pageType: "notebook" })).page;
  const typed = command("page.duplicate", { id: other.id, copyId: randomUUID() });
  ok(await admin.put("/api/admin/settings", { pageTypes: { notebook: false } }));
  ok(await admin.post(api(other.id) + "/duplicate"), 409);
  expect((await send([typed]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
});

it.each(["page.duplicate", "page.restore"] as const)("%s repeats authorization after file I/O and rolls back a staged write", async (type) => {
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
  const member = await catalogMember(app, admin, "Staging");
  const memberId = await member.id();
  ok(await admin.put(`/api/workspaces/${space}/members`, { userId: memberId, role: "editor" }));
  const headers = await device(member);
  const source = await makeFile(null);
  if (type === "page.restore") ok(await admin.delete(api(source.id)));
  const queued = await fixtureCommand(type, [source.id], [space], headers);
  const store = fileStore(app.config.dataDir);
  const revoke = () => app.db.$client.prepare("DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?").run(space, memberId);
  let staged: string | undefined;
  if (type === "page.duplicate") {
    const copy = store.copy.bind(store);
    vi.spyOn(store, "copy").mockImplementationOnce(async (from, to) => {
      const copied = await copy(from, to);
      staged = to;
      revoke();
      return copied;
    });
  } else {
    const size = store.size.bind(store);
    vi.spyOn(store, "size").mockImplementationOnce(async (id) => {
      const bytes = await size(id);
      revoke();
      return bytes;
    });
  }
  const [outcome] = await send([queued], headers);
  expect(outcome).toMatchObject({ outcome: "refused", reason: "no_permission" });
  if (queued.type === "page.duplicate") {
    expect(pageState(queued.payload.copyId)).toBeUndefined();
    expect(staged).toBeDefined();
    expect(await store.size(staged!)).toBeNull();
  } else {
    expect(pageState(source.id)).toMatchObject({ trashed: 1 });
    expect(auditCount(source.id)).toBe(1);
  }
  expect((await send([queued], headers))[0]).toEqual(outcome);
});

it("checks stored PDFs on restore and leaves a page in the trash when its original is absent", async () => {
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
  const root = await admin.createPage(space, "Missing PDF below");
  const source = await makeFile(root);
  ok(await admin.delete(api(root)));
  const restore = await fixtureCommand("page.restore", [root], [space]);
  await fileStore(app.config.dataDir).remove(source.attachment.id);
  ok(await admin.post(api(root) + "/restore"), 409);
  const before = journal();
  expect((await send([restore]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(pageState(root)).toMatchObject({ trashed: 1 });
  expect(journal()).toBe(before);
});

it("rejects a generation reset during File copy and does not leave any clone or staged object", async () => {
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
  const source = await makeFile(null);
  const queued = command("page.duplicate", { id: source.id, copyId: randomUUID() });
  const store = fileStore(app.config.dataDir);
  const copy = store.copy.bind(store);
  let staged: string | undefined;
  vi.spyOn(store, "copy").mockImplementationOnce(async (from, to) => {
    const result = await copy(from, to);
    staged = to;
    app.db.$client.prepare("UPDATE sync_instance SET incarnation = ?").run("f".repeat(32));
    return result;
  });
  ok(await submit([queued]), 409);
  expect(pageState(queued.payload.copyId)).toBeUndefined();
  expect(staged).toBeDefined();
  expect(await store.size(staged!)).toBeNull();
  expect(value<number>("SELECT count(*) FROM mobile_command_receipts WHERE command_id = ?", queued.id)).toBe(0);
});

it("requires a page to be directly trashed, even with a valid full-access revision", async () => {
  const parent = await admin.createPage(space, "Deleted ancestor");
  const child = await admin.createPage(space, "Inherited Trash only", parent);
  ok(await admin.delete(api(parent)));
  ok(await admin.post(api(child) + "/restore"), 400);
  const queued = await fixtureCommand("page.restore", [child], [space]);
  expect((await send([queued]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(pageState(child)).toMatchObject({ trashed: 0, parent_id: parent });
});

it("advances the lifecycle clock when a browser write's wall time is older", async () => {
  const id = await admin.createPage(space, "Clock correction");
  const ahead = Date.now() + 10 * 60_000;
  app.db.$client.prepare("UPDATE pages SET field_clock = json_set(field_clock, '$.deletedAt', ?) WHERE id = ?").run(ahead, id);
  const initial = await revision(id, "lifecycle");
  ok(await admin.delete(api(id)));
  const deleted = await revision(id, "lifecycle");
  ok(await admin.post(api(id) + "/restore"));
  const restored = await revision(id, "lifecycle");
  expect([initial, deleted, restored].map((proof) => Number(proof.split(".")[0]))).toEqual([ahead, ahead + 1, ahead + 2]);
});

it("allows a full page share to move within a shared parent and requires space membership to cross spaces", async () => {
  const parent = await admin.createPage(space, "Shared tree");
  const member = await catalogMember(app, admin, "FullShare");
  ok(await admin.put(api(parent) + "/shares", { userId: await member.id(), role: "full" }));
  const headers = await device(member);
  const web = await admin.createPage(space, "Browser move", parent);
  const ipad = await admin.createPage(space, "Device move", parent);
  const destination = await admin.createPage(space, "Shared destination", parent);
  ok(await member.post(api(web) + "/move", { parentId: destination }));
  const move = command("page.move", { id: ipad, parentId: destination }, { location: await revision(ipad, "location", headers) });
  expect((await send([move], headers))[0]).toMatchObject(replayed);
  expect(pageState(ipad)).toEqual(pageState(web));
  const otherSpace = await catalogSpace(admin, "Destination space");
  ok(await member.post(api(web) + "/move", { parentId: null, workspaceId: otherSpace }), 403);
  const crossing = command("page.move", { id: ipad, parentId: null, workspaceId: otherSpace }, { location: await revision(ipad, "location", headers) });
  expect((await send([crossing], headers))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(pageState(ipad)).toEqual(pageState(web));
});

it("keeps a copied subtree, its files and effects together with the receipt", async () => {
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
  const source = await makeFile(null);
  const queued = command("page.duplicate", { id: source.id, copyId: randomUUID() });
  const store = fileStore(app.config.dataDir);
  const copy = vi.spyOn(store, "copy");
  const before = journal();
  app.db.$client.exec(`
    CREATE TEMP TRIGGER fail_sidebar_receipt BEFORE INSERT ON main.mobile_command_receipts
    BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END;
  `);
  ok(await submit([queued]), 500);
  expect(pageState(queued.payload.copyId)).toBeUndefined();
  expect(journal()).toBe(before);
  expect(value<number>("SELECT count(*) FROM mobile_command_effects")).toBe(0);
  expect(copy).toHaveBeenCalledTimes(1);
  expect(await store.size(copy.mock.calls[0]![1])).toBeNull();
  app.db.$client.exec("DROP TRIGGER fail_sidebar_receipt");
  expect((await send([queued]))[0]).toMatchObject({ outcome: "applied", target: { id: queued.payload.copyId } });
});

it("reports a lifecycle conflict on the second device after trash and restore", async () => {
  const id = await admin.createPage(space, "Shared lifecycle");
  const other = await device();
  for (const type of ["page.trash", "page.restore"] as const) {
    const first = await fixtureCommand(type, [id], [space]);
    const second = await fixtureCommand(type, [id], [space], other);
    expect((await send([first]))[0]).toMatchObject(replayed);
    const before = journal();
    const [conflict] = await send([second], other);
    expect(conflict).toMatchObject({
      outcome: "conflicted",
      current: {
        id,
        fields: {
          lifecycle: { value: type === "page.trash" ? expect.any(Number) : null },
        },
      },
    });
    expect((await send([second], other))[0]).toEqual(conflict);
    expect(journal()).toBe(before);
  }
  expect(auditCount(id)).toBe(2);
});

it("reports a trashed ancestor to a queued child trash without changing the child's lifecycle", async () => {
  const parent = await admin.createPage(space, "Parent");
  const child = await admin.createPage(space, "Child", parent);
  const queued = await fixtureCommand("page.trash", [child], [space]);
  ok(await admin.delete(api(parent)));
  expect((await send([queued]))[0]).toMatchObject({ outcome: "refused", reason: "target_trashed" });
  expect(pageState(child)).toMatchObject({ parent_id: parent, trashed: 0 });
});

it.each(["source", "destination"] as const)("keeps target_trashed for an older move queued before its %s entered Trash", async (trashed) => {
  const id = await admin.createPage(space, "Move source");
  const parentId = await admin.createPage(space, "Move destination");
  const oldClient = ok(await anon.request("GET", `${path}/revisions?id=${id}`, undefined, auth));
  const move = command("page.move", { id, parentId }, { location: oldClient.fields.location.revision });
  ok(await admin.delete(api(trashed === "source" ? id : parentId)));
  expect((await send([move]))[0]).toMatchObject({ outcome: "refused", reason: "target_trashed" });
  expect(pageState(id)).toMatchObject({ parent_id: null });
});

it("uses the signed trash proof to detect a legacy replacement under the original ID", async () => {
  const id = await admin.createPage(space, "Original");
  const queued = await fixtureCommand("page.trash", [id], [space]);
  ok(await admin.delete(api(id)));
  ok(await admin.delete(api(id) + "/permanent"));
  app.db.$client.prepare("DELETE FROM surface_retired_pages WHERE id = ?").run(id); // Model an ID reused before reservations.
  app.db.$client.prepare("INSERT INTO pages (id, workspace_id, title, created_at) VALUES (?, ?, 'Replacement', ?)").run(id, space, Date.now() + 1_000);
  expect((await send([queued]))[0]).toMatchObject({ outcome: "refused", reason: "target_deleted" });
  expect(pageState(id)).toMatchObject({ trashed: 0 });
});

it("requires a single lifecycle base and reserves both explicit revision reads for full access", async () => {
  const id = await admin.createPage(space, "Revision guards");
  const editor = await catalogMember(app, admin, "Editor");
  ok(await admin.put(api(id) + "/shares", { userId: await editor.id(), role: "editor" }));
  const headers = await device(editor);
  ok(await anon.request("GET", `${path}/revisions?id=${id}`, undefined, headers));
  for (const field of ["lifecycle", "location"]) {
    ok(await anon.request("GET", `${path}/revisions?id=${id}&field=${field}`, undefined, headers), 404);
  }
  const base = { lifecycle: await revision(id, "lifecycle"), location: await revision(id, "location") };
  expect((await send([command("page.trash", { id }, base)]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(pageState(id)).toMatchObject({ trashed: 0 });
});

it("refuses device and browser sidebar operations on a hidden synced block alike", async () => {
  const parent = await admin.createPage(space, "Host");
  const id = randomUUID();
  app.db.$client.prepare("INSERT INTO pages (id, workspace_id, parent_id, title, kind) VALUES (?, ?, ?, 'Hidden content', 'block')").run(id, space, parent);
  ok(await admin.put(star(id), {}), 404);
  // A star kept from before the browser refused it too.
  app.db.$client.prepare("INSERT INTO favorites (user_id, page_id, position) VALUES (?, ?, 0)").run(userId, id);
  expect(await favorites()).toEqual([]);
  for (const field of ["lifecycle", "location"]) {
    const response = await anon.request("GET", `${path}/revisions?id=${id}&field=${field}`, undefined, auth);
    ok(response, 404);
    expect(response.body).not.toContain("Hidden content");
  }
  const life = await revision(parent, "lifecycle");
  const location = await revision(parent, "location");
  const denied = await send([
    command("favorite.add", { id }),
    command("favorite.remove", { id }),
    command("favorites.reorder", { pageIds: [id] }),
    command("page.trash", { id }, { lifecycle: life }),
    command("page.restore", { id }, { lifecycle: life }),
    command("page.duplicate", { id, copyId: randomUUID() }),
    command("page.move", { id, parentId: null }, { location }),
    command("page.move", { id: parent, parentId: id }, { location }),
  ]);
  expect(denied).toMatchObject(denied.map(() => ({ outcome: "refused", reason: "no_permission" })));
  expect(starPositions()).toEqual([{ page_id: id, position: 0 }]);
  expect(pageState(id)).toMatchObject({ parent_id: parent, trashed: 0 });
});

it("removes and reorders only the signed-in account's favourites", async () => {
  const member = await catalogMember(app, admin, "Reader");
  const memberId = await member.id();
  ok(await admin.put(`/api/workspaces/${space}/members`, { userId: memberId, role: "viewer" }));
  const one = await admin.createPage(space, "One");
  const two = await admin.createPage(space, "Two");
  const three = await admin.createPage(space, "Three");
  for (const id of [one, two, three]) {
    ok(await admin.put(star(id), {}));
    ok(await member.put(star(id), {}));
  }
  const before = starPositions(memberId);
  expect(await send([command("favorites.reorder", { pageIds: [three, one, two] })])).toMatchObject([replayed]);
  expect(starPositions(memberId)).toEqual(before);
  expect(await favorites()).toEqual([three, one, two]);
  expect(await send([command("favorite.remove", { id: one })])).toMatchObject([replayed]);
  expect(starPositions(memberId)).toEqual(before);
  expect(await favorites()).toEqual([three, two]);
});

it("deduplicates visible spaces and ignores both unshared and nonexistent space IDs", async () => {
  const member = await catalogMember(app, admin, "Organiser");
  const headers = await device(member);
  const personal = await member.personalWorkspace();
  ok(await admin.put(`/api/workspaces/${space}/members`, { userId: await member.id(), role: "viewer" }));
  const hidden = await catalogSpace(admin, "Unshared");
  const order = command("spaces.reorder", { workspaceIds: [space, hidden, personal, randomUUID(), space, personal] });
  expect(await send([order], headers)).toMatchObject([replayed]);
  expect(spaceOrder(await member.id())).toBe(JSON.stringify([space, personal]));
  expect(await spaces(member)).toEqual([space, personal]);
});

it("counts IDs across both reorder types and receipts the excess without writing it", async () => {
  const id = await admin.createPage(space, "Unaffected favourite");
  const pageIds = Array.from({ length: MOBILE_COMMAND_REORDER_IDS_MAX - 1 }, () => "unused");
  const first = command("favorites.reorder", { pageIds });
  const exact = command("spaces.reorder", { workspaceIds: [space] });
  const excess = command("spaces.reorder", { workspaceIds: [await admin.personalWorkspace()] });
  const later = command("favorite.add", { id });
  const outcomes = await send([first, exact, excess, later]);
  expect(outcomes).toMatchObject([replayed, replayed, { outcome: "refused", reason: "validation" }, replayed]);
  expect(spaceOrder()).toBe(JSON.stringify([space]));
  expect(await favorites()).toEqual([id]);
  expect((await send([excess]))[0]).toEqual(outcomes[2]);
});

it("applies two prepared duplicates to their own targets in a single batch", async () => {
  const one = await admin.createPage(space, "One");
  const two = await admin.createPage(space, "Two");
  await admin.createPage(space, "One child", one);
  await admin.createPage(space, "Two child", two);
  const a = command("page.duplicate", { id: one, copyId: randomUUID() });
  const b = command("page.duplicate", { id: two, copyId: randomUUID() });
  expect(await send([a, b])).toMatchObject([a, b].map(({ payload }) => ({ outcome: "applied", target: { id: payload.copyId } })));
  expect(listDescendants(app.db, a.payload.copyId).map((page) => page.title)).toEqual(["One child"]);
  expect(listDescendants(app.db, b.payload.copyId).map((page) => page.title)).toEqual(["Two child"]);
});

it("does not re-enter the write transaction when a prepared commit throws", async () => {
  const id = await admin.createPage(space, "Prepared restore");
  ok(await admin.delete(api(id)));
  const restore = command("page.restore", { id });
  const pending = new PrepareSidebarCommand(restore, { userId, sessionId: randomUUID(), incarnation: generation });
  const reset = new HttpError(409, "commands_reset", "Generation changed.");
  const commit = vi.fn(() => {
    throw reset;
  });
  await expect(prepareSidebarCommand({ server: app }, pending, commit)).rejects.toBe(reset);
  expect(commit).toHaveBeenCalledExactlyOnceWith({ type: "page.restore" });
});

it.each(["page.trash", "page.restore"] as const)("rolls back %s and its receipt when an audit insert fails", async (type) => {
  const id = await admin.createPage(space, "Audit target");
  if (type === "page.restore") ok(await admin.delete(api(id)));
  const queued = await fixtureCommand(type, [id], [space]);
  const before = { state: pageState(id), journal: journal(), audit: auditCount(id) };
  app.db.$client.exec("CREATE TEMP TRIGGER fail_sidebar_audit BEFORE INSERT ON main.audit_events BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
  ok(await submit([queued]), 500);
  expect({ state: pageState(id), journal: journal(), audit: auditCount(id) }).toEqual(before);
  expect(receiptCount(queued.id)).toBe(0);
  app.db.$client.exec("DROP TRIGGER fail_sidebar_audit");
  expect(await send([queued])).toMatchObject([replayed]);
  expect(auditCount(id)).toBe(before.audit! + 1);
});

it("links a duplicate at most once and skips a copy that has moved", async () => {
  const parent = await admin.createPage(space, "Link parent");
  const source = await admin.createPage(space, "Source", parent);
  const {
    page: { id: copy },
  } = ok(await admin.post("/api/pages", { workspaceId: space, parentId: parent, title: "Copy", linkInParent: false }));
  const moved = await admin.createPage(space, "Moved copy");
  await linkDuplicate(app.db, app.collab, parent, source, copy);
  await linkDuplicate(app.db, app.collab, parent, source, copy);
  await linkDuplicate(app.db, app.collab, parent, source, moved);
  const links = readContent(app.collab, app.db, parent)
    .content?.flatMap((node) => node.content ?? [])
    .filter((node) => node.type === "pageLink");
  expect(links?.map((node) => node.attrs?.pageId)).toEqual([source, copy]);
});

it.each(["source in Trash", "parent downgraded", "root downgraded", "source becomes Home", "source becomes a block"] as const)(
  "rechecks duplicate eligibility inside the commit after a staging change (%s)",
  async (change) => {
    ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
    const parent = change === "root downgraded" ? null : await admin.createPage(space, "Destination");
    const sourceId = change === "source becomes a block" ? await admin.createPage(space, "Document", parent) : (await makeFile(parent)).id;
    if (change === "source becomes a block") await makeFile(sourceId);
    const member = await catalogMember(app, admin, "Copier");
    const actor = await member.id();
    const headers = await device(member);
    if (parent) {
      ok(await admin.put(api(parent) + "/shares", { userId: actor, role: "editor" }));
    } else {
      ok(await admin.put(`/api/workspaces/${space}/members`, { userId: actor, role: "editor" }));
    }
    const queued = command("page.duplicate", { id: sourceId, copyId: randomUUID() });
    const files = fileStore(app.config.dataDir);
    const copy = files.copy.bind(files);
    let staged: string | undefined;
    vi.spyOn(files, "copy").mockImplementationOnce(async (from, to) => {
      const result = await copy(from, to);
      staged = to;
      if (change === "source in Trash") ok(await admin.delete(api(sourceId)));
      if (change === "parent downgraded") ok(await admin.put(api(parent!) + "/shares", { userId: actor, role: "viewer" }));
      if (change === "root downgraded") ok(await admin.put(`/api/workspaces/${space}/members`, { userId: actor, role: "viewer" }));
      if (change === "source becomes Home") app.db.$client.prepare("UPDATE users SET home_page_id = ? WHERE id = ?").run(sourceId, actor);
      if (change === "source becomes a block") app.db.$client.prepare("UPDATE pages SET kind = 'block', page_type = NULL WHERE id = ?").run(sourceId);
      return result;
    });
    expect(await send([queued], headers)).toMatchObject([{ outcome: "refused", reason: change === "source becomes Home" ? "validation" : "no_permission" }]);
    expect(pageState(queued.payload.copyId)).toBeUndefined();
    expect(staged).toBeDefined();
    expect(await files.size(staged!)).toBeNull();
  },
);

const storageFailures = [
  ["page.duplicate", false],
  ["page.duplicate", true],
  ["page.restore", false],
  ["page.restore", true],
] as const;

it.each(storageFailures)("%s retries transient storage errors with earlier committed work %s", async (type, inBatch) => {
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true } }));
  const source = await makeFile(null);
  const other = await admin.createPage(space, "Independent favourite");
  if (type === "page.restore") ok(await admin.delete(api(source.id)));
  const queued = await fixtureCommand(type, [source.id], [space]);
  const prefix = command("favorite.add", { id: other });
  const batch = inBatch ? [prefix, queued] : [queued];
  const files = fileStore(app.config.dataDir);
  const method = type === "page.duplicate" ? "copy" : "size";
  const failure = vi.spyOn(files, method).mockRejectedValueOnce(new Error("Transient storage outage"));
  ok(await submit(batch), 500);
  failure.mockRestore();
  expect(receiptCount(queued.id)).toBe(0);
  expect(receiptCount(prefix.id)).toBe(inBatch ? 1 : 0);
  if (queued.type === "page.duplicate") expect(pageState(queued.payload.copyId)).toBeUndefined();
  else expect(pageState(source.id)).toMatchObject({ trashed: 1 });
  const result = await send(batch);
  expect(result).toMatchObject(batch.map(() => replayed));
  expect(await send(batch)).toEqual(result);
  expect(receiptCount(queued.id)).toBe(1);
  if (queued.type === "page.duplicate") expect(pageState(queued.payload.copyId)).toMatchObject({ trashed: 0 });
  else expect(auditCount(source.id)).toBe(2);
});
