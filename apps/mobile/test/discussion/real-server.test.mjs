import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { dropAbandonedCommentFiles } from "../../../server/src/comment-files.ts";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { ConnectionClient, mobileApiPrefix } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { uploadTransport } from "../../src/database/files/transport";
import { CommentFiles, LIST_WIDTH } from "../../src/discussion/files";
import { commentParts, projectDiscussion, queueDiscussion } from "../../src/discussion/model";
import { keepCommentFiles } from "../../src/discussion/uploads";
import { CommentDrafts } from "../../src/discussion/writing/drafts";
import { deviceComment } from "../../src/reuse/personal";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { startConnectionServers } from "../connection/real-server.mjs";
import { advanceCatalogWindow } from "../fixtures/catalog-clock.mjs";
import { chunkRequest, commentFileMaking, pickedFiles } from "../fixtures/upload-chunk.mjs";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { Field } from "./field";

const sharp = createRequire(new URL("../../../server/package.json", import.meta.url))("sharp");
const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

function json(response, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.body ? response.json() : undefined;
}

/** The native asset session, which hands over the bytes of an answer as base64. */
const assets =
  (ca, asked = []) =>
  async (request) => {
    const sending = request.asset.kind === "chunk";
    const { url, method, headers, signal, body } = sending ? await chunkRequest(request) : request;
    return new Promise((resolve, reject) => {
      const { pathname, search } = new URL(url);
      asked.push(pathname.split("/").at(-1) + search + (headers.range ? " " + headers.range : ""));
      const req = httpsRequest(url, { method, headers, ca, signal, agent: false }, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          const ok = !sending && res.statusCode >= 200 && res.statusCode < 300;
          const asset = { base64: bytes.toString("base64"), contentType: res.headers["content-type"], contentRange: res.headers["content-range"] };
          resolve({ status: res.statusCode, headers: res.headers, body: ok ? "" : bytes.toString("utf8"), asset: ok ? asset : undefined });
        });
      });
      req.on("error", reject);
      req.end(body);
    });
  };

function deviceClient(transport, assetTransport) {
  let catalog = { profiles: [], accounts: [] };
  const tokens = new Map();
  return new ConnectionClient({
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
    transport,
    assetTransport,
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "a01" }),
  });
}

