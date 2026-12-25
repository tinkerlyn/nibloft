import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mobileAssetStageResponse } from "@nibloft/shared";
import { bytesToBase64, encodeStroke, type SurfaceManifest } from "@nibloft/surface";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { teamMembers, workspaceMembers, workspaceOwnership } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { patchPolicy, readPolicy } from "../src/policy.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { PNG } from "./photo-libraries-fake.js";

const M = "/api/machine/v1";
const boundary = "nibloft-allocations";
const PDF = readFileSync(new URL("fixtures/rent.pdf", import.meta.url));
// Without it the server can't check a PDF and refuses it before looking at storage.
const hasPdfInfo = !spawnSync("pdfinfo", ["-v"]).error;
let app: FastifyInstance;
let admin: Client;
let mia: Client;
let miaId: string;
let teamId: string;
let workspaceId: string;
let key: string;

beforeEach(async () => {
  app = await makeApp();
  await fileStore(app.config.dataDir).check();
  admin = await setupAdmin(app);
  ok(await admin.put("/api/admin/settings", { pageTypes: { file: true, notebook: true, whiteboard: true } }));
  mia = await inviteUser(app, admin, { name: "Mia", email: "mia@example.test", password: "fixture-password" });
  miaId = await mia.id();
  key = await issue({ kind: "instance" }, ["teams:write", "members:write", "policy:read", "policy:write", "usage:read", "audit:read"]);
  teamId = json(await machine("POST", "/teams", { name: "Studio", ownerId: await admin.id() }), 201).team.id;
  json(await machine("PUT", `/teams/${teamId}/members/${miaId}`, { role: "member" }), 201);
  workspaceId = ok(await admin.post("/api/workspaces", { name: "Team space" })).workspace.id;
  app.db.insert(workspaceOwnership).values({ workspaceId, teamId }).run();
  app.db.insert(workspaceMembers).values({ workspaceId, userId: miaId, role: "editor" }).run();
});

afterEach(async () => {
  await app.close();
  app.db.$client.close();
  await removeTestTempDir(app.config.dataDir);
});

function json(response: LightMyRequestResponse, status: number) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}
const ok = (response: LightMyRequestResponse) => json(response, 200);
const refused = (response: LightMyRequestResponse) => expect(json(response, 413)).toMatchObject({ error: "storage_limit" });

async function issue(scope: { kind: string; id?: string }, actions: string[]) {
  return ok(await admin.post("/api/admin/machine-keys", { name: "Console", scope, actions })).secret as string;
}
const machine = (method: string, path: string, payload?: object, headers: Record<string, string> = {}, secret = key) =>
  app.inject({ method: method as "GET", url: M + path, payload, headers: { authorization: `Bearer ${secret}`, ...headers } });
const allocationsPath = () => `/teams/${teamId}/storage-allocations`;
const patch = (revision: number, allocations: object, headers: Record<string, string> = {}, secret = key) =>
  machine("PATCH", allocationsPath(), { allocations }, { "if-match": `"${revision}"`, ...headers }, secret);
const report = async () => ok(await machine("GET", `/teams/${teamId}/storage-usage`));
const memberUsage = async (accountId = miaId) => (await report()).members.find((row: { accountId: string }) => row.accountId === accountId);

function setPool(storageBytes: number) {
  const team = { kind: "team", id: teamId } as const;
  patchPolicy(app.db, team, readPolicy(app.db, team).revision, { limits: { storageBytes } });
}

