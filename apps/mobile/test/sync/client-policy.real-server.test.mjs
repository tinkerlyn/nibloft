import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { patchPolicy } from "../../../server/src/policy";
import { inviteUser } from "../../../server/test/helpers";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { mobileApiPrefix } from "../../src/connection/client";
import { recoveryUpdate } from "../../src/document/edit/access";
import { appendDocumentEdit, DocumentJournal } from "../../src/document/edit/journal";
import { discardRefusedInk, readRefusedInk } from "../../src/ink/sync/refused";
import { holdDocumentEdits } from "../../src/policy/document-access";
import { readCatalogState } from "../../src/sync/catalog";
import { untold } from "../document/edit/record-fixture";
import { cells, fixture, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const accountPolicy = mobileApiPrefix + "/account/policy";
const workspacePolicy = (id) => mobileApiPrefix + "/workspaces/" + id + "/policy";
const hasPdfInfo = (() => {
  try {
    execFileSync("pdfinfo", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

it.skipIf(!hasPdfInfo)("keeps quota-refused PDFs while another edit syncs, then retries one after reconnect and discards the other", async () => {
  const uploaded = [];
  const f = await fixture(cleanup, {
    async uploadFilePage({ asset, ...wire }, forward) {
      const boundary = "nibloft-test-boundary";
      const fields = Object.entries(asset.fields).map(([name, value]) =>
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`),
      );
      const body = Buffer.concat([
        ...fields,
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${asset.upload.filename}"\r\nContent-Type: application/pdf\r\n\r\n`),
        await readFile(asset.upload.path),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const response = await forward({ ...wire, body, headers: { ...wire.headers, "content-type": `multipart/form-data; boundary=${boundary}` } });
      uploaded.push({ key: wire.headers["idempotency-key"], status: response.status, error: JSON.parse(response.body).error });
      return response;
    },
  });
  const workspaceId = await f.browser.personalWorkspace();
  ok(await f.browser.put("/api/admin/settings", { pageTypes: { file: true } }));
  const bytes = await readFile(new URL("../../../server/test/fixtures/rent.pdf", import.meta.url));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const pick = (filename) => async (path) => {
    await writeFile(path, bytes);
    return { filename, size: bytes.length, hash, contentType: "application/pdf" };
  };
  const scope = { kind: "instance" };
  patchPolicy(f.instance.app.db, scope, 0, { limits: { storageBytes: bytes.length - 1 } });
  const { engine, replica } = await f.open(await f.connect());
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const destination = { workspaceId, parentId: null };
  const retry = await engine.filePages.pick(destination, pick("Retry.pdf"));
  const discard = await engine.filePages.pick(destination, pick("Discard.pdf"));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await engine.filePages.drain();
  expect(uploaded).toEqual([
    { key: retry, status: 413, error: "storage_limit" },
    { key: discard, status: 413, error: "storage_limit" },
  ]);
  expect((await engine.readPageTree()).fileCreates?.map((row) => row.failure)).toEqual([
    { message: "policy.storageLimit", reason: "instance_limit", retry: true },
    { message: "policy.storageLimit", reason: "instance_limit", retry: true },
  ]);
  expect(await readFile(await replica.originalPath(hash))).toEqual(bytes);

  const written = { id: crypto.randomUUID(), workspaceId, title: "Text remains writable", parentId: null };
  await engine.enqueue({ type: "page.create", payload: written, base: {}, dependsOn: [] });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.instance.app.db.$client.prepare("SELECT title FROM pages WHERE id = ?").get(written.id)?.title).toBe(written.title);
  expect(uploaded).toHaveLength(2);

  patchPolicy(f.instance.app.db, scope, 1, { limits: { storageBytes: bytes.length } });
  const responses = f.requests.length;
  engine.invalidatePolicy();
  await engine.filePages.review(retry, "retry");
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await engine.filePages.drain();
  expect(f.requests.slice(responses)).toEqual(expect.arrayContaining([
    { path: accountPolicy, method: "GET", status: 200 },
    { path: workspacePolicy(workspaceId), method: "GET", status: 200 },
  ]));
  expect(uploaded.at(-1)).toEqual({ key: retry, status: 201, error: undefined });
  expect((await engine.readPageTree()).fileCreates?.map(({ id }) => id)).toEqual([discard]);
  await engine.filePages.review(discard, "discard");
  expect(await replica.read("SELECT id FROM file_page_outbox")).toEqual([]);
  expect(f.instance.app.db.$client.prepare("SELECT title FROM pages WHERE page_type = 'file'").all()).toEqual([{ title: "Retry" }]);
});

it("continues syncing on an older server without policy routes", async () => {
  const f = await fixture(cleanup);
  const { engine } = await f.open(await f.connect());
  const probes = [];
  f.intercept((path) => {
    if (!path.endsWith("/policy")) return;
    probes.push(path);
    return { status: 403, headers: {}, body: '{"error":"mobile_route_not_allowed"}' };
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(probes).toEqual([accountPolicy]);
  const workspaceId = await f.browser.personalWorkspace();
  const payload = { id: crypto.randomUUID(), workspaceId, title: "On the old server", parentId: null };
  await engine.enqueue({ type: "page.create", payload, base: {}, dependsOn: [] });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(probes).toEqual([accountPolicy]);
  expect(f.instance.app.db.$client.prepare("SELECT title FROM pages WHERE id = ?").get(payload.id)?.title).toBe(payload.title);
});

it("holds an expired File through a missing deadline and restart, then rechecks the same destination online", async () => {
  const f = await fixture(cleanup);
  const workspaceId = await f.browser.personalWorkspace();
  ok(await f.browser.put("/api/admin/settings", { pageTypes: { file: false } }));
  const signedIn = await f.connect();
  const response = { status: 200, body: JSON.stringify({ revision: 0, instanceRevision: 0, limits: {}, features: {}, storage: null }) };
  let deadline;
  f.intercept((path) => {
    if (path === workspacePolicy(workspaceId) && deadline !== undefined) {
      // Shorten the workspace deadline at the HTTP boundary while the real server
      // continues to supply the account and catalog authorization.
      return { ...response, headers: deadline ? { "nibloft-offline-authorization": "enabled", "nibloft-server-time": "1000", "nibloft-offline-authorized-until": deadline } : { "nibloft-offline-authorization": "enabled" } };
    }
  });
  let { engine, replica } = await f.open(signedIn);
  await engine.sync();
  const bytes = Buffer.from("%PDF-1.7 specimen");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const id = await engine.filePages.pick({ workspaceId, parentId: null }, async (path) => {
    await writeFile(path, bytes);
    return { filename: "Offline.pdf", size: bytes.length, hash, contentType: "application/pdf" };
  });
  expect(await engine.filePages.visible(id)).toMatchObject({ id });

  deadline = "1000";
  await engine.sync();
  await engine.filePages.drain();
  expect(await engine.filePages.visible(id)).toBeUndefined();
  expect(await replica.read("SELECT sent_at, failure->>'scope' AS scope FROM file_page_outbox")).toEqual([{ sent_at: null, scope: "deadline" }]);
  await replica.close();
  ({ engine, replica } = await f.open(signedIn));
  deadline = "";
  expect(await engine.filePages.visible(id)).toBeUndefined();
  await engine.sync();
  await engine.filePages.review(id, "discard");
  expect(await engine.filePages.visible(id)).toBeUndefined();
  expect(await readFile(await replica.originalPath(hash))).toEqual(bytes);

  deadline = undefined;
  engine.invalidatePolicy();
  await engine.sync();
  await engine.filePages.drain();
  expect(await engine.filePages.visible(id)).toMatchObject({ id, failure: { message: "typedCreate.disabled" } });
});

it("rechecks policy with a renewed bearer before dispatching queued PDF bytes, where offline use is limited", async () => {
  const uploads = [];
  const f = await fixture(cleanup, {
    async uploadFilePage() {
      uploads.push(f.requests.length);
      return { status: 413, headers: {}, body: '{"error":"storage_limit"}' };
    },
  });
  f.instance.app.config.deviceOfflineAuthorization = true;
  const workspaceId = await f.browser.personalWorkspace();
  ok(await f.browser.put("/api/admin/settings", { pageTypes: { file: true } }));
  const signedIn = await f.connect();
  const { engine, replica } = await f.open(signedIn);
  await engine.sync();
  const bytes = Buffer.from("%PDF-1.7 specimen");
  const hash = createHash("sha256").update(bytes).digest("hex");
  await engine.filePages.pick({ workspaceId, parentId: null }, async (path) => {
    await writeFile(path, bytes);
    return { filename: "Offline.pdf", size: bytes.length, hash, contentType: "application/pdf" };
  });
  let rejectOldBearer = true;
  f.intercept((path) => {
    if (path === "/api/capabilities" && rejectOldBearer) {
      rejectOldBearer = false;
      return { status: 401, headers: {}, body: '{"error":"access_token_expired"}' };
    }
  });
  const bearer = signedIn.client.bearerRevision(signedIn.identity);
  await engine.sync();
  await engine.filePages.drain();
  expect(signedIn.client.bearerRevision(signedIn.identity)).toBeGreaterThan(bearer);
  expect(uploads).toEqual([]);
  expect(await replica.read("SELECT sent_at FROM file_page_outbox")).toEqual([{ sent_at: null }]);

  const before = f.requests.length;
  await engine.sync();
  await engine.filePages.drain();
  expect(uploads).toHaveLength(1);
  expect(f.requests.slice(before, uploads[0])).toEqual(expect.arrayContaining([
    { path: accountPolicy, method: "GET", status: 200 },
    { path: workspacePolicy(workspaceId), method: "GET", status: 200 },
  ]));
});

it("reconciles workspace loss found by the policy read before replaying affected drafts", async () => {
  const f = await fixture(cleanup);
  const member = await inviteUser(f.instance.app, f.browser, { name: "Reader", email: "reader@example.test", password: "reader-password" });
  const userId = await member.id();
  const { workspace: { id: workspaceId } } = ok(await f.browser.post("/api/workspaces", { name: "Shared" }));
  const membership = `/api/workspaces/${workspaceId}/members`;
  ok(await f.browser.put(membership, { userId, role: "editor" }));
  const page = await f.browser.createPage(workspaceId, "Shared page");
  const independent = await f.browser.createPage(workspaceId, "Independently shared");
  ok(await f.browser.put("/api/pages/" + independent + "/shares", { userId, role: "editor" }));
  const { engine, replica } = await f.open(await f.connect(member.cookie));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const draft = { id: crypto.randomUUID(), workspaceId, title: "Access has ended", parentId: null };
  await engine.enqueue({ type: "page.create", payload: draft, base: {}, dependsOn: [] });
  const observation = await engine.revisions(independent);
  await engine.enqueue({
    type: "page.rename", payload: { id: independent, title: "Independent grant still writes" },
    base: { title: observation.target.fields.title.revision }, dependsOn: [],
  }, {}, observation);

  let removed = false;
  f.intercept(async (path) => {
    if (path !== workspacePolicy(workspaceId) || removed) return;
    removed = true;
    ok(await f.browser.delete(`${membership}/${userId}`));
  });
  engine.invalidatePolicy();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.requests).toContainEqual({ method: "GET", path: workspacePolicy(workspaceId), status: 404 });
  expect((await engine.readPageTree()).spaces.map(({ space }) => space.id)).not.toContain(workspaceId);
  expect(await replica.read("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + page])).toEqual([]);
  expect(f.instance.app.db.$client.prepare("SELECT title FROM pages WHERE id = ?").get(independent)?.title).toBe("Independent grant still writes");
  expect(f.calls.flatMap(({ request }) => request.commands.map(({ payload }) => payload.id))).not.toContain(draft.id);
  expect(f.instance.app.db.$client.prepare("SELECT id FROM pages WHERE id = ?").get(draft.id)).toBeUndefined();
  const [locked] = await replica.read("SELECT substr(scope, length('sync-pending-access:command:') + 1) AS id FROM replica_cursors WHERE stream = 'sync-pending-access' AND scope GLOB 'sync-pending-access:command:*'");
  expect(locked).toBeDefined();
  expect(await engine.discardNotSent(locked.id)).toBe(false);

  ok(await f.browser.put(membership, { userId, role: "viewer" }));
  engine.invalidatePolicy();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await replica.read("SELECT substr(scope, length('sync-pending-access:command:') + 1) AS id FROM replica_cursors WHERE stream = 'sync-pending-access' AND scope GLOB 'sync-pending-access:command:*'")).toEqual([locked]);
  ok(await f.browser.put(membership, { userId, role: "editor" }));
  engine.invalidatePolicy();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.instance.app.db.$client.prepare("SELECT title FROM pages WHERE id = ?").get(draft.id)?.title).toBe(draft.title);
});

it("keeps team drafts locked after membership removal and retains independent personal grants", async () => {
  const f = await fixture(cleanup);
  const member = await inviteUser(f.instance.app, f.browser, { name: "Writer", email: "team-writer@example.test", password: "writer-password" });
  const userId = await member.id();
  const { secret } = ok(await f.browser.post("/api/admin/machine-keys", {
    name: "Team fixture", scope: { kind: "instance" }, actions: ["teams:write", "members:write"],
  }));
  const machine = (method, suffix, payload) => f.instance.app.inject({
    method, url: "/api/machine/v1/teams" + suffix, headers: { authorization: `Bearer ${secret}` }, payload,
  });
  const created = await machine("POST", "", { name: "Team fixture", ownerId: await f.browser.id() });
  expect(created.statusCode).toBe(201);
  const teamId = created.json().team.id;
  const membership = `/${teamId}/members/${userId}`;
  const join = async () => expect((await machine("PUT", membership, { role: "member" })).statusCode).toBe(201);
  await join();
  const { workspace: { id: workspaceId } } = ok(await f.browser.post(`/api/teams/${teamId}/workspaces`, { name: "Team space" }));
  const grant = async () => ok(await f.browser.put(`/api/workspaces/${workspaceId}/members`, { userId, role: "editor" }));
  await grant();
  const teamPage = await f.browser.createPage(workspaceId, "Team page");
  const personalPage = await f.browser.createPage(await f.browser.personalWorkspace(), "Personal page");
  for (const id of [teamPage, personalPage]) ok(await f.browser.put(`/api/pages/${id}/shares`, { userId, role: "editor" }));

  const credentials = await f.connect(member.cookie);
  let { engine, replica, manager } = await f.open(credentials);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const rename = async (id, title) => {
    const observation = await engine.revisions(id);
    return engine.enqueue({ type: "page.rename", payload: { id, title }, base: { title: observation.target.fields.title.revision }, dependsOn: [] }, {}, observation);
  };
  const commandId = await rename(teamPage, "Held team draft");
  await rename(personalPage, "Independent edit");
  const documentOperation = crypto.randomUUID();
  const documentUpdate = recoveryUpdate("Pending team typing");
  await replica.write(function* (tx) {
    const catalog = yield* readCatalogState(tx);
    yield* appendDocumentEdit(tx, {
      pageId: teamPage, operationId: documentOperation, session: catalog.session, generation: catalog.watermark.incarnation,
      update: documentUpdate, typed: "Pending team typing", record: untold("Pending team typing"),
    });
  });
  expect((await machine("DELETE", membership)).statusCode).toBe(204);
  engine.invalidatePolicy();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await member.get(`/api/pages/${teamPage}`)).statusCode).toBe(404);
  const titles = f.instance.app.db.$client.prepare("SELECT title FROM pages WHERE id = ?");
  expect(titles.get(teamPage)?.title).toBe("Team page");
  expect(titles.get(personalPage)?.title).toBe("Independent edit");
  expect(await replica.read("SELECT frame FROM sync_frames WHERE key = ?", ["page:" + teamPage])).toEqual([]);
  expect(await replica.read("SELECT page_id, workspace_id FROM document_edit_holds")).toEqual([{ page_id: teamPage, workspace_id: workspaceId }]);

  await replica.close();
  ({ engine, replica, manager } = await f.open(credentials));
  await join();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.canCopyNotSent(commandId)).toBe(false);
  expect(await engine.discardNotSent(commandId)).toBe(false);
  await expect(engine.resubmitNotSent(commandId, { overwrite: true })).rejects.toThrow();
  const share = vi.fn(async () => true);
  const { issuer, instanceId } = credentials.identity;
  const recovery = new AccountRecovery(manager, { canonicalOrigin: issuer, instanceId, accountId: userId }, {});
  expect(await recovery.exportBeforeDeletion(share, String)).toBe(false);
  expect(share).not.toHaveBeenCalled();
  expect(await replica.read("SELECT operation_id, bytes FROM document_updates WHERE page_id = ?", [teamPage]))
    .toEqual([{ operation_id: documentOperation, bytes: documentUpdate }]);
  expect(await replica.read("SELECT page_id FROM sync_detached_updates")).toEqual([]);
  expect(await replica.read("SELECT command->>'$.payload.title' AS title, wire_command FROM sync_outbox WHERE id = ?", [commandId]))
    .toEqual([{ title: "Held team draft", wire_command: null }]);

  await grant();
  engine.invalidatePolicy();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(titles.get(teamPage)?.title).toBe("Held team draft");
  expect(await replica.read("SELECT page_id FROM document_edit_holds")).toEqual([]);
  expect(await replica.read("SELECT operation_id, bytes FROM document_updates WHERE page_id = ?", [teamPage]))
    .toEqual([{ operation_id: documentOperation, bytes: documentUpdate }]);
});

it("keeps a malformed Document grant proof local to the held page and syncs independent work", async () => {
  const f = await fixture(cleanup);
  const workspaceId = await f.browser.personalWorkspace();
  const pageId = await f.browser.createPage(workspaceId, "Held Document");
  const { engine, replica } = await f.open(await f.connect());
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const operationId = crypto.randomUUID();
  const update = recoveryUpdate("Original update");
  await replica.write(function* (tx) {
    const catalog = yield* readCatalogState(tx);
    const generation = catalog.watermark.incarnation;
    yield* appendDocumentEdit(tx, { pageId, operationId, session: catalog.session, generation, update, typed: "Original update", record: untold("Original update") });
    yield* holdDocumentEdits(tx, { pageId, workspaceId }, generation);
  });
  const independent = { id: crypto.randomUUID(), workspaceId, parentId: null, title: "Other work still syncs" };
  await engine.enqueue({ type: "page.create", payload: independent, base: {}, dependsOn: [] });
  let malformedProofs = 0;
  f.intercept((path) => {
    if (path === mobileApiPrefix + "/commands/revisions") {
      malformedProofs++;
      return { status: 200, headers: {}, body: JSON.stringify({ id: pageId, fields: {} }) };
    }
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(malformedProofs).toBeGreaterThan(0);
  const saved = f.instance.app.db.$client.prepare("SELECT title FROM pages WHERE id = ?");
  expect(saved.get(independent.id)?.title).toBe(independent.title);
  expect(await replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: pageId }]);
  expect(await replica.read("SELECT bytes FROM document_updates WHERE operation_id = ?", [operationId])).toEqual([{ bytes: update }]);
  f.intercept(undefined);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await replica.read("SELECT page_id FROM document_edit_holds")).toEqual([]);
});

it("offers only verified personal typing at sign-out when the same owner also edits a team space", async () => {
  const f = await fixture(cleanup);
  const within = await f.browser.personalWorkspace();
  const { secret } = ok(await f.browser.post("/api/admin/machine-keys", {
    name: "Team fixture", scope: { kind: "instance" }, actions: ["teams:write"],
  }));
  const response = await f.instance.app.inject({
    method: "POST", url: "/api/machine/v1/teams", headers: { authorization: `Bearer ${secret}` },
    payload: { name: "Team fixture", ownerId: await f.browser.id() },
  });
  expect(response.statusCode).toBe(201);
  const { workspace: { id: teamSpace } } = ok(await f.browser.post(`/api/teams/${response.json().team.id}/workspaces`, { name: "Personal space" }));
  const ownPage = await f.browser.createPage(within, "Personal draft");
  const teamPage = await f.browser.createPage(teamSpace, "Team draft");
  const credentials = await f.connect();
  const { engine, replica, manager } = await f.open(credentials);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect((await engine.readSpaceCatalog()).spaces).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: within, kind: "shared", role: "owner" }),
    expect.objectContaining({ id: teamSpace, kind: "shared", role: "owner" }),
  ]));
  const catalog = await replica.readSnapshot(readCatalogState);
  const journal = new DocumentJournal(replica, { newId: () => crypto.randomUUID() });
  const original = recoveryUpdate("Previously visible server text and new typing");
  for (const pageId of [ownPage, teamPage]) {
    await journal.queue({ pageId, session: catalog.session, generation: catalog.watermark.incarnation, update: original, typed: "Only new typing", record: untold("Only new typing") });
  }
  expect(await replica.read("SELECT page_id, workspace_id FROM document_personal_origins")).toEqual([{ page_id: ownPage, workspace_id: within }]);
  const { issuer, instanceId, userId } = credentials.identity;
  let intent = null;
  const recovery = new AccountRecovery(manager, { canonicalOrigin: issuer, instanceId, accountId: userId }, {
    load: async () => intent, save: async (value) => { intent = value; }, remove: async () => { intent = null; },
  });
  engine.freeze(true);
  try {
    await recovery.begin("sign_out", replica);
  } finally {
    engine.endPolicySession();
  }
  expect(await recovery.finish()).toBe(false);
  expect(await replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: teamPage }]);
  expect(await replica.read("SELECT page_id, bytes FROM document_updates WHERE origin = 'local' AND acknowledged = 0"))
    .toEqual([{ page_id: teamPage, bytes: original }]);
  expect(await replica.read("SELECT page_id, bytes, personal_recovery FROM sync_detached_updates"))
    .toEqual([{ page_id: ownPage, bytes: expect.any(Uint8Array), personal_recovery: 1 }]);
  const exported = vi.fn(async () => true);
  expect(await recovery.export(exported, String)).toBe(true);
  const result = JSON.parse(exported.mock.calls[0][0].slice(exported.mock.calls[0][0].indexOf("{")));
  expect(result.documentUpdates).toEqual([{ pageId: ownPage, operationId: "recovered-text", updateBase64url: expect.any(String) }]);
  expect(Buffer.from(result.documentUpdates[0].updateBase64url, "base64url").toString()).toContain("Only new typing");
  expect(Buffer.from(result.documentUpdates[0].updateBase64url, "base64url").toString()).not.toContain("Previously visible server text");
});

