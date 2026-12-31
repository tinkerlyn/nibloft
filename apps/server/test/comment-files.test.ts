// Pictures and files in comments. Each belongs to its comment: whoever is given the comment at this moment can open it, and
// nobody else, by no other way. Adding one needs no more than commenting, and gives a way to nothing but one's own comment.
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ActivityPage } from "@nibloft/shared/activity";
import { COMMENT_FILES_MAX, type Backlink, type CommentFile, type CommentInfo, type CommentThread } from "@nibloft/shared";
import { commentFileSign } from "@nibloft/shared/comment-format";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanOrphanFiles } from "../src/attachments.js";
import { fullBackupZip } from "../src/backups.js";
import * as commentLists from "../src/comments.js";
import { attachments, commentAttachments, comments, pages, users } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { recountStorage, storageUsage } from "../src/storage-quota.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

vi.mock("../src/comments.js", { spy: true });

const GONE = "00000000-0000-4000-8000-000000000000";
const DAY = 24 * 60 * 60_000;
let app: FastifyInstance;
/** Owns the space; Alice may comment on its pages, Victor may read them, Olga isn't in it. */
let boris: Client;
let alice: Client;
let victor: Client;
let olga: Client;
let team: string;
let page: string;
let png: Buffer;
let pushed: { body: string }[];

const ok = <T = any>(res: LightMyRequestResponse, status = 200): T => {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
};

function form(content: Buffer | string, filename: string, type: string) {
  const mark = "----comment-files";
  const head = `--${mark}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`;
  return { body: Buffer.concat([Buffer.from(head), Buffer.from(content), Buffer.from(`\r\n--${mark}--\r\n`)]), type: `multipart/form-data; boundary=${mark}` };
}
const post = (by: Client, url: string, content: Buffer | string = png, filename = "Secret plan.png", type = "image/png", headers = {}) => {
  const sent = form(content, filename, type);
  return by.request("POST", url, sent.body, { "content-type": sent.type, ...headers });
};
const send = (by = alice, on = page, ...file: [(Buffer | string)?, string?, string?]) => post(by, `/api/pages/${on}/comments/files`, ...file);
const file = async (...args: Parameters<typeof send>) => ok<{ file: CommentFile }>(await send(...args)).file;
const say = async (input: object, by = alice, on = page) => ok<{ thread: CommentThread }>(await by.post(`/api/pages/${on}/comments`, input)).thread;
/** A comment of Alice with a picture in its text. */
async function shown(by = alice, on = page) {
  const picture = await file(by, on);
  const thread = await say({ body: `Look:\n${commentFileSign(picture.id)}`, format: "markdown", files: [picture.id] }, by, on);
  return { picture, thread, comment: thread.comments[0]! };
}
const change = (comment: { id: string }, input: object, by = alice) => by.patch(`/api/comments/${comment.id}`, input);
const changed = async (comment: { id: string }, input: object) => ok<{ thread: CommentThread }>(await change(comment, input)).thread.comments[0]!;
const open = (url: string, by: Client = new Client(app)) => by.get(url);
const idsOf = (comment: CommentInfo) => comment.files.map(({ id }) => id);
const rows = () => app.db.select().from(commentAttachments).all();
/** What the store holds. */
const kept = async () => (await all(fileStore(app.config.dataDir).list())).map(({ id }) => id);
async function all<T>(from: AsyncIterable<T>) {
  const found: T[] = [];
  for await (const one of from) found.push(one);
  return found;
}
async function gone(id: string) {
  expect(rows().map((row) => row.id)).not.toContain(id);
  expect(await kept()).not.toContain(id);
  expect((await open(`/api/comments/files/${id}`, boris)).statusCode).toBe(404);
}
/** The space's bytes are those of a recount. */
function counted(bytes: number) {
  expect(storageUsage(app.db, { kind: "instance" }).usedBytes).toBe(bytes);
  expect(recountStorage(app.db)).toEqual({ rows: 0, bytes: 0, netBytes: 0 });
}