async function fixture(role = "commenter", { legacyDiscovery = false } = {}) {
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

  let dropRequest = false;
  let dropReply = false;
  const requests = [];
  const fetched = [];
  let overlap;
  const client = deviceClient(async (request) => {
    const url = new URL(request.url);
    const isScope = url.pathname.endsWith(mobileApiPrefix + "/personal/commands");
    if (isScope && dropRequest) {
      dropRequest = false;
      requests.push({ request: request.body, response: null });
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    if (url.pathname.endsWith(mobileApiPrefix + "/personal/comments/page")) url.searchParams.set("limit", "1");
    const response = await local.transport({ ...request, url: url.href });
    if (legacyDiscovery && url.pathname === "/api/mobile/discovery" && response.status === 200) {
      const descriptor = JSON.parse(response.body);
      delete descriptor.operations.personal.commentWrites;
      const { etag: _etag, "content-length": _length, ...headers } = response.headers;
      return { ...response, headers, body: JSON.stringify(descriptor) };
    }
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
  }, assets(await readFile(local.caPath), fetched));
  async function signIn(device, profile) {
    const { handle, authorizeUrl } = await device.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
    return device.completeAuthorization(handle, await instance.approve(authorizeUrl, member.cookie));
  }
  const profile = await client.connectServer(instance.issuer);
  expect(profile.descriptor.operations.personal.commentWrites).toBe(legacyDiscovery ? undefined : true);
  const identity = await signIn(client, profile);
  const dir = await mkdtemp(join(tmpdir(), "nibloft-discussion-"));
  cleanup.push(() => removeTestTempDir(dir));
  const key = { canonicalOrigin: identity.issuer, accountId: userId, instanceId: identity.instanceId };
  let now = Date.now();
  const transport = connectionTransport(client, identity);
  const services = {
    transport,
    commentUploads: uploadTransport(client, identity),
    digest: async (value) => createHash("sha256").update(value).digest(),
    now: () => now,
    randomBytes,
  };
  let replica, engine;
  async function reopen() {
    await replica?.close();
    replica = undefined;
    replica = await new ReplicaManager(nodeSql, nodeFiles(dir)).open(key);
    engine = SyncEngine.open(replica, services);
    engine.personal.watchPage(page);
  }
  cleanup.push(() => replica?.close());
  await reopen();
  expect(await engine.sync()).toEqual({ phase: "idle" });

  async function converged() {
    const web = json(await member.get("/api/pages/" + page + "/comments")).threads;
    const sent = web.map((thread) => ({ ...thread, comments: thread.comments.map(deviceComment) }));
    const mobile = (await engine.readDiscussion(page)).threads.map(({ target: _target, comments, ...value }) => ({
      ...value,
      comments: comments.map(({ target: _revision, ...comment }) => comment),
    }));
    expect(mobile.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(sent.toSorted((a, b) => a.id.localeCompare(b.id)));
    return web.find(({ id }) => id === thread.id);
  }

  return {
    browser,
    member,
    transport,
    reopen,
    get engine() {
      return engine;
    },
    get replica() {
      return replica;
    },
    page,
    thread,
    otherThread,
    browserReply,
    share,
    converged,
    /** What was asked for of the comments' files, and a store of them as the app has it. */
    fetched,
    files: () =>
      new CommentFiles(replica, { read: async (id, part, signal) => (await client.pinAccount(identity)).readCommentFile(id, part, signal) }),
    async upload(name, bytes, type) {
      const mark = "----comment-file";
      const head = `--${mark}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`;
      const payload = Buffer.concat([Buffer.from(head), bytes, Buffer.from(`\r\n--${mark}--\r\n`)]);
      const headers = { "content-type": `multipart/form-data; boundary=${mark}` };
      return json(await browser.request("POST", "/api/pages/" + page + "/comments/files", payload, headers)).file;
    },
    userId,
    body,
    requests,
    async secondDevice() {
      const device = deviceClient(local.transport);
      const account = await signIn(device, await device.connectServer(instance.issuer));
      const directory = await mkdtemp(join(tmpdir(), "nibloft-discussion-second-"));
      cleanup.push(() => removeTestTempDir(directory));
      const secondReplica = await new ReplicaManager(nodeSql, nodeFiles(directory)).open(key);
      cleanup.push(() => secondReplica.close());
      const secondEngine = SyncEngine.open(secondReplica, { ...services, transport: connectionTransport(device, account) });
      secondEngine.personal.watchPage(page);
      expect(await secondEngine.sync()).toEqual({ phase: "idle" });
      return {
        engine: secondEngine,
        queue: (action, id) => queueDiscussion(secondEngine, page, id, "Luca Rossi", action, userId),
      };
    },
    revoke: () => browser.delete("/api/pages/" + page + "/shares/" + userId),
    queue: (action, id = thread.id) => queueDiscussion(engine, page, id, "Luca Rossi", action, userId),
    project: async () => projectDiscussion(await engine.readDiscussion(page), userId),
    async myThread(body = "Original body") {
      const { thread } = json(await member.post("/api/pages/" + page + "/comments", { body }));
      await engine.refreshDiscussion(page);
      return thread;
    },
    async webThreads() {
      return json(await member.get("/api/pages/" + page + "/comments")).threads;
    },
    advance: () => {
      now += 60_000;
    },
    /** Files that are chosen for a comment on the iPad. */
    async pick(...files) {
      const sha = (value) => createHash("sha256").update(value).digest();
      return keepCommentFiles(replica, page, await pickedFiles(replica, files, sha), commentFileMaking(userId, sha, () => now));
    },
    /** A sync, what it sends besides, and a sync after that. */
    async settle() {
      advanceCatalogWindow();
      now += 60_000;
      await engine.sync();
      await engine.drainCoverPreparation();
      expect(await engine.sync()).toEqual({ phase: "idle" });
    },
    db: instance.app.db,
    loseReply: () => {
      dropReply = true;
    },
    loseRequest: () => {
      dropRequest = true;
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
    const inbox = await f.engine.personal.readFrames("notice", f.page);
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

const photo = () =>
  sharp({ create: { width: 1600, height: 900, channels: 3, background: "#4080c0", noise: { type: "gaussian", mean: 120, sigma: 40 } } })
    .png()
    .toBuffer();
const opened = async (copy) => readFile((await copy).path);

it("shows a picture and a file of a browser's comment, keeps them for offline, and removes them with the access", async () => {
  const f = await fixture("viewer");
  const [bytes, plan] = [await photo(), randomBytes(5 * 1024 * 1024)];
  expect(bytes.length).toBeGreaterThan(2 * 1024 * 1024);
  const sent = [await f.upload("photo.png", bytes, "image/png"), await f.upload("plan.pdf", plan, "application/pdf")];
  const body = `**Look:**\n\n![photo](nibloft:file/${sent[0].id})`;
  json(await f.browser.post("/api/pages/" + f.page + "/comments", { body, format: "markdown", files: sent.map(({ id }) => id) }));
  await f.engine.refreshDiscussion(f.page);
  await f.converged();
  const comment = (await f.project()).threads.flatMap(({ comments }) => comments).find(({ files }) => files?.length);
  expect(comment.files.map(({ filename, size }) => [filename, size])).toEqual([["photo.png", bytes.length], ["plan.pdf", plan.length]]);
  // Nothing is fetched because a comment arrived, only once it is looked at.
  expect(f.fetched).toEqual([]);

  const [picture, file] = comment.files;
  const small = await opened(f.files().picture(f.page, picture));
  expect(await sharp(small).metadata()).toMatchObject({ format: "webp", width: LIST_WIDTH });
  expect(await opened(f.files().original(f.page, picture))).toEqual(bytes);
  expect(await opened(f.files().original(f.page, file))).toEqual(plan);
  const asked = f.fetched.length;
  await f.reopen();
  expect(await opened(f.files().original(f.page, file))).toEqual(plan);
  const paths = [await f.files().picture(f.page, picture), await f.files().original(f.page, file)].map(({ path }) => path);
  expect(f.fetched).toHaveLength(asked);

  expect((await f.revoke()).statusCode).toBeLessThan(300);
  // The server says the same of a file that is not there.
  const read = f.files().remote.read;
  const answer = (id) => read(id, { width: LIST_WIDTH }).then(() => undefined, ({ code, details }) => ({ code, details }));
  expect(await answer(picture.id)).toMatchObject({ details: { status: 404 } });
  expect(await answer(picture.id)).toEqual(await answer("no-such-file"));
  advanceCatalogWindow();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(await f.files().kept(picture.id, LIST_WIDTH)).toBeUndefined();
  expect(await f.replica.read("SELECT id FROM comment_files")).toEqual([]);
  for (const path of paths) await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
}, 60_000);

it("gives and takes back reactions offline, exactly once, and shows those of others", async () => {
  const f = await fixture();
  const commentId = f.thread.comments[0].id;
  const signs = (comment) => (comment.reactions ?? []).map(({ sign, people }) => [sign, ...people.map(({ name }) => name)]);
  const here = async () => signs((await f.project()).threads.find(({ id }) => id === f.thread.id).comments[0]);
  const web = async () => signs((await f.webThreads()).find(({ id }) => id === f.thread.id).comments[0]);
  const owner = json(await f.browser.get("/api/auth/me")).user.name;
  json(await f.browser.put(`/api/comments/${commentId}/reactions/heart`, {}));
  await f.engine.refreshDiscussion(f.page);
  expect(await here()).toEqual([["heart", owner]]);

  const react = (sign, given) => f.queue({ type: "comment.react", commentId, sign, given });
  await react("thumbs_up", true);
  await react("heart", true);
  await f.reopen();
  expect(await here()).toEqual([["thumbs_up", "Luca Rossi"], ["heart", owner, "Luca Rossi"]]);
  expect(await web()).toEqual([["heart", owner]]);
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  // The answer was lost, and meanwhile the owner takes theirs back.
  json(await f.browser.delete(`/api/comments/${commentId}/reactions/heart`));
  f.advance();
  await f.reopen();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.requests.map(({ request }) => request)).toEqual([f.requests[0].request, f.requests[0].request]);
  await f.converged();
  expect(await web()).toEqual([["thumbs_up", "Luca Rossi"], ["heart", "Luca Rossi"]]);
  expect(await here()).toEqual(await web());

  // Given and taken back again before anything was sent asks for nothing.
  await react("rocket", true);
  await react("rocket", false);
  await react("thumbs_up", false);
  expect((await f.engine.readDiscussion(f.page)).entries).toHaveLength(1);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  await f.converged();
  expect(await web()).toEqual([["heart", "Luca Rossi"]]);
  expect((await f.engine.readDiscussion(f.page)).entries).toEqual([]);
}, 30_000);

it("sends a reaction to a reply written offline after that reply, and says when a reaction was refused", async () => {
  const f = await fixture();
  await f.queue({ type: "comment.reply", body: "Written offline" });
  const reply = (await f.project()).threads.find(({ id }) => id === f.thread.id).comments.at(-1);
  await f.queue({ type: "comment.react", commentId: reply.id, sign: "party", given: true });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const result = await f.converged();
  expect(result.comments.at(-1)).toMatchObject({ body: "Written offline", reactions: [{ sign: "party", people: [{ name: "Luca Rossi" }] }] });

  // Without the right to comment it waits here, as an answer would, and goes out when the right is back.
  const signs = async () => (await f.webThreads()).flatMap(({ comments }) => comments).flatMap(({ reactions }) => reactions ?? []).map(({ sign }) => sign);
  await f.queue({ type: "comment.react", commentId: f.thread.comments[0].id, sign: "eyes", given: true });
  json(await f.share("viewer"));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(await signs()).toEqual(["party"]);
  json(await f.share("commenter"));
  advanceCatalogWindow();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await signs()).toSorted()).toEqual(["eyes", "party"]);

  const [other] = f.otherThread.comments;
  await f.queue({ type: "comment.react", commentId: other.id, sign: "eyes", given: true }, f.otherThread.id);
  json(await f.browser.delete("/api/comments/" + other.id));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(await f.engine.readNotSent()).toMatchObject([{ command: { type: "comment.react" }, reason: "reaction_refused" }]);
}, 30_000);

it("removes cached conversations and locks queued replies until comment access returns", async () => {
  const f = await fixture();
  const id = await f.queue({ type: "comment.reply", body: "Keep my unsent reply" });
  const discarded = await f.queue({ type: "comment.reply", body: "Discard this draft" });
  expect((await f.revoke()).statusCode).toBeLessThan(300);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(await f.engine.readDiscussion(f.page)).toMatchObject({ status: "unavailable", threads: [] });
  expect(await f.engine.personal.readFrames("comment", f.page)).toEqual([]);
  expect(await f.replica.read("SELECT id FROM personal_comment_threads WHERE page_id = ?", [f.page])).toEqual([]);
  expect(await f.replica.read("SELECT id FROM personal_frames WHERE page_id = ?", [f.page])).toEqual([]);
  expect(await f.engine.readNotSent()).toEqual([]);
  expect(await f.engine.discardNotSent(discarded)).toBe(false);
  await expect(f.engine.resubmitNotSent(id)).rejects.toThrow("no longer available");
  expect(await f.replica.read("SELECT command->>'$.payload.body' AS body FROM sync_outbox ORDER BY sequence")).toEqual([
    { body: "Keep my unsent reply" }, { body: "Discard this draft" },
  ]);
  expect(f.requests).toEqual([]);
  json(await f.share("commenter"));
  advanceCatalogWindow();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(await f.engine.readDiscussion(f.page)).toMatchObject({ status: "ready", canComment: true });
  expect(await f.engine.readNotSent()).toMatchObject([{ command: { id } }, { command: { id: discarded } }]);
  expect(await f.engine.discardNotSent(discarded)).toBe(true);
  expect(await f.engine.resubmitNotSent(id)).not.toBe(id);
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

it("keeps new comment controls disabled when the descriptor omits comment writes and still sends replies and resolutions", async () => {
  const f = await fixture("commenter", { legacyDiscovery: true });
  expect(f.engine.supportsCommentWrites()).toBe(false);
  await expect(f.queue({ type: "comment.create", body: "Old server" })).rejects.toThrow("unavailable");
  const thread = await f.myThread();
  await expect(f.queue({ type: "comment.edit", commentId: thread.comments[0].id, body: "Old server" }, thread.id)).rejects.toThrow("unavailable");
  await expect(f.queue({ type: "comment.delete", commentId: thread.comments[0].id }, thread.id)).rejects.toThrow("unavailable");
  await f.queue({ type: "comment.reply", body: "Existing command" });
  await f.queue({ type: "comment.resolve", resolved: true });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const resolved = await f.converged();
  expect(resolved.comments.at(-1).body).toBe("Existing command");
  expect(resolved.resolvedAt).toBeTruthy();
});

it("shows a formatted comment from the browser as its text, and keeps its formatting when it is edited on the iPad", async () => {
  const f = await fixture();
  const body = "**Look** at `this`:\n\n- one";
  const { thread } = json(await f.member.post("/api/pages/" + f.page + "/comments", { body, format: "markdown" }));
  await f.engine.refreshDiscussion(f.page);
  await f.converged();
  const [{ id: commentId, ...shown }] = (await f.project()).threads.find(({ id }) => id === thread.id).comments;
  expect(shown).toMatchObject({ body, format: "markdown" });
  await f.queue({ type: "comment.edit", commentId, body: body + "\n- two" }, thread.id);
  await f.queue({ type: "comment.reply", body: "**as typed**" }, thread.id);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  await f.converged();
  const { comments } = (await f.webThreads()).find(({ id }) => id === thread.id);
  expect(comments).toMatchObject([
    { body: body + "\n- two", format: "markdown" },
    { body: "**as typed**", format: "plain" },
  ]);
});

/** What is being written on the page, and the field it is written in. */
function draftsOf(f, pageOfKey = async () => null) {
  const drafts = new CommentDrafts({ issuer: "https://notes.example", pageId: f.page, formatting: f.engine.supportsCommentFormats, files: f.engine.supportsCommentFileWrites, forget: () => undefined, pageOfKey });
  drafts.name({ t: (key) => key, locale: "en", title: () => undefined, item: () => undefined });
  return drafts;
}
function fieldOf(draft) {
  const field = new Field(draft.snapshot, (event) => draft.receive(event));
  draft.attach((delivery) => field.deliver(delivery));
  return field;
}

it("sends what is written offline with its formatting, exactly once, and changes it without losing any", async () => {
  const f = await fixture();
  const item = await f.browser.createPage(await f.browser.personalWorkspace(), "The plan");
  const drafts = draftsOf(f, async (key) => (key === "WEB-12" ? item : null));
  const { draft } = drafts.open("reply");
  const field = fieldOf(draft);
  field.type("**Look** at WEB-12: ");
  await new Promise((resolve) => setTimeout(resolve));
  field.type("\u2028- one\ntwo ");
  const [person] = (await f.engine.commentPeople.load(f.page)).users.filter(({ id }) => id !== f.userId);
  const range = field.caret;
  field.ask({ type: "insertInline", range, expected: "", inline: JSON.stringify({ name: "userMention", attrs: { id: "m1", userId: person.id, name: person.name } }) });
  const written = await draft.finish();
  expect(written).toEqual({ body: `**Look** at [@](/page/${item}):\n- one\n- two <@${person.id}>`, format: "markdown" });
  const id = await f.queue({ type: "comment.reply", ...written });
  expect((await f.project()).threads.find(({ id }) => id === f.thread.id).comments.at(-1)).toMatchObject({ id, pending: true, ...written });
  // The server took it, and its answer was lost, twice.
  for (let times = 0; times < 2; times++) {
    f.loseReply();
    expect((await f.engine.sync()).phase).not.toBe("idle");
    f.advance();
    await f.reopen();
  }
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  await f.converged();
  const mine = async () => (await f.webThreads()).find(({ id }) => id === f.thread.id).comments.filter(({ authorId }) => authorId === f.userId);
  expect(await mine()).toMatchObject([written]);

  const [{ id: commentId, ...stored }] = await mine();
  drafts.edit(commentId, stored, new Map([[person.id, person.name]]));
  const change = fieldOf(drafts.get(commentId).draft);
  expect(change.text).toHaveLength(3);
  change.type(" *now*");
  await f.queue({ type: "comment.edit", commentId, expectedBody: drafts.get(commentId).expectedBody, ...(await drafts.get(commentId).draft.finish()) });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  await f.converged();
  expect(await mine()).toMatchObject([{ body: `${written.body} *now*`, format: "markdown" }]);
});

/** The comments of this person on the web, and the bytes of their files as a browser gets them. */
async function onTheWeb(f, reader = f.browser) {
  const mine = (await f.webThreads()).flatMap(({ comments }) => comments).filter(({ authorId }) => authorId === f.userId);
  return Promise.all(
    mine.map(async ({ body, format, files }) => ({
      body,
      format,
      files: await Promise.all(files.map(async ({ filename, mimeType, url }) => ({ filename, mimeType, bytes: (await reader.get(url)).rawPayload }))),
    })),
  );
}

it("sends a comment written offline with a picture and a file, exactly once, and changes its files", async () => {
  const f = await fixture();
  const [bytes, plan] = [await photo(), randomBytes(1_500_000)];
  const files = [{ filename: "photo.png", contentType: "image/png", bytes }, { filename: "plan.pdf", contentType: "application/pdf", bytes: Buffer.concat([Buffer.from("%PDF-1.7\n"), plan]) }];
  const drafts = draftsOf(f);
  const record = drafts.open("reply");
  fieldOf(record.draft).type("**Look:** ");
  drafts.addFiles(record, await f.pick(...files));
  const written = await record.draft.finish();
  const ids = drafts.filesOf(record, written);
  await f.queue({ type: "comment.reply", ...written, files: ids });
  expect((await f.project()).threads.find(({ id }) => id === f.thread.id).comments.at(-1)).toMatchObject({ pending: true, files: ids.map((id) => ({ id })) });
  // The app ends at once, the first answer to the comment is lost, and it ends again.
  await f.reopen();
  await f.engine.sync();
  await f.engine.drainCoverPreparation();
  f.loseReply();
  expect((await f.engine.sync()).phase).not.toBe("idle");
  f.advance();
  await f.reopen();
  await f.settle();
  await f.converged();
  const sent = files.map(({ filename, contentType: mimeType, bytes }) => ({ filename, mimeType, bytes }));
  expect(await onTheWeb(f)).toEqual([{ ...written, files: sent }]);
  expect(f.db.$client.prepare("SELECT id FROM comment_attachments ORDER BY id").pluck().all()).toEqual(ids.toSorted());
  // Its files are here from the start: nothing is fetched to show them.
  expect(await opened(f.files().original(f.page, { id: ids[0] }))).toEqual(bytes);
  expect(f.fetched.filter((asked) => !asked.startsWith("chunk") && !asked.startsWith("uploads"))).toEqual([]);

  const { comments } = (await f.project()).threads.find(({ id }) => id === f.thread.id);
  const comment = comments.at(-1);
  drafts.edit(comment.id, comment, new Map(), comment.files);
  const change = drafts.get(comment.id);
  drafts.addFiles(change, await f.pick({ filename: "second.png", contentType: "image/png", bytes }));
  change.draft.removeFile(ids[1]);
  const changed = await change.draft.finish();
  const now = drafts.filesOf(change, changed);
  await f.queue({ type: "comment.edit", commentId: comment.id, expectedBody: comment.body, ...changed, files: now });
  await f.settle();
  await f.converged();
  expect((await onTheWeb(f))[0]).toEqual({ ...changed, files: [sent[0], { filename: "second.png", mimeType: "image/png", bytes }] });
  expect((await f.browser.get(`/api/comments/files/${ids[1]}`)).statusCode).toBe(404);
  expect(await f.replica.read("SELECT id FROM comment_uploads")).toEqual([]);
}, 60_000);

it("sends the picture again with its comment when the server let go of it meanwhile, and none where the person may only read", async () => {
  const f = await fixture();
  const image = { filename: "photo.png", contentType: "image/png", bytes: await photo() };
  const write = async (text) => {
    const [file] = await f.pick(image);
    await f.queue({ type: "comment.reply", body: `${text} ![@](/api/comments/files/${file.id})`, format: "markdown", files: [file.id] });
    return file.id;
  };
  const id = await write("Two days ago");
  await f.engine.sync();
  await f.engine.drainCoverPreparation();
  const waiting = () => f.db.$client.prepare("SELECT id, comment_id AS comment FROM comment_attachments").all();
  expect(waiting()).toEqual([{ id, comment: null }]);
  dropAbandonedCommentFiles(f.db, Date.now() + 2 * 86_400_000);
  expect(waiting()).toEqual([]);
  await f.settle();
  await f.settle();
  await f.converged();
  expect(await onTheWeb(f)).toMatchObject([{ files: [{ bytes: image.bytes }] }]);
  expect(waiting()).toEqual([{ id, comment: expect.any(String) }]);

  // The right to comment goes while the next one waits: its picture isn't left behind, and it is all still here.
  await write("Too late");
  json(await f.share("viewer"));
  await f.settle();
  expect(await onTheWeb(f)).toHaveLength(1);
  expect(waiting()).toHaveLength(1);
  json(await f.share("commenter"));
  await f.settle();
  expect((await onTheWeb(f)).map(({ body }) => body.split(" !")[0])).toEqual(["Two days ago", "Too late"]);
}, 60_000);

it("tells a commenter whom to name, and nobody once comments are out of reach", async () => {
  const f = await fixture();
  expect((await f.engine.commentPeople.load(f.page)).users.map(({ id }) => id)).toContain(f.userId);
  json(await f.share("viewer"));
  await expect(f.engine.commentPeople.load(f.page)).rejects.toThrow();
  // Nothing is left of them for "@" offline.
  expect(f.engine.commentPeople.cached(f.page)).toBeUndefined();
  expect(await f.replica.read("SELECT * FROM person_directories")).toEqual([]);
});

it.each(["before", "after"])("converges when the browser edits %s the iPad edit reaches the server", async (order) => {
  const f = await fixture();
  const thread = await f.myThread();
  const [{ id: commentId }] = thread.comments;
  await f.queue({ type: "comment.edit", commentId, body: "Draft from iPad" }, thread.id);
  const local = (await f.project()).threads.find(({ id }) => id === thread.id).comments[0];
  expect(local).toMatchObject({ body: "Draft from iPad", pending: true });
  expect(local.editedAt).not.toBeNull();
  const browserEdit = async () => json(await f.member.patch("/api/comments/" + commentId, { body: "Browser edit" }));
  if (order === "before") await browserEdit();
  else f.beforePull(browserEdit);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  await f.converged();
  const held = (await f.project()).held;
  if (order === "before") {
    expect(held).toMatchObject([{ reason: "conflicted", currentBody: "Browser edit", command: { payload: { body: "Draft from iPad" } } }]);
    expect(await f.engine.readNotSent()).toMatchObject([{ values: { body: { intent: "Draft from iPad", base: "Original body", current: "Browser edit" } } }]);
    await browserEdit();
    json(await f.member.patch("/api/comments/" + commentId, { body: "Changed during review" }));
    await expect(f.engine.resubmitNotSent(held[0].id, { overwrite: true, expectedBody: "Browser edit" })).rejects.toThrow("changed again");
    expect((await f.project()).held[0].currentBody).toBe("Changed during review");
    await f.engine.resubmitNotSent(held[0].id, { overwrite: true, expectedBody: "Changed during review" });
    expect(await f.engine.sync()).toEqual({ phase: "idle" });
    expect((await f.webThreads()).find(({ id }) => id === thread.id).comments[0].body).toBe("Draft from iPad");
    expect((await f.project()).held).toEqual([]);
  } else {
    expect(held).toEqual([]);
    expect((await f.webThreads()).find(({ id }) => id === thread.id).comments[0].body).toBe("Browser edit");
  }
});

it("keeps an offline edit available to copy after its comment and thread are deleted in the browser", async () => {
  const f = await fixture();
  const thread = await f.myThread();
  const [{ id: commentId }] = thread.comments;
  await f.queue({ type: "comment.edit", commentId, body: "Text to recover" }, thread.id);
  json(await f.member.delete("/api/comments/" + commentId));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const held = (await f.project()).held;
  expect(held).toMatchObject([{ reason: "target_deleted", threadId: thread.id, command: { payload: { body: "Text to recover" } } }]);
  await expect(f.engine.resubmitNotSent(held[0].id)).rejects.toThrow("unavailable");
  await f.converged();
  expect(await f.engine.discardNotSent(held[0].id)).toBe(true);
});

it.each([true, false])("folds a new thread and offline edit, with delete=%s", async (deleted) => {
  const f = await fixture();
  const id = await f.queue({ type: "comment.create", body: " First draft " }, "");
  const first = (await f.project()).threads.find((thread) => thread.id === id).comments[0];
  expect(first).toMatchObject({ body: "First draft", pending: true, authorId: f.userId });
  await f.queue({ type: "comment.edit", commentId: first.id, body: "Final draft" }, id);
  if (deleted) {
    await f.queue({ type: "comment.resolve", resolved: true }, id);
    await f.queue({ type: "comment.delete", commentId: first.id }, id);
  }
  expect((await f.engine.readDiscussion(f.page)).entries).toHaveLength(deleted ? 0 : 1);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  await f.converged();
  const created = (await f.webThreads()).find((thread) => thread.id === id);
  if (deleted) {
    expect(created).toBeUndefined();
    expect(f.requests).toEqual([]);
  } else {
    const browserThread = await f.myThread("Final draft");
    expect(Object.keys(created).sort()).toEqual(Object.keys(browserThread).sort());
    expect(Object.keys(created.comments[0]).sort()).toEqual(Object.keys(browserThread.comments[0]).sort());
    expect(created).toMatchObject({
      pageId: f.page,
      anchor: null,
      quote: "",
      resolvedAt: null,
      resolvedByName: null,
      comments: [
        {
          id: first.id,
          createdAt: expect.any(String),
          authorName: "Luca Rossi",
          authorId: f.userId,
          authorAvatarUrl: null,
          body: "Final draft",
          editedAt: null,
        },
      ],
    });
    expect(created.comments).toHaveLength(1);
    expect(f.requests.flatMap(({ request }) => JSON.parse(request).commands).map(({ type }) => type)).toEqual(["comment.create"]);
  }
});

it.each(["comment.create", "comment.edit", "comment.delete"])("replays an uncertain %s with the original envelope", async (type) => {
  const f = await fixture();
  const thread = type === "comment.create" ? null : await f.myThread();
  const commentId = thread?.comments[0].id;
  const action = type === "comment.create" ? { type, body: "New thread" } : type === "comment.edit" ? { type, commentId, body: "Edited" } : { type, commentId };
  const id = await f.queue(action, thread?.id ?? "");
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect((await f.engine.readDiscussion(f.page)).entries).toMatchObject([{ state: "sent", wire_command: { type } }]);
  f.advance();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.requests).toHaveLength(2);
  expect(f.requests[0].request).toEqual(f.requests[1].request);
  expect(f.requests[1].response.outcomes[0].outcome).toBe("applied");
  await f.converged();
  const result = (await f.webThreads()).find((item) => item.id === (thread?.id ?? id));
  if (type === "comment.delete") expect(result).toBeUndefined();
  else expect(result.comments.map(({ body }) => body)).toEqual([action.body]);
});

it.each(["comment.create", "comment.reply"])("reads a signed comment base after an uncertain %s and chains two edits", async (type) => {
  const f = await fixture();
  const result = await f.queue({ type, body: "Original wire text" });
  const threadId = type === "comment.create" ? result : f.thread.id;
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  const { id: commentId } = (await f.project()).threads.find(({ id }) => id === threadId).comments.at(-1);
  const first = await f.queue({ type: "comment.edit", commentId, body: "First edit" }, threadId);
  const second = await f.queue({ type: "comment.edit", commentId, body: "Second edit" }, threadId);
  const entries = (await f.engine.readDiscussion(f.page)).entries;
  expect(entries[0]).toMatchObject({ state: "sent", command: { payload: { body: "Original wire text" } } });
  expect(entries[1]).toMatchObject({ id: first, command: { base: {}, dependsOn: [entries[0].id] } });
  expect(entries[2]).toMatchObject({ id: second, command: { base: { body: { commandId: first } }, dependsOn: [first] } });
  f.advance();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.requests[1].request).toEqual(f.requests[0].request);
  const [a, b] = JSON.parse(f.requests[2].request).commands;
  expect(a.base.body).toMatch(/^\d+\.\d+\.[a-f0-9]{64}\.[a-f0-9]{64}$/);
  expect(b).toMatchObject({ payload: { id: a.payload.id }, base: { body: { commandId: a.id } }, dependsOn: [a.id] });
  expect((await f.webThreads()).find(({ id }) => id === threadId).comments.at(-1).body).toBe("Second edit");
  await f.converged();
});

it("waits for the server ID when deleting a reply with unknown delivery", async () => {
  const f = await fixture();
  const replyId = await f.queue({ type: "comment.reply", body: "Reply with a server-chosen ID" });
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
  await f.queue({ type: "comment.delete", commentId: replyId });
  const entries = (await f.engine.readDiscussion(f.page)).entries;
  expect(entries.map(({ state }) => state)).toEqual(["sent", "queued"]);
  f.advance();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const serverId = f.requests[0].response.outcomes[0].target.fields.commentId.value;
  expect(serverId).not.toBe(replyId);
  expect(JSON.parse(f.requests[2].request).commands).toMatchObject([{ type: "comment.delete", payload: { id: serverId }, dependsOn: [replyId] }]);
  expect((await f.converged()).comments).toHaveLength(1);
});

it("preserves replies when deleting a published first comment and allows an author to edit a resolved thread", async () => {
  const f = await fixture();
  const thread = await f.myThread();
  const [first] = thread.comments;
  json(await f.browser.post("/api/comments/threads/" + thread.id + "/replies", { body: "Keep me" }));
  json(await f.browser.post("/api/comments/threads/" + thread.id + "/resolve", { resolved: true }));
  await f.engine.refreshDiscussion(f.page);
  const closed = (await f.project()).threads.find(({ id }) => id === thread.id);
  expect(closed.resolvedAt).toBeTruthy();
  await expect(f.queue({ type: "comment.delete", commentId: closed.comments[1].id }, thread.id)).rejects.toThrow("unavailable");
  await f.queue({ type: "comment.edit", commentId: first.id, body: "Edit while resolved" }, thread.id);
  expect((await f.project()).threads.find(({ id }) => id === thread.id).resolvedAt).toBe(closed.resolvedAt);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  await f.queue({ type: "comment.delete", commentId: first.id }, thread.id);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.webThreads()).find(({ id }) => id === thread.id)).toMatchObject({ resolvedAt: closed.resolvedAt, comments: [{ body: "Keep me" }] });
  await f.converged();
});

