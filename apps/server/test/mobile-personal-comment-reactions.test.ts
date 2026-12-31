// What an iPad gets of a comment besides its text, and may do with it: reactions, pictures and files. Under the rules of the
// browser's routes (comment-reactions.test.ts, comment-files.test.ts), each of which is taken away here once.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  mobileCommandResultsSchema,
  mobilePersonalCommentPageResult,
  mobilePersonalPageSchema,
  type CommentFile,
  type CommentThread,
  type MobilePersonalCommand,
  type ReactionSign,
} from "@nibloft/shared";
import Database from "better-sqlite3";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import * as commentLists from "../src/comments.js";
import { migrateMobile } from "../src/db/mobile-migrations.js";
import { commentReactions, users } from "../src/db/schema.js";
import * as variants from "../src/image-variants.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { edit, prefix, uuidAt } from "./mobile-personal-test-helpers.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

vi.mock("../src/comments.js", { spy: true });
vi.mock("../src/image-variants.js", { spy: true });
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const GONE = "00000000-0000-4000-8000-000000000000";
const names = ["Boris", "Alice", "Emil", "Victor", "Olga", "Greta", "Lena"] as const;
type Name = (typeof names)[number];
let app: FastifyInstance;
/** Boris owns the space. Alice may comment in it, Emil edit, Victor read; Olga isn't in it, Greta has one item, Lena one page. */
const browsers = {} as Record<Name, Client>;
const devices = {} as Record<Name, TokenPair>;
let team: string;
let page: string;
let item: string;
let photo: Buffer;

const multipart = (name: string, content: Buffer, type: string) => {
  const mark = "----device-test";
  const head = `--${mark}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`;
  return { payload: Buffer.concat([Buffer.from(head), content, Buffer.from(`\r\n--${mark}--\r\n`)]), headers: { "content-type": `multipart/form-data; boundary=${mark}` } };
};
const ok = <T = any>(res: LightMyRequestResponse, status?: number): T => {
  if (status === undefined) expect(res.statusCode, res.body).toBeLessThan(300);
  else expect(res.statusCode, res.body).toBe(status);
  return res.json();
};
const anon = () => new Client(app);
const read = (who: Name | TokenPair, url: string, headers = {}) =>
  anon().request("GET", prefix + url, undefined, { ...bearer((typeof who === "string" ? devices[who] : who).access_token), ...headers });
const send = async (who: Name | TokenPair, ...commands: MobilePersonalCommand[]) => {
  const token = (typeof who === "string" ? devices[who] : who).access_token;
  const body = { incarnation: mobileGeneration(app.db), commands };
  return mobileCommandResultsSchema.parse(ok(await anon().post(prefix + "/commands", body, bearer(token)))).outcomes;
};
const reaction = (id: string, sign: ReactionSign = "thumbs_up", given = true, commandId = uuidAt()) => edit("comment.react", { id, sign, given }, {}, commandId);
const give = async (who: Name, id: string, sign?: ReactionSign, given?: boolean) => (await send(who, reaction(id, sign, given)))[0]!;
const say = async (on = page, by: Name = "Boris", files?: string[]) =>
  ok<{ thread: CommentThread }>(await browsers[by].post(`/api/pages/${on}/comments`, { body: files ? "" : "Shall we?", files })).thread.comments[0]!;
const upload = async (name: string, bytes: Buffer, type: string, on = page) => {
  const body = multipart(name, bytes, type);
  return ok<{ file: CommentFile }>(await browsers.Boris.request("POST", `/api/pages/${on}/comments/files`, body.payload, body.headers)).file;
};
const pageOf = async (who: Name | TokenPair, id = page) =>
  mobilePersonalCommentPageResult.parse(ok(await read(who, `/comments/page?id=${id}&incarnation=${mobileGeneration(app.db)}`)));
const shown = async (who: Name, id: string, on = page) => (await pageOf(who, on)).threads.flatMap(({ comments }) => comments).find((comment) => comment.id === id);
const signs = async (who: Name, id: string, on = page) => (await shown(who, id, on))?.reactions?.map(({ sign, people }) => [sign, ...people.map(({ name }) => name)]);
const given = (id: string) => app.db.select().from(commentReactions).where(eq(commentReactions.commentId, id)).all().map(({ sign }) => sign);
const refused = { outcome: "refused", reason: "no_permission" };