beforeEach(async () => {
  png = await sharp({ create: { width: 40, height: 20, channels: 3, background: "#c33" } }).png().toBuffer();
  pushed = [];
  app = await makeApp(undefined, {}, { pushSender: async (_sub, payload) => void pushed.push(JSON.parse(payload)) });
  boris = await setupAdmin(app);
  const member = (name: string) => inviteUser(app, boris, { name, email: `${name}@example.com`, password: `${name}-password`, locale: "en" });
  [alice, victor, olga] = [await member("Alice"), await member("Victor"), await member("Olga")];
  await boris.post("/api/reminders/push-subscriptions", { endpoint: "https://push.example.com/boris", keys: { p256dh: "k", auth: "a" } });
  team = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  for (const [who, role] of [[alice, "commenter"], [victor, "viewer"]] as const)
    ok(await boris.put(`/api/workspaces/${team}/members`, { userId: await who.id(), role }));
  page = await boris.createPage(team, "Agenda");
});
afterEach(async () => {
  vi.mocked(commentLists.listComments).mockReset();
  await app.close();
});

describe("a picture in a comment", () => {
  it("is added by somebody who may only comment, and shown to whoever can read the comment", async () => {
    const { picture, comment } = await shown();
    expect(picture).toEqual({ id: picture.id, filename: "Secret plan.png", mimeType: "image/png", size: png.length, url: `/api/comments/files/${picture.id}`, width: 40, height: 20 });
    expect(comment).toMatchObject({ body: `Look:\n![@](${picture.url})`, format: "markdown", files: [picture] });
    for (const reader of [alice, boris, victor]) {
      const res = await open(picture.url, reader);
      expect(res.statusCode).toBe(200);
      expect(res.rawPayload.equals(png)).toBe(true);
      expect(res.headers).toMatchObject({ "content-type": "image/png", "x-content-type-options": "nosniff" });
      expect(res.headers["content-security-policy"]).toContain("sandbox");
      expect(res.headers["cache-control"]).toContain("private");
    }
    const small = await open(`${picture.url}?w=320`, victor);
    expect(small.statusCode).toBe(200);
    expect((await open(`${picture.url}?download`, victor)).headers["content-disposition"]).toMatch(/^attachment/);
  });

  it("can be the whole comment, and a comment without anything is none", async () => {
    const picture = await file();
    const { comments: said } = await say({ body: "  ", files: [picture.id] });
    expect(said[0]).toMatchObject({ body: commentFileSign(picture.id), format: "markdown", files: [picture] });
    ok(await alice.post(`/api/pages/${page}/comments`, { body: " " }), 400);
    ok(await alice.post(`/api/pages/${page}/comments`, { body: "", files: [] }), 400);
    ok(await change(said[0]!, { body: "", files: [] }), 400);
    ok(await change(said[0]!, { body: "" }), 400);
    expect((await open(picture.url, victor)).statusCode).toBe(200);
  });

  it("comes with a reply, and with a comment that isn't formatted", async () => {
    const [thread, picture] = [await say({ body: "One" }), await file(alice, page, "a,b", "list.csv", "text/csv")];
    const replied = ok<{ thread: CommentThread }>(await alice.post(`/api/comments/threads/${thread.id}/replies`, { body: "Two", files: [picture.id] })).thread;
    expect(replied.comments.map(({ body, format, files }) => ({ body, format, files }))).toEqual([
      { body: "One", format: "plain", files: [] },
      { body: "Two", format: "plain", files: [picture] },
    ]);
  });
});

