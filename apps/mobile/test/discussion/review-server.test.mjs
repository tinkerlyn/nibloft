import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { ConnectionClient } from "../../src/connection/client";
import { commentParts, projectDiscussion, queueDiscussion } from "../../src/discussion/model";
import { deviceComment } from "../../src/reuse/personal";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
function json(response, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.body ? response.json() : undefined;
}

async function server() {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  return { local, instance, browser };
}

async function device({ local, instance }, member, userId, name) {
  let catalog = { profiles: [], accounts: [] };
  const tokens = new Map();
  const hooks = { before: undefined };
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => undefined,
      read: async (key) => structuredClone(tokens.get(key) ?? null),
      write: async (key, value) => tokens.set(key, structuredClone(value)),
      remove: async (key) => tokens.delete(key),
    },
    transport: async (request) => {
      const url = new URL(request.url);
      const key = url.pathname.replace(/.*\/api\/mobile\/v\d+/, "");
      if (key === "/personal/commands" && hooks.before) {
        const call = hooks.before;
        hooks.before = undefined;
        await call();
      }
      return local.transport(request);
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "discussion-review" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl, member.cookie));
  const dir = await mkdtemp(join(tmpdir(), "nibloft-discussion-review-"));
  cleanup.push(() => removeTestTempDir(dir));
  const manager = new ReplicaManager(nodeSql, nodeFiles(dir));
  const replica = await manager.open({ canonicalOrigin: identity.issuer, accountId: userId, instanceId: identity.instanceId });
  cleanup.push(() => replica.close());
  let now = Date.now();
  const transport = connectionTransport(client, identity);
  const engine = SyncEngine.open(replica, {
    transport,
    digest: async (value) => createHash("sha256").update(value).digest(),
    now: () => now,
    randomBytes,
  });
  return {
    engine,
    replica,
    hooks,
    advance: () => {
      now += 120_000;
    },
    queue: (page, thread, action) => queueDiscussion(engine, page, thread, name, action),
    view: async (page) => projectDiscussion(await engine.readDiscussion(page), userId),
  };
}

async function setup(role = "commenter") {
  const s = await server();
  const member = await inviteUser(s.instance.app, s.browser, { name: "Luca Rossi", email: "luca@test.example", password: "fixture-password" });
  const userId = await member.id();
  const page = await s.browser.createPage(await s.browser.personalWorkspace(), "Review page");
  const share = (role, id = userId) => s.browser.put("/api/pages/" + page + "/shares", { userId: id, role });
  json(await share(role));
  const { thread } = json(await s.browser.post("/api/pages/" + page + "/comments", { body: "Root" }));
  return { ...s, member, userId, page, thread, share };
}

it("converges when two devices and the browser reply and the devices both resolve", async () => {
  const s = await setup();
  const a = await device(s, s.member, s.userId, "Luca Rossi");
  const b = await device(s, s.member, s.userId, "Luca Rossi");
  for (const [d, body] of [
    [a, "from A"],
    [b, "from B"],
  ]) {
    d.engine.personal.watchPage(s.page);
    expect(await d.engine.sync()).toEqual({ phase: "idle" });
    await d.queue(s.page, s.thread.id, { type: "comment.reply", body });
    await d.queue(s.page, s.thread.id, { type: "comment.resolve", resolved: true });
  }
  json(await s.browser.post("/api/comments/threads/" + s.thread.id + "/replies", { body: "from browser" }));
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  expect(await b.engine.sync()).toEqual({ phase: "idle" });
  expect(await a.engine.sync()).toEqual({ phase: "idle" });
  const [web] = json(await s.member.get("/api/pages/" + s.page + "/comments")).threads;
  expect(web.comments.map(({ body }) => body)).toEqual(["Root", "from browser", "from A", "from B"]);
  expect(web.resolvedAt).toBeTruthy();
  for (const d of [a, b]) {
    const [thread] = (await d.view(s.page)).threads;
    const { target: _target, comments, ...value } = thread;
    expect({ ...value, comments: comments.map(({ target: _revision, ...comment }) => comment) }).toEqual({ ...web, comments: web.comments.map(deviceComment) });
    expect(await d.engine.readNotSent()).toEqual([]);
  }
}, 120_000);

it("preserves the reply on a viewer demotion between catalog pull and dispatch", async () => {
  const s = await setup();
  const d = await device(s, s.member, s.userId, "Luca Rossi");
  d.engine.personal.watchPage(s.page);
  await d.engine.sync();
  const id = await d.queue(s.page, s.thread.id, { type: "comment.reply", body: "will be refused" });
  d.hooks.before = async () => json(await s.share("viewer"));
  expect(await d.engine.sync()).toEqual({ phase: "idle" });
  expect((await d.view(s.page)).threads[0].comments.map(({ body }) => body)).toEqual(["Root"]);
  expect(await d.engine.readDiscussion(s.page)).toMatchObject({ canComment: false });
  expect(await d.engine.readNotSent()).toEqual([]);
  expect(await d.engine.discardNotSent(id)).toBe(false);
  expect(await d.replica.read("SELECT reason, command->>'$.payload.body' AS body FROM sync_outbox WHERE id = ?", [id])).toEqual([
    { reason: "no_permission", body: "will be refused" },
  ]);
}, 120_000);