it("retains and hides pending commands after workspace deadline expiry, across restart and until fresh grants", async () => {
  const f = await fixture(cleanup);
  const workspaceId = await f.browser.personalWorkspace();
  const other = ok(await f.browser.post("/api/workspaces", { name: "Other space" })).workspace.id;
  const credentials = await f.connect();
  let deadline;
  f.intercept((path) => {
    if (path === workspacePolicy(workspaceId) && deadline !== undefined) {
      return {
        status: 200,
        headers: deadline ? { "nibloft-offline-authorization": "enabled", "nibloft-server-time": "1000", "nibloft-offline-authorized-until": deadline } : { "nibloft-offline-authorization": "enabled" },
        body: JSON.stringify({ revision: 0, instanceRevision: 0, limits: {}, features: {}, storage: null }),
      };
    }
  });
  let { engine, replica } = await f.open(credentials);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const held = { id: crypto.randomUUID(), workspaceId, title: "Scoped draft", parentId: null };
  const allowed = { id: crypto.randomUUID(), workspaceId: other, title: "Other draft", parentId: null };
  const commandId = await engine.enqueue({ type: "page.create", payload: held, base: {}, dependsOn: [] });
  await engine.enqueue({ type: "page.create", payload: allowed, base: {}, dependsOn: [] });
  deadline = "1000";
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const stored = await replica.read("SELECT command, wire_command FROM sync_outbox WHERE id = ?", [commandId]);
  expect(stored).toHaveLength(1);
  expect(stored[0].wire_command).toBeNull();
  expect(await engine.readPendingPageCommands()).toEqual([]);
  expect((await engine.readPageTree()).spaces.flatMap(({ roots }) => roots.map(({ page }) => page.title))).not.toContain(held.title);
  expect(f.calls.flatMap(({ request }) => request.commands.map(({ payload }) => payload.id))).toContain(allowed.id);
  await replica.close();
  ({ engine, replica } = await f.open(credentials));
  deadline = "";
  await engine.sync();
  expect(await engine.canCopyNotSent(commandId)).toBe(false);
  expect(await engine.discardNotSent(commandId)).toBe(false);
  await expect(engine.resubmitNotSent(commandId, { overwrite: true })).rejects.toThrow();
  expect(await replica.read("SELECT command, wire_command FROM sync_outbox WHERE id = ?", [commandId])).toEqual(stored);
  expect(f.calls.flatMap(({ request }) => request.commands.map(({ payload }) => payload.id))).not.toContain(held.id);
  deadline = undefined;
  engine.invalidatePolicy();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.instance.app.db.$client.prepare("SELECT title FROM pages WHERE id = ?").get(held.id)?.title).toBe(held.title);
});