it("holds an edit when a browser change arrives before the first signed base of an uncertain create", async () => {
  const f = await fixture();
  const id = await f.queue({ type: "comment.create", body: "Original iPad text" });
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
  const [{ id: commentId }] = (await f.project()).threads.find((thread) => thread.id === id).comments;
  await f.queue({ type: "comment.edit", commentId, body: "Queued iPad edit" }, id);
  json(await f.member.patch("/api/comments/" + commentId, { body: "Browser edit after create" }));
  f.advance();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.requests).toHaveLength(2);
  expect((await f.project()).held).toMatchObject([{ reason: "conflicted", currentBody: "Browser edit after create" }]);
  expect((await f.webThreads()).find((thread) => thread.id === id).comments[0].body).toBe("Browser edit after create");
});

it("keeps chained edits when the first is refused and does not send its unconfirmed successor", async () => {
  const f = await fixture();
  const thread = await f.myThread();
  const [{ id: commentId }] = thread.comments;
  await f.queue({ type: "comment.edit", commentId, body: "First draft" }, thread.id);
  await f.queue({ type: "comment.edit", commentId, body: "Second draft" }, thread.id);
  json(await f.member.patch("/api/comments/" + commentId, { body: "Server text" }));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const held = (await f.project()).held;
  expect(held).toMatchObject([
    { reason: "conflicted", command: { payload: { body: "First draft" } } },
    { reason: "dependency_failed", command: { payload: { body: "Second draft" } } },
  ]);
  expect((await f.webThreads()).find(({ id }) => id === thread.id).comments[0].body).toBe("Server text");
});

