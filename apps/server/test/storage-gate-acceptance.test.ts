import { createHash, randomUUID } from "node:crypto";
import { MOBILE_STORAGE_LIMITED_COMMANDS_HEADER, mobileCommandResultsSchema, tIn } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, expect, it } from "vitest";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { patchPolicy } from "../src/policy.js";
import { storageUsage } from "../src/storage-quota.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const instance = { kind: "instance" } as const;
const message = tIn("fr", "policy.storageLimit");
const mobile = "/api/mobile/v1";
let app: FastifyInstance | undefined;

async function setup() {
  const server = (app = await makeApp());
  const owner = await setupAdmin(server);
  const workspaceId = await owner.personalWorkspace();
  return {
    server,
    owner,
    workspaceId,
    usage: () => storageUsage(server.db, instance),
    limit: (revision: number, storageBytes: number) => patchPolicy(server.db, instance, revision, { limits: { storageBytes } }),
  };
}

afterEach(async () => {
  if (!app) return;
  await app.close();
  app.db.$client.close();
  await removeTestTempDir(app.config.dataDir);
  app = undefined;
});

function expectStatus(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
}

function expectQuotaRefusal(response: LightMyRequestResponse) {
  expectStatus(response, 413);
  expect(response.json()).toMatchObject({ error: "storage_limit", message });
}

it("refuses a standalone drawing archive atomically and admits it once capacity is available", async () => {
  const { owner, workspaceId, limit, usage } = await setup();
  expectStatus(await owner.put("/api/admin/settings", { pageTypes: { whiteboard: true } }));
  const pageId = randomUUID();
  const exportedAt = new Date().toISOString();
  const payload = { shape: "rect", rect: [0, 0, 30, 20], stroke: { color: "default", width: 1 } };
  const archive = {
    format: "nibloft-surface",
    version: 1,
    pageId,
    pageType: "whiteboard",
    title: "Imported drawing",
    exportedAt,
    scopes: [{ id: pageId, kind: "board", order: "a0", height: null, paper: null }],
    items: [{ id: randomUUID(), scopeId: pageId, type: "shape", order: "a0", payload, createdAt: exportedAt }],
  };
  const importDrawing = () => owner.post("/api/import/surface", { workspaceId, archive });
  const pages = () => owner.get(`/api/workspaces/${workspaceId}/pages`);
  const original = (await pages()).json().pages;
  const bytes = Buffer.byteLength(JSON.stringify(payload)) + 128;

  limit(0, bytes - 1);
  expectQuotaRefusal(await importDrawing());
  expect((await pages()).json().pages).toEqual(original);
  expect(usage()).toEqual({ usedBytes: 0, reservedBytes: 0 });

  limit(1, bytes);
  const accepted = await importDrawing();
  expectStatus(accepted, 201);
  const importedId = accepted.json().pageId;
  const items = await owner.get(`/api/pages/${importedId}/surface/scopes/${importedId}/items`);
  expectStatus(items);
  expect(items.json().items).toMatchObject([{ type: "shape", payload }]);
  expect(usage()).toEqual({ usedBytes: bytes, reservedBytes: 0 });
});