it("rechecks the workspace policy when a space is selected", async () => {
  const f = await fixture(cleanup);
  const workspaceId = await f.browser.personalWorkspace();
  const { engine } = await f.open(await f.connect());
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const first = f.requests.length;
  await engine.selectWorkspace(workspaceId);
  expect(f.requests.slice(first)).toContainEqual({ method: "GET", path: workspacePolicy(workspaceId), status: 200 });
});

it("holds an uncatalogued row edit until its editor revision is confirmed again", async () => {
  const { f, model, engine, replica, workspaceId, route, selection, row, kinds } = await cells(cleanup);
  const propertyId = kinds.number[0].id;
  const commandId = await model.setCells(selection, row.id, { [propertyId]: 7 });
  let elapsed = true;
  f.intercept((path) => {
    if (path === workspacePolicy(workspaceId) && elapsed) {
      return {
        status: 200,
        headers: { "nibloft-offline-authorization": "enabled", "nibloft-server-time": "1000", "nibloft-offline-authorized-until": "1000" },
        body: JSON.stringify({ revision: 0, instanceRevision: 0, limits: {}, features: {}, storage: null }),
      };
    }
  });
  await engine.sync();
  expect((await model.readLiveRow(selection, row.id)).row.values[propertyId] ?? null).toBeNull();
  expect(await replica.read("SELECT substr(scope, length('sync-pending-access:command:') + 1) AS id FROM replica_cursors WHERE stream = 'sync-pending-access' AND scope GLOB 'sync-pending-access:command:*'")).toEqual([{ id: commandId }]);
  expect(f.calls.flatMap(({ request }) => request.commands.map(({ id }) => id))).not.toContain(commandId);
  elapsed = false;
  engine.invalidatePolicy();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await f.browser.get(route)).row.values[propertyId]).toBe(7);
});

