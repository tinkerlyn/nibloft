import { randomUUID } from "node:crypto";
import {
  BUILTIN_TEMPLATES,
  GALLERY_BLUEPRINT_VERSION,
  LOCALES,
  MOBILE_COMMAND_RETENTION_MS,
  mobileCatalogSnapshotSchema,
  mobileCommandResultsSchema,
  mobilePageCommandSchema,
  type MobileGalleryCommand,
} from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readContent } from "../src/collab.js";
import { timeOrderedId } from "../src/audit.js";
import { pages } from "../src/db/schema.js";
import { BUILTIN_TEXT } from "../src/gallery-builtins-text.js";
import { createCommandStore } from "../src/mobile/commands/store.js";
import { catalogGuest, catalogMember, catalogSpace, ok } from "./fixtures/mobile-catalog.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const path = "/api/mobile/v1/commands";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let auth: ReturnType<typeof bearer>;
let workspaceId: string;
let incarnation: string;
const device = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
const snapshot = async () =>
  mobileCatalogSnapshotSchema.parse(ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot?sidebarVersion=2", undefined, auth)));
const send = (commands: unknown[], headers = auth) => anon.post(path, { incarnation, commands }, headers);
const submit = async (commands: unknown[], headers = auth) => mobileCommandResultsSchema.parse(ok(await send(commands, headers))).outcomes;
const page = (id: string) => app.db.select().from(pages).where(eq(pages.id, id)).get();
const children = (id: string) => app.db.select().from(pages).where(eq(pages.parentId, id)).orderBy(pages.position).all();
const counts = () =>
  app.db.$client
    .prepare(
      `SELECT
  (SELECT count(*) FROM pages) AS pages, (SELECT count(*) FROM database_properties) AS properties,
  (SELECT count(*) FROM database_views) AS views, (SELECT count(*) FROM mobile_catalog_changes) AS changes,
  (SELECT count(*) FROM mobile_command_receipts) AS receipts`,
    )
    .get();

function create(overrides: Partial<MobileGalleryCommand["payload"]> = {}): MobileGalleryCommand {
  return {
    id: timeOrderedId(),
    type: "gallery.create",
    base: {},
    dependsOn: [],
    payload: {
      id: randomUUID(),
      workspaceId,
      templateId: "builtin:journal",
      locale: "de",
      anchorDate: "2024-03-01",
      blueprintVersion: GALLERY_BLUEPRINT_VERSION,
      ...overrides,
    },
  };
}

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  auth = await device(admin);
  workspaceId = await catalogSpace(admin, "Chosen destination");
  incarnation = (await snapshot()).watermark.incarnation;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

it("creates all seven localized trees at the exact catalog roots with dates anchored across leap day", async () => {
  const commands = BUILTIN_TEMPLATES.map((name, i) => create({ templateId: `builtin:${name}`, locale: LOCALES[i % LOCALES.length] }));
  const outcomes = await submit(commands);
  const { entries } = await snapshot();
  const dates = {
    project: "2024-03-13",
    crm: "2024-03-10",
    meeting: "2024-02-29T10:00",
    wiki: "2024-01-01",
    journal: "2024-03-01",
    reading: "2024-02-16",
    budget: "2024-02-28",
  };
  for (const [i, command] of commands.entries()) {
    const { id, locale } = command.payload;
    const key = BUILTIN_TEMPLATES[i]!;
    const title = BUILTIN_TEXT[locale][`${key}.name`];
    expect(outcomes[i]).toMatchObject({ outcome: "applied", id: command.id, target: { id, fields: {} } });
    expect(entries).toContainEqual(expect.objectContaining({ type: "page", id, title, workspaceId, parentId: null }));
    const root = page(id)!;
    expect(root.contentState).toBeTruthy();
    const nested = children(id);
    for (const child of nested) {
      expect(child.workspaceId).toBe(workspaceId);
      expect(JSON.stringify(root.contentJson)).toContain(child.id);
    }
    expect(JSON.stringify(nested.flatMap((p) => children(p.id).map((row) => row.props)))).toContain(dates[key]);
  }
  const written = counts();
  expect(await submit(commands)).toEqual(outcomes);
  expect(counts()).toEqual(written);
});

it("links a starter alongside an empty child, without duplicating the link when the receipt is retried", async () => {
  const parentId = await admin.createPage(workspaceId, "Parent");
  const emptyId = randomUUID();
  expect(await submit([{
    id: timeOrderedId(),
    type: "page.create",
    base: {},
    dependsOn: [],
    payload: { id: emptyId, workspaceId, parentId, pageType: "document", title: "Empty", linkInParent: true },
  }])).toMatchObject([{ outcome: "applied", target: { id: emptyId } }]);
  const otherSpace = await catalogSpace(admin, "Elsewhere");
  const wrongWorkspace = create({ workspaceId: otherSpace, parentId });
  const queued = create({ parentId });
  const [outcome, denied] = await submit([queued, wrongWorkspace]);
  expect(outcome).toMatchObject({ outcome: "applied", target: { id: queued.payload.id } });
  expect(denied).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(children(parentId).map(({ id }) => id)).toEqual([emptyId, queued.payload.id]);
  expect(children(queued.payload.id).length).toBeGreaterThan(0);
  const childLinks = () => readContent(app.collab, app.db, parentId).content?.flatMap(
    (block) => block.content?.filter((node) => node.type === "pageLink").map((node) => node.attrs?.pageId) ?? [],
  );
  expect(childLinks()).toEqual([emptyId, queued.payload.id]);
  // The client can lose the successful reply even though both the page and the link are already committed.
  expect(await submit([queued])).toEqual([outcome]);
  expect(childLinks()).toEqual([emptyId, queued.payload.id]);
  ok(await admin.delete("/api/pages/" + parentId));
  expect(await submit([create({ parentId })])).toMatchObject([{ outcome: "refused", reason: "no_permission" }]);
});

it("binds the entire request, including blocked attempts, and never reconstructs success from an occupied ID", async () => {
  const prerequisite = create();
  const queued = { ...create(), dependsOn: [prerequisite.id] };
  expect(await submit([queued])).toMatchObject([{ outcome: "blocked", reason: "dependency_missing" }]);
  expect(await submit([{ ...queued, dependsOn: [] }])).toMatchObject([{ reason: "id_reused" }]);
  const [first, duplicate] = await submit([queued, queued, prerequisite]);
  expect(first).toMatchObject({ outcome: "applied", target: { id: queued.payload.id } });
  expect(duplicate).toEqual(first);
  const changed = [
    { locale: "en" },
    { templateId: "builtin:crm" },
    { anchorDate: "2024-03-02" },
    { blueprintVersion: GALLERY_BLUEPRINT_VERSION + 1 },
    { workspaceId: randomUUID() },
    { id: randomUUID() },
  ];
  for (const patch of changed) {
    expect(await submit([{ ...queued, payload: { ...queued.payload, ...patch } }])).toMatchObject([{ reason: "id_reused" }]);
  }
  ok(await admin.patch("/api/pages/" + queued.payload.id, { title: "Later edit" }));
  expect(await submit([queued])).toEqual([first]);
  expect(page(queued.payload.id)?.title).toBe("Later edit");
  expect(await submit([prerequisite], await device(admin))).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  createCommandStore(app.db, app.config.appSecret).expire(Date.now() + MOBILE_COMMAND_RETENTION_MS + 1000);
  expect(await submit([queued])).toMatchObject([{ outcome: "refused", reason: "expired" }]);
});

it("uses the same opaque collision refusal for own, hidden, trashed and retired IDs", async () => {
  const other = await catalogMember(app, admin, "Other");
  const own = await admin.createPage(workspaceId, "Blank");
  const hidden = await other.createPage(await other.personalWorkspace(), "Private");
  const trashed = await admin.createPage(workspaceId, "Trashed");
  const retired = await admin.createPage(workspaceId, "Retired");
  for (const id of [trashed, retired]) ok(await admin.delete("/api/pages/" + id));
  ok(await admin.delete("/api/pages/" + retired + "/permanent"));
  const commands = [own, hidden, trashed, retired].map((id) => create({ id }));
  const results = await submit(commands);
  expect(results).toEqual(commands.map(({ id }) => ({ id, outcome: "refused", reason: "validation", message: expect.any(String) })));
  expect(new Set(results.map((result) => "message" in result && result.message)).size).toBe(1);
  expect(children(own)).toHaveLength(0);
  expect(page(own)?.contentState).toBeNull();
  expect(page(retired)).toBeUndefined();
});

it("checks workspace rights on delivery and live page visibility on replay, without redirecting", async () => {
  const member = await catalogMember(app, admin, "Editor");
  const headers = await device(member);
  const userId = await member.id();
  const members = `/api/workspaces/${workspaceId}/members`;
  ok(await admin.put(members, { userId, role: "editor" }));
  const queued = create();
  const [first] = await submit([queued], headers);
  expect(first).toMatchObject({ outcome: "applied" });
  const denied = { outcome: "refused", reason: "no_permission" };
  const pending = create();
  ok(await admin.put(members, { userId, role: "viewer" }));
  expect(await submit([queued, pending], headers)).toMatchObject([first, denied]);
  ok(await admin.delete(members + "/" + userId));
  expect(await submit([queued, create()], headers)).toMatchObject([denied, denied]);
  ok(await admin.put(members, { userId, role: "editor" }));
  expect(await submit([queued, pending], headers)).toMatchObject([first, denied]);
  expect(page(pending.payload.id)).toBeUndefined();
  // An old workspace membership must not authorize a newly demoted guest.
  app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(userId);
  expect(await submit([queued, create()], headers)).toMatchObject([denied, denied]);
  app.db.$client.prepare("UPDATE users SET role = 'member' WHERE id = ?").run(userId);
  const url = "/api/pages/" + queued.payload.id;
  ok(await admin.delete(url));
  expect(await submit([queued], headers)).toMatchObject([denied]);
  ok(await admin.delete(url + "/permanent"));
  expect(await submit([queued], headers)).toMatchObject([denied]);
  expect(page(queued.payload.id)).toBeUndefined();
});

it("denies account, missing and guest destinations even with a shared page grant", async () => {
  const shared = await admin.createPage(workspaceId, "Shared");
  const guest = await catalogGuest(app, admin, shared);
  ok(await admin.put(`/api/pages/${shared}/shares`, { userId: await guest.id(), role: "editor" }));
  const commands = [create({ workspaceId: ok(await admin.get("/api/account-space")).id }), create({ workspaceId: randomUUID() }), create()];
  const results = [...(await submit(commands.slice(0, 2))), ...(await submit(commands.slice(2), await device(guest)))];
  expect(results).toEqual(commands.map(({ id }) => ({ id, outcome: "refused", reason: "no_permission", message: expect.any(String) })));
  for (const command of commands) expect(page(command.payload.id)).toBeUndefined();
});

it("keeps web routes session-only and rejects malformed, fill, custom and changed-blueprint requests", async () => {
  const command = create();
  expect(mobilePageCommandSchema.safeParse(command).success).toBe(false);
  const { templateId: id } = command.payload;
  expect((await anon.post("/api/gallery/use", { id, workspaceId }, auth)).statusCode).toBe(403);
  expect((await admin.post(path, { incarnation, commands: [command] })).statusCode).toBe(401);
  for (const patch of [
    { pageId: randomUUID() },
    { parentId: {} },
    { templateId: randomUUID() },
    { templateId: "builtin:other" },
    { locale: "hu" },
    { anchorDate: "2025-02-29" },
    { anchorDate: "2024-03-01T00:00Z" },
    { id: "legacy" },
    { blueprintVersion: undefined },
  ]) {
    expect((await send([{ ...command, payload: { ...command.payload, ...patch } }])).statusCode).toBe(400);
  }
  const stale = create({ blueprintVersion: GALLERY_BLUEPRINT_VERSION + 1 });
  const badBase = { ...command, base: { title: { commandId: stale.id } } };
  expect(await submit([stale, badBase])).toMatchObject([{ reason: "definition_edited" }, { reason: "validation" }]);
  expect(page(stale.payload.id)).toBeUndefined();
  expect(page(command.payload.id)).toBeUndefined();
});

it("rejects a stale generation and a session revoked after admission before writing anything", async () => {
  const before = counts();
  const command = create();
  const reset = await anon.post(path, { incarnation: "0".repeat(32), commands: [command] }, auth);
  expect(reset.statusCode).toBe(409);
  expect(reset.json().error).toBe("commands_reset");
  const bracket = app.liveEvents.routeRowCreationSeparately;
  vi.spyOn(app.liveEvents, "routeRowCreationSeparately").mockImplementationOnce((run) => {
    app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ?").run(Date.now());
    return bracket(run);
  });
  expect((await send([command])).statusCode).toBe(401);
  expect(counts()).toEqual(before);
});

it("rolls back the complete tree, catalog and receipt on late failure and retries unchanged", async () => {
  const before = counts();
  const command = create({ templateId: "builtin:crm" });
  app.db.$client.exec("CREATE TEMP TRIGGER fail_receipt AFTER INSERT ON mobile_command_receipts BEGIN SELECT RAISE(ABORT, 'rollback'); END");
  expect((await send([command])).statusCode).toBe(500);
  expect(counts()).toEqual(before);
  app.db.$client.exec("DROP TRIGGER fail_receipt");
  expect(await submit([command])).toMatchObject([{ outcome: "applied" }]);
  expect(children(command.payload.id)).toHaveLength(2);
});
