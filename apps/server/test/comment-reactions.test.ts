// Reactions to comments: one of each sign by each person, given and taken back by whoever may comment, seen by whoever is
// given the comment. Its author is told once of all of them, and never of one that was taken back.
import type { ServerResponse } from "node:http";
import type { CommentThread, Notice, NoticeGroup } from "@nibloft/shared";
import { COMMENT_REACTIONS } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as commentLists from "../src/comments.js";
import { commentReactions, comments, notifications, pages, users } from "../src/db/schema.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

vi.mock("../src/comments.js", { spy: true });

const GONE = "00000000-0000-4000-8000-000000000000";
let app: FastifyInstance;
/** Owns the space; Alice and Carl may comment on its pages, Victor may read them, Olga isn't in it. */
let boris: Client;
let alice: Client;
let carl: Client;
let victor: Client;
let olga: Client;
let team: string;
let page: string;
let mails: { to: string; subject: string; text: string }[];

const ok = <T = any>(res: LightMyRequestResponse, status = 200): T => {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
};
const say = async (body = "Shall we move the date?", by = alice, on = page) => ok<{ thread: CommentThread }>(await by.post(`/api/pages/${on}/comments`, { body })).thread.comments[0]!;
const give = (comment: { id: string }, sign = "thumbs_up", by = boris) => by.put(`/api/comments/${comment.id}/reactions/${sign}`, {});
const take = (comment: { id: string }, sign = "thumbs_up", by = boris) => by.delete(`/api/comments/${comment.id}/reactions/${sign}`);
const reactions = (res: LightMyRequestResponse) =>
  ok<{ thread: CommentThread }>(res).thread.comments[0]!.reactions.map(({ sign, people }) => [sign, ...people.map(({ name }) => name)]);
const listed = async (by: Client, on = page) =>
  ok<{ threads: CommentThread[] }>(await by.get(`/api/pages/${on}/comments`)).threads.map(({ comments }) => comments.map((comment) => comment.reactions.map(({ sign, people }) => [sign, people.length])));
const rows = () => app.db.select().from(commentReactions).all();
/** The wait of five minutes is over. */
const wait = async () => {
  await app.eventDelivery.idle();
  await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
  await app.eventDelivery.idle();
  await app.mailer.idle();
};
const inbox = async (by = alice): Promise<Notice[]> => ok<{ groups: NoticeGroup[] }>(await by.get("/api/notices")).groups.flatMap(({ notices }) => notices);
const unread = async (by = alice) => ok(await by.get("/api/notices/count")).unread as number;
const waiting = () => app.db.select().from(notifications).all().length;

beforeEach(async () => {
  mails = [];
  app = await makeApp(undefined, {}, { mailSender: async (mail) => void mails.push(mail) });
  boris = await setupAdmin(app);
  ok(await boris.put("/api/admin/mail", { provider: "smtp", from: "Nibloft <nibloft@example.com>", smtp: { host: "127.0.0.1", port: 25, security: "none", user: "" } }));
  const member = (name: string) => inviteUser(app, boris, { name, email: `${name}@example.com`, password: `${name}-password`, locale: "en" });
  [alice, carl, victor, olga] = [await member("Alice"), await member("Carl"), await member("Victor"), await member("Olga")];
  team = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  for (const [who, role] of [[alice, "commenter"], [carl, "commenter"], [victor, "viewer"]] as const)
    ok(await boris.put(`/api/workspaces/${team}/members`, { userId: await who.id(), role }));
  page = await boris.createPage(team, "Agenda");
});
afterEach(async () => {
  vi.mocked(commentLists.listComments).mockReset();
  await app.close();
});