it("keeps a new thread draft recoverable when comment rights are lost and allows retry after they return", async () => {
  const f = await fixture();
  const id = await f.queue({ type: "comment.create", body: "Draft to retry" });
  json(await f.share("viewer"));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.project()).held).toEqual([]);
  const [pending] = await f.replica.read("SELECT id, command->>'$.payload.body' AS body FROM sync_outbox WHERE state <> 'applied'");
  expect(pending.body).toBe("Draft to retry");
  await expect(f.engine.resubmitNotSent(pending.id)).rejects.toThrow("no longer available");
  json(await f.share("commenter"));
  advanceCatalogWindow();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.webThreads()).filter((thread) => thread.id === id)).toMatchObject([{ comments: [{ body: "Draft to retry" }] }]);
});

it("saves an edit begun on a provisional reply after its real identity replaces the projection", async () => {
  const f = await fixture();
  const commentId = await f.queue({ type: "comment.reply", body: "Reply while offline" });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.engine.readDiscussion(f.page)).entries).toEqual([]);
  await f.queue({ type: "comment.edit", commentId, expectedBody: "Reply while offline", body: "Edit drafted before sync" });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.converged()).comments.at(-1).body).toBe("Edit drafted before sync");
});

it("holds an open editor's text when a refresh already sees newer server text", async () => {
  const f = await fixture();
  const thread = await f.myThread();
  const [{ id: commentId, body: expectedBody }] = thread.comments;
  json(await f.member.patch("/api/comments/" + commentId, { body: "Updated while composing" }));
  await f.engine.refreshDiscussion(f.page);
  await f.queue({ type: "comment.edit", commentId, expectedBody, body: "Open editor text" }, thread.id);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.requests).toEqual([]);
  expect((await f.project()).held).toMatchObject([
    { reason: "conflicted", currentBody: "Updated while composing", command: { payload: { body: "Open editor text" } } },
  ]);
});

