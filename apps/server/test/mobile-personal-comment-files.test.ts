// Pictures and files of a comment that an iPad writes: sent before it, under ids the iPad works out by itself, and under the
// rules of the browser's (comment-files.test.ts).
import { createHash, randomUUID } from "node:crypto";
import {
  COMMENT_FILES_MAX,
  commentFileIdOf,
  commentFileSeed,
  mobileCommandResultsSchema,
  mobileCommentFileFinalizeResponse,
  mobileCommentFileStartResponse,
  type CommentThread,
  type MobileAssetStageInput,
  type MobilePersonalCommand,
} from "@nibloft/shared";
import { commentFileSign } from "@nibloft/shared/comment-format";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { cleanOrphanFiles } from "../src/attachments.js";
import { deviceCommentFileId } from "../src/comment-files.js";
import { commentAttachments, comments, pages } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { recountStorage } from "../src/storage-quota.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { edit, prefix, uuidAt } from "./mobile-personal-test-helpers.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ASSETS = "/api/mobile/v1/assets";
const DAY = 24 * 60 * 60_000;
const names = ["Boris", "Alice", "Emil", "Victor", "Olga", "Greta", "Lost"] as const;
type Name = (typeof names)[number];
let app: FastifyInstance;
/** Boris owns the space, Emil may edit in it, Alice comment, Victor read; Olga isn't in it, Greta may comment on one item. */
const browsers = {} as Record<Name, Client>;
const devices = {} as Record<Name, TokenPair>;
const ids = {} as Record<Name, string>;
let team: string;
let page: string;
let other: string;
let item: string;
let png: Buffer;

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const ok = <T = any>(res: LightMyRequestResponse): T => {
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json();
};
const said = (res: LightMyRequestResponse) => [res.statusCode, res.json().error];
const own = (who: Name) => bearer(devices[who].access_token);
const incarnation = () => mobileGeneration(app.db);

type Sent = { pageId?: string; key?: string; bytes?: Buffer; filename?: string; mediaType?: string; requestId?: string };
const start = (who: Name, { pageId = page, key = randomUUID(), bytes = png, filename = "Plan.png", mediaType = "image/png", requestId = uuidAt() }: Sent = {}) =>
  new Client(app).post(
    `${ASSETS}/uploads`,
    { incarnation: incarnation(), requestId, target: { kind: "commentFile", pageId, key }, filename, mediaType, size: bytes.length, sha256: sha(bytes) } satisfies MobileAssetStageInput,
    own(who),
  );
const chunk = (who: Name, stageId: string, bytes: Buffer) =>
  new Client(app).request("PATCH", `${ASSETS}/uploads?${new URLSearchParams({ incarnation: incarnation(), stageId, offset: "0" })}`, bytes, {
    ...own(who),
    "content-type": "application/octet-stream",
  });
const finalize = (who: Name, stageId: string, requestId = uuidAt()) =>
  new Client(app).post(`${ASSETS}/uploads/finalize`, { incarnation: incarnation(), stageId, requestId }, own(who));
async function staged(who: Name, sent: Sent = {}) {
  const started = mobileCommentFileStartResponse.parse(ok(await start(who, sent)));
  if ("status" in started) throw new Error("Already there");
  ok(await chunk(who, started.stageId, sent.bytes ?? png));
  return started.stageId;
}
/** The file as an iPad has it: its id is known before it is sent. */
async function file(who: Name, sent: Sent = {}) {
  const key = sent.key ?? randomUUID();
  const id = commentFileIdOf(sha(commentFileSeed(ids[who], key)));
  const res = ok(await finalize(who, await staged(who, { ...sent, key })));
  expect(mobileCommentFileFinalizeResponse.parse(res)).toEqual({ pageId: sent.pageId ?? page, commentFile: { id } });
  return id;
}
const row = (id: string) => app.db.select().from(commentAttachments).where(eq(commentAttachments.id, id)).get();
const kept = async (id: string) => (await fileStore(app.config.dataDir).size(id)) !== null;
const send = async (who: Name, ...commands: MobilePersonalCommand[]) =>
  mobileCommandResultsSchema.parse(ok(await new Client(app).post(prefix + "/commands", { incarnation: incarnation(), commands }, own(who)))).outcomes;
