import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { CoverOverServerLimit, coverLimitMegabytes, coverPreparation } from "../../src/page-actions/covers";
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