describe("whoever can't read the comment", () => {
  const nothing = async (by: Client) => (await open(`/api/comments/files/${GONE}`, by)).body;

  it("gets the answer for a file that isn't there, and signed out the one for any address", async () => {
    const { picture } = await shown();
    for (const query of ["", "?w=320", "?download"]) {
      const res = await open(picture.url + query, olga);
      expect([res.statusCode, res.body]).toEqual([404, await nothing(olga)]);
      expect((await open(picture.url + query)).statusCode).toBe(401);
    }
  });

  it("is asked for at the moment of opening: out of the space, the page in the trash, and back again", async () => {
    const { picture } = await shown();
    const id = await victor.id();
    ok(await boris.delete(`/api/workspaces/${team}/members/${id}`));
    expect((await open(picture.url, victor)).statusCode).toBe(404);
    ok(await boris.delete(`/api/pages/${page}`));
    expect((await open(picture.url, alice)).statusCode).toBe(404);
    expect((await open(picture.url, boris)).statusCode).toBe(404);
    await cleanOrphanFiles(app.db, app.config.dataDir);
    ok(await boris.post(`/api/pages/${page}/restore`));
    expect((await open(picture.url, alice)).statusCode).toBe(200);
  });

  // A project's history that somebody isn't shown will be left out there, and the files with it.
  it("is whoever isn't given it by the one list of comments", async () => {
    const { picture } = await shown();
    vi.mocked(commentLists.listComments).mockReturnValue([]);
    const res = await open(picture.url, victor);
    expect([res.statusCode, res.body]).toEqual([404, await nothing(victor)]);
    expect((await alice.delete(picture.url)).statusCode).toBe(404);
  });

  it("is everybody on a page that has become a database", async () => {
    const { picture } = await shown();
    app.db.update(pages).set({ kind: "database" }).where(eq(pages.id, page)).run();
    expect((await open(picture.url, boris)).statusCode).toBe(404);
  });

  it("gets it through no public link of the page and no address of the page's own files", async () => {
    const { picture } = await shown();
    const { link } = ok(await boris.put(`/api/pages/${page}/public-link`, { includeSubpages: true }));
    const token = (link.token ?? link.url.split("/").at(-1)) as string;
    const own = ok(await post(boris, `/api/pages/${page}/attachments`, png, "page.png")).attachment as { id: string };
    const anon = new Client(app);
    ok(await boris.put(`/api/pages/${page}/content`, { markdown: `![](/api/attachments/${own.id})\n\n![](${picture.url})\n\n![](/api/attachments/${picture.id})` }));
    expect((await anon.get(`/api/public/${token}/attachments/${own.id}`)).statusCode).toBe(200);
    for (const by of [anon, boris])
      for (const url of [
        `/api/public/${token}/attachments/${picture.id}`,
        `/api/public/${token}/attachments/${picture.id}?download`,
        `/api/public/${token}/comments/files/${picture.id}`,
        `/api/public/${token}/pages/${page}/comments`,
      ])
        expect((await anon.get(url)).statusCode, `${url} ${by === anon}`).toBe(404);
    expect(JSON.stringify((await anon.get(`/api/public/${token}`)).json())).not.toContain("Secret plan");
    for (const headers of [{ authorization: `Bearer ${token}` }, { cookie: `nibloft_session=${token}` }] as Record<string, string>[])
      expect((await anon.request("GET", picture.url, undefined, headers)).statusCode).toBe(401);
    for (const url of [`/api/attachments/${picture.id}`, `/api/attachments/${picture.id}?w=320`]) expect((await boris.get(url)).statusCode, url).toBe(404);
    expect((await boris.delete(`/api/attachments/${picture.id}`)).statusCode).toBe(404);
    expect((await open(picture.url, boris)).statusCode).toBe(200);
  });

  it("is a token without the space, and one that only reads adds nothing", async () => {
    const { picture } = await shown();
    const own = await alice.personalWorkspace();
    const token = async (readOnly: boolean, ...workspaceIds: string[]) => ({
      authorization: `Bearer ${ok(await alice.post("/api/tokens", { name: "T", workspaceIds, readOnly, expiresInDays: null })).token}`,
    });
    const by = new Client(app);
    const elsewhere = await token(false, own);
    const reads = await token(true, team);
    const writes = await token(false, team);
    const got = async (headers: Record<string, string>) => (await by.request("GET", picture.url, undefined, headers)).statusCode;
    expect([await got(elsewhere), await got(reads), await got(writes)]).toEqual([404, 200, 200]);
    const url = `/api/pages/${page}/comments/files`;
    expect((await post(by, url, png, "a.png", "image/png", elsewhere)).statusCode).toBe(404);
    expect((await post(by, url, png, "a.png", "image/png", reads)).statusCode).toBe(403);
    const { id } = ok(await post(by, url, png, "a.png", "image/png", writes)).file;
    expect(ok(await alice.get("/api/tokens/activity")).activity).toMatchObject([{ action: "file.upload" }]);
    expect((await by.request("DELETE", `/api/comments/files/${id}`, undefined, reads)).statusCode).toBe(403);
    expect((await by.request("DELETE", `/api/comments/files/${id}`, undefined, elsewhere)).statusCode).toBe(404);
    expect((await by.request("DELETE", `/api/comments/files/${id}`, undefined, writes)).statusCode).toBe(200);
  });
});