const signs = (files: string[]) => files.map(commentFileSign).join("\n");
const create = (files: string[] | undefined, pageId = page, body = files?.length ? signs(files) : "Words") =>
  edit("comment.create", { id: randomUUID(), commentId: randomUUID(), pageId, body, format: "markdown", ...(files && { files }) });
const exists = (id: string) => !!app.db.select().from(comments).where(eq(comments.id, id)).get();
const filesOf = (commentId: string) =>
  app.db.select().from(commentAttachments).where(eq(commentAttachments.commentId, commentId)).orderBy(commentAttachments.position).all().map(({ id }) => id);
const open = (who: Name, id: string) => browsers[who].get(`/api/comments/files/${id}`);
const applied = { outcome: "applied" };
const missing = { outcome: "refused", reason: "comment_file_missing" };
/** Of the comment as the iPad is given it. */
async function revision(who: Name, commentId: string) {
  const read = ok(await new Client(app).request("GET", `${prefix}/comments/page?id=${page}&incarnation=${incarnation()}`, undefined, own(who)));
  const all = (read.threads as CommentThread[]).flatMap(({ comments }) => comments as unknown as { id: string; target: { fields: { body: { revision: string } } } }[]);
  return all.find(({ id }) => id === commentId)!.target.fields.body.revision;
}
const change = async (who: Name, id: string, payload: { body: string; files?: string[] }) =>
  send(who, edit("comment.edit", { id, format: "markdown", ...payload }, { body: await revision(who, id) } as never));