it("does not resolve an inaccessible mention using invented directory data", async () => {
  const s = await setup();
  const outsider = await inviteUser(s.instance.app, s.browser, { name: "Outsider Person", email: "out@test.example", password: "fixture-password" });
  const outsiderId = await outsider.id();
  const leaver = await inviteUser(s.instance.app, s.browser, { name: "Leaving Person", email: "leave@test.example", password: "fixture-password" });
  json(await s.share("commenter", await leaver.id()));
  json(await s.browser.post("/api/comments/threads/" + s.thread.id + "/replies", { body: `ping <@${outsiderId}> please` }));
  json(await leaver.post("/api/comments/threads/" + s.thread.id + "/replies", { body: `I am leaving, <@${s.userId}>` }));
  const d = await device(s, s.member, s.userId, "Luca Rossi");
  d.engine.personal.watchPage(s.page);
  await d.engine.sync();
  json(await leaver.request("DELETE", "/api/auth/me", { password: "fixture-password" }));
  expect(await d.engine.sync()).toEqual({ phase: "idle" });
  const [web] = json(await s.member.get("/api/pages/" + s.page + "/comments")).threads;
  const [view] = (await d.view(s.page)).threads;
  expect(view.comments.map(({ target: _revision, ...comment }) => comment)).toEqual(web.comments.map(deviceComment));
  const names = new Map(view.comments.map(({ authorId, authorName }) => [authorId, authorName]));
  expect(commentParts(view.comments[1].body, names)).toContainEqual({ text: "@?", mention: true });
  expect(await d.engine.personal.readFrames("notification")).toEqual(expect.not.arrayContaining([expect.objectContaining({ id: outsiderId })]));
}, 120_000);

it("reconciles all pages of a large discussion with 300 threads and a 300-reply thread", async () => {
  const s = await setup();
  for (let i = 0; i < 299; i++) json(await s.browser.post("/api/pages/" + s.page + "/comments", { body: "Thread " + i + " " + "x".repeat(200) }));
  for (let i = 0; i < 300; i++) json(await s.browser.post("/api/comments/threads/" + s.thread.id + "/replies", { body: "Reply " + i + " " + "y".repeat(200) }));
  const d = await device(s, s.member, s.userId, "Luca Rossi");
  d.engine.personal.watchPage(s.page);
  expect(await d.engine.sync()).toEqual({ phase: "idle" });
  const before = await d.view(s.page);
  expect(before.threads).toHaveLength(300);
  expect(before.threads.find(({ id }) => id === s.thread.id).comments).toHaveLength(301);
  json(await s.browser.post("/api/comments/threads/" + s.thread.id + "/replies", { body: "One more" }));
  expect(await d.engine.sync()).toEqual({ phase: "idle" });
  expect((await d.view(s.page)).threads.find(({ id }) => id === s.thread.id).comments.at(-1).body).toBe("One more");
}, 120_000);

it("holds an orphan reply after its browser thread is deleted", async () => {
  const s = await setup();
  const d = await device(s, s.member, s.userId, "Luca Rossi");
  d.engine.personal.watchPage(s.page);
  await d.engine.sync();
  const id = await d.queue(s.page, s.thread.id, { type: "comment.reply", body: "orphan" });
  const root = s.thread.comments[0].id;
  json(await s.browser.delete("/api/comments/" + root));
  expect(await d.engine.sync()).toEqual({ phase: "idle" });
  expect((await d.view(s.page)).threads).toEqual([]);
  // The refusal cannot prove whether the thread was removed or the person lost access.
  expect(await d.engine.readNotSent()).toEqual([]);
  expect(await d.replica.read("SELECT reason FROM sync_outbox WHERE id = ?", [id])).toEqual([{ reason: "no_permission" }]);
  await expect(d.engine.resubmitNotSent(id)).rejects.toThrow("no longer available");
}, 120_000);

it("holds an offline resolve after a browser resolve and reopen and retries against the reviewed state", async () => {
  const s = await setup();
  const d = await device(s, s.member, s.userId, "Luca Rossi");
  d.engine.personal.watchPage(s.page);
  await d.engine.sync();
  const id = await d.queue(s.page, s.thread.id, { type: "comment.resolve", resolved: true });
  const browserResolve = (resolved) => s.browser.post("/api/comments/threads/" + s.thread.id + "/resolve", { resolved });
  json(await browserResolve(true));
  json(await browserResolve(false));
  expect(await d.engine.sync()).toEqual({ phase: "idle" });
  expect(await d.engine.readNotSent()).toMatchObject([{ reason: "conflicted", command: { id } }]);
  expect((await d.view(s.page)).threads[0].resolvedAt).toBeNull();
  expect(await d.engine.resubmitNotSent(id, { overwrite: true, expectedResolved: false })).not.toBe(id);
  expect(await d.engine.sync()).toEqual({ phase: "idle" });
  const [web] = json(await s.member.get("/api/pages/" + s.page + "/comments")).threads;
  expect(web.resolvedAt).toBeTruthy();
  expect((await d.view(s.page)).threads[0].resolvedAt).toBe(web.resolvedAt);
}, 120_000);
