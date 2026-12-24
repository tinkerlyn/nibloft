import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { catalogMember } from "../../../server/test/fixtures/mobile-catalog.ts";
import { patchPolicy } from "../../../server/src/policy.ts";
import { ConnectionError } from "../../src/connection/errors";
import { CoverOverServerLimit, coverLimitMegabytes, coverPreparation } from "../../src/page-actions/covers";
import { checkStorageRetry } from "../../src/policy/member-storage";
import { tIn } from "../../src/reuse/i18n";
import { indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { fixture } from "./real-server-fixture.mjs";

const t = (key, vars) => tIn("en", key, vars);
const extended = { extended: true };
const coverBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ZkAAAAASUVORK5CYII=", "base64");
const coverHash = createHash("sha256").update(coverBytes).digest("hex");
const frame = async (client, id) => indexCatalog(await client.engine.readPageTree()).pages.get(id);
const emptyCatalog = indexCatalog({ spaces: [], shared: [], favorites: [], recents: [] });

async function queueCover(client, id, serverMaxBytes) {
  return client.edits.pickCover(
    await frame(client, id),
    false,
    async (path) => {
      await writeFile(path, coverBytes);
      return { filename: "cover.png", contentType: "image/png", size: coverBytes.length, hash: coverHash };
    },
    serverMaxBytes,
  );
}

async function syncCovers(client) {
  let state = await client.engine.sync();
  for (let work = client.engine.drainCoverPreparation(); work; work = client.engine.drainCoverPreparation()) {
    await work;
    state = await client.engine.sync();
  }
  return state;
}

/** The app's own cover preparation over the fixture's authorized connection. `afterReply` runs once the server answered. */
function appPreparation({ replay = true, afterReply } = {}) {
  const queries = [];
  const prepareCover = async (call, pageId, context, draft, stage, signal, operationId) => {
    const remote = {
      request: (path, { method = "GET", body } = {}) => call(method, path, body),
      async postCoverImage(query, file) {
        queries.push(new URLSearchParams(query.slice(1)));
        const boundary = "nibloft-test-cover";
        const body = Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`),
          await readFile(file.path),
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        return call("POST", "/api/mobile/v1/covers/upload" + query, body, { "content-type": "multipart/form-data; boundary=" + boundary });
      },
    };
    const result = await coverPreparation(remote, true, true, replay)(pageId, context, draft, stage, signal, operationId);
    await afterReply?.(result, queries.length);
    return result;
  };
  return { prepareCover, queries };
}

const serverRows = (database, id) => ({
  attachments: database.prepare("SELECT count(*) FROM attachments WHERE page_id = ?").pluck().get(id),
  drafts: database.prepare("SELECT count(*) FROM mobile_cover_drafts d JOIN attachments a ON a.id = d.attachment_id WHERE a.page_id = ?").pluck().get(id),
});
const pageCover = (database, id) => database.prepare("SELECT cover FROM pages WHERE id = ?").pluck().get(id);

it("gets the same pending upload back when the reply to a committed cover upload is lost", async () => {
  const { owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Lost upload reply");
  const replies = [];
  const preparation = appPreparation({
    afterReply: (result, attempt) => {
      replies.push(result.cover);
      if (attempt === 1) throw new ConnectionError("timeout");
    },
  });
  const client = await open(owner, false, { ...extended, prepareCover: preparation.prepareCover });
  expect(await queueCover(client, id)).toBe("queued");

  await syncCovers(client);
  expect(serverRows(database, id)).toEqual({ attachments: 1, drafts: 1 });
  client.advance(60_000);
  expect(await syncCovers(client)).toEqual({ phase: "idle" });

  const [first, second] = preparation.queries;
  expect(first.get("operationId")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  expect(second.get("operationId")).toBe(first.get("operationId"));
  expect(replies[1]).toBe(replies[0]);
  // One attachment, one slot, now attached as the cover.
  expect(serverRows(database, id)).toEqual({ attachments: 1, drafts: 0 });
  expect(pageCover(database, id)).toBe(replies[0]);
});

it("resumes a cover draft with the same operation after the app ended between preparation and attach", async () => {
  const { owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Ended app");
  let client;
  const preparation = appPreparation({
    afterReply: (_result, attempt) => {
      if (attempt !== 1) return;
      // The server committed; the app ends before it can keep the answer, and nothing more reaches the server.
      client.disconnect();
      throw new ConnectionError("session_expired");
    },
  });
  client = await open(owner, false, { ...extended, prepareCover: preparation.prepareCover });
  expect(await queueCover(client, id)).toBe("queued");
  await syncCovers(client);
  expect(await client.replica.read("SELECT prepared FROM page_cover_drafts")).toEqual([{ prepared: null }]);
  expect(serverRows(database, id)).toEqual({ attachments: 1, drafts: 1 });

  await client.reopen();
  client.reconnect();
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(preparation.queries).toHaveLength(2);
  const [first, second] = preparation.queries;
  expect(second.get("operationId")).toBe(first.get("operationId"));
  expect(serverRows(database, id)).toEqual({ attachments: 1, drafts: 0 });
  expect(await client.replica.read("SELECT * FROM page_cover_drafts")).toEqual([]);
});

it("tells the person plainly when the server no longer keeps the uploaded picture", async () => {
  const { owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Expired draft");
  const preparation = appPreparation({
    afterReply: (_result, attempt) => {
      if (attempt !== 1) return;
      database.prepare("UPDATE mobile_cover_drafts SET expires_at = 1").run();
      throw new ConnectionError("timeout");
    },
  });
  const client = await open(owner, false, { ...extended, prepareCover: preparation.prepareCover });
  expect(await queueCover(client, id)).toBe("queued");
  await syncCovers(client);
  client.advance(60_000);
  expect(await syncCovers(client)).toEqual({ phase: "idle" });

  const [held] = await client.engine.readNotSent();
  expect(held).toMatchObject({ reason: "cover_draft_expired", coverDraft: { filename: "cover.png" } });
  expect(describeNotSent(held, emptyCatalog, t)).toMatchObject({
    message: "The picture was not kept by the server any more. Choose it again.",
    canRetry: false,
  });
  expect(pageCover(database, id)).toBeNull();
});

it("says that the space is full, not that the picture is too large, and sends the same picture on Retry", async () => {
  const { app, owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, "Full space");
  const { prepareCover } = appPreparation();
  const client = await open(owner, false, { ...extended, prepareCover });
  const limit = (revision, storageBytes) => patchPolicy(app.db, { kind: "instance" }, revision, { limits: { storageBytes } });
  limit(0, coverBytes.length - 1);
  expect(await queueCover(client, id)).toBe("queued");
  expect(await syncCovers(client)).toEqual({ phase: "idle" });

  const [held] = await client.engine.readNotSent();
  expect(held.reason).toBe("storage_limit:instance_limit");
  const { message, canRetry } = describeNotSent(held, emptyCatalog, t);
  expect(message).toBe(t("policy.storage.instanceLimit"));
  expect(message).not.toBe(t("mobilePageActions.coverTooLarge"));
  expect(canRetry).toBe(true);
  expect(serverRows(database, id)).toEqual({ attachments: 0, drafts: 0 });
  expect(await client.replica.originalPath(coverHash)).not.toBeNull();

  // Nothing is sent again on its own, and a Retry while the space is still full is refused the same way.
  const calls = client.prepareCalls.length;
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.prepareCalls).toHaveLength(calls);
  await client.engine.resubmitNotSent(held.command.id);
  await syncCovers(client);
  expect(await client.engine.readNotSent()).toMatchObject([{ reason: "storage_limit:instance_limit" }]);
  expect(client.storageChecks).toEqual([space]);

  limit(1, null);
  await client.engine.resubmitNotSent(held.command.id);
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(await client.engine.readNotSent()).toEqual([]);
  expect(serverRows(database, id)).toEqual({ attachments: 1, drafts: 0 });
  expect(pageCover(database, id)).toMatch(/^\/api\/attachments\//);
});

/** The app's own policy check over the fixture's authorized connection. */
const readPolicy = (workspaceId, call) => {
  const identity = { issuer: "https://covers.example.test", instanceId: "0".repeat(32), userId: "member" };
  return checkStorageRetry(
    { getSnapshot: () => ({ accounts: [{ identity, state: "online" }] }), pinAccount: async () => ({ request: (path) => call("GET", path) }) },
    identity,
    workspaceId,
  );
};

/** A member's cover the server had no room for, with room again. `access` gives the member the page. */
async function refusedCover(access, title) {
  const { app, owner, space, open, database } = await fixture();
  const id = await owner.createPage(space, title);
  const member = await catalogMember(app, owner, "Member");
  const userId = await member.id();
  const [path, body] = { space: [`/api/workspaces/${space}/members`, { userId, role: "editor" }], page: [`/api/pages/${id}/shares`, { userId, role: "editor" }] }[access];
  expect((await owner.put(path, body)).statusCode).toBeLessThan(300);
  const hooks = { ...extended, prepareCover: appPreparation().prepareCover, checkStorage: readPolicy };
  const client = await open(member, false, hooks);
  const limit = (revision, storageBytes) => patchPolicy(app.db, { kind: "instance" }, revision, { limits: { storageBytes } });
  limit(0, coverBytes.length - 1);
  expect(await queueCover(client, id)).toBe("queued");
  await syncCovers(client);
  const [held] = await client.engine.readNotSent();
  expect(held.reason).toMatch(/^storage_limit/);
  limit(1, null);
  const [prepared, dispatched] = [client.prepareCalls.length, client.dispatches.length];
  const stored = () => client.replica.read("SELECT state, reason FROM sync_outbox");
  const refused = await stored();
  return {
    client,
    command: held.command.id,
    database,
    hooks,
    id,
    space,
    stored,
    refused,
    retry: () => client.engine.resubmitNotSent(held.command.id),
    leave: async () => expect((await owner.delete(`${path}/${userId}`)).statusCode).toBeLessThan(300),
    rejoin: async () => expect((await owner.put(path, body)).statusCode).toBeLessThan(300),
    /** The refused cover is as it was, on this iPad only. */
    async expectKept() {
      await syncCovers(client);
      expect(client.prepareCalls).toHaveLength(prepared);
      expect(client.dispatches).toHaveLength(dispatched);
      expect(await stored()).toEqual(refused);
      expect(await client.replica.originalPath(coverHash)).not.toBeNull();
      expect(pageCover(database, id)).toBeNull();
    },
  };
}

it("keeps a refused cover while the server can't be asked, and sends it once after a Retry that could ask", async () => {
  const { client, database, id, space, retry, expectKept } = await refusedCover("space", "Unreachable");
  client.disconnect();
  await expect(retry()).rejects.toMatchObject({ code: "offline" });
  client.reconnect();
  await expectKept();
  expect(await client.engine.readNotSent()).toHaveLength(1);

  // Two taps ask once and send once.
  client.storageChecks.length = 0;
  const calls = client.prepareCalls.length;
  await Promise.all([retry(), retry()]);
  expect(client.storageChecks).toEqual([space]);
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(client.prepareCalls).toHaveLength(calls + 1);
  expect(serverRows(database, id)).toEqual({ attachments: 1, drafts: 0 });
  expect(pageCover(database, id)).toMatch(/^\/api\/attachments\//);
});

it("stops the Retry of a cover in a space the person has left, and offers it again once they are back", async () => {
  const { client, database, id, retry, refused, stored, leave, rejoin, expectKept } = await refusedCover("space", "Left space");
  await leave();
  await expect(retry()).rejects.toMatchObject({ code: "forbidden" });
  expect(await stored()).toEqual(refused);
  await expectKept();
  // The sync that follows locks it: nothing is offered, and a Retry has nothing to act on.
  expect(await client.engine.readNotSent()).toEqual([]);
  client.storageChecks.length = 0;
  await expect(retry()).rejects.toThrow();
  expect(client.storageChecks).toEqual([]);

  await rejoin();
  await syncCovers(client);
  await retry();
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(pageCover(database, id)).toMatch(/^\/api\/attachments\//);
});

it("asks for the account's own policy before the Retry on a page shared on its own, and sends nothing once the share is gone", async () => {
  const { client, database, id, retry, leave } = await refusedCover("page", "Shared page");
  await leave();
  // The account can still be asked, so the page's own access decides: the next sync locks the cover before it is sent.
  await retry();
  expect(client.storageChecks).toEqual([undefined]);
  const calls = client.prepareCalls.length;
  await syncCovers(client);
  expect(client.prepareCalls).toHaveLength(calls);
  expect(await client.engine.readNotSent()).toEqual([]);
  expect(await client.replica.read("SELECT count(*) AS count FROM page_cover_drafts")).toEqual([{ count: 1 }]);
  expect(pageCover(database, id)).toBeNull();
});

it("sends a refused cover on a page shared on its own after its Retry", async () => {
  const { client, database, id, retry } = await refusedCover("page", "Shared page");
  await retry();
  expect(client.storageChecks).toEqual([undefined]);
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(pageCover(database, id)).toMatch(/^\/api\/attachments\//);
});

it.each([
  ["another sign-in replaced the session", ({ client }) => client.rotateSession()],
  ["the person left the space", async ({ client, leave }) => {
    await leave();
    await client.engine.sync();
  }],
  ["account recovery started", ({ client }) => client.engine.freeze()],
  ["the cover was discarded", ({ client, command }) => client.engine.discardNotSent(command)],
])("queues nothing when %s while the server was asked", async (_what, change) => {
  const cover = await refusedCover("space", "Changed meanwhile");
  const { client, database, hooks, id, retry } = cover;
  const asked = Promise.withResolvers();
  const answer = Promise.withResolvers();
  hooks.checkStorage = async () => {
    asked.resolve();
    await answer.promise;
  };
  const calls = client.prepareCalls.length;
  const retried = retry().then(
    () => "queued",
    () => "stopped",
  );
  await asked.promise;
  await change(cover);
  answer.resolve();
  expect(await retried).toBe("stopped");
  expect(await client.replica.read("SELECT id FROM sync_outbox WHERE state IN ('queued', 'sent')")).toEqual([]);
  expect(client.prepareCalls).toHaveLength(calls);
  expect(pageCover(database, id)).toBeNull();
});

it("refuses a picture above the server's upload limit before uploading, also offline", async () => {
  const { app, owner, space, open, database } = await fixture({ MAX_UPLOAD_MB: "1" });
  const discovery = (await app.inject({ method: "GET", url: "/api/mobile/discovery" })).json();
  const maxBytes = discovery.operations.assets.coverUploadMaxBytes;
  expect(maxBytes).toBe(1024 * 1024);
  const id = await owner.createPage(space, "Large picture");
  const client = await open(owner, false, extended);
  client.disconnect();

  const limits = [];
  const tooLarge = client.edits.pickCover(
    await frame(client, id),
    false,
    async (path, limit) => {
      limits.push(limit);
      // As the native picker does: it refuses a file above the limit it was given.
      if (maxBytes + 1 > limit) throw new ConnectionError("request_too_large");
      await writeFile(path, coverBytes);
      return { filename: "large.png", contentType: "image/png", size: maxBytes + 1, hash: coverHash };
    },
    maxBytes,
  );
  const refusal = await tooLarge.catch((error) => error);
  expect(refusal).toBeInstanceOf(CoverOverServerLimit);
  expect(refusal.maxBytes).toBe(maxBytes);
  expect(limits).toEqual([maxBytes]);
  expect(t("mobilePageActions.coverTooLargeLimit", { max: coverLimitMegabytes(refusal.maxBytes) })).toBe(
    "This image is larger than the server’s upload limit of 1 MB.",
  );
  expect(await client.replica.read("SELECT count(*) AS count FROM sync_outbox")).toEqual([{ count: 0 }]);
  expect(client.prepareCalls).toEqual([]);

  // A picture within the limit still queues offline.
  expect(await queueCover(client, id, maxBytes)).toBe("queued");
  expect(serverRows(database, id)).toEqual({ attachments: 0, drafts: 0 });
});

it("works as before against a server that announces neither replay nor a limit", async () => {
  const { owner, space, open, database } = await fixture({ MAX_UPLOAD_MB: "1" });
  const id = await owner.createPage(space, "Older server");
  const preparation = appPreparation({
    replay: false,
    afterReply: (_result, attempt) => {
      if (attempt === 1) throw new ConnectionError("timeout");
    },
  });
  const client = await open(owner, false, { ...extended, prepareCover: preparation.prepareCover });
  // No limit known: the picker keeps the app's own limit, as today.
  const limits = [];
  expect(
    await client.edits.pickCover(await frame(client, id), false, async (path, limit) => {
      limits.push(limit);
      await writeFile(path, coverBytes);
      return { filename: "cover.png", contentType: "image/png", size: coverBytes.length, hash: coverHash };
    }),
  ).toBe("queued");
  expect(limits[0]).toBeGreaterThan(1024 * 1024);

  await syncCovers(client);
  client.advance(60_000);
  expect(await syncCovers(client)).toEqual({ phase: "idle" });
  expect(preparation.queries.map((query) => query.has("operationId"))).toEqual([false, false]);
  // Without replay the lost reply costs a second pending upload, as before; the first one waits for expiry.
  expect(serverRows(database, id)).toEqual({ attachments: 2, drafts: 1 });
});