beforeAll(async () => {
  png = await sharp({ create: { width: 40, height: 20, channels: 3, background: "#c33" } }).png().toBuffer();
  app = await makeApp(undefined, { MAX_UPLOAD_MB: "1" });
  browsers.Boris = await setupAdmin(app);
  for (const name of names.slice(1))
    browsers[name] = await inviteUser(app, browsers.Boris, { name, email: `${name}@example.com`, password: `${name}-password`, locale: "en" });
  for (const name of names) ids[name] = await browsers[name].id();
  team = ok(await browsers.Boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  for (const [name, role] of [["Emil", "editor"], ["Alice", "commenter"], ["Victor", "viewer"], ["Lost", "commenter"]] as const)
    ok(await browsers.Boris.put(`/api/workspaces/${team}/members`, { userId: ids[name], role }));
  page = await browsers.Boris.createPage(team, "Agenda");
  other = await browsers.Boris.createPage(team, "Other");
  const database = ok(await browsers.Boris.post("/api/databases", { workspaceId: team, title: "Tasks" })).database.id;
  item = ok(await browsers.Boris.post(`/api/databases/${database}/rows`, { title: "One" })).row.id;
  ok(await browsers.Boris.put(`/api/pages/${item}/shares`, { userId: ids.Greta, role: "commenter" }));
  for (const name of names) devices[name] = await signInDevice(new Client(app), browsers[name]);
});
afterAll(async () => {
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

describe("a picture that an iPad sends for a comment", () => {
  it("waits for it under the id the iPad knew before, seen by its writer alone, and then belongs to it", async () => {
    const id = await file("Alice", { filename: "../../Secret plan.png" });
    expect(row(id)).toMatchObject({ createdBy: ids.Alice, commentId: null, pageId: page, mimeType: "image/png", width: 40, height: 20, sha256: sha(png) });
    expect(row(id)!.filename).not.toContain("/");
    expect((await open("Alice", id)).statusCode).toBe(200);
    for (const who of ["Boris", "Emil", "Victor", "Olga"] as const) expect((await open(who, id)).statusCode, who).toBe(404);

    const command = create([id], page, `Look:\n${commentFileSign(id)}`);
    expect(await send("Alice", command)).toMatchObject([applied]);
    expect(filesOf(command.payload.commentId)).toEqual([id]);
    for (const who of ["Boris", "Emil", "Victor"] as const) expect((await open(who, id)).statusCode, who).toBe(200);
    expect((await open("Olga", id)).statusCode).toBe(404);
    expect(recountStorage(app.db)).toEqual({ rows: 0, bytes: 0, netBytes: 0 });
  });

  it("is what is in it, not what it calls itself", async () => {
    const id = await file("Alice", { bytes: Buffer.from("<svg onload='alert(1)'/>"), filename: "a.png" });
    expect(row(id)).toMatchObject({ mimeType: "application/octet-stream", width: null, height: null });
  });

  it("comes with a reply, and in the order the comment says", async () => {
    const [a, b] = [await file("Alice"), await file("Alice", { bytes: Buffer.from("notes"), filename: "notes.txt", mediaType: "text/plain" })];
    const command = create(undefined);
    const [, answered] = await send("Alice", command, edit("comment.reply", { id: command.payload.id, body: signs([b, a]), format: "markdown", files: [b, a] }, {}, undefined, [command.id]));
    expect(answered).toMatchObject(applied);
    expect(filesOf(String(answered?.outcome === "applied" && answered.target.fields.commentId!.value))).toEqual([b, a]);
  });
});

describe("nothing arrives twice", () => {
  it("a file whose answer was lost, whatever was the last that the iPad heard", async () => {
    const key = randomUUID();
    const requestId = uuidAt();
    const stageId = await staged("Alice", { key, requestId });
    const finish = uuidAt();
    const first = ok(await finalize("Alice", stageId, finish));
    expect(ok(await finalize("Alice", stageId, finish))).toEqual(first);
    const complete = { status: "complete", result: first };
    expect(ok(await start("Alice", { key, requestId }))).toEqual(complete);
    // The iPad started over: another request for the same file, also when its comment has it by now.
    expect(ok(await start("Alice", { key }))).toEqual(complete);
    expect(await send("Alice", create([first.commentFile.id]))).toMatchObject([applied]);
    expect(ok(await start("Alice", { key }))).toEqual(complete);
    expect(await kept(first.commentFile.id)).toBe(true);
  });

  it("a file that was sent through two stages", async () => {
    const key = randomUUID();
    const [one, two] = [await staged("Alice", { key }), await staged("Alice", { key })];
    const answers = await Promise.all([finalize("Alice", one), finalize("Alice", two)]);
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    const late = answers[0].statusCode === 409 ? one : two;
    expect((await finalize("Alice", late)).statusCode).toBe(200);
    const id = deviceCommentFileId(ids.Alice, key);
    expect(row(id)).toBeTruthy();
    expect(await kept(id)).toBe(true);
    expect(recountStorage(app.db)).toEqual({ rows: 0, bytes: 0, netBytes: 0 });
  });

  it("the comment: the same command again gives it its files once", async () => {
    const id = await file("Alice");
    const command = create([id]);
    expect(await send("Alice", command)).toMatchObject([applied]);
    expect(await send("Alice", command)).toMatchObject([applied]);
    expect(filesOf(command.payload.commentId)).toEqual([id]);
    // In a second comment there is no place for it.
    const again = create([id]);
    expect(await send("Alice", again)).toMatchObject([missing]);
    expect(exists(again.payload.commentId)).toBe(false);
    expect(filesOf(command.payload.commentId)).toEqual([id]);
  });

  it("other content under the key of a file that is there is refused, and the file stays as it is", async () => {
    const key = randomUUID();
    const late = await staged("Alice", { key, bytes: Buffer.from("other") });
    const id = await file("Alice", { key });
    expect(said(await start("Alice", { key, bytes: Buffer.from("other") }))).toEqual([409, "id_reused"]);
    expect(said(await start("Alice", { key, pageId: other }))).toEqual([409, "id_reused"]);
    expect(said(await finalize("Alice", late))).toEqual([409, "id_reused"]);
    const chunks: Buffer[] = [];
    for await (const part of (await fileStore(app.config.dataDir).open(id))!.stream) chunks.push(part as Buffer);
    expect(Buffer.concat(chunks)).toEqual(png);
  });
});

describe("a comment that was written days ago", () => {
  it("is refused while its file is gone, and arrives with it when the file is sent again under the same id", async () => {
    const key = randomUUID();
    const requestId = uuidAt();
    const id = await file("Alice", { key, requestId });
    app.db.update(commentAttachments).set({ createdAt: new Date(Date.now() - DAY - 1000) }).where(eq(commentAttachments.id, id)).run();
    await cleanOrphanFiles(app.db, app.config.dataDir);
    expect([row(id), await kept(id)]).toEqual([undefined, false]);
    const command = create([id]);
    expect(await send("Alice", command)).toMatchObject([missing]);
    expect(exists(command.payload.commentId)).toBe(false);
    // The answer to the old request says that the file is there. It isn't.
    expect(said(await start("Alice", { key, requestId }))).toEqual([409, "asset_stage_unavailable"]);
    expect(await file("Alice", { key })).toBe(id);
    const anew = { ...command, id: uuidAt() };
    expect(await send("Alice", anew)).toMatchObject([applied]);
    expect(filesOf(command.payload.commentId)).toEqual([id]);
  });

  it("leaves nothing behind if it never comes", async () => {
    const before = app.db.select().from(commentAttachments).all().length;
    const sent = [await file("Emil"), await file("Emil")];
    for (const id of sent) app.db.update(commentAttachments).set({ createdAt: new Date(Date.now() - DAY - 1000) }).where(eq(commentAttachments.id, id)).run();
    await cleanOrphanFiles(app.db, app.config.dataDir);
    for (const id of sent) expect([row(id), await kept(id)]).toEqual([undefined, false]);
    expect(app.db.select().from(commentAttachments).all()).toHaveLength(before);
    expect(recountStorage(app.db)).toEqual({ rows: 0, bytes: 0, netBytes: 0 });
  });
});

describe("a comment that is changed on an iPad", () => {
  it("keeps its files when nothing is said of them, and loses those that are left out", async () => {
    const [a, b] = [await file("Alice"), await file("Alice")];
    const { payload } = create([a, b]);
    await send("Alice", edit("comment.create", payload));
    expect(await change("Alice", payload.commentId, { body: "Other words" })).toMatchObject([applied]);
    expect(filesOf(payload.commentId)).toEqual([a, b]);
    const c = await file("Alice");
    expect(await change("Alice", payload.commentId, { body: signs([c, a]), files: [c, a] })).toMatchObject([applied]);
    expect(filesOf(payload.commentId)).toEqual([c, a]);
    await vi.waitFor(async () => expect([row(b), await kept(b)]).toEqual([undefined, false]));
  });

  it("changes nothing at all when one of them is missing", async () => {
    const a = await file("Alice");
    const { payload } = create([a]);
    await send("Alice", edit("comment.create", payload));
    expect(await change("Alice", payload.commentId, { body: "x", files: [randomUUID()] })).toMatchObject([missing]);
    expect(filesOf(payload.commentId)).toEqual([a]);
    expect(app.db.select().from(comments).where(eq(comments.id, payload.commentId)).get()!.body).toBe(signs([a]));
  });
});

describe("who may", () => {
  const forbidden = [403, "forbidden"];
  const notThere = [404, "not_found"];

  it("send a file: whoever may comment on the page, by the same answers as in a browser", async () => {
    const browser = async (who: Name, pageId: string) => {
      const mark = "----files";
      const body = `--${mark}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nhello\r\n--${mark}--\r\n`;
      return browsers[who].request("POST", `/api/pages/${pageId}/comments/files`, Buffer.from(body), { "content-type": `multipart/form-data; boundary=${mark}` });
    };
    for (const [who, pageId, answer] of [
      ["Victor", page, forbidden],
      ["Olga", page, notThere],
      ["Greta", page, notThere],
      ["Alice", randomUUID(), notThere],
      ["Boris", app.db.select().from(pages).where(eq(pages.kind, "database")).get()!.id, [400, "not_a_page"]],
    ] as const) {
      expect(said(await start(who, { pageId })), `${who} ${pageId}`).toEqual(answer);
      expect(said(await browser(who, pageId)), `${who} ${pageId}`).toEqual(answer);
    }
    for (const [who, pageId] of [["Boris", page], ["Emil", page], ["Alice", page], ["Greta", item]] as const) await file(who, { pageId });
  });

  it("also on a locked page, and on none in the trash", async () => {
    const locked = await browsers.Boris.createPage(team, "Locked");
    ok(await browsers.Boris.patch(`/api/pages/${locked}`, { locked: true }));
    expect(await send("Alice", create([await file("Alice", { pageId: locked })], locked))).toMatchObject([applied]);
    const stageId = await staged("Alice", { pageId: locked });
    const waiting = await file("Alice", { pageId: locked });
    ok(await browsers.Boris.delete(`/api/pages/${locked}`));
    expect(said(await start("Alice", { pageId: locked }))).toEqual(notThere);
    expect(said(await finalize("Alice", stageId))).toEqual(notThere);
    expect(await send("Alice", create([waiting], locked))).not.toMatchObject([applied]);
  });

  it("is asked again at every step, for somebody who has just lost the page", async () => {
    const key = randomUUID();
    const [begun, whole] = [ok(await start("Lost")).stageId as string, await staged("Lost")];
    const requestId = uuidAt();
    const finish = uuidAt();
    const done = await staged("Lost", { key, requestId });
    ok(await finalize("Lost", done, finish));
    const role = (role: string) => browsers.Boris.put(`/api/workspaces/${team}/members`, { userId: ids.Lost, role });
    ok(await role("viewer"));
    expect(said(await finalize("Lost", done, finish))).toEqual(forbidden);
    expect(said(await start("Lost", { key, requestId }))).toEqual(forbidden);
    ok(await browsers.Boris.delete(`/api/workspaces/${team}/members/${ids.Lost}`));
    expect(said(await chunk("Lost", begun, png))).toEqual(notThere);
    expect(said(await finalize("Lost", done, finish))).toEqual(notThere);
    expect(said(await start("Lost", { key, requestId }))).toEqual(notThere);
    expect(said(await finalize("Lost", whole))).toEqual(notThere);
    const command = create([deviceCommentFileId(ids.Lost, key)]);
    expect(await send("Lost", command)).toMatchObject([{ outcome: "refused", reason: "no_permission" }]);
    expect(exists(command.payload.commentId)).toBe(false);
  });

  it("name a file: its sender, on its page, and every other id is answered alike", async () => {
    const elsewhere = await file("Alice", { pageId: other });
    const theirs = await file("Emil");
    const taken = await file("Emil");
    expect(await send("Emil", create([taken]))).toMatchObject([applied]);
    const answers = [];
    for (const id of [elsewhere, theirs, taken, randomUUID()]) {
      const command = create([id]);
      answers.push(...(await send("Alice", command)).map((outcome) => ({ ...outcome, id: "" })));
      expect(exists(command.payload.commentId)).toBe(false);
    }
    expect(answers[0]).toMatchObject(missing);
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    // The key of somebody else gives another id: nothing of theirs can be asked for or taken with it.
    expect(deviceCommentFileId(ids.Alice, "k")).not.toBe(deviceCommentFileId(ids.Emil, "k"));
    expect([row(theirs)!.commentId, row(taken)!.createdBy]).toEqual([null, ids.Emil]);
  });

  it("no more than ten in a comment, fifty that wait, and none that is too large", async () => {
    const many = Array.from({ length: COMMENT_FILES_MAX + 1 }, () => randomUUID());
    expect((await new Client(app).post(prefix + "/commands", { incarnation: incarnation(), commands: [{ ...create([]), payload: { ...create([]).payload, files: many } }] }, own("Alice"))).statusCode).toBe(400);
    expect(said(await start("Alice", { bytes: Buffer.alloc(1024 * 1024 + 1) }))[0]).toBe(413);
    const fill = Array.from({ length: 50 }, (_, i) => ({ id: randomUUID(), pageId: page, filename: `${i}`, mimeType: "text/plain", size: 0, sha256: sha(""), createdBy: ids.Boris }));
    const stageId = await staged("Boris");
    app.db.insert(commentAttachments).values(fill).run();
    expect(said(await start("Boris"))).toEqual([409, "too_many_files"]);
    expect(said(await finalize("Boris", stageId))).toEqual([409, "too_many_files"]);
    for (const { id } of fill) app.db.delete(commentAttachments).where(eq(commentAttachments.id, id)).run();
  });
});
