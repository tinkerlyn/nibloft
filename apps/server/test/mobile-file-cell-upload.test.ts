import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import yauzl from "yauzl";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { startMobileGeneration } from "../src/mobile/changes/generation.js";
import { patchPolicy } from "../src/policy.js";
import { storageUsage } from "../src/storage-quota.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

function requestId() {
  const timestamp = Date.now().toString(16).padStart(12, "0");
  return `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${randomUUID().slice(15)}`;
}

async function zipContents(data: Buffer) {
  const zip = await yauzl.fromBufferPromise(data, { lazyEntries: true });
  const contents = new Map<string, Buffer>();
  for await (const entry of zip.eachEntry()) contents.set(entry.fileName, await buffer(await zip.openReadStreamPromise(entry)));
  return contents;
}

it("publishes only from the matching device Files cell command and excludes both private upload phases from backups", async () => {
  const app = await makeApp();
  try {
    const owner = await setupAdmin(app);
    const editor = await inviteUser(app, owner, { name: "Editor", email: "editor@example.test", password: "file-fixture-password" });
    const workspaceId = await owner.personalWorkspace();
    const databaseId = (await owner.post("/api/databases", { workspaceId, title: "Evidence" })).json().database.id as string;
    const databaseRoute = `/api/databases/${databaseId}`;
    const property = async (name: string) => (await owner.post(databaseRoute + "/properties", { type: "file", name })).json().property.id as string;
    const propertyId = await property("Files");
    const otherProperty = await property("Other Files");
    const rowId = (await owner.post(databaseRoute + "/rows")).json().row.id as string;
    const rowPath = `${databaseRoute}/rows/${rowId}`;
    const rowPage = `/api/pages/${rowId}`;
    const editorId = await editor.id();
    const role = (role: "viewer" | "editor") => owner.put(rowPage + "/shares", { userId: editorId, role });
    expect((await role("editor")).statusCode).toBe(200);
    const anon = new Client(app);
    const editorToken = bearer((await signInDevice(anon, editor)).access_token);
    const ownerToken = bearer((await signInDevice(anon, owner)).access_token);
    const incarnation = mobileGeneration(app.db);
    const uploads = "/api/mobile/v1/assets/uploads";
    const scope = { kind: "instance" } as const;
    const filename = "unpublished-device-evidence-7e9015.txt";
    const bytes = Buffer.from("private device evidence 7e9015");
    const metadata = { incarnation, filename, mediaType: "text/plain", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    const target = { kind: "fileCell", workspaceId, databaseId, rowId, propertyId };

    const legacy = await anon.request("POST", uploads, { ...metadata, requestId: requestId(), target: { kind: "attachment", pageId: rowId } }, editorToken);
    expect(legacy.json().error).toBe("file_cell_target_required");
    const wrongWorkspace = await anon.request(
      "POST",
      uploads,
      { ...metadata, requestId: requestId(), target: { ...target, workspaceId: randomUUID() } },
      editorToken,
    );
    expect(wrongWorkspace.statusCode).toBe(404);
    patchPolicy(app.db, scope, 0, { limits: { storageBytes: bytes.length } });
    const start = { ...metadata, requestId: requestId(), target };
    const opened = await anon.request("POST", uploads, start, editorToken);
    expect(opened.statusCode, opened.body).toBe(201);
    const { stageId } = opened.json();
    expect(storageUsage(app.db, scope)).toEqual({ reservedBytes: bytes.length, usedBytes: 0 });
    expect((await anon.request("POST", uploads, { ...start, requestId: requestId() }, editorToken)).json().error).toBe("storage_limit");
    const backupsOmit = async (attachmentId?: string) => {
      const backup = await owner.get("/api/admin/backup");
      expect(backup.statusCode, backup.body.slice(0, 200)).toBe(200);
      const entries = await zipContents(backup.rawPayload);
      expect(entries.get("nibloft.db")?.includes(filename)).toBe(false);
      expect([...entries.values()].some((value) => value.includes(bytes))).toBe(false);
      if (attachmentId) expect(entries.has(`uploads/${attachmentId}`)).toBe(false);
    };
    await backupsOmit();
    const chunk = await anon.request("PATCH", `${uploads}?incarnation=${incarnation}&stageId=${stageId}&offset=0`, bytes, {
      ...editorToken,
      "content-type": "application/octet-stream",
    });
    expect(chunk.statusCode, chunk.body).toBe(200);
    const finalize = { incarnation, stageId, requestId: requestId() };
    const prepared = await anon.request("POST", uploads + "/finalize", finalize, editorToken);
    expect(prepared.statusCode, prepared.body).toBe(200);
    const receipt = prepared.json();
    const attachmentId = receipt.fileUpload.attachmentId as string;
    expect(receipt).toEqual({ pageId: rowId, fileUpload: { id: start.requestId, attachmentId } });
    expect((await anon.request("POST", uploads + "/finalize", finalize, editorToken)).json()).toEqual(receipt);
    expect((await anon.request("POST", uploads, start, editorToken)).json()).toEqual({ status: "complete", result: receipt });
    expect(storageUsage(app.db, scope)).toEqual({ reservedBytes: bytes.length, usedBytes: 0 });
    expect((await owner.get(`/api/attachments/${attachmentId}/info`)).statusCode).toBe(404);
    const privateDownload = `/api/mobile/v1/assets/download?id=${attachmentId}&incarnation=${incarnation}`;
    expect((await anon.request("GET", privateDownload, undefined, ownerToken)).statusCode).toBe(404);
    const rowZip = await owner.get(rowPage + "/export");
    const exported = await zipContents(rowZip.rawPayload);
    expect([...exported.values()].some((value) => value.includes(bytes) || value.includes(filename))).toBe(false);
    await backupsOmit(attachmentId);

    const field = "p:" + propertyId;
    const values = { [propertyId]: [{ id: attachmentId, name: filename }] };
    const revisions = "/api/mobile/v1/commands/revisions?id=" + rowId;
    async function command(token: typeof editorToken, property = propertyId, proof = true) {
      const current = await anon.request("GET", revisions, undefined, token);
      expect(current.statusCode, current.body).toBe(200);
      return {
        type: "row.setCells",
        id: requestId(),
        dependsOn: [],
        base: { [`p:${property}`]: current.json().fields[`p:${property}`].revision },
        payload: { id: rowId, databaseId, values: { [property]: values[propertyId] }, exactBases: true, ...(proof && { fileUploadId: start.requestId }) },
      };
    }
    const requestEdit = (edit: Awaited<ReturnType<typeof command>>, token = editorToken, generation = incarnation) =>
      anon.request("POST", "/api/mobile/v1/commands", { incarnation: generation, commands: [edit] }, token);
    const submit = async (edit: Awaited<ReturnType<typeof command>>, token = editorToken) => {
      const result = await requestEdit(edit, token);
      expect(result.statusCode, result.body).toBe(200);
      return result.json().outcomes[0];
    };
    expect(await submit(await command(ownerToken), ownerToken)).toMatchObject({ outcome: "refused" });
    expect(await submit(await command(editorToken, otherProperty))).toMatchObject({ outcome: "refused" });
    expect(await submit(await command(editorToken, propertyId, false))).toMatchObject({ outcome: "refused" });
    const edit = await command(editorToken);
    await role("viewer");
    expect((await anon.request("POST", uploads + "/finalize", finalize, editorToken)).statusCode).toBe(404);
    expect(await submit(edit)).toMatchObject({ outcome: "refused", reason: "no_permission" });
    expect((await owner.get(`/api/attachments/${attachmentId}`)).statusCode).toBe(404);
    await role("editor");
    app.db.$client.exec("CREATE TRIGGER reject_device_edit BEFORE UPDATE OF props ON pages BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
    try {
      expect((await requestEdit(await command(editorToken))).statusCode).toBe(500);
      expect((await owner.get(`/api/attachments/${attachmentId}`)).statusCode).toBe(404);
      expect(storageUsage(app.db, scope)).toEqual({ reservedBytes: bytes.length, usedBytes: 0 });
    } finally {
      app.db.$client.exec("DROP TRIGGER reject_device_edit");
    }
    const allowed = await command(editorToken);
    const accepted = await submit(allowed);
    expect(accepted).toMatchObject({ outcome: "applied", target: { fields: { [field]: { value: values[propertyId] } } } });
    expect(await submit(allowed)).toEqual(accepted);
    expect(storageUsage(app.db, scope)).toEqual({ reservedBytes: 0, usedBytes: bytes.length });
    expect((await owner.patch(rowPath, { values: { [propertyId]: null } })).statusCode).toBe(200);
    expect(await submit(await command(editorToken))).toMatchObject({ outcome: "applied" });
    expect((await owner.get(rowPath)).json().row.values[propertyId] ?? null).toBeNull();
    app.db.$client.exec("UPDATE sync_instance SET rotate_on_start = 1");
    startMobileGeneration(app.db.$client, ":memory:");
    const next = mobileGeneration(app.db);
    expect(next).not.toBe(incarnation);
    expect((await anon.request("POST", uploads, { ...start, incarnation: next }, editorToken)).json()).toEqual({ status: "complete", result: receipt });
    const afterReset = await requestEdit(await command(editorToken), editorToken, next);
    expect(afterReset.statusCode).toBe(200);
    expect(afterReset.json().outcomes[0]).toMatchObject({ outcome: "applied" });
    expect((await owner.get(rowPath)).json().row.values[propertyId] ?? null).toBeNull();
  } finally {
    await app.close();
    app.db.$client.close();
    await fs.rm(app.config.dataDir, { recursive: true, force: true });
  }
}, 60_000);