beforeAll(async () => {
  app = await makeApp();
  browsers.Boris = await setupAdmin(app);
  for (const name of names.slice(1))
    browsers[name] = await inviteUser(app, browsers.Boris, { name, email: `${name}@example.com`, password: `${name}-password`, locale: "en" });
  team = ok(await browsers.Boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  for (const [name, role] of [["Alice", "commenter"], ["Emil", "editor"], ["Victor", "viewer"]] as const)
    ok(await browsers.Boris.put(`/api/workspaces/${team}/members`, { userId: await browsers[name].id(), role }));
  page = await browsers.Boris.createPage(team, "Agenda");
  const database = ok(await browsers.Boris.post("/api/databases", { workspaceId: team, title: "Tasks" })).database.id;
  item = ok(await browsers.Boris.post(`/api/databases/${database}/rows`, { title: "One" })).row.id;
  ok(await browsers.Boris.put(`/api/pages/${item}/shares`, { userId: await browsers.Greta.id(), role: "commenter" }));
  for (const name of names) devices[name] = await signInDevice(anon(), browsers[name]);
  photo = await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#4080c0", noise: { type: "gaussian", mean: 120, sigma: 40 } } })
    .png()
    .toBuffer();
});
afterEach(() => {
  vi.mocked(commentLists.listComments).mockReset();
  vi.mocked(variants.imageVariant).mockReset();
});
afterAll(async () => {
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

/** Hides one comment, as a later rule about who is given which comments will. */
async function hide(id: string) {
  const { listComments } = await vi.importActual<typeof commentLists>("../src/comments.js");
  vi.mocked(commentLists.listComments).mockImplementation((db, asked) => listComments(db, asked).filter(({ row }) => row.id !== id));
}

describe("reactions on a device", () => {
  it("come with their comment, with who gave them, and only if there are any", async () => {
    const [bare, comment] = [await say(), await say()];
    ok(await browsers.Alice.put(`/api/comments/${comment.id}/reactions/heart`, {}));
    ok(await browsers.Boris.put(`/api/comments/${comment.id}/reactions/heart`, {}));
    ok(await browsers.Emil.put(`/api/comments/${comment.id}/reactions/thumbs_up`, {}));
    for (const who of ["Boris", "Victor"] as const) expect(await signs(who, comment.id)).toEqual([["thumbs_up", "Emil"], ["heart", "Alice", "Boris"]]);
    expect(await shown("Victor", bare.id)).not.toHaveProperty("reactions");
    const frames = mobilePersonalPageSchema.parse(ok(await anon().post(prefix + "/snapshot", { limit: 200 }, bearer(devices.Boris.access_token)))).changes;
    const frame = frames.flatMap((change) => (change.op === "upsert" && change.frame.kind === "comment" && change.frame.id === comment.id ? [change.frame] : []))[0];
    expect(frame?.value.reactions?.map(({ sign }) => sign)).toEqual(["thumbs_up", "heart"]);
  });

  it("make the comments of the page new when they are given, taken back, and when somebody who gave one is renamed", async () => {
    const comment = await say(page, "Boris");
    let { sequence } = await pageOf("Victor");
    const other = await browsers.Boris.createPage(team, "Other");
    let { sequence: untouched } = await pageOf("Victor", other);
    const changed = async () => {
      const pages = [{ id: page, sequence }, { id: other, sequence: untouched }];
      const res = ok(await anon().post(prefix + "/comments/pages", { incarnation: mobileGeneration(app.db), pages }, bearer(devices.Victor.access_token)));
      for (const head of res.changed) {
        if (head.id === page) sequence = head.sequence;
        else untouched = head.sequence;
      }
      return res.changed.map(({ id }: { id: string }) => id);
    };
    expect(await changed()).toEqual([]);
    ok(await browsers.Alice.put(`/api/comments/${comment.id}/reactions/heart`, {}));
    expect(await changed()).toEqual([page]);
    // The same again changes nothing.
    ok(await browsers.Alice.put(`/api/comments/${comment.id}/reactions/heart`, {}));
    expect(await changed()).toEqual([]);
    // She wrote nothing here, she only reacted.
    app.db.update(users).set({ name: "Alicia" }).where(eq(users.id, await browsers.Alice.id())).run();
    expect(await changed()).toContain(page);
    expect(await signs("Victor", comment.id)).toEqual([["heart", "Alicia"]]);
    app.db.update(users).set({ name: "Alice" }).where(eq(users.id, await browsers.Alice.id())).run();
    await changed();
    ok(await browsers.Alice.delete(`/api/comments/${comment.id}/reactions/heart`));
    expect(await changed()).toEqual([page]);
    expect(await signs("Victor", comment.id)).toBeUndefined();
  });

  it("are given and taken back by command, seen in the browser", async () => {
    const comment = await say();
    expect(await give("Alice", comment.id, "party")).toMatchObject({ outcome: "applied", target: { id: comment.id, fields: {} } });
    const { threads } = ok<{ threads: CommentThread[] }>(await browsers.Victor.get(`/api/pages/${page}/comments`));
    expect(threads.flatMap(({ comments }) => comments).find(({ id }) => id === comment.id)?.reactions).toMatchObject([{ sign: "party", people: [{ name: "Alice" }] }]);
    expect(await give("Alice", comment.id, "party")).toMatchObject({ outcome: "applied" });
    expect(given(comment.id)).toEqual(["party"]);
    expect(await give("Alice", comment.id, "party", false)).toMatchObject({ outcome: "applied" });
    expect(await give("Alice", comment.id, "party", false)).toMatchObject({ outcome: "applied" });
    expect(given(comment.id)).toEqual([]);
  });

  it("count once when the answer was lost, also after another sign-in, and then don't come back once taken back", async () => {
    const comment = await say();
    const command = reaction(comment.id, "rocket");
    expect(await send("Alice", command)).toMatchObject([{ outcome: "applied" }]);
    expect(await send("Alice", command)).toMatchObject([{ outcome: "applied" }]);
    expect(given(comment.id)).toEqual(["rocket"]);
    ok(await browsers.Alice.delete(`/api/comments/${comment.id}/reactions/rocket`));
    const again = await signInDevice(anon(), browsers.Alice);
    for (const device of [devices.Alice, again]) expect(await send(device, command)).toMatchObject([{ outcome: "applied" }]);
    expect(given(comment.id)).toEqual([]);
    // Its id is spent: another reaction under it isn't given.
    const other = reaction(comment.id, "heart", true, command.id);
    for (const device of [devices.Alice, again]) expect(await send(device, other)).toMatchObject([{ outcome: "refused", reason: "id_reused" }]);
    expect(given(comment.id)).toEqual([]);
  });

  it("take what commenting takes, and every refusal is the one for a comment that isn't there", async () => {
    const [comment, onItem] = [await say(), await say(item)];
    for (const who of ["Boris", "Alice", "Emil"] as const) expect(await give(who, comment.id), who).toMatchObject({ outcome: "applied" });
    expect(await give("Greta", onItem.id)).toMatchObject({ outcome: "applied" });
    const plain = ({ id: _, ...outcome }: { id: string }) => outcome;
    for (const who of ["Victor", "Olga", "Greta", "Lena"] as const) {
      const none = plain(await give(who, GONE));
      expect(none).toMatchObject(refused);
      for (const on of [comment.id, ...(who === "Greta" ? [] : [onItem.id])]) expect(plain(await give(who, on)), who).toEqual(none);
    }
    expect(given(comment.id)).toHaveLength(3);
    expect(given(onItem.id)).toHaveLength(1);
  });

  it("can't be given once the comment is withheld, the page is in the trash or access was lost, nor learned of by sending again", async () => {
    const other = await browsers.Boris.createPage(team, "For Lena");
    const lena = await browsers.Lena.id();
    ok(await browsers.Boris.put(`/api/pages/${other}/shares`, { userId: lena, role: "commenter" }));
    const comment = await say(other);
    const first = reaction(comment.id);
    expect(await send("Lena", first)).toMatchObject([{ outcome: "applied" }]);

    await hide(comment.id);
    expect(await send("Lena", first, reaction(comment.id, "heart"))).toMatchObject([refused, refused]);
    vi.mocked(commentLists.listComments).mockReset();
    expect(await send("Lena", first)).toMatchObject([{ outcome: "applied" }]);

    ok(await browsers.Boris.put(`/api/pages/${other}/shares`, { userId: lena, role: "viewer" }));
    expect(await send("Lena", first, reaction(comment.id, "heart"))).toMatchObject([refused, refused]);
    ok(await browsers.Boris.delete(`/api/pages/${other}/shares/${lena}`));
    expect(await send("Lena", first, reaction(comment.id, "heart"))).toMatchObject([refused, refused]);

    ok(await browsers.Boris.delete(`/api/pages/${other}`));
    expect(await give("Boris", comment.id)).toMatchObject(refused);
    expect(given(comment.id)).toEqual(["thumbs_up"]);
  });

  it("can be given on a locked page, as in the browser", async () => {
    const locked = await browsers.Boris.createPage(team, "Locked");
    const comment = await say(locked);
    ok(await browsers.Boris.patch(`/api/pages/${locked}`, { locked: true }));
    expect(await give("Alice", comment.id)).toMatchObject({ outcome: "applied" });
  });

  it("are one of the twelve signs, and a comment that is none's version", async () => {
    const comment = await say();
    const raw = (payload: object, base = {}) =>
      anon().post(
        prefix + "/commands",
        { incarnation: mobileGeneration(app.db), commands: [{ id: uuidAt(), type: "comment.react", payload, base, dependsOn: [] }] },
        bearer(devices.Alice.access_token),
      );
    for (const sign of ["👍", "constructor", "__proto__", ""]) expect((await raw({ id: comment.id, sign, given: true })).statusCode).toBe(400);
    for (const extra of [{ userId: GONE }, { pageId: page }]) expect((await raw({ id: comment.id, sign: "heart", given: true, ...extra })).statusCode).toBe(400);
    expect(given(comment.id)).toEqual([]);
  });
});

describe("a picture or file of a comment on a device", () => {
  const file = (id: string, w?: number) => `/comments/file?id=${id}${w ? `&w=${w}` : ""}`;

  it("comes small for a list, whole or in parts as it was added, and is never kept by anything between", async () => {
    const picture = await upload("Plan.png", photo, "image/png");
    const text = await upload("Notes.txt", Buffer.from("<script>alert(1)</script>"), "text/plain");
    await say(page, "Boris", [picture.id, text.id]);
    const small = await read("Victor", file(picture.id, 640));
    expect(small.headers).toMatchObject({ "content-type": "image/webp", "cache-control": "private, no-store" });
    expect((await sharp(small.rawPayload).metadata()).width).toBe(640);
    const whole = await read("Victor", file(picture.id));
    expect(whole.rawPayload.equals(photo)).toBe(true);
    expect(whole.headers["cache-control"]).toBe("private, no-store");
    const part = await read("Victor", file(picture.id), { range: "bytes=10-19", "if-range": `"${picture.id}"` });
    expect([part.statusCode, part.headers["content-range"]]).toEqual([206, `bytes 10-19/${photo.length}`]);
    expect(part.rawPayload.equals(photo.subarray(10, 20))).toBe(true);
    // Anything but a picture is only ever a file to be saved.
    const saved = await read("Victor", file(text.id, 640));
    expect(saved.headers).toMatchObject({ "content-type": "application/octet-stream", "x-content-type-options": "nosniff" });
    expect(saved.headers["content-disposition"]).toMatch(/^attachment/);
  });

  it("is only for who is given its comment, and otherwise answers as if it weren't there", async () => {
    const other = await browsers.Boris.createPage(team, "For Lena, with a picture");
    const lena = await browsers.Lena.id();
    ok(await browsers.Boris.put(`/api/pages/${other}/shares`, { userId: lena, role: "viewer" }));
    const [onPage, onItem, onOther] = [
      await upload("Secret one.png", photo, "image/png"),
      await upload("Secret two.png", photo, "image/png", item),
      await upload("Secret three.png", photo, "image/png", other),
    ];
    await say(page, "Boris", [onPage.id]);
    await say(item, "Boris", [onItem.id]);
    const comment = await say(other, "Boris", [onOther.id]);
    for (const w of [undefined, 640]) {
      const opens = async (who: Name, id: string) => (await read(who, file(id, w))).statusCode === 200;
      const closed = async (who: Name, id: string) => {
        const [there, none] = [await read(who, file(id, w)), await read(who, file(GONE, w))];
        expect([there.statusCode, there.body, there.headers["content-length"]]).toEqual([404, none.body, none.headers["content-length"]]);
      };
      for (const who of ["Boris", "Alice", "Emil", "Victor"] as const) expect(await opens(who, onPage.id), who).toBe(true);
      expect(await opens("Greta", onItem.id)).toBe(true);
      expect(await opens("Lena", onOther.id)).toBe(true);
      for (const id of [onPage.id, onItem.id]) for (const who of ["Olga", "Lena"] as const) await closed(who, id);
      for (const id of [onPage.id, onOther.id]) await closed("Greta", id);
      await hide(comment.id);
      await closed("Lena", onOther.id);
      vi.mocked(commentLists.listComments).mockReset();
    }
    // A file that still waits for its comment is its writer's.
    const waiting = await upload("Waiting.png", photo, "image/png");
    expect((await read("Boris", file(waiting.id))).statusCode).toBe(200);
    expect((await read("Emil", file(waiting.id))).statusCode).toBe(404);
    // An attachment of the page isn't a file of a comment.
    const body = multipart("Of the page.txt", Buffer.from("page"), "text/plain");
    const attached = ok(await browsers.Boris.request("POST", `/api/pages/${page}/attachments`, body.payload, body.headers));
    expect((await read("Boris", file(attached.attachment?.id ?? attached.id))).statusCode).toBe(404);
    ok(await browsers.Boris.delete(`/api/pages/${other}`));
    for (const who of ["Lena", "Boris"] as const) expect((await read(who, file(onOther.id))).statusCode).toBe(404);
  });

  it("isn't sent to somebody who lost it while its small copy was made", async () => {
    const other = await browsers.Boris.createPage(team, "Lost meanwhile");
    const lena = await browsers.Lena.id();
    ok(await browsers.Boris.put(`/api/pages/${other}/shares`, { userId: lena, role: "viewer" }));
    const picture = await upload("Lost.png", photo, "image/png", other);
    await say(other, "Boris", [picture.id]);
    const { imageVariant } = await vi.importActual<typeof variants>("../src/image-variants.js");
    vi.mocked(variants.imageVariant).mockImplementationOnce(async (...args) => {
      const copy = await imageVariant(...args);
      ok(await browsers.Boris.delete(`/api/pages/${other}/shares/${lena}`));
      return copy;
    });
    const res = await read("Lena", file(picture.id, 640));
    expect([res.statusCode, res.headers["content-type"]]).toEqual([404, "application/json; charset=utf-8"]);
  });

  it("takes a device's sign-in, and no other question", async () => {
    const picture = await upload("Plan.png", photo, "image/png");
    await say(page, "Boris", [picture.id]);
    expect((await anon().request("GET", prefix + file(picture.id))).statusCode).toBe(401);
    for (const query of ["", "?id=", `?id=${picture.id}&w=wide`, `?id=${picture.id}&download=1`]) expect((await read("Boris", "/comments/file" + query)).statusCode).toBe(400);
  });
});

it("tells devices of the reactions that were given before their server had this, once", async () => {
  const [withOne, without] = [await browsers.Boris.createPage(team, "Reacted"), await browsers.Boris.createPage(team, "Quiet")];
  const comment = await say(withOne);
  await say(without);
  ok(await browsers.Alice.put(`/api/comments/${comment.id}/reactions/eyes`, {}));
  const dir = fileURLToPath(new URL("../migrations/mobile", import.meta.url));
  const file = path.join(app.config.dataDir, "before-reactions.db");
  (app.db.$client as Database.Database).prepare("VACUUM INTO ?").run(file);
  const db = new Database(file);
  try {
    // As it was the day before: 0040 not there, nor what it made.
    const [identity] = /CREATE TRIGGER mobile_personal_comment_identity_update[\s\S]*?\nEND;/.exec(fs.readFileSync(path.join(dir, "0013_s11_personal.sql"), "utf8"))!;
    db.exec(`DROP TRIGGER mobile_personal_reactions_insert; DROP TRIGGER mobile_personal_reactions_delete;
      DROP TRIGGER mobile_personal_comment_identity_update; ${identity}
      DELETE FROM _nibloft_mobile_migrations WHERE tag = '0040_s24_comment_reactions';`);
    const state = () => {
      const head = (id: string) => db.prepare("SELECT seq FROM mobile_personal_comment_heads WHERE page_id = ?").pluck().get(id) as number;
      return [db.prepare("SELECT seq FROM mobile_personal_clock").pluck().get() as number, db.prepare("SELECT replica_seq FROM mobile_personal_clock").pluck().get() as number, head(withOne), head(without)];
    };
    const moved = () => {
      const before = state();
      migrateMobile(db, dir, { strict: true });
      return state().map((value, index) => value - before[index]!);
    };
    expect([moved(), moved()]).toEqual([[1, 1, 1, 0], [0, 0, 0, 0]]);
  } finally {
    db.close();
  }
});