describe("a reaction", () => {
  it("counts once for each person and sign, is shown to every reader with who gave it, and can be taken back", async () => {
    const comment = await say();
    expect(comment.reactions).toEqual([]);
    expect(reactions(await give(comment, "heart"))).toEqual([["heart", "Boris"]]);
    expect(reactions(await give(comment, "thumbs_up", carl))).toEqual([["thumbs_up", "Carl"], ["heart", "Boris"]]);
    expect(reactions(await give(comment, "thumbs_up"))).toEqual([["thumbs_up", "Carl", "Boris"], ["heart", "Boris"]]);
    // Again: nothing changes.
    expect(reactions(await give(comment, "thumbs_up"))).toEqual([["thumbs_up", "Carl", "Boris"], ["heart", "Boris"]]);
    for (const reader of [alice, boris, victor]) expect(await listed(reader)).toEqual([[[["thumbs_up", 2], ["heart", 1]]]]);
    expect(reactions(await take(comment, "thumbs_up"))).toEqual([["thumbs_up", "Carl"], ["heart", "Boris"]]);
    expect(reactions(await take(comment, "thumbs_up"))).toEqual([["thumbs_up", "Carl"], ["heart", "Boris"]]);
    // One's own comment can have one's own.
    expect(reactions(await give(comment, "eyes", alice))).toEqual([["thumbs_up", "Carl"], ["heart", "Boris"], ["eyes", "Alice"]]);
  });

  it("is one of twelve signs, the first a thumb up", async () => {
    expect(Object.keys(COMMENT_REACTIONS)).toHaveLength(12);
    expect(Object.values(COMMENT_REACTIONS)[0]).toBe("👍");
    const comment = await say();
    for (const sign of ["👍", "thumbs", "constructor", "__proto__", "thumbs_up%20", "a".repeat(500)])
      expect((await give(comment, encodeURIComponent(sign))).statusCode, sign).toBeGreaterThanOrEqual(400);
    expect(rows()).toEqual([]);
  });

  it("needs what commenting needs: a viewer may only see them, others are told that there is no such comment", async () => {
    const comment = await say();
    ok(await give(comment));
    for (const send of [give, take]) {
      expect((await send(comment, "thumbs_up", victor)).statusCode).toBe(403);
      expect((await send(comment, "thumbs_up", new Client(app))).statusCode).toBe(401);
      const [hidden, missing] = [await send(comment, "thumbs_up", olga), await send({ id: GONE }, "thumbs_up", olga)];
      expect([hidden.statusCode, hidden.body]).toEqual([404, missing.body]);
    }
    expect(rows()).toHaveLength(1);
    // The lock is on the page, not on what is said about it.
    ok(await boris.patch(`/api/pages/${page}`, { locked: true }));
    ok(await give(comment, "party", carl));
    ok(await take(comment, "party", carl));
    ok(await boris.delete(`/api/pages/${page}`));
    expect((await give(comment, "party", carl)).statusCode).toBe(404);
  });

  it("can only be given to a comment that one is given", async () => {
    const comment = await say();
    const { listComments } = await vi.importActual<typeof commentLists>("../src/comments.js");
    vi.mocked(commentLists.listComments).mockImplementation((db, asked) => listComments(db, asked).filter(({ row }) => row.id !== comment.id));
    const none = await give({ id: GONE }, "thumbs_up", carl);
    for (const who of [carl, victor]) {
      const res = await give(comment, "thumbs_up", who);
      expect([res.statusCode, res.body]).toEqual([404, none.body]);
    }
    expect(rows()).toEqual([]);
  });

  it("goes with its comment, its page and the person", async () => {
    const [first, second, third] = [await say("One"), await say("Two"), await say("Three", carl)];
    for (const comment of [first, second, third]) ok(await give(comment));
    ok(await give(third, "heart", alice));
    ok(await alice.delete(`/api/comments/${first.id}`));
    expect(rows().map(({ commentId }) => commentId)).not.toContain(first.id);
    app.db.delete(users).where(eq(users.id, await alice.id())).run();
    expect(rows()).toMatchObject([{ commentId: third.id, sign: "thumbs_up" }]);
    app.db.delete(pages).where(eq(pages.id, page)).run();
    expect(rows()).toEqual([]);
  });

  it("is shown at once to whoever has the page open, also when it is taken back, and tells its author of the notice", async () => {
    const comment = await say();
    /** What an open tab of this person is told. */
    const tab = async (by: Client) => {
      const told: { type: string }[] = [];
      app.liveEvents.connect(await by.id(), { write: (chunk: string) => void told.push(JSON.parse(chunk.replace(/^data: /, ""))), end() {} } as unknown as ServerResponse);
      return told;
    };
    app.liveEvents.flush();
    const [author, reader, stranger] = [await tab(alice), await tab(victor), await tab(olga)];
    for (const change of [give, take]) {
      ok(await change(comment));
      app.liveEvents.flush();
      expect(author.splice(0).map(({ type }) => type).sort()).toEqual(["comments", "notices"]);
      expect(reader.splice(0)).toEqual([{ type: "comments", pageId: page }]);
      expect(stranger).toEqual([]);
    }
  });

  it("follows the limits of a token: its spaces, and reading only", async () => {
    const other = ok(await boris.post("/api/workspaces", { name: "Other" })).workspace.id;
    const comment = await say();
    const token = async (workspaceIds: string[], readOnly = false) =>
      ({ authorization: `Bearer ${ok(await boris.post("/api/tokens", { name: "Script", workspaceIds, readOnly, expiresInDays: 30 })).token}` });
    const url = `/api/comments/${comment.id}/reactions/thumbs_up`;
    const by = async (method: "PUT" | "DELETE", headers: Record<string, string>) => (await app.inject({ method, url, headers })).statusCode;
    const [elsewhere, reading, here] = [await token([other]), await token([team], true), await token([team])];
    for (const method of ["PUT", "DELETE"] as const) expect([await by(method, elsewhere), await by(method, reading)]).toEqual([404, 403]);
    expect(rows()).toEqual([]);
    expect([await by("PUT", here), rows().length, await by("DELETE", here), rows().length]).toEqual([200, 1, 200, 0]);
  });
});