describe("adding a file to a comment", () => {
  it("needs the right to comment", async () => {
    expect((await send(victor)).statusCode).toBe(403);
    expect((await send(olga)).statusCode).toBe(404);
    expect((await send(new Client(app))).statusCode).toBe(401);
    expect((await send(alice, GONE)).statusCode).toBe(404);
    expect(rows()).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  it("gives a way to nothing else: not to the page, its files or the comment of somebody else", async () => {
    const { picture } = await shown();
    const said = (await say({ body: "Of Boris" }, boris)).comments[0]!;
    const waiting = await file();
    expect((await post(alice, `/api/pages/${page}/attachments`)).statusCode).toBe(404);
    expect(app.db.select().from(attachments).all()).toEqual([]);
    for (const by of [alice, boris]) expect(ok(await by.get(`/api/pages/${page}/attachments`)).files).toEqual([]);
    expect((await change(said, { body: "Mine", files: [waiting.id] })).statusCode).toBe(403);
    expect((await change({ id: GONE }, { body: "Mine", files: [waiting.id] })).statusCode).toBe(404);
    expect(rows().find(({ id }) => id === waiting.id)!.commentId).toBeNull();
    // Not even whoever may edit the page takes one out of it, or puts one there.
    expect((await boris.delete(picture.url)).statusCode).toBe(404);
    expect((await open(picture.url, victor)).statusCode).toBe(200);
  });

  it("takes only what its writer sent for this page, and says the same of anything else", async () => {
    const { picture, comment } = await shown();
    const other = await boris.createPage(team, "Other");
    const own = ok(await post(boris, `/api/pages/${page}/attachments`)).attachment as { id: string };
    const theirs = await file(boris);
    const elsewhere = await file(alice, other);
    const answers = new Set<string>();
    for (const id of [GONE, own.id, theirs.id, elsewhere.id, picture.id]) {
      const waiting = await file();
      for (const res of [
        await alice.post(`/api/pages/${page}/comments`, { body: "Mine", files: [waiting.id, id] }),
        await alice.post(`/api/comments/threads/${(await threads())[0]!.id}/replies`, { body: "Mine", files: [id] }),
      ]) {
        expect(res.statusCode).toBe(400);
        answers.add(res.body);
      }
      // Nothing of it has happened.
      expect(rows().find((row) => row.id === waiting.id)!.commentId).toBeNull();
      ok(await alice.delete(waiting.url));
    }
    const second = (await say({ body: "Second" })).comments[0]!;
    for (const id of [GONE, own.id, theirs.id, elsewhere.id, picture.id]) answers.add((await change(second, { body: "Second", files: [id] })).body);
    expect(answers.size).toBe(1);
    expect((await threads()).map((th) => th.comments.map(idsOf))).toEqual([[[picture.id]], [[]]]);
    ok(await alice.post(`/api/pages/${page}/comments`, { body: "x", files: ["../../etc/passwd"] }), 400);
    expect((await changed(comment, { body: "Still mine" })).files).toEqual([picture]);
  });
  const threads = async (by = alice) => ok<{ threads: CommentThread[] }>(await by.get(`/api/pages/${page}/comments`)).threads;

  it("shows a sign for a file of another comment as nothing that opens", async () => {
    const { picture } = await shown(boris, await boris.createPage(await boris.personalWorkspace(), "Own"));
    const { comments: said } = await say({ body: commentFileSign(picture.id), format: "markdown" });
    expect(said[0]).toMatchObject({ body: commentFileSign(picture.id), files: [] });
    expect((await open(picture.url, alice)).statusCode).toBe(404);
  });

  it("is seen by its writer alone until the comment is sent, and can be put aside", async () => {
    const waiting = await file();
    expect((await open(waiting.url, alice)).statusCode).toBe(200);
    for (const by of [boris, victor, olga]) expect((await open(waiting.url, by)).statusCode).toBe(404);
    expect((await boris.delete(waiting.url)).statusCode).toBe(404);
    ok(await alice.delete(waiting.url));
    await gone(waiting.id);
    // One that has been sent goes only with its comment.
    const { picture } = await shown();
    expect((await alice.delete(picture.url)).statusCode).toBe(404);
  });

  /** So many files of Alice wait for their comment. */
  async function waitingFor(length: number) {
    const createdBy = await alice.id();
    const waiting = Array.from({ length }, (_, i) => ({ id: `w${i}`, pageId: page, filename: "w", mimeType: "text/plain", size: 0, sha256: "", createdBy }));
    app.db.insert(commentAttachments).values(waiting).run();
  }

  it("stops at ten for a comment, and at fifty that wait", async () => {
    const files: string[] = [];
    for (let i = 0; i <= COMMENT_FILES_MAX; i++) files.push((await file(alice, page, `${i}`, `${i}.txt`, "text/plain")).id);
    ok(await alice.post(`/api/pages/${page}/comments`, { body: "All", files }), 400);
    const said = (await say({ body: "Ten", files: files.slice(1).reverse() })).comments[0]!;
    expect(idsOf(said)).toEqual(files.slice(1).reverse());
    ok(await change(said, { body: "Eleven", files }), 400);
    // One that is named twice is there once.
    expect(idsOf(await changed(said, { body: "Two", files: [files[1], files[2], files[1]] }))).toEqual([files[1], files[2]]);
    await waitingFor(49);
    expect(ok(await send(), 409)).toMatchObject({ error: "too_many_files" });
    expect((await send(boris)).statusCode).toBe(200);
  });

  /** Alice sends so many files at once. The rest of each comes when the server has the first part of all, and `between` is done. */
  async function inTwoParts(count: number, between = async () => {}) {
    const sent = form("x".repeat(300_000), "a.txt", "text/plain");
    const bodies = Array.from({ length: count }, () => new PassThrough());
    const answers = bodies.map((body) => {
      body.write(sent.body.subarray(0, 150_000));
      return alice.request("POST", `/api/pages/${page}/comments/files`, body, { "content-type": sent.type });
    });
    const begun = () => fs.readdirSync(path.join(app.config.dataDir, "uploads")).filter((name) => name.endsWith(".part"));
    await vi.waitFor(() => expect(begun()).toHaveLength(count));
    await between();
    for (const body of bodies) body.end(sent.body.subarray(150_000));
    return (await Promise.all(answers)).map((res) => res.statusCode).sort();
  }

  it("asks for the right to comment again once the file has arrived", async () => {
    expect(await inTwoParts(1)).toEqual([200]);
    const id = await alice.id();
    expect(await inTwoParts(1, async () => void ok(await boris.delete(`/api/workspaces/${team}/members/${id}`)))).toEqual([404]);
    expect(await kept()).toEqual(rows().map((row) => row.id));
    expect(rows()).toHaveLength(1);
  });

  it("stops at fifty also for files that arrive together", async () => {
    await waitingFor(48);
    expect(await inTwoParts(6)).toEqual([200, 200, 409, 409, 409, 409]);
    expect(await kept()).toHaveLength(2);
  });

  it("keeps to the size and the storage of the instance", async () => {
    await app.close();
    app = await makeApp(undefined, { MAX_UPLOAD_MB: "1" });
    boris = await setupAdmin(app);
    page = await boris.createPage(await boris.personalWorkspace(), "Agenda");
    ok(await send(boris, page, Buffer.alloc(1024 * 1024 + 1), "big.bin", "application/octet-stream"), 413);
    expect(await kept()).toEqual([]);
    counted(0);
  });
});

describe("what a file is", () => {
  const SCRIPT = "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>";

  it.each([
    ["a drawing with a script", SCRIPT, "a.svg", "image/svg+xml"],
    ["a page", "<script>alert(1)</script>", "a.html", "text/html"],
    ["a page that calls itself a picture", "<script>alert(1)</script>", "a.png", "image/png"],
    ["a drawing that calls itself a picture", SCRIPT, "a.png", "image/png"],
    ["a script", "alert(1)", "a.js", "text/javascript"],
    ["a document", "%PDF-1.7", "a.pdf", "application/pdf"],
  ])("%s is only ever saved", async (_what, content, name, type) => {
    const sent = await file(alice, page, content, name, type);
    expect(sent).toMatchObject({ width: null, height: null });
    if (type === "image/png") expect(sent.mimeType).toBe("application/octet-stream");
    await say({ body: "x", files: [sent.id] });
    for (const query of ["", "?w=320"]) {
      const res = await open(sent.url + query, victor);
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-disposition"]).toMatch(/^attachment/);
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["content-security-policy"]).toContain("sandbox");
    }
  });

  it("is read from the picture, not from what it calls itself", async () => {
    const webp = await sharp(png).webp().toBuffer();
    expect(await file(alice, page, webp, "a.png", "image/png")).toMatchObject({ mimeType: "image/webp" });
  });

  it("is kept without the path in its name, under a name of the server's own", async () => {
    const sent = await file(alice, page, "x", "../../../etc/pass\\wd", "text/plain");
    expect(sent.filename).not.toMatch(/[/\\]/);
    expect(await kept()).toEqual([sent.id]);
  });
});

describe("a file is deleted", () => {
  it("when the comment is changed to be without it, and stays when nothing is said of it", async () => {
    const { picture, comment } = await shown();
    const second = await file();
    expect((await changed(comment, { body: "Other words" })).files).toEqual([picture]);
    expect((await changed(comment, { body: "Both", files: [second.id, picture.id] })).files).toEqual([second, picture]);
    expect((await changed(comment, { body: "One", files: [second.id] })).files).toEqual([second]);
    await gone(picture.id);
    expect((await open(second.url, victor)).statusCode).toBe(200);
    counted(png.length);
  });

  it("with its comment, the discussion, the page and its writer", async () => {
    const [a, b, c, d] = [await shown(), await shown(), await shown(), await shown(boris)];
    counted(4 * png.length);
    ok(await alice.delete(`/api/comments/${a.comment.id}`));
    await gone(a.picture.id);
    const thread = ok<{ thread: CommentThread }>(await alice.post(`/api/comments/threads/${b.thread.id}/replies`, { body: "x" })).thread;
    ok(await alice.delete(`/api/comments/${thread.comments[0]!.id}`));
    await gone(b.picture.id);
    counted(2 * png.length);
    app.db.delete(users).where(eq(users.id, await alice.id())).run();
    await cleanOrphanFiles(app.db, app.config.dataDir);
    await gone(c.picture.id);
    counted(png.length);
    // In the trash it is kept, and counted. Out of it, it is gone.
    ok(await boris.delete(`/api/pages/${page}`));
    await cleanOrphanFiles(app.db, app.config.dataDir);
    expect(await kept()).toEqual([d.picture.id]);
    counted(png.length);
    ok(await boris.delete(`/api/pages/${page}/permanent`));
    await vi.waitFor(async () => expect(await kept()).toEqual([]));
    await gone(d.picture.id);
    counted(0);
  });

  it("a day after it was sent, if its comment never was", async () => {
    const [{ picture }, old, young] = [await shown(), await file(), await file()];
    app.db.update(commentAttachments).set({ createdAt: new Date(Date.now() - DAY - 1000) }).where(eq(commentAttachments.id, old.id)).run();
    app.db.update(commentAttachments).set({ createdAt: new Date(Date.now() - 9 * DAY) }).where(eq(commentAttachments.id, picture.id)).run();
    counted(3 * png.length);
    await cleanOrphanFiles(app.db, app.config.dataDir);
    await gone(old.id);
    expect((await kept()).sort()).toEqual([picture.id, young.id].sort());
    counted(2 * png.length);
  });

  it("but not the small copy of its picture, while the comment is there", async () => {
    const noise = { type: "gaussian", mean: 128, sigma: 40 } as const;
    const large = await sharp({ create: { width: 900, height: 450, channels: 3, background: "#c33", noise } }).png().toBuffer();
    const { id, url } = await file(alice, page, large);
    const { comments: said } = await say({ body: "x", files: [id] });
    expect((await open(`${url}?w=640`, victor)).headers["content-type"]).toBe("image/webp");
    const copies = () => fs.readdirSync(path.join(app.config.dataDir, "cache/images")).filter((name) => name.startsWith(id));
    expect(copies()).toHaveLength(1);
    await cleanOrphanFiles(app.db, app.config.dataDir);
    expect(copies()).toHaveLength(1);
    ok(await alice.delete(`/api/comments/${said[0]!.id}`));
    await cleanOrphanFiles(app.db, app.config.dataDir);
    expect(copies()).toEqual([]);
  });

  it("is in a full backup, and never in the export of its page", async () => {
    const { picture } = await shown();
    const { stream, cleanup } = await fullBackupZip(app);
    expect(Buffer.concat(await all<Buffer>(stream)).includes(`uploads/${picture.id}`)).toBe(true);
    cleanup();
    for (const format of ["markdown", "html"]) expect((await victor.get(`/api/pages/${page}/export?format=${format}`)).body).not.toMatch(/Secret plan|comments\/files/);
  });

  it("not with a copy of the page, which has no comments", async () => {
    const { picture } = await shown();
    const copy = ok(await boris.post(`/api/pages/${page}/duplicate`)).page as { id: string };
    expect(ok(await boris.get(`/api/pages/${copy.id}/comments`)).threads).toEqual([]);
    ok(await boris.delete(`/api/pages/${copy.id}`));
    ok(await boris.delete(`/api/pages/${copy.id}/permanent`));
    await cleanOrphanFiles(app.db, app.config.dataDir);
    expect((await open(picture.url, victor)).statusCode).toBe(200);
  });
});

describe("a comment told in words", () => {
  it("says in the reader's language that there are pictures and files, and never what they are called", async () => {
    const items = ok(await boris.post("/api/databases", { workspaceId: team, parentId: null, title: "Items" })).database.id;
    const item = ok(await boris.post(`/api/databases/${items}/rows`, { title: "Fix login" })).row.id;
    const [a, b, c] = [await file(alice, item), await file(alice, item), await file(alice, item, "x", "Payroll.csv", "text/csv")];
    const body = `Hello <@${await boris.id()}>\n${commentFileSign(a.id)}\n![x](https://elsewhere.example/a.png)`;
    ok(await alice.post(`/api/pages/${item}/comments`, { body, format: "markdown", files: [a.id, b.id, c.id] }));
    const said = "Hello @Boris\n![x](https://elsewhere.example/a.png)";
    const french = `${said} [2 images, fichier]`;
    const inbox = ok(await boris.get("/api/comments/notifications"));
    expect(inbox.notifications[0].excerpt).toBe(french);
    expect(pushed.map((push) => push.body)).toEqual([french]);
    app.db.update(comments).set({ createdAt: new Date(Date.now() - NOTICE_WAIT) }).run();
    const activity = ok<ActivityPage>(await victor.get(`/api/pages/${item}/activity?filter=comments`));
    expect(JSON.stringify(activity)).toContain("[2 pictures, file]");
    for (const text of [inbox, pushed, activity]) expect(JSON.stringify(text)).not.toMatch(/Secret plan|Payroll|comments\/files/);
  });

  it("says it after a text that is cut off, and where there is no other text", async () => {
    const [a, b] = [await file(), await file()];
    const thread = await say({ body: "Pictures?" }, boris);
    for (const input of [{ body: "", files: [a.id] }, { body: "a".repeat(500), files: [b.id] }]) ok(await alice.post(`/api/comments/threads/${thread.id}/replies`, input));
    const { notifications } = ok(await boris.get("/api/comments/notifications"));
    expect(notifications.map((n: { excerpt: string }) => n.excerpt).sort()).toEqual(["[image]", `${"a".repeat(200)} [image]`]);
  });

  it("also among the backlinks of a page", async () => {
    const other = await boris.createPage(team, "Other");
    const { id } = await file();
    await say({ body: `See [@](/page/${other}) ${commentFileSign(id)}`, format: "markdown", files: [id] });
    const { pages } = ok<{ pages: Backlink[] }>(await victor.get(`/api/pages/${other}/backlinks`));
    expect(JSON.stringify(pages)).toMatch(/\[picture\]/);
  });
});