it("keeps queued replies when the first comment of a new offline thread is deleted", async () => {
  const f = await fixture();
  const id = await f.queue({ type: "comment.create", body: "Opening comment" }, "");
  const first = (await f.project()).threads.find((thread) => thread.id === id).comments[0];
  await f.queue({ type: "comment.reply", body: "My own reply I still want" }, id);
  await f.queue({ type: "comment.delete", commentId: first.id }, id);
  const local = (await f.project()).threads.find((thread) => thread.id === id);
  expect(local?.comments.map(({ body }) => body)).toEqual(["My own reply I still want"]);
  const entries = (await f.engine.readDiscussion(f.page)).entries;
  expect(entries.at(-1)?.command).toMatchObject({ type: "comment.delete", dependsOn: [entries[0].id] });
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const web = (await f.webThreads()).find((thread) => thread.id === id);
  // The browser leaves the replies of a thread whose first comment was deleted.
  expect(web?.comments.map(({ body }) => body)).toEqual(["My own reply I still want"]);
});

it("removes a held edit and its text when its author deletes the comment", async () => {
  const f = await fixture();
  const thread = await f.myThread("Secret v1");
  const [{ id: commentId }] = thread.comments;
  await f.queue({ type: "comment.edit", commentId, body: "Secret iPad draft" }, thread.id);
  json(await f.member.patch("/api/comments/" + commentId, { body: "Secret browser v2" }));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.project()).held).toMatchObject([{ reason: "conflicted", currentBody: "Secret browser v2" }]);
  await f.queue({ type: "comment.delete", commentId }, thread.id);
  expect(await f.engine.readNotSent()).toEqual([]);
  expect(JSON.stringify(await f.replica.read("SELECT command, receipt, base_values, review_values FROM sync_outbox"))).not.toContain("Secret");
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.webThreads()).find(({ id }) => id === thread.id)).toBeUndefined();
  const rows = await f.replica.read("SELECT state, reason, command, receipt, base_values, review_values FROM sync_outbox");
  expect(await f.engine.readNotSent()).toEqual([]);
  expect(JSON.stringify(rows)).not.toContain("Secret");
});