it("retains refused surface ink after access ends while suppressing review and discard", async () => {
  const f = await fixture(cleanup);
  const member = await inviteUser(f.instance.app, f.browser, { name: "Writer", email: "writer@example.test", password: "writer-password" });
  const userId = await member.id();
  const workspaceId = ok(await f.browser.post("/api/workspaces", { name: "Ink workspace" })).workspace.id;
  const membership = "/api/workspaces/" + workspaceId + "/members";
  ok(await f.browser.put(membership, { userId, role: "editor" }));
  const pageId = await f.browser.createPage(workspaceId, "Ink target");
  const { engine, replica } = await f.open(await f.connect(member.cookie));
  await engine.sync();
  const mutations = JSON.stringify([{ op: "delete", id: "local-stroke", baseRev: 7 }]);
  await replica.write((tx) => tx.run({ table: "surface_ink_ops" },
    "INSERT INTO surface_ink_ops VALUES (1, 'ink-op', ?, ?, NULL, 'failed', 'conflict', 1)", [pageId, mutations]));
  expect(await replica.readSnapshot(readRefusedInk)).toHaveLength(1);
  ok(await f.browser.delete(membership + "/" + userId));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await replica.readSnapshot(readRefusedInk)).toEqual([]);
  await discardRefusedInk(replica, 1, pageId);
  expect(await replica.read("SELECT mutations FROM surface_ink_ops")).toEqual([{ mutations }]);
});
