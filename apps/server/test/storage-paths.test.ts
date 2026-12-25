import { randomUUID } from "node:crypto";
import { tIn } from "@nibloft/shared";
import type { SurfaceManifest, SurfaceOperation } from "@nibloft/surface";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, expect, it } from "vitest";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { teams, workspaceOwnership } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { patchPolicy, type PolicyScope } from "../src/policy.js";
import { storageUsage } from "../src/storage-quota.js";
import { surfaceDevice } from "./fixtures/mobile-surfaces.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { PNG, startFakeLibraries, type FakeLibraries } from "./photo-libraries-fake.js";

const instance = { kind: "instance" } satisfies PolicyScope;
const bytes = Buffer.from("stored attachment");
const boundary = "nibloft-storage-paths";
const page = (id: string) => `/api/pages/${id}`;
const mobile = "/api/mobile/v1";
let app: FastifyInstance | undefined;
let libraries: FakeLibraries | undefined;

async function setup() {
  const server = (app = await makeApp(undefined, {}, { coverEndpoints: libraries?.endpoints }));
  const browser = await setupAdmin(server);
  const space = await browser.personalWorkspace();
  const account = { kind: "account", id: await browser.id() } satisfies PolicyScope;
  expect(ok(await browser.get("/api/auth/me/policy")).limits).toEqual({});
  return { server, browser, space, account };
}

afterEach(async () => {
  try {
    if (app) {
      await app.close();
      app.db.$client.close();
      await removeTestTempDir(app.config.dataDir);
    }
  } finally {
    await libraries?.close();
    app = undefined;
    libraries = undefined;
  }
});

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

function refused(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(413);
  expect(response.json()).toMatchObject({ error: "storage_limit", message: tIn("fr", "policy.storageLimit") });
}

function upload(browser: Client, id: string) {
  const form = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return browser.post(page(id) + "/attachments", form, { "content-type": `multipart/form-data; boundary=${boundary}` });
}

async function storedIds(server: FastifyInstance) {
  const ids: string[] = [];
  for await (const { id } of fileStore(server.config.dataDir).list()) ids.push(id);
  return ids.sort();
}