it("replays an offline thread and edited reply exactly once across restarts", async () => {
  const f = await fixture();
  const id = await f.queue({ type: "comment.create", body: "v1" }, "");
  const first = (await f.project()).threads.find((thread) => thread.id === id).comments[0];
  await f.queue({ type: "comment.edit", commentId: first.id, body: "v2" }, id);
  const replyId = await f.queue({ type: "comment.reply", body: "r1" }, id);
  await f.queue({ type: "comment.edit", commentId: replyId, body: "r2" }, id);
  await f.reopen();
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
  await f.reopen();
  expect((await f.project()).threads.some((thread) => thread.id === id)).toBe(true);
  // Edit both again while the first send is unconfirmed.
  await f.queue({ type: "comment.edit", commentId: first.id, body: "v3" }, id);
  const projected = (await f.project()).threads.find((thread) => thread.id === id);
  const replyLocal = projected.comments.at(-1);
  await f.queue({ type: "comment.edit", commentId: replyLocal.id, body: "r3" }, id);
  await f.reopen();
  f.advance();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const web = (await f.webThreads()).filter((thread) => thread.id === id);
  expect(web).toHaveLength(1);
  expect(web[0].comments.map(({ body }) => body)).toEqual(["v3", "r3"]);
  expect((await f.project()).held).toEqual([]);
  await f.converged();
});

