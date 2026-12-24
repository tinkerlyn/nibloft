import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { teamMembers, teams, workspaceOwnership } from "../../../server/src/db/schema.ts";
import { patchPolicy } from "../../../server/src/policy.ts";
import { Client } from "../../../server/test/helpers.ts";
import { ConnectionError } from "../../src/connection/errors";
import { uploadTransport } from "../../src/database/files/transport";
import { FileCellUploads } from "../../src/database/files/uploads";
import { uuid7 } from "../../src/import/jobs";
import { checkStorageRetry } from "../../src/policy/member-storage";
import { replicaMigrations } from "../../src/storage/migrations";
import { cells, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** One file in a Files cell, kept on this iPad, with every policy read and upload request it leads to. */
async function kept(options) {
  const account = await cells(cleanup, { migrations: replicaMigrations, ...options });
  const { f, db, row, selection, replica, model, engine } = account;
  const { client, identity } = account.credentials;
  const { property } = ok(await f.browser.post(db + "/properties", { type: "file", name: "Evidence" }));
  await model.refresh(selection);
  const file = Buffer.from("private evidence");
  const hash = createHash("sha256").update(file).digest("hex");
  const stage = await replica.createAuthoredFile();
  await writeFile(stage.path, file);
  const uploads = new FileCellUploads(replica, {
    transport: uploadTransport(client, identity),
    model,
    context: engine.onlineWriteContext,
    online: () => true,
    available: () => !replica.closeSignal.aborted,
    send: () => {},
    requestId: () => uuid7(randomUUID(), Date.now()),
    checkStorage: (workspaceId) => checkStorageRetry(client, identity, workspaceId),
  });
  const target = { selection, rowId: row.id, propertyId: property.id, rowTitle: row.title, propertyName: property.name };
  const id = stage.id;
  expect(await uploads.keep(target, [{ stageId: id, size: file.length, hash, filename: "evidence.txt", contentType: "text/plain" }])).toEqual([id]);
  const sent = [];
  const network = { available: true };
  f.intercept((path) => {
    if (!path.endsWith("/policy")) return;
    if (!network.available) throw new ConnectionError("offline", { delivery: "unsent" });
    sent.push(path);
  });
  f.uploads((_request, forward) => {
    sent.push("upload");
    return forward();
  });
  const cell = async () => ok(await f.browser.get(account.route)).row.values[property.id] ?? null;
  return { ...account, client, identity, file, hash, uploads, id, sent, network, cell };
}

it("reads the space's policy before a file is uploaded again, and uploads nothing when it can't", async () => {
  const { f, model, engine, selection, workspaceId, file, uploads, id, sent, network, cell } = await kept();
  const limit = (revision, storageBytes) => patchPolicy(f.instance.app.db, { kind: "instance" }, revision, { limits: { storageBytes } });
  limit(0, file.length - 1);
  await uploads.run();
  const refused = [{ id, failure: { reason: "storage_limit" } }];
  expect(await uploads.refused()).toMatchObject(refused);

  sent.length = 0;
  network.available = false;
  await expect(uploads.retry(id)).rejects.toMatchObject({ code: "offline" });
  await uploads.drain();
  expect(sent).toEqual([]);
  expect(await uploads.refused()).toMatchObject(refused);

  network.available = true;
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await follow(model, selection);
  limit(1, 2 * file.length);
  sent.length = 0;
  await uploads.retry(id);
  await uploads.drain();
  expect(sent[0]).toBe(`/api/mobile/v1/workspaces/${workspaceId}/policy`);
  expect(sent.slice(1)).toContain("upload");
  expect(await uploads.refused()).toEqual([]);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await cell()).toMatchObject([{ name: "evidence.txt" }]);
}, 60_000);

it("uploads nothing for someone who has left the team, before and after the iPad learns of it, and keeps the file locked", async () => {
  const { f, engine, replica, identity, workspaceId, file, hash, uploads, id, sent, cell } = await kept({ member: true });
  const { app } = f.instance;
  const teamId = randomUUID();
  app.db.insert(teams).values({ id: teamId, name: "Research" }).run();
  app.db
    .insert(teamMembers)
    .values([
      { teamId, userId: await f.browser.id(), role: "owner" },
      { teamId, userId: identity.userId, role: "member" },
    ])
    .run();
  app.db.insert(workspaceOwnership).values({ workspaceId, teamId }).run();
  patchPolicy(app.db, { kind: "team", id: teamId }, 0, { limits: { storageBytes: file.length - 1 } });
  await uploads.run();
  expect(await uploads.refused()).toMatchObject([{ id, failure: { reason: "storage_limit" } }]);

  const key = await f.browser.post("/api/admin/machine-keys", { name: "Team fixture", scope: { kind: "team", id: teamId }, actions: ["members:write"] });
  expect(key.statusCode, key.body).toBe(200);
  const removed = await new Client(app).request("DELETE", `/api/machine/v1/teams/${teamId}/members/${identity.userId}`, undefined, {
    authorization: "Bearer " + key.json().secret,
  });
  expect(removed.statusCode, removed.body).toBe(204);
  sent.length = 0;
  await expect(uploads.retry(id)).rejects.toMatchObject({ code: "forbidden" });
  await uploads.drain();
  expect(sent).toEqual([`/api/mobile/v1/workspaces/${workspaceId}/policy`, "/api/mobile/v1/account/policy"]);

  await engine.sync();
  expect(await uploads.refused()).toEqual([]);
  sent.length = 0;
  await uploads.retry(id);
  await uploads.drain();
  expect(sent).toEqual([]);
  expect(await readFile(await replica.originalPath(hash))).toEqual(file);
  expect(await cell()).toBeNull();
}, 60_000);