it("keeps a prepared device Files cell private when the quota drops before publication", async () => {
  const { server, owner, workspaceId, limit, usage } = await setup();
  const created = await owner.post("/api/databases", { workspaceId, title: "Files" });
  expectStatus(created);
  const databaseId = created.json().database.id;
  const databasePath = `/api/databases/${databaseId}`;
  const property = await owner.post(databasePath + "/properties", { type: "file", name: "Files" });
  expectStatus(property);
  const propertyId = property.json().property.id;
  const row = await owner.post(databasePath + "/rows", { title: "A row" });
  expectStatus(row);
  const rowId = row.json().row.id;
  const device = new Client(server);
  const auth = bearer((await signInDevice(device, owner)).access_token);
  const incarnation = mobileGeneration(server.db);
  const uploads = mobile + "/assets/uploads";
  const bytes = Buffer.from("Prepared cell file");
  const filename = "notes.txt";
  const fileUploadId = timeOrderedId();

  limit(0, bytes.length);
  const opened = await device.post(
    uploads,
    {
      incarnation,
      requestId: fileUploadId,
      filename,
      mediaType: "text/plain",
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      target: { kind: "fileCell", workspaceId, databaseId, rowId, propertyId },
    },
    auth,
  );
  expectStatus(opened, 201);
  const { stageId } = opened.json();
  expectStatus(
    await device.request("PATCH", `${uploads}?incarnation=${incarnation}&stageId=${stageId}&offset=0`, bytes, {
      ...auth,
      "content-type": "application/octet-stream",
    }),
  );
  const prepared = await device.post(uploads + "/finalize", { incarnation, stageId, requestId: timeOrderedId() }, auth);
  expectStatus(prepared);
  const { attachmentId } = prepared.json().fileUpload;
  const filePath = `/api/attachments/${attachmentId}`;
  const field = "p:" + propertyId;
  const revisions = await device.request("GET", `${mobile}/commands/revisions?id=${rowId}`, undefined, auth);
  expectStatus(revisions);
  const values = { [propertyId]: [{ id: attachmentId, name: filename }] };
  const command = {
    id: timeOrderedId(),
    type: "row.setCells",
    dependsOn: [],
    base: { [field]: revisions.json().fields[field].revision },
    payload: { id: rowId, databaseId, values, exactBases: true, fileUploadId },
  };
  const invalid = { ...command, id: timeOrderedId(), payload: { ...command.payload, values: { [propertyId]: [] } } };
  const note = {
    id: timeOrderedId(),
    type: "page.create",
    dependsOn: [],
    base: {},
    payload: { id: randomUUID(), workspaceId, title: "A note during overage" },
  };
  const send = async (...commands: (typeof command | typeof note)[]) => {
    const response = await device.post(mobile + "/commands", { incarnation, commands }, auth);
    expectStatus(response);
    return { body: mobileCommandResultsSchema.parse(response.json()), limited: response.headers[MOBILE_STORAGE_LIMITED_COMMANDS_HEADER] };
  };
  const readCell = async () => (await owner.get(databasePath + "/rows/" + rowId)).json().row.values[propertyId] ?? null;

  limit(1, bytes.length - 1);
  const refused = await send(command, invalid, note);
  expect(refused.limited).toBe(command.id);
  expect(refused.body.outcomes).toMatchObject([
    { id: command.id, outcome: "refused", reason: "validation", message },
    { id: invalid.id, outcome: "refused", reason: "validation" },
    { id: note.id, outcome: "applied", target: { id: note.payload.id } },
  ]);
  expect(await readCell()).toBeNull();
  expectStatus(await owner.get(filePath), 404);
  expect(usage()).toEqual({ usedBytes: 0, reservedBytes: bytes.length });

  limit(2, bytes.length);
  expect(await send(command, invalid, note)).toEqual(refused);
  expect(await readCell()).toBeNull();
  const retry = { ...command, id: timeOrderedId() };
  const applied = await send(retry);
  expect(applied.limited).toBeUndefined();
  expect(applied.body.outcomes).toMatchObject([{ id: retry.id, outcome: "applied" }]);
  expect(await send(retry)).toEqual(applied);
  expect(await readCell()).toEqual(values[propertyId]);
  const downloaded = await owner.get(filePath);
  expectStatus(downloaded);
  expect(downloaded.rawPayload).toEqual(bytes);
  expect(usage()).toEqual({ usedBytes: bytes.length, reservedBytes: 0 });
});

it("restores already charged Trash and saves Document text after a quota reduction", async () => {
  const { owner, workspaceId, limit, usage } = await setup();
  const pageId = await owner.createPage(workspaceId, "A document");
  const page = `/api/pages/${pageId}`;
  const boundary = "nibloft-trash-quota";
  const bytes = "Original file";
  const body = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="notes.txt"\r\nContent-Type: text/plain\r\n\r\n${bytes}\r\n--${boundary}--\r\n`,
  );
  const upload = () => owner.post(page + "/attachments", body, { "content-type": "multipart/form-data; boundary=" + boundary });
  const uploaded = await upload();
  expectStatus(uploaded);
  const { url } = uploaded.json().attachment;
  expectStatus(await owner.delete(page));
  limit(0, 0);

  const charged = { usedBytes: Buffer.byteLength(bytes), reservedBytes: 0 };
  expect(usage()).toEqual(charged);
  expectStatus(await owner.post(page + "/restore"));
  const markdown = "A longer Document edit that uses no file quota.";
  expectStatus(await owner.put(page + "/content", { markdown }));
  expect((await owner.get(page + "/content")).json().markdown).toContain(markdown);
  expectQuotaRefusal(await upload());
  const downloaded = await owner.get(url);
  expectStatus(downloaded);
  expect(downloaded.body).toBe(bytes);
  expect(usage()).toEqual(charged);
});
