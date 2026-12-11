import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { commentParts, projectDiscussion, queueDiscussion } from "../../src/discussion/model";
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

async function fixture(role = "commenter") {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  const member = await inviteUser(instance.app, browser, { name: "Luca Rossi", email: "luca@test.example", password: "fixture-password" });
  const userId = await member.id();
  const page = await browser.createPage(await browser.personalWorkspace(), "Two clients");
  const share = (role) => browser.put("/api/pages/" + page + "/shares", { userId, role });
  json(await share(role));
  const body = `Can you check this, <@${userId}>?`;
  const { thread } = json(await browser.post("/api/pages/" + page + "/comments", { body }));
  const browserReply = (body) => browser.post("/api/comments/threads/" + thread.id + "/replies", { body });
  const { thread: otherThread } = json(await browser.post("/api/pages/" + page + "/comments", { body: "A thread with no personal activity" }));

  let catalog = { profiles: [], accounts: [] };
  const tokens = new Map();
  let dropReply = false;
  const requests = [];
  let overlap;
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
      const isScope = url.pathname.endsWith(mobileApiPrefix + "/personal/commands");
      if (url.pathname.endsWith(mobileApiPrefix + "/personal/comments/page")) url.searchParams.set("limit", "1");
      const response = await local.transport({ ...request, url: url.href });
      if (isScope) {
        requests.push({ request: request.body, response: JSON.parse(response.body) });
        if (dropReply) {
          dropReply = false;
          throw new ConnectionError("timeout", { delivery: "unknown" });
        }
        if (overlap) {
          const call = overlap;
          overlap = undefined;
          await call();
        }
      }
      return response;
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "a01" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl, member.cookie));
  const dir = await mkdtemp(join(tmpdir(), "nibloft-discussion-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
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
  engine.personal.watchPage(page);
  expect(await engine.sync()).toEqual({ phase: "idle" });

  async function converged() {
    const web = json(await member.get("/api/pages/" + page + "/comments")).threads;
    const mobile = (await engine.readDiscussion(page)).threads.map(({ target: _target, ...value }) => value);
    expect(mobile.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(web.toSorted((a, b) => a.id.localeCompare(b.id)));
    return web.find(({ id }) => id === thread.id);
  }

  return {
    browser,
    member,
    transport,
    engine,
    replica,
    page,
    thread,
    otherThread,
    browserReply,
    share,
    converged,
    userId,
    body,
    requests,
    revoke: () => browser.delete("/api/pages/" + page + "/shares/" + userId),
    queue: (action) => queueDiscussion(engine, page, thread.id, "Luca Rossi", action),
    advance: () => {
      now += 60_000;
    },
    loseReply: () => {
      dropReply = true;
    },
    beforePull: (call) => {
      overlap = call;
    },
  };
}

it.each(["before", "after"])(
  "converges when the browser reply arrives %s offline reply and resolve replay",
  async (order) => {
    const f = await fixture();
    const inbox = await f.engine.personal.readFrames("notification", f.page);
    expect(inbox.map(({ value }) => value.kind)).toEqual(["mention"]);
    expect((await f.engine.personal.readFrames("thread", f.page)).map(({ id }) => id)).toEqual([f.thread.id]);
    expect((await f.engine.readDiscussion(f.page)).threads.map(({ id }) => id).sort()).toEqual([f.thread.id, f.otherThread.id].sort());
    expect(commentParts(f.body, new Map([[f.userId, "Luca Rossi"]]))).toContainEqual({ text: "@Luca Rossi", mention: true });
    const replyId = await f.queue({ type: "comment.reply", body: "iPad reply" });
    await f.queue({ type: "comment.resolve", resolved: true });
    const optimistic = projectDiscussion(await f.engine.readDiscussion(f.page), f.userId).threads.find(({ id }) => id === f.thread.id);
    expect(optimistic.comments.at(-1)).toMatchObject({ id: replyId, pending: true, body: "iPad reply" });
    expect(optimistic.resolvedAt).toBeTruthy();
    if (order === "before") json(await f.browserReply("Browser reply"));
    else f.beforePull(async () => json(await f.browserReply("Browser reply")));
    expect(await f.engine.sync()).toEqual({ phase: "idle" });
    const result = await f.converged();
    expect(result.comments.map(({ body }) => body)).toEqual([
      f.body,
      ...(order === "before" ? ["Browser reply", "iPad reply"] : ["iPad reply", "Browser reply"]),
    ]);
    expect(!!result.resolvedAt).toBe(order === "before");
    expect((await f.engine.readDiscussion(f.page)).entries).toEqual([]);
    expect(f.requests[0].response.outcomes.map(({ outcome }) => outcome)).toEqual(["applied", "applied"]);
    if (order === "before") {
      await f.queue({ type: "comment.resolve", resolved: false });
      expect(await f.engine.sync()).toEqual({ phase: "idle" });
      expect((await f.converged()).resolvedAt).toBeNull();
    }
  },
  30_000,
);

it("uses the original reply bytes after a lost response and renders exactly one comment", async () => {
  const f = await fixture();
  const id = await f.queue({ type: "comment.reply", body: "Once" });
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(json(await f.member.get("/api/pages/" + f.page + "/comments")).threads[0].comments).toHaveLength(2);
  await f.engine.refreshDiscussion(f.page);
  expect((await f.engine.readDiscussion(f.page)).threads[0].comments).toHaveLength(1);
  expect(projectDiscussion(await f.engine.readDiscussion(f.page), f.userId).threads[0].comments.at(-1)).toMatchObject({ id, pending: true });
  f.advance();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.requests.map(({ request }) => request)).toEqual([f.requests[0].request, f.requests[0].request]);
  const result = await f.converged();
  const commentId = f.requests[1].response.outcomes[0].target.fields.commentId.value;
  expect(result.comments.filter(({ body }) => body === "Once").map(({ id }) => id)).toEqual([commentId]);
  expect(projectDiscussion(await f.engine.readDiscussion(f.page), f.userId).threads[0].comments.at(-1)).toMatchObject({ id: commentId });
}, 30_000);

it("keeps viewer caches read-only and refuses a reply at the live server gate", async () => {
  const f = await fixture("viewer");
  expect(await f.engine.readDiscussion(f.page)).toMatchObject({ status: "ready", canComment: false });
  await expect(f.queue({ type: "comment.reply", body: "Not permitted" })).rejects.toThrow();
  const session = await f.transport.session();
  const { watermark } = await f.transport.snapshot(undefined, session);
  const timestamp = Date.now().toString(16).padStart(12, "0");
  const id = timestamp.slice(0, 8) + "-" + timestamp.slice(8) + "-7000-8000-000000000001";
  const response = await f.transport.personal.commands(
    {
      incarnation: watermark.incarnation,
      commands: [
        {
          type: "comment.reply",
          id,
          payload: { id: f.thread.id, body: "Not permitted" },
          base: {},
          dependsOn: [],
        },
      ],
    },
    session,
  );
  expect(response.outcomes[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect((await f.converged()).comments).toHaveLength(1);
}, 30_000);

it("removes cached conversations when access is lost and keeps queued replies available to retry or discard", async () => {
  const f = await fixture();
  const id = await f.queue({ type: "comment.reply", body: "Keep my unsent reply" });
  const discarded = await f.queue({ type: "comment.reply", body: "Discard this draft" });
  expect((await f.revoke()).statusCode).toBeLessThan(300);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(await f.engine.readDiscussion(f.page)).toMatchObject({ status: "unavailable", threads: [] });
  expect(await f.engine.personal.readFrames("comment", f.page)).toEqual([]);
  expect(await f.replica.read("SELECT id FROM personal_comment_threads WHERE page_id = ?", [f.page])).toEqual([]);
  expect(await f.replica.read("SELECT id FROM personal_frames WHERE page_id = ?", [f.page])).toEqual([]);
  expect(await f.engine.readNotSent()).toEqual([
    expect.objectContaining({
      reason: "access_changed",
      command: expect.objectContaining({ id, payload: { id: f.thread.id, body: "Keep my unsent reply" } }),
    }),
    expect.objectContaining({
      reason: "access_changed",
      command: expect.objectContaining({ id: discarded, payload: { id: f.thread.id, body: "Discard this draft" } }),
    }),
  ]);
  expect(f.requests).toEqual([]);
  json(await f.share("commenter"));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(await f.engine.readDiscussion(f.page)).toMatchObject({ status: "ready", canComment: true });
  expect(await f.engine.discardNotSent(discarded)).toBe(true);
  expect(await f.engine.resubmitNotSent(id)).not.toBe(id);
  expect(await f.engine.readNotSent()).toEqual([]);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.converged()).comments.map(({ body }) => body)).toEqual([f.body, "Keep my unsent reply"]);
}, 30_000);

it("keeps browser edit and delete scoped to the author even when both people can reply", async () => {
  const f = await fixture();
  await f.queue({ type: "comment.reply", body: "Original iPad reply" });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const thread = await f.converged();
  const other = thread.comments[0].id;
  const mine = thread.comments[1].id;
  json(await f.member.patch("/api/comments/" + other, { body: "Unauthorized edit" }), 403);
  json(await f.member.delete("/api/comments/" + other), 403);
  json(await f.member.patch("/api/comments/" + mine, { body: "Edited in browser" }));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.converged()).comments[1]).toMatchObject({ body: "Edited in browser", editedAt: expect.any(String) });
  json(await f.member.delete("/api/comments/" + mine));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.converged()).comments).toHaveLength(1);
  expect((await f.engine.personal.readFrames("comment", f.page)).some(({ id }) => id === mine)).toBe(false);
}, 30_000);

it("allows a commenter to reply to a locked page like the browser", async () => {
  const f = await fixture();
  json(await f.browser.patch("/api/pages/" + f.page, { locked: true }));
  json(await f.member.post("/api/comments/threads/" + f.thread.id + "/replies", { body: "Browser reply on locked page" }));
  await f.queue({ type: "comment.reply", body: "iPad reply on locked page" });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.converged()).comments.at(-1).body).toBe("iPad reply on locked page");
}, 30_000);