it("preserves a refused create and its dependents after the page is trashed", async () => {
  const f = await fixture("editor");
  const id = await f.queue({ type: "comment.create", body: "On a page about to be trashed" }, "");
  await f.queue({ type: "comment.reply", body: "Reply on it" }, id);
  await f.queue({ type: "comment.resolve", resolved: true }, id);
  json(await f.browser.delete("/api/pages/" + f.page));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.project()).held).toEqual([]);
  expect(await f.replica.read("SELECT command->>'type' AS type FROM sync_outbox WHERE state <> 'applied' ORDER BY sequence")).toEqual([
    { type: "comment.create" }, { type: "comment.reply" }, { type: "comment.resolve" },
  ]);
});

it("settles an offline deletion when the browser already deleted the comment", async () => {
  const f = await fixture();
  const thread = await f.myThread("Delete twice");
  const [{ id: commentId }] = thread.comments;
  await f.queue({ type: "comment.delete", commentId }, thread.id);
  json(await f.member.delete("/api/comments/" + commentId));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const notSent = await f.engine.readNotSent();
  expect(notSent).toEqual([]);
});

it("matches browser comment writes on a locked page", async () => {
  const f = await fixture();
  const mine = await f.myThread("Before lock");
  json(await f.browser.patch("/api/pages/" + f.page, { locked: true }));
  const { thread: browserCreated } = json(await f.member.post("/api/pages/" + f.page + "/comments", { body: "Browser on locked" }));
  json(await f.member.patch("/api/comments/" + mine.comments[0].id, { body: "Browser edit on locked" }));
  json(await f.member.delete("/api/comments/" + browserCreated.comments[0].id));
  await f.engine.sync();
  const id = await f.queue({ type: "comment.create", body: "iPad on locked" }, "");
  await f.queue({ type: "comment.edit", commentId: mine.comments[0].id, body: "iPad edit on locked" }, mine.id);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const held = (await f.project()).held.map(({ reason, command }) => ({ type: command.type, reason }));
  expect(held).toEqual([]);
  const web = await f.webThreads();
  const created = web.find((thread) => thread.id === id);
  expect(created.comments[0].body).toBe("iPad on locked");
  expect(web.find((thread) => thread.id === mine.id).comments[0].body).toBe("iPad edit on locked");
  await f.queue({ type: "comment.delete", commentId: created.comments[0].id }, id);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.webThreads()).some((thread) => thread.id === id)).toBe(false);
});

it("retries a held edit of a provisional reply after the final ID arrives", async () => {
  const f = await fixture();
  const replyId = await f.queue({ type: "comment.reply", body: "Provisional" });
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
  await f.queue({ type: "comment.edit", commentId: replyId, body: "Edit of provisional" });
  // the page's comment cache goes unavailable while the edit is queued -> the edit is parked
  const [{ id: editId }] = (await f.engine.readDiscussion(f.page)).entries.filter(({ command }) => command.type === "comment.edit");
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'comments_unavailable' WHERE id = ?", [editId]);
  });
  f.advance();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const [held] = (await f.engine.readDiscussion(f.page)).entries.filter(({ command }) => command.type === "comment.edit");
  const finalId = (await f.converged()).comments.at(-1).id;
  expect(finalId).not.toBe(replyId);
  expect(held.command.payload.id).toBe(finalId);
  await expect(f.engine.resubmitNotSent(editId)).resolves.toBeTruthy();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect((await f.converged()).comments.at(-1)).toMatchObject({ id: finalId, body: "Edit of provisional" });
});

it("preserves the reviewed body when reopening an editor with a saved draft", async () => {
  const f = await fixture();
  const thread = await f.myThread("v1");
  const [{ id: commentId, ...original }] = thread.comments;
  const drafts = draftsOf(f);
  drafts.edit(commentId, original, new Map());
  fieldOf(drafts.get(commentId).draft).type(" plus my words");
  json(await f.member.patch("/api/comments/" + commentId, { body: "v2 from the browser" }));
  await f.engine.refreshDiscussion(f.page);
  const current = (await f.project()).threads.find(({ id }) => id === thread.id).comments[0];
  expect(current.body).toBe("v2 from the browser");
  drafts.edit(commentId, current, new Map());
  const { draft, expectedBody } = drafts.get(commentId);
  await f.queue({ type: "comment.edit", commentId, expectedBody, ...(await draft.finish()) }, thread.id);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const server = (await f.webThreads()).find(({ id }) => id === thread.id).comments[0].body;
  expect(server).toBe("v2 from the browser");
  expect((await f.project()).held).toMatchObject([{ reason: "conflicted", command: { payload: { body: "v1 plus my words" } } }]);
});

it("deletes after an offline edit even when the browser changed the comment", async () => {
  const f = await fixture();
  const thread = await f.myThread("Published");
  const [{ id: commentId }] = thread.comments;
  await f.queue({ type: "comment.edit", commentId, body: "Offline edit" }, thread.id);
  await f.queue({ type: "comment.delete", commentId }, thread.id);
  expect((await f.engine.readDiscussion(f.page)).entries.map(({ command }) => command)).toEqual([
    expect.objectContaining({ type: "comment.delete", dependsOn: [] }),
  ]);
  expect((await f.project()).threads.some(({ id }) => id === thread.id)).toBe(false);
  json(await f.member.patch("/api/comments/" + commentId, { body: "Browser edit" }));
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const held = (await f.project()).held.map(({ reason, command }) => ({ type: command.type, reason }));
  const server = (await f.webThreads()).find(({ id }) => id === thread.id);
  expect(held).toEqual([]);
  expect((await f.project()).threads.find(({ id }) => id === thread.id)).toBeUndefined();
  // The person's last intent was deletion.
  expect(server).toBeUndefined();
});

it("keeps an uncertain edit intact until an independent delete succeeds", async () => {
  const f = await fixture();
  const thread = await f.myThread("Original");
  const [{ id: commentId }] = thread.comments;
  const edit = await f.queue({ type: "comment.edit", commentId, body: "Uncertain edit" }, thread.id);
  json(await f.member.patch("/api/comments/" + commentId, { body: "Server conflict text" }));
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
  expect(f.requests[0].response.outcomes[0]).toMatchObject({ outcome: "conflicted" });
  const deletion = await f.queue({ type: "comment.delete", commentId }, thread.id);
  const queued = (await f.engine.readDiscussion(f.page)).entries;
  expect(queued).toMatchObject([
    { id: edit, state: "sent" },
    { id: deletion, state: "queued", command: { dependsOn: [] } },
  ]);
  f.advance();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.requests[1].response.outcomes).toMatchObject([{ outcome: "conflicted" }, { outcome: "applied" }]);
  expect(await f.engine.readNotSent()).toEqual([]);
  expect((await f.webThreads()).find(({ id }) => id === thread.id)).toBeUndefined();
});