it("blocks both template copy routes before publication and preserves the existing page on refusal", async () => {
  const { server, browser, space, account } = await setup();
  const templateId = await browser.createPage(space, "Template with a file");
  ok(await browser.patch(page(templateId), { template: true }));
  const { attachment } = ok(await upload(browser, templateId));
  ok(await browser.put(page(templateId) + "/content", { markdown: `[Template file](${attachment.url})` }));
  const target = await browser.createPage(space, "Existing page");
  ok(await browser.put(page(target) + "/content", { markdown: "Keep this until the template is applied." }));

  const create = (title: string) => browser.post("/api/pages", { workspaceId: space, templateId, title });
  const apply = () => browser.post(page(target) + "/apply-template", { templateId });
  const defaultCopy = ok(await create("Unconfigured copy")).page.id;
  const copied = ok(await browser.get(page(defaultCopy) + "/content")).markdown as string;
  expect(copied).toMatch(/\/api\/attachments\//);
  expect(copied).not.toContain(attachment.url);
  const originalContent = ok(await browser.get(page(target) + "/content")).content;
  const ids = await storedIds(server);
  expect(ids).toHaveLength(2);
  patchPolicy(server.db, account, 0, { limits: { storageBytes: 2 * bytes.length } });
  refused(await create("Rejected template copy"));
  refused(await apply());
  expect(ok(await browser.get(page(target) + "/content")).content).toEqual(originalContent);
  expect(ok(await browser.get(`/api/workspaces/${space}/pages`)).pages).not.toContainEqual(expect.objectContaining({ title: "Rejected template copy" }));
  expect(await storedIds(server)).toEqual(ids);
  expect(storageUsage(server.db, account)).toEqual({ usedBytes: 2 * bytes.length, reservedBytes: 0 });

  patchPolicy(server.db, account, 1, { limits: { storageBytes: null } });
  ok(await apply());
  const applied = ok(await browser.get(page(target) + "/content")).markdown as string;
  const appliedFile = applied.match(/\/api\/attachments\/[a-f0-9-]+/)?.[0];
  expect(appliedFile).toBeDefined();
  expect(appliedFile).not.toBe(attachment.url);
  expect((await browser.get(appliedFile!)).rawPayload).toEqual(bytes);
  expect(storageUsage(server.db, account)).toEqual({ usedBytes: 3 * bytes.length, reservedBytes: 0 });
});

async function teamSpace(server: FastifyInstance, browser: Client) {
  const { workspace } = ok(await browser.post("/api/workspaces", { name: "Team destination" }));
  const team = { kind: "team", id: randomUUID() } satisfies PolicyScope;
  server.db.insert(teams).values({ id: team.id, name: "Team" }).run();
  server.db.insert(workspaceOwnership).values({ workspaceId: workspace.id, teamId: team.id }).run();
  return { workspaceId: workspace.id as string, team };
}

it("moves descendants' attachments only when the destination owner can take them, in browsers and device sync", async () => {
  const { server, browser, space, account } = await setup();
  const { workspaceId, team } = await teamSpace(server, browser);
  const parent = await browser.createPage(space, "Tree");
  const child = await browser.createPage(space, "Child", parent);
  const { attachment } = ok(await upload(browser, child));
  const browserMove = () => browser.post(page(parent) + "/move", { parentId: null, workspaceId });
  const device = new Client(server);
  const auth = await surfaceDevice(server, browser);
  const incarnation = mobileGeneration(server.db);
  const path = `${mobile}/commands`;
  const sendMove = async () => {
    const location = ok(await device.request("GET", `${path}/revisions?id=${parent}&field=location`, undefined, auth)).fields.location.revision;
    const commands = [{ id: timeOrderedId(), type: "page.move", payload: { id: parent, parentId: null, workspaceId }, base: { location }, dependsOn: [] }];
    return ok(await device.post(path, { incarnation, commands }, auth)).outcomes;
  };

  patchPolicy(server.db, team, 0, { limits: { storageBytes: bytes.length - 1 } });
  refused(await browserMove());
  expect(await sendMove()).toMatchObject([{ outcome: "refused", message: tIn("fr", "policy.storageLimit") }]);
  expect(ok(await browser.get(page(parent))).page.workspaceId).toBe(space);
  expect(ok(await browser.get(page(child))).page.workspaceId).toBe(space);
  expect(storageUsage(server.db, account)).toEqual({ usedBytes: bytes.length, reservedBytes: 0 });
  expect(storageUsage(server.db, team)).toEqual({ usedBytes: 0, reservedBytes: 0 });

  patchPolicy(server.db, team, 1, { limits: { storageBytes: null } });
  expect(await sendMove()).toMatchObject([{ outcome: "applied" }]);
  expect(ok(await browser.get(page(child))).page.workspaceId).toBe(workspaceId);
  expect((await browser.get(attachment.url)).rawPayload).toEqual(bytes);
  expect(await storedIds(server)).toEqual([attachment.id]);
  expect(storageUsage(server.db, account)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  expect(storageUsage(server.db, team)).toEqual({ usedBytes: bytes.length, reservedBytes: 0 });
  expect(storageUsage(server.db, instance)).toEqual({ usedBytes: bytes.length, reservedBytes: 0 });
});

it("blocks browser and device row duplication when an independent file copy would exceed the allowance", async () => {
  const { server, browser, space } = await setup();
  const { database } = ok(await browser.post("/api/databases", { workspaceId: space, title: "Rows with files" }));
  const databaseRoute = `/api/databases/${database.id}`;
  const { row } = ok(await browser.post(databaseRoute + "/rows", { title: "Source row" }));
  const { attachment } = ok(await upload(browser, row.id));
  const browserCopy = () => browser.post(`${databaseRoute}/rows/${row.id}/duplicate`);
  const firstCopy = ok(await browserCopy()).row.id;
  expect(firstCopy).not.toBe(row.id);
  const ids = await storedIds(server);
  expect(ids).toHaveLength(2);
  const rows = () => browser.get(databaseRoute).then((response) => ok(response).database.rows);

  patchPolicy(server.db, instance, 0, { limits: { storageBytes: 2 * bytes.length } });
  refused(await browserCopy());
  const device = new Client(server);
  const auth = await surfaceDevice(server, browser);
  const incarnation = mobileGeneration(server.db);
  const command = {
    id: timeOrderedId(),
    type: "row.duplicate",
    payload: { id: row.id, databaseId: database.id, copyId: randomUUID() },
    base: {},
    dependsOn: [],
  };
  const outcomes = ok(await device.post(mobile + "/commands", { incarnation, commands: [command] }, auth)).outcomes;
  expect(outcomes).toMatchObject([{ outcome: "refused", message: tIn("fr", "policy.storageLimit") }]);
  expect(await rows()).toMatchObject([{ id: row.id }, { id: firstCopy }]);
  expect((await browser.get(attachment.url)).rawPayload).toEqual(bytes);
  expect(await storedIds(server)).toEqual(ids);
  expect(storageUsage(server.db, instance)).toEqual({ usedBytes: 2 * bytes.length, reservedBytes: 0 });
});

it("charges pasted and gallery cover copies in browser and device routes", async () => {
  libraries = await startFakeLibraries();
  const { server, browser, space } = await setup();
  const id = await browser.createPage(space, "Cover choices");
  const device = new Client(server);
  const auth = await surfaceDevice(server, browser);
  const photo = { source: "openverse", id: "ov1" };
  const pasted = () => browser.post(page(id) + "/cover/import", { url: `${libraries!.url}/img/fixture.png` });
  const gallery = () => browser.post(page(id) + "/cover/photo", photo);
  const deviceGallery = () => device.post(`${mobile}/covers/photo?pageId=${id}&incarnation=${mobileGeneration(server.db)}`, photo, auth);

  const first = ok(await pasted());
  ok(await browser.patch(page(id), { cover: first.cover }));
  patchPolicy(server.db, instance, 0, { limits: { storageBytes: PNG.length } });
  for (const copy of [pasted, gallery, deviceGallery]) refused(await copy());
  expect(ok(await browser.get(page(id))).page.cover).toBe(first.cover);
  expect((await browser.get(first.cover)).rawPayload).toEqual(PNG);
  expect(await storedIds(server)).toEqual([first.cover.split("/").at(-1)]);
  expect(storageUsage(server.db, instance)).toEqual({ usedBytes: PNG.length, reservedBytes: 0 });

  patchPolicy(server.db, instance, 1, { limits: { storageBytes: null } });
  for (const copy of [gallery, deviceGallery]) {
    const chosen = ok(await copy());
    expect(chosen).toMatchObject({ copied: true, credit: { source: "openverse" } });
    expect((await browser.get(chosen.cover)).rawPayload).toEqual(PNG);
  }
  expect(storageUsage(server.db, instance)).toEqual({ usedBytes: 3 * PNG.length, reservedBytes: 0 });
});

it("reserves bundled demo images before creating the sample tree", async () => {
  const { server, browser, space } = await setup();
  const demo = () => browser.post("/api/demo");
  const roots = async () => ok(await browser.get(`/api/workspaces/${space}/pages`)).pages;
  const before = await roots();
  patchPolicy(server.db, instance, 0, { limits: { storageBytes: 0 } });
  refused(await demo());
  expect(await roots()).toEqual(before);
  expect(await storedIds(server)).toEqual([]);
  expect(storageUsage(server.db, instance)).toEqual({ usedBytes: 0, reservedBytes: 0 });

  patchPolicy(server.db, instance, 1, { limits: { storageBytes: null } });
  const { pageId } = ok(await demo());
  expect(await roots()).toEqual(expect.arrayContaining([expect.objectContaining({ id: pageId, parentId: null })]));
  expect(await storedIds(server)).toHaveLength(3);
  const usage = storageUsage(server.db, instance);
  expect(usage.usedBytes).toBeGreaterThan(0);
  expect(usage.reservedBytes).toBe(0);
});

it("meters notebook drawings while legacy inline drawings remain editable document content", async () => {
  const { server, browser, space } = await setup();
  ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true } }));
  const notebook = ok(await browser.post("/api/pages", { workspaceId: space, pageType: "notebook", title: "Sketchbook" })).page.id as string;
  const head: SurfaceManifest = ok(await browser.get(page(notebook) + "/surface"));
  const scopeId = head.scopes[0]!.id;
  const shape = { shape: "rect", rect: [0, 0, 20, 10], stroke: { color: "default", width: 1 } };
  const draw = async (itemId: string, baseSeq: number) => {
    const op: SurfaceOperation = {
      opId: randomUUID(),
      ...head.epoch,
      baseSeq,
      mutations: [{ op: "create", item: { id: itemId, scopeId, type: "shape", order: "a0", payload: shape } }],
    };
    return ok(await browser.post(page(notebook) + "/surface/ops", { operations: [op] })).results;
  };
  expect(await draw(randomUUID(), head.seq)).toMatchObject([{ outcome: "applied" }]);
  const used = storageUsage(server.db, instance);
  expect(used).toEqual({ usedBytes: Buffer.byteLength(JSON.stringify(shape)) + 128, reservedBytes: 0 });

  patchPolicy(server.db, instance, 0, { limits: { storageBytes: 0 } });
  const current: SurfaceManifest = ok(await browser.get(page(notebook) + "/surface"));
  expect(await draw(randomUUID(), current.seq)).toMatchObject([{ outcome: "rejected", status: 413, error: "storage_limit" }]);
  expect(ok(await browser.get(page(notebook) + "/surface")).seq).toBe(current.seq);

  const id = await browser.createPage(space, "Legacy drawings");
  const drawing = { type: "drawing", attrs: { height: 300, strokes: [{ id: "ink", tool: "pen", color: "blue", size: 4, points: [0, 0, 50, 50] }] } };
  ok(await browser.put(page(id) + "/content", { content: { type: "doc", content: [drawing] } }));
  const saved = ok(await browser.get(page(id) + "/content"));
  expect(saved.content.content[0]).toMatchObject(drawing);
  expect(saved.markdown).toContain("data:image/svg+xml;base64,");
  expect(storageUsage(server.db, instance)).toEqual(used);
  expect(await storedIds(server)).toEqual([]);
});
