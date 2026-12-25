import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { teamMembers, teams, workspaceOwnership } from "../../../server/src/db/schema";
import { patchPolicy } from "../../../server/src/policy";
import { Client } from "../../../server/test/helpers";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { ConnectionError } from "../../src/connection/errors";
import { describeHeldFile, withoutHeldFileEdits } from "../../src/database/files/refusals";
import { uploadTransport } from "../../src/database/files/transport";
import { FileCellUploads } from "../../src/database/files/uploads";
import { uuid7 } from "../../src/import/jobs";
import { tIn } from "../../src/reuse/i18n";
import { replicaMigrations } from "../../src/storage/migrations";
import { cells, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const requestId = () => uuid7(randomUUID(), Date.now());
const makeUploader = ({ replica, model, engine, credentials }, online, now) =>
  new FileCellUploads(replica, {
    transport: uploadTransport(credentials.client, credentials.identity),
    model,
    context: engine.onlineWriteContext,
    online,
    available: () => !replica.closeSignal.aborted,
    send: () => {},
    requestId,
    now,
  });

async function keepEvidence(account, uploads, filename) {
  const { f, db, row, selection, replica, model } = account;
  const { property } = ok(await f.browser.post(db + "/properties", { type: "file", name: "Evidence" }));
  await model.refresh(selection);
  const file = Buffer.from("private evidence");
  const hash = createHash("sha256").update(file).digest("hex");
  const stage = await replica.createAuthoredFile();
  await writeFile(stage.path, file);
  const target = { selection, rowId: row.id, propertyId: property.id, rowTitle: row.title, propertyName: property.name };
  expect(await uploads.keep(target, [{ stageId: stage.id, size: file.length, hash, filename, contentType: "text/plain" }])).toEqual([stage.id]);
  return { file, hash, draftId: stage.id, propertyId: property.id };
}

it("keeps a finalized Files draft private and locked through removal, restart and viewer rejoin", async () => {
  const account = await cells(cleanup, { member: true, migrations: replicaMigrations });
  const { f, credentials, selection, row, workspaceId, route } = account;
  const { client, identity } = credentials;
  const { browser, instance } = f;
  const filename = "unpublished-team-evidence.txt";
  const amount = account.kinds.number[0].id;
  const member = `/api/workspaces/${workspaceId}/members`;
  const setRole = async (role) => ok(await browser.put(member, { userId: identity.userId, role }));
  const page = `/api/pages/${row.id}`;
  const { link } = ok(await browser.put(page + "/public-link", {}));
  const anonymous = new Client(instance.app);
  let online = true;
  let clock = Date.now();
  const uploader = () =>
    makeUploader(
      account,
      () => online,
      () => clock,
    );
  let uploads = uploader();
  const { file, hash, draftId, propertyId } = await keepEvidence(account, uploads, filename);
  const rowValue = async () => ok(await browser.get(route)).row.values[propertyId] ?? null;

  let prepared;
  f.uploads(async (request, forward) => {
    const response = await forward();
    if (request.path.endsWith("/finalize")) {
      expect(response.status, response.body).toBe(200);
      prepared = JSON.parse(response.body);
      online = false;
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    return response;
  });
  await uploads.run();
  f.uploads(undefined);
  expect(prepared).toEqual({ pageId: row.id, fileUpload: { id: expect.any(String), attachmentId: expect.any(String) } });
  const { attachmentId } = prepared.fileUpload;
  expect(await rowValue()).toBeNull();
  expect((await browser.get(`/api/attachments/${attachmentId}`)).statusCode).toBe(404);
  expect((await anonymous.get(`/api/public/${link.token}/attachments/${attachmentId}`)).statusCode).toBe(404);
  const pin = await client.pinAccount(identity);
  const { generation: incarnation } = await account.engine.onlineWriteContext();
  const manifest = await pin.request(`/api/mobile/v1/assets/manifest?pageId=${row.id}&incarnation=${incarnation}`);
  expect(manifest.data.pages[0].assets).toEqual([]);
  expect((await browser.get(account.db + "/export?format=json")).body).not.toContain(filename);

  const workspaces = await account.engine.readSpaceCatalog();
  const personal = workspaces.spaces.find(({ id, role }) => id !== workspaceId && role === "owner");
  const personalId = randomUUID();
  await account.engine.enqueue({ type: "page.create", payload: { id: personalId, workspaceId: personal.id, title: "Personal note" }, base: {}, dependsOn: [] });
  const amountEdit = await account.model.setCells(selection, row.id, { [amount]: 17 });
  ok(await browser.delete(`${member}/${identity.userId}`));
  online = true;
  clock += 60_000;
  await account.engine.sync();
  expect(f.calls.flatMap(({ request }) => request.commands.map(({ payload }) => payload.id))).toContain(personalId);
  expect(ok(await browser.get(route)).row.values[amount] ?? null).toBeNull();
  await account.replica.close();
  Object.assign(account, await f.open(credentials));
  uploads = uploader();

  await setRole("viewer");
  await account.engine.sync();
  await uploads.run();
  expect(await uploads.forCell(selection.databaseId, row.id, propertyId)).toEqual([]);
  expect(await uploads.localFile(selection.databaseId, row.id, draftId)).toBeNull();
  expect(await uploads.remove(draftId)).toBe("missing");
  expect(await account.replica.originalPath(hash)).not.toBeNull();
  expect(await account.engine.readNotSent()).toEqual([]);
  expect(await account.replica.read("SELECT id FROM sync_outbox WHERE id = ?", [amountEdit])).toEqual([{ id: amountEdit }]);
  const replicaIdentity = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
  const recovery = new AccountRecovery(account.manager, replicaIdentity, {});
  expect(
    await recovery.exportBeforeDeletion(() => {
      throw new Error("Locked work was offered for export");
    }, String),
  ).toBe(false);
  expect(await rowValue()).toBeNull();
  expect(ok(await browser.get(route)).row.values[amount] ?? null).toBeNull();

  await setRole("editor");
  await account.engine.sync();
  await follow(account.model, selection);
  await uploads.run();
  await account.engine.sync();
  expect(await rowValue()).toEqual([{ id: attachmentId, name: filename }]);
  const [pending] = await account.engine.readNotSent();
  if (pending?.command.id === amountEdit) {
    await account.engine.resubmitNotSent(amountEdit, { overwrite: true });
    await account.engine.sync();
  }
  expect(ok(await browser.get(route)).row.values[amount]).toBe(17);
  expect((await browser.get(`/api/attachments/${attachmentId}`)).rawPayload).toEqual(file);
  expect(instance.app.db.$client.prepare("SELECT count(*) FROM attachments WHERE page_id = ?").pluck().get(row.id)).toBe(1);
}, 60_000);

it("keeps a queued Files command and bytes through a workspace deadline and app restart", async () => {
  const account = await cells(cleanup, { member: true, migrations: replicaMigrations });
  const { f, credentials, selection, row, workspaceId, route } = account;
  let uploads = makeUploader(account, () => true);
  const { draftId, hash, propertyId } = await keepEvidence(account, uploads, "offline-deadline.txt");
  await uploads.run();
  const [queued] = await account.replica.read("SELECT command_id, attachment_id FROM database_file_uploads WHERE id = ?", [draftId]);
  expect(queued.command_id).toEqual(expect.any(String));
  const policyPath = `/api/mobile/v1/workspaces/${workspaceId}/policy`;
  let headers = { "nibloft-offline-authorization": "enabled", "nibloft-server-time": "1000", "nibloft-offline-authorized-until": "1000" };
  f.intercept((path) =>
    path === policyPath
      ? {
          status: 200,
          headers,
          body: JSON.stringify({ revision: 0, instanceRevision: 0, limits: {}, features: {}, storage: null }),
        }
      : undefined,
  );
  account.engine.invalidatePolicy();
  await account.engine.sync();
  expect(await uploads.localFile(selection.databaseId, row.id, draftId)).toBeNull();
  await account.replica.close();
  Object.assign(account, await f.open(credentials));
  uploads = makeUploader(account, () => true);
  headers = { "nibloft-offline-authorization": "enabled" };
  await account.engine.sync();
  expect(await uploads.forCell(selection.databaseId, row.id, propertyId)).toEqual([]);
  expect(await uploads.remove(draftId)).toBe("missing");
  expect(await account.replica.originalPath(hash)).not.toBeNull();
  expect(f.calls.flatMap(({ request }) => request.commands).some(({ payload }) => payload.fileUploadId)).toBe(false);
  expect(ok(await f.browser.get(route)).row.values[propertyId] ?? null).toBeNull();
  f.intercept(undefined);
  account.engine.invalidatePolicy();
  await account.engine.sync();
  expect(ok(await f.browser.get(route)).row.values[propertyId]).toEqual([{ id: queued.attachment_id, name: "offline-deadline.txt" }]);
}, 60_000);

it("keeps the draft when an older device upload route refuses the private target", async () => {
  const account = await cells(cleanup, { migrations: replicaMigrations });
  const uploads = makeUploader(account, () => true);
  const { draftId, hash, propertyId } = await keepEvidence(account, uploads, "older-server.txt");
  const attempted = [];
  account.f.uploads(({ method, body }) => {
    attempted.push(method);
    expect(JSON.parse(body).target).toMatchObject({ kind: "fileCell", propertyId });
    return { status: 400, headers: {}, body: '{"error":"invalid_input"}' };
  });
  await uploads.run();
  await account.engine.sync();
  expect(attempted).toEqual(["POST"]);
  expect(await uploads.refused()).toMatchObject([{ id: draftId, failure: { reason: "refused" } }]);
  expect(await account.replica.originalPath(hash)).not.toBeNull();
  expect(ok(await account.f.browser.get(account.route)).row.values[propertyId] ?? null).toBeNull();
}, 60_000);

it.each(["retry", "discard", "team removal"])("keeps a Files publication refusal through restart and handles %s", async (action) => {
  const account = await cells(cleanup, { member: true, migrations: replicaMigrations });
  const { f, credentials, selection, row, workspaceId, route } = account;
  const { identity } = credentials;
  const server = f.instance.app;
  const teamId = randomUUID();
  server.db.insert(teams).values({ id: teamId, name: "Research" }).run();
  server.db.insert(teamMembers).values([
    { teamId, userId: await f.browser.id(), role: "owner" },
    { teamId, userId: identity.userId, role: "member" },
  ]).run();
  server.db.insert(workspaceOwnership).values({ workspaceId, teamId }).run();
  const limit = (revision, storageBytes) => patchPolicy(server.db, { kind: "team", id: teamId }, revision, { limits: { storageBytes } });
  let uploads = makeUploader(account, () => true);
  const filename = "prepared-evidence.txt";
  const { draftId, hash, file, propertyId } = await keepEvidence(account, uploads, filename);
  limit(0, file.length);
  await uploads.run();
  const [prepared] = await account.replica.read("SELECT command_id, attachment_id, start_request FROM database_file_uploads WHERE id = ?", [draftId]);
  expect(prepared).toEqual({ command_id: expect.any(String), attachment_id: expect.any(String), start_request: expect.any(String) });
  const cell = async () => ok(await f.browser.get(route)).row.values[propertyId] ?? null;
  const download = () => f.browser.get(`/api/attachments/${prepared.attachment_id}`);

  const number = account.kinds.number[0].id;
  await account.model.setCells(selection, row.id, { [number]: 17 });
  limit(1, file.length - 1);
  await account.engine.sync();
  expect(ok(await f.browser.get(route)).row.values[number]).toBe(17);
  expect(await cell()).toBeNull();
  expect((await download()).statusCode).toBe(404);
  expect(await account.replica.originalPath(hash)).not.toBeNull();
  expect(await uploads.forCell(selection.databaseId, row.id, propertyId)).toEqual([]);

  await account.replica.close();
  Object.assign(account, await f.open(credentials));
  uploads = makeUploader(account, () => true);
  await account.engine.sync();
  const held = await uploads.held();
  expect(held).toMatchObject([{ id: draftId, commandId: prepared.command_id, heldReason: "storage_limit", attachmentId: prepared.attachment_id }]);
  const fr = (key, vars) => tIn("fr", key, vars);
  expect(describeHeldFile(held[0], fr)).toMatchObject({ message: fr("policy.storageLimit"), retryLabel: fr("surfaceSync.retry") });
  expect(withoutHeldFileEdits(await account.engine.readNotSent(), { files: held, loaded: true })).toEqual([]);
  expect(await readFile(await account.replica.originalPath(hash))).toEqual(file);

  if (action === "discard") {
    expect(await uploads.discardHeld(draftId)).toBe(true);
    expect(await account.replica.originalPath(hash)).toBeNull();
    expect(await uploads.held()).toEqual([]);
    expect(await cell()).toBeNull();
    expect((await download()).statusCode).toBe(404);
    return;
  }
  if (action === "team removal") {
    const key = await f.browser.post("/api/admin/machine-keys", { name: "Team fixture", scope: { kind: "team", id: teamId }, actions: ["members:write"] });
    expect(key.statusCode).toBe(200);
    const outsider = new Client(server);
    const removed = await outsider.request("DELETE", `/api/machine/v1/teams/${teamId}/members/${identity.userId}`, undefined, {
      authorization: "Bearer " + key.json().secret,
    });
    expect(removed.statusCode, removed.body).toBe(204);
    await account.engine.sync();
    await account.replica.close();
    Object.assign(account, await f.open(credentials));
    uploads = makeUploader(account, () => true);
    await account.engine.sync();
    expect(await uploads.held()).toEqual([]);
    expect(await uploads.localFile(selection.databaseId, row.id, draftId)).toBeNull();
    expect(await uploads.addAgain(draftId)).toBe(false);
    expect(await uploads.discardHeld(draftId)).toBe(false);
    expect(await account.engine.readNotSent()).toEqual([]);
    const recovery = new AccountRecovery(account.manager, { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId }, {});
    expect(await recovery.exportBeforeDeletion(() => { throw new Error("Locked file was offered for export"); }, String)).toBe(false);
    expect(await readFile(await account.replica.originalPath(hash))).toEqual(file);
    expect(await cell()).toBeNull();
    expect((await download()).statusCode).toBe(404);
    return;
  }

  limit(2, file.length);
  await follow(account.model, selection);
  expect(await uploads.addAgain(draftId)).toBe(true);
  await uploads.drain();
  const [retry] = await account.replica.read("SELECT command_id, attachment_id, start_request FROM database_file_uploads WHERE id = ?", [draftId]);
  expect(retry).toEqual({ ...prepared, command_id: expect.any(String) });
  expect(retry.command_id).not.toBe(prepared.command_id);
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  expect(await account.model.refresh(selection)).toBe("current");
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  expect(await cell()).toEqual([{ id: prepared.attachment_id, name: filename }]);
  expect((await download()).rawPayload).toEqual(file);
  expect(server.db.$client.prepare("SELECT count(*) FROM attachments WHERE page_id = ?").pluck().get(row.id)).toBe(1);
  expect(await uploads.held()).toEqual([]);
  expect(await account.replica.originalPath(hash)).toBeNull();
}, 60_000);

it("retries a quota refusal and prepares fresh after an uncommitted incarnation change", async () => {
  const account = await cells(cleanup, { migrations: replicaMigrations });
  const { f, replica, model, engine, selection, route } = account;
  const scope = { kind: "instance" };
  let clock = Date.now();
  const uploads = makeUploader(
    account,
    () => true,
    () => clock,
  );
  const { draftId, hash, file, propertyId } = await keepEvidence(account, uploads, "restore.txt");
  patchPolicy(f.instance.app.db, scope, 0, { limits: { storageBytes: file.length - 1 } });
  await uploads.run();
  expect(await uploads.refused()).toMatchObject([{ id: draftId, failure: { reason: "storage_limit" } }]);
  expect(await replica.originalPath(hash)).not.toBeNull();
  patchPolicy(f.instance.app.db, scope, 1, { limits: { storageBytes: 2 * file.length } });
  const readLiveRow = model.readLiveRow;
  model.readLiveRow = async () => {
    throw new Error("Cell projection briefly unavailable");
  };
  await uploads.retry(draftId);
  await uploads.drain();
  model.readLiveRow = readLiveRow;
  const [old] = await replica.read("SELECT attachment_id, command_id FROM database_file_uploads WHERE id = ?", [draftId]);
  expect(old).toEqual({ attachment_id: expect.any(String), command_id: null });
  expect((await f.browser.get(`/api/attachments/${old.attachment_id}`)).statusCode).toBe(404);
  f.rotate();
  await engine.sync();
  await follow(model, selection);
  clock += 60_000;
  await uploads.run();
  await engine.sync();
  const [published] = ok(await f.browser.get(route)).row.values[propertyId];
  expect(published).toMatchObject({ name: "restore.txt" });
  expect(published.id).not.toBe(old.attachment_id);
  expect((await f.browser.get(`/api/attachments/${published.id}`)).rawPayload).toEqual(file);
  expect((await f.browser.get(`/api/attachments/${old.attachment_id}`)).statusCode).toBe(404);
}, 60_000);