function form(content: Buffer, name = "note.txt", type = "text/plain", fields: Record<string, string> = {}, field = "file") {
  const body = Buffer.concat([
    ...Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return [body, { "content-type": `multipart/form-data; boundary=${boundary}` }] as const;
}
const upload = (client: Client, pageId: string, size: number) => client.post(`/api/pages/${pageId}/attachments`, ...form(Buffer.alloc(size, "x")));

function pdfForm() {
  const [body, headers] = form(PDF, "a.pdf", "application/pdf", { workspaceId });
  return [body, { ...headers, "idempotency-key": randomUUID() }] as const;
}

async function importResult() {
  for (let i = 0; i < 300; i++) {
    const { job } = ok(await mia.get(`/api/import/files?workspaceId=${workspaceId}`));
    if (job.status !== "running") return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("import never finished");
}

async function device(client: Client) {
  const anon = new Client(app);
  const auth = bearer((await signInDevice(anon, client)).access_token);
  return {
    get: (url: string) => anon.request("GET", url, undefined, auth),
    /** Sends the iPad's page move and returns its outcome. */
    async move(id: string, workspaceId: string) {
      const target = ok(await anon.request("GET", `/api/mobile/v1/commands/revisions?id=${id}`, undefined, auth));
      const base = { location: target.fields.location.revision };
      const command = { id: timeOrderedId(), type: "page.move", payload: { id, workspaceId, parentId: null }, base, dependsOn: [] };
      return ok(await anon.post("/api/mobile/v1/commands", { incarnation: mobileGeneration(app.db), commands: [command] }, auth)).outcomes[0];
    },
  };
}

const movePage = (client: Client, id: string, to: string) => client.post(`/api/pages/${id}/move`, { workspaceId: to, parentId: null });
const spaceOf = async (id: string) => ok(await admin.get(`/api/pages/${id}`)).page.workspaceId;

async function storedFiles() {
  let count = 0;
  for await (const _ of fileStore(app.config.dataDir).list()) count++;
  return count;
}

it("reads and changes allocations with a checked revision, for the team's policy keys only", async () => {
  const boris = await admin.id();
  const first = await machine("GET", allocationsPath());
  expect(ok(first)).toEqual({ revision: 0, allocations: [] });
  expect(first.headers).toMatchObject({ etag: '"0"', "cache-control": "no-store" });

  expect(json(await patch(0, { [miaId]: 10 }), 409).error).toBe("storage_pool_required");
  setPool(200);
  expect(json(await patch(0, { [miaId]: 150, [boris]: 150 }), 409)).toMatchObject({
    error: "storage_allocations_exceed_pool",
    poolBytes: 200,
    requiredBytes: 300,
  });
  const headers = { "idempotency-key": "allocate-1" };
  const changed = await patch(0, { [miaId]: 150 }, headers);
  expect(ok(changed)).toEqual({ revision: 1, allocations: [{ accountId: miaId, bytes: 150 }] });
  expect(changed.headers.etag).toBe('"1"');
  const replay = await patch(0, { [miaId]: 150 }, headers);
  expect(replay.headers["idempotent-replayed"]).toBe("true");
  expect(ok(replay)).toEqual(changed.json());
  // The same values again are no change.
  expect(ok(await patch(1, { [miaId]: 150 })).revision).toBe(1);

  expect(json(await patch(0, { [miaId]: 1 }), 412)).toMatchObject({ error: "storage_allocation_revision_conflict", revision: 1 });
  expect(json(await machine("PATCH", allocationsPath(), { allocations: {} }), 428).error).toBe("precondition_required");
  for (const allocations of [{ [miaId]: -1 }, { [miaId]: 1.5 }, { [miaId]: "5" }, null, []]) json(await patch(1, allocations as object), 400);
  expect(json(await patch(1, { missing: 1 }), 409)).toMatchObject({ error: "storage_allocation_not_member", accountId: "missing" });

  const readOnly = await issue({ kind: "team", id: teamId }, ["policy:read"]);
  ok(await machine("GET", allocationsPath(), undefined, {}, readOnly));
  json(await patch(1, { [miaId]: 1 }, {}, readOnly), 403);
  json(await machine("GET", `/teams/${teamId}/storage-usage`, undefined, {}, readOnly), 403);
  const other = json(await machine("POST", "/teams", { name: "Other" }), 201).team.id;
  const outside = await issue({ kind: "team", id: other }, ["policy:read", "policy:write", "usage:read"]);
  json(await machine("GET", allocationsPath(), undefined, {}, outside), 404);
  json(await patch(1, { [miaId]: 1 }, {}, outside), 404);
  // Signing in is no authority here, not even as the instance's administrator.
  json(await admin.get(M + allocationsPath()), 401);

  const { entries } = ok(await machine("GET", `/teams/${teamId}/audit?limit=200`));
  expect(entries.find((entry: { event: string }) => entry.event === "storage_allocations.updated")?.details).toMatchObject({
    changed: 1,
    allocations: [`${miaId}=150`],
  });
});

it("returns the revision a fresh read gives after moving space between members, and keeps it when nothing changes", async () => {
  const boris = await admin.id();
  setPool(200);
  const first = await patch(0, { [miaId]: 150, [boris]: 50 });
  const moved = await patch(ok(first).revision, { [miaId]: 50, [boris]: 150 });
  expect(ok(moved).allocations).toHaveLength(2);
  expect(ok(moved).allocations).toEqual(
    expect.arrayContaining([
      { accountId: miaId, bytes: 50 },
      { accountId: boris, bytes: 150 },
    ]),
  );
  expect(moved.headers.etag).not.toBe(first.headers.etag);
  expect(moved.headers.etag).toBe(`"${ok(moved).revision}"`);

  const expectFresh = async () => {
    const fresh = await machine("GET", allocationsPath());
    expect(ok(fresh)).toEqual(moved.json());
    expect(fresh.headers.etag).toBe(moved.headers.etag);
  };
  await expectFresh();
  for (const allocations of [{ [miaId]: 50, [boris]: 150 }, {}]) {
    const unchanged = await patch(ok(moved).revision, allocations);
    expect(ok(unchanged)).toEqual(moved.json());
    expect(unchanged.headers.etag).toBe(moved.headers.etag);
    await expectFresh();
  }
});

it("applies a member's allocation to every way of adding files and keeps the rest working", async () => {
  const pageId = await mia.createPage(workspaceId, "Files");
  const { database } = ok(await admin.post("/api/databases", { workspaceId, title: "Rows" }));
  const databasePath = `/api/databases/${database.id}`;
  const propertyId = ok(await admin.post(`${databasePath}/properties`, { name: "Files", type: "file" })).property.id;
  const rowPath = `${databasePath}/rows/${ok(await admin.post(`${databasePath}/rows`, {})).row.id}`;
  const board = ok(await mia.post("/api/pages", { workspaceId, pageType: "whiteboard", title: "Board" })).page.id;
  setPool(1_000_000);
  ok(await patch(0, { [miaId]: 100 }));

  const { attachment } = ok(await upload(mia, pageId, 60));
  expect(await memberUsage()).toMatchObject({ allocationBytes: 100, usedBytes: 60, reservedBytes: 0, unusedAllocatedBytes: 40 });

  // A prepared Files cell holds its bytes for the person who uploaded it, until it is saved.
  const now = Date.now().toString(16).padStart(12, "0");
  const uploadId = `${now.slice(0, 8)}-${now.slice(8)}-7${randomUUID().slice(15)}`;
  const prepare = (size: number) => mia.request("PATCH", `${rowPath}?${new URLSearchParams({ propertyId, uploadId })}`, ...form(Buffer.alloc(size, "c")));
  refused(await prepare(41));
  ok(await prepare(30));
  ok(await prepare(30));
  expect(await memberUsage()).toMatchObject({ usedBytes: 60, reservedBytes: 30 });
  refused(await upload(mia, pageId, 11));
  const commit = () => mia.patch(rowPath, { fileUploads: { propertyId, ids: [uploadId] } });
  ok(await patch(1, { [miaId]: 89 }));
  refused(await commit());
  ok(await patch(2, { [miaId]: 90 }));
  ok(await commit());
  expect(await memberUsage()).toMatchObject({ usedBytes: 90, reservedBytes: 0, unusedAllocatedBytes: 0 });
  const files = await storedFiles();

  // At the limit: typed files, imports, drawings and iPad uploads.
  if (hasPdfInfo) refused(await mia.post("/api/file-pages", ...pdfForm()));
  const html = `<html><body><img src="data:image/png;base64,${PNG.toString("base64")}"></body></html>`;
  ok(await mia.post("/api/import/files", ...form(Buffer.from(html), "Home.html", "text/html", { workspaceId }, "files")));
  expect(await importResult()).toMatchObject({ status: "failed", errorCode: "storage_limit", errorReason: "member_allocation", report: { files: 0 } });
  ok(await mia.patch(`/api/pages/${pageId}`, { template: true }));
  refused(await mia.post("/api/pages", { workspaceId, templateId: pageId, title: "Copy" }));
  ok(await mia.patch(`/api/pages/${pageId}`, { template: false }));
  const ink = encodeStroke({
    ink: "pen",
    width: 3,
    color: "default",
    blend: "normal",
    t0: 0,
    points: [
      { x: 2, y: 1, w: 3, dt: 0 },
      { x: 7, y: 5, w: 2, dt: 15 },
    ],
  });
  const manifest: SurfaceManifest = ok(await mia.get(`/api/pages/${board}/surface`));
  const draw = () => ({
    operations: [
      {
        opId: randomUUID(),
        ...manifest.epoch,
        baseSeq: manifest.seq,
        mutations: [{ op: "create", item: { id: randomUUID(), scopeId: board, type: "stroke", order: "a0", payload: { data: bytesToBase64(ink) } } }],
      },
    ],
  });
  expect(ok(await mia.post(`/api/pages/${board}/surface/ops`, draw())).results).toMatchObject([
    { outcome: "rejected", status: 413, error: "storage_limit", reason: "member_allocation" },
  ]);
  const ipad = new Client(app);
  const auth = bearer((await signInDevice(ipad, mia)).access_token);
  const incarnation = mobileGeneration(app.db);
  const stage = (size: number) =>
    ipad.post(
      "/api/mobile/v1/assets/uploads",
      {
        incarnation,
        requestId: timeOrderedId(),
        target: { kind: "attachment", pageId },
        filename: "ipad.txt",
        mediaType: "text/plain",
        size,
        sha256: createHash("sha256").update(Buffer.alloc(size, "i")).digest("hex"),
      },
      auth,
    );
  refused(await stage(1));
  expect(await storedFiles()).toBe(files);

  // The administrator has no allocation and works in the unassigned space. Nobody else's limit applies to them.
  expect(ok(await admin.post(`/api/pages/${board}/surface/ops`, draw())).results).toMatchObject([{ outcome: "applied" }]);
  ok(await upload(admin, pageId, 500));
  if (hasPdfInfo) json(await admin.post("/api/file-pages", ...pdfForm()), 201);

  // Reading, writing text, exporting and removing stay possible for Mia.
  ok(await mia.put(`/api/pages/${pageId}/content`, { markdown: "Still writing" }));
  expect((await mia.get(attachment.url)).statusCode).toBe(200);
  expect((await mia.get(`/api/pages/${pageId}/export`)).statusCode).toBe(200);
  const scratch = await mia.createPage(workspaceId, "Text only");
  ok(await mia.delete(`/api/pages/${scratch}`));

  // A staged iPad upload reserves on arrival and is charged once finished.
  ok(await patch(3, { [miaId]: 95 }));
  const { stageId } = mobileAssetStageResponse.parse(json(await stage(5), 201));
  expect(await memberUsage()).toMatchObject({ usedBytes: 90, reservedBytes: 5 });
  refused(await upload(mia, pageId, 1));
  const query = new URLSearchParams({ incarnation, stageId, offset: "0" });
  ok(await ipad.request("PATCH", `/api/mobile/v1/assets/uploads?${query}`, Buffer.alloc(5, "i"), { ...auth, "content-type": "application/octet-stream" }));
  const requestId = timeOrderedId();
  const finalize = () => ipad.post("/api/mobile/v1/assets/uploads/finalize", { incarnation, stageId, requestId }, auth);
  const done = await finalize();
  expect(done.statusCode, done.body).toBeLessThan(300);
  expect((await finalize()).json()).toEqual(done.json());
  expect(await memberUsage()).toMatchObject({ usedBytes: 95, reservedBytes: 0 });

  // Sharing the page changes nobody's figures, and clients see the same shared totals as before.
  ok(await admin.put(`/api/pages/${pageId}/shares`, { userId: miaId, role: "editor" }));
  expect(await memberUsage()).toMatchObject({ usedBytes: 95 });
  const { pool } = await report();
  const policy = ok(await mia.get(`/api/auth/workspaces/${workspaceId}/policy`));
  expect(policy.storage).toEqual({ usedBytes: pool.usedBytes, reservedBytes: pool.reservedBytes });
});

it("lets only one of two simultaneous uploads take a member's last bytes, and frees their part when they leave", async () => {
  const pageId = await mia.createPage(workspaceId, "Files");
  setPool(100);
  ok(await patch(0, { [miaId]: 50 }));
  const results = await Promise.all([upload(mia, pageId, 30), upload(mia, pageId, 30)]);
  expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([200, 413]);
  expect(await storedFiles()).toBe(1);
  expect(await memberUsage()).toMatchObject({ usedBytes: 30, reservedBytes: 0 });
  refused(await upload(admin, pageId, 51));

  expect((await machine("DELETE", `/teams/${teamId}/members/${miaId}`)).statusCode).toBe(204);
  expect(ok(await machine("GET", allocationsPath()))).toEqual({ revision: 2, allocations: [] });
  expect(json(await patch(1, {}), 412).revision).toBe(2);
  expect((await report()).pool).toEqual({ limitBytes: 100, usedBytes: 30, reservedBytes: 0, unusedAllocatedBytes: 0, unassignedBytes: 70 });
  ok(await upload(admin, pageId, 70));
  expect(app.db.select().from(teamMembers).all()).toHaveLength(1);
});

it("starts a team's spaces empty and has no way to give it one that already holds something", async () => {
  const source = ok(await admin.post("/api/workspaces", { name: "Existing" })).workspace.id;
  const pageId = await admin.createPage(source, "Files");
  ok(await upload(admin, pageId, 60));
  setPool(50);
  ok(await patch(0, { [miaId]: 20 }));
  const owners = () => app.db.select().from(workspaceOwnership).all();
  const before = { owners: owners(), usage: await report() };

  const spaces = `/api/teams/${teamId}/workspaces`;
  expect(json(await admin.post(spaces, { name: "Take over", workspaceId: source }), 400).error).toBe("invalid_input");
  // Creating and editing a space ignore an owner, and no address takes an existing one.
  const plain = ok(await admin.post("/api/workspaces", { name: "Plain", teamId })).workspace.id;
  ok(await admin.patch(`/api/workspaces/${source}`, { name: "Renamed", teamId, ownerId: teamId }));
  for (const method of ["POST", "PUT", "PATCH"]) {
    json(await admin.request(method, `${spaces}/${source}`, {}), 404);
    json(await admin.request(method, `/api/workspaces/${source}/team`, { teamId }), 404);
    json(await machine(method, `/teams/${teamId}/workspaces`, { name: "Take over", workspaceId: source }), 404);
    json(await machine(method, `/teams/${teamId}/workspaces/${source}`, {}), 404);
  }
  expect({ owners: owners(), usage: await report() }).toEqual(before);
  expect(owners().map(({ workspaceId }) => workspaceId)).not.toContain(plain);

  // The one route that makes a team space, which only the team's own spaces can move pages into.
  const created = ok(await admin.post(spaces, { name: "New" })).workspace.id;
  expect(owners()).toHaveLength(before.owners.length + 1);
  expect(ok(await admin.get(`/api/workspaces/${created}/pages`)).pages).toEqual([]);
  expect(await report()).toEqual(before.usage);
  expect(json(await movePage(admin, pageId, created), 403).error).toBe("forbidden");
  expect(await (await device(admin)).move(pageId, created)).toMatchObject({ outcome: "refused" });
  expect(await report()).toEqual(before.usage);

  // An older team space takes pages one tree at a time, each checked against the pool and what it keeps for others.
  refused(await movePage(admin, pageId, workspaceId));
  setPool(79);
  refused(await movePage(admin, pageId, workspaceId));
  setPool(80);
  ok(await movePage(admin, pageId, workspaceId));
  expect((await report()).pool).toMatchObject({ usedBytes: 60, unusedAllocatedBytes: 20, unassignedBytes: 0 });
});

it("has one place in the server that makes a team own a space", () => {
  const source = new URL("../src/", import.meta.url);
  const writes = /\b(?:insert|update)\(\s*(?:schema\.)?workspaceOwnership\b|\b(?:INSERT(?: OR \w+)? INTO|UPDATE(?: OR \w+)?)\s+["'`]?workspace_ownership\b/gi;
  const found = readdirSync(source, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => [...readFileSync(new URL(file, source), "utf8").matchAll(writes)].map(() => file));
  // It creates the space in the same transaction. Another one has to call checkStorageTransfer with all the space holds.
  expect(found).toEqual(["routes/workspaces.ts"]);
});

it("charges moved pages to whoever added their files, from the browser and from the iPad", async () => {
  const source = ok(await admin.post("/api/workspaces", { name: "Shared notes" })).workspace.id;
  ok(await admin.put(`/api/workspaces/${source}/members`, { userId: miaId, role: "editor" }));
  const pageId = await admin.createPage(source, "Files");
  ok(await upload(admin, pageId, 40));
  ok(await upload(mia, pageId, 30));
  const ipad = await device(mia);
  const nothingMoved = async () => {
    expect(await spaceOf(pageId)).toBe(source);
    expect(await report()).toMatchObject({ pool: { usedBytes: 0, reservedBytes: 0 } });
  };

  setPool(100);
  ok(await patch(0, { [miaId]: 29 }));
  // Mia's files are over her allocation: she is told, and the administrator only that it doesn't fit.
  expect(json(await movePage(mia, pageId, workspaceId), 413)).toMatchObject({ error: "storage_limit", reason: "member_allocation" });
  const unexplained = json(await movePage(admin, pageId, workspaceId), 413);
  expect(unexplained).toMatchObject({ error: "storage_limit" });
  expect(unexplained).not.toHaveProperty("reason");
  // The iPad's outcomes keep the shape that installed versions know.
  const outcome = await ipad.move(pageId, workspaceId);
  expect(outcome).toMatchObject({ outcome: "refused", reason: "validation" });
  expect(JSON.stringify(outcome)).not.toContain("member_allocation");
  await nothingMoved();

  ok(await patch(1, { [miaId]: 61 }));
  expect(json(await movePage(admin, pageId, workspaceId), 413).reason).toBe("reserved_for_members");
  setPool(69);
  expect(json(await movePage(admin, pageId, workspaceId), 413).reason).toBe("pool_limit");
  await nothingMoved();

  setPool(100);
  ok(await patch(2, { [miaId]: 60 }));
  expect(await ipad.move(pageId, workspaceId)).toMatchObject({ outcome: "applied" });
  expect(await spaceOf(pageId)).toBe(workspaceId);
  expect((await report()).pool).toMatchObject({ usedBytes: 70, unusedAllocatedBytes: 30, unassignedBytes: 0 });
  expect(await memberUsage()).toMatchObject({ usedBytes: 30 });
  // Leaving the team's space gives the room back.
  ok(await movePage(admin, pageId, source));
  await nothingMoved();
});

it("tells people their own storage in the workspace's policy, and nobody else's", async () => {
  const policy = async (client: Client, id = workspaceId) => ok(await client.get(`/api/auth/workspaces/${id}/policy`));
  const pageId = await mia.createPage(workspaceId, "Files");
  const outsider = await inviteUser(app, admin, { name: "Otto", email: "otto@example.test", password: "fixture-password" });
  const outsiderId = await outsider.id();
  app.db.insert(workspaceMembers).values({ workspaceId, userId: outsiderId, role: "editor" }).run();
  setPool(100);
  const plain = await policy(mia);
  expect(Object.keys(plain).sort()).toEqual(["features", "instanceRevision", "limits", "revision", "storage"]);
  expect(json(await upload(outsider, pageId, 101), 413)).not.toHaveProperty("reason");

  ok(await patch(0, { [miaId]: 40 }));
  ok(await upload(mia, pageId, 15));
  const own = { allocationBytes: 40, usedBytes: 15, reservedBytes: 0, availableBytes: 25 };
  const seen = await policy(mia);
  expect(seen).toEqual({ ...plain, storage: { usedBytes: 15, reservedBytes: 0 }, memberStorage: own });
  expect((await policy(admin)).memberStorage).toEqual({ allocationBytes: null, usedBytes: 0, reservedBytes: 0, availableBytes: 60 });
  const ipad = await device(mia);
  expect(ok(await ipad.get(`/api/mobile/v1/workspaces/${workspaceId}/policy`))).toEqual(seen);
  // The figure is exact, and the refusal names the member's own limit to them alone.
  expect(json(await upload(mia, pageId, 26), 413)).toMatchObject({ error: "storage_limit", reason: "member_allocation" });
  expect(json(await upload(admin, pageId, 61), 413)).toMatchObject({ error: "storage_limit", reason: "reserved_for_members" });

  // Nothing for someone who works in the space from outside the team, nor in anything the team doesn't own.
  const guestView = await policy(outsider);
  expect(guestView).toMatchObject({ storage: null });
  expect(guestView).not.toHaveProperty("memberStorage");
  expect(json(await upload(outsider, pageId, 61), 413)).not.toHaveProperty("reason");
  expect(await policy(mia, await mia.personalWorkspace())).not.toHaveProperty("memberStorage");
  expect(ok(await mia.get("/api/auth/me/policy"))).not.toHaveProperty("memberStorage");
  expect(ok(await ipad.get("/api/mobile/v1/account/policy"))).not.toHaveProperty("memberStorage");

  // Disabling an account isn't leaving the team: its part stays reserved. Removing the last allocation ends the field.
  ok(await admin.patch(`/api/admin/users/${miaId}`, { disabled: true }));
  expect(await memberUsage()).toMatchObject({ allocationBytes: 40, unusedAllocatedBytes: 25 });
  expect((await policy(admin)).memberStorage.availableBytes).toBe(60);
  ok(await patch(1, { [miaId]: null }));
  expect(await policy(admin)).not.toHaveProperty("memberStorage");
});