describe("the notice", () => {
  it("is one for all reactions to a comment, only to its author, with who gave what", async () => {
    const comment = await say();
    ok(await give(comment, "thumbs_up"));
    ok(await give(comment, "party", carl));
    ok(await give(comment, "thumbs_up", carl));
    ok(await give(comment, "eyes", alice));
    expect(await inbox()).toEqual([]);
    await wait();
    const threadId = app.db.select().from(comments).where(eq(comments.id, comment.id)).get()!.threadId;
    expect(await inbox()).toMatchObject([
      {
        kind: "reaction",
        unread: true,
        comment: { threadId, excerpt: "Shall we move the date?", count: 1 },
        reactions: { people: 2, signs: [{ sign: "thumbs_up", names: ["Boris", "Carl"] }, { sign: "party", names: ["Carl"] }] },
      },
    ]);
    expect([await unread(), await unread(carl), await unread(boris), await unread(victor)]).toEqual([1, 0, 0, 0]);
    // Until it is read, more of them join it.
    ok(await give(comment, "heart"));
    await wait();
    expect((await inbox()).map(({ reactions }) => reactions!.signs.length)).toEqual([3]);
    ok(await alice.post("/api/notices/read", {}));
    ok(await give(comment, "clap"));
    await wait();
    expect((await inbox()).map(({ unread, reactions }) => [unread, reactions!.signs.map(({ sign }) => sign)])).toEqual([
      [true, ["clap"]],
      [false, ["thumbs_up", "heart", "party"]],
    ]);
  });

  it("isn't there for one that was taken back, before it was given or after", async () => {
    const comment = await say();
    ok(await give(comment));
    ok(await take(comment));
    await wait();
    expect([await inbox(), waiting(), mails]).toEqual([[], 0, []]);
    ok(await give(comment));
    ok(await give(comment, "heart", carl));
    await wait();
    ok(await take(comment));
    expect(await inbox()).toMatchObject([{ actorName: "Carl", reactions: { people: 1, signs: [{ sign: "heart", names: ["Carl"] }] } }]);
    ok(await take(comment, "heart", carl));
    expect([await inbox(), await unread()]).toEqual([[], 0]);
  });

  it("isn't given again for a sign that is taken back and given anew", async () => {
    const comment = await say();
    ok(await give(comment));
    await wait();
    ok(await alice.post("/api/notices/read", {}));
    for (let i = 0; i < 3; i++) {
      ok(await take(comment));
      ok(await give(comment));
    }
    await wait();
    expect((await inbox()).map(({ unread }) => unread)).toEqual([false]);
  });

  it("is mailed to whoever has these e-mails on and watches the page, one e-mail for all, without what was taken back", async () => {
    const comment = await say();
    ok(await give(comment, "party"));
    await wait();
    // Off unless somebody turns it on.
    expect(mails).toEqual([]);
    ok(await alice.put("/api/account/email", { watched: true }));
    ok(await alice.post("/api/notices/read", {}));
    ok(await give(comment, "heart"));
    await wait();
    // Nor from a page that they don't watch.
    expect(mails).toEqual([]);
    ok(await alice.put(`/api/pages/${page}/watch`, { watching: true }));
    ok(await alice.post("/api/notices/read", {}));
    ok(await give(comment, "thumbs_up"));
    ok(await give(comment, "thumbs_up", carl));
    ok(await give(comment, "clap", carl));
    ok(await take(comment, "clap", carl));
    await wait();
    expect(mails.map(({ to }) => to)).toEqual(["Alice@example.com".toLowerCase()]);
    expect(mails[0]!.subject).toContain("2 people reacted to your comment");
    expect(mails[0]!.text).toContain("👍 Boris, Carl\nShall we move the date?");
    expect(mails[0]!.text).not.toContain("👏");
    // One that joins an unread notice sends no second e-mail.
    ok(await give(comment, "rocket", carl));
    await wait();
    expect(mails).toHaveLength(1);
  });

  it("isn't there for whoever can't read the page any more, nor once the comment is gone", async () => {
    const [first, second] = [await say("One"), await say("Two")];
    ok(await give(first));
    ok(await give(second));
    await wait();
    expect(await unread()).toBe(2);
    ok(await alice.delete(`/api/comments/${first.id}`));
    expect(await unread()).toBe(1);
    ok(await boris.delete(`/api/workspaces/${team}/members/${await alice.id()}`));
    expect([await inbox(), await unread()]).toEqual([[], 0]);
    // Nothing is kept for later either.
    const before = waiting();
    ok(await give(second, "heart"));
    expect(waiting()).toBe(before);
  });
});