it("holds an edit waiting for its signed body when the comment disappears", async () => {
  const f = await fixture();
  const id = await f.queue({ type: "comment.create", body: "Temporary" }, "");
  const [{ id: commentId }] = (await f.project()).threads.find((thread) => thread.id === id).comments;
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
  const edit = await f.queue({ type: "comment.edit", commentId, body: "Keep my edit" }, id);
  json(await f.member.post("/api/comments/threads/" + id + "/replies", { body: "Keep the thread on the server" }));
  json(await f.member.delete("/api/comments/" + commentId));
  f.advance();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(await f.engine.readNotSent()).toMatchObject([{ reason: "target_deleted", command: { id: edit, payload: { body: "Keep my edit" } } }]);
  expect(f.requests).toHaveLength(2);
});

it("replays an uncertain edit with its first bound body revision and wire ID", async () => {
  const f = await fixture();
  const id = await f.queue({ type: "comment.create", body: "Before signed base" }, "");
  const [{ id: commentId }] = (await f.project()).threads.find((thread) => thread.id === id).comments;
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
  await f.queue({ type: "comment.edit", commentId, body: "After signed base" }, id);
  f.beforePull(() => f.loseReply());
  f.advance();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
  const firstEdit = f.requests.at(-1);
  expect(JSON.parse(firstEdit.request).commands).toEqual([expect.objectContaining({ type: "comment.edit", base: { body: expect.any(String) } })]);
  await f.reopen();
  f.advance();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.requests.at(-1).request).toBe(firstEdit.request);
  expect((await f.webThreads()).find((thread) => thread.id === id).comments[0].body).toBe("After signed base");
  expect(await f.engine.readNotSent()).toEqual([]);
});

async function expectNoReplicaText(replica, text) {
  const tables = await replica.read("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  for (const { name } of tables) {
    const rows = await replica.read('SELECT * FROM "' + name.replaceAll('"', '""') + '"');
    expect(JSON.stringify(rows, (_key, value) => (value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : value)), name).not.toContain(text);
  }
}

it.each(["before delivery", "during dispatch", "from a second iPad"])("erases the pending edit when the same comment is deleted %s", async (order) => {
  const f = await fixture();
  const thread = await f.myThread("Deleted-text sentinel original");
  const [{ id: commentId }] = thread.comments;
  await f.queue({ type: "comment.edit", commentId, body: "Deleted-text sentinel draft" }, thread.id);
  const deleteOnThisIPad = () => f.queue({ type: "comment.delete", commentId }, thread.id);
  if (order === "during dispatch") {
    json(await f.member.delete("/api/comments/" + commentId));
    f.beforePull(deleteOnThisIPad);
  } else {
    f.loseRequest();
    expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
    if (order === "from a second iPad") {
      const second = await f.secondDevice();
      await second.queue({ type: "comment.delete", commentId }, thread.id);
      expect(await second.engine.sync()).toEqual({ phase: "idle" });
      await deleteOnThisIPad();
    } else {
      await deleteOnThisIPad();
      json(await f.member.delete("/api/comments/" + commentId));
      await f.reopen();
    }
    f.advance();
  }
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.requests.flatMap(({ response }) => response?.outcomes ?? [])).toMatchObject([
    { outcome: "refused", reason: "target_deleted" },
    { outcome: "refused", reason: "target_deleted" },
  ]);
  expect(await f.engine.readNotSent()).toEqual([]);
  expect(await f.replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  expect((await f.webThreads()).find(({ id }) => id === thread.id)).toBeUndefined();
  await expectNoReplicaText(f.replica, "Deleted-text sentinel");
});

it("folds a never-dispatched create when its first comment and final queued reply are both deleted", async () => {
  const f = await fixture();
  const threadId = await f.queue({ type: "comment.create", body: "Folded-text sentinel opening" }, "");
  const [{ id: firstId }] = (await f.project()).threads.find(({ id }) => id === threadId).comments;
  const replyId = await f.queue({ type: "comment.reply", body: "Folded-text sentinel reply" }, threadId);
  await f.queue({ type: "comment.resolve", resolved: true }, threadId);
  await f.queue({ type: "comment.delete", commentId: firstId }, threadId);
  await f.queue({ type: "comment.delete", commentId: replyId }, threadId);
  expect((await f.engine.readDiscussion(f.page)).entries).toEqual([]);
  expect((await f.project()).threads.some(({ id }) => id === threadId)).toBe(false);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(f.requests).toEqual([]);
  expect((await f.webThreads()).some(({ id }) => id === threadId)).toBe(false);
  await expectNoReplicaText(f.replica, "Folded-text sentinel");
});

it("keeps the other queued reply when a locally deleted opening is followed by deleting one reply", async () => {
  const f = await fixture();
  const threadId = await f.queue({ type: "comment.create", body: "Opening comment" }, "");
  const [{ id: firstId }] = (await f.project()).threads.find(({ id }) => id === threadId).comments;
  const replyId = await f.queue({ type: "comment.reply", body: "Remove this reply" }, threadId);
  await f.queue({ type: "comment.reply", body: "Keep this reply" }, threadId);
  await f.queue({ type: "comment.delete", commentId: firstId }, threadId);
  await f.queue({ type: "comment.delete", commentId: replyId }, threadId);
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  const result = (await f.webThreads()).find(({ id }) => id === threadId);
  expect(result.comments.map(({ body }) => body)).toEqual(["Keep this reply"]);
});

it("replays a possibly delivered create and its delete after folding the last queued reply", async () => {
  const f = await fixture();
  const threadId = await f.queue({ type: "comment.create", body: "Possibly delivered opening" }, "");
  const [{ id: firstId }] = (await f.project()).threads.find(({ id }) => id === threadId).comments;
  f.loseReply();
  expect(await f.engine.sync()).toMatchObject({ phase: "retry" });
  const replyId = await f.queue({ type: "comment.reply", body: "Remove before sending" }, threadId);
  await f.queue({ type: "comment.delete", commentId: firstId }, threadId);
  await f.queue({ type: "comment.delete", commentId: replyId }, threadId);
  expect((await f.engine.readDiscussion(f.page)).entries).toMatchObject([
    { state: "sent", command: { type: "comment.create" } },
    { state: "queued", command: { type: "comment.delete", payload: { id: firstId } } },
  ]);
  f.advance();
  expect(await f.engine.sync()).toEqual({ phase: "idle" });
  expect(JSON.parse(f.requests[1].request).commands[0]).toEqual(JSON.parse(f.requests[0].request).commands[0]);
  expect((await f.webThreads()).find(({ id }) => id === threadId)).toBeUndefined();
  expect(await f.engine.readNotSent()).toEqual([]);
});
