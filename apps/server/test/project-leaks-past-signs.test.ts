import type { FastifyInstance } from "fastify";
import { mobilePersonalCommentPageResult, type CommentThread } from "@nibloft/shared";
import { afterAll, beforeAll, expect, it } from "vitest";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { eventDestination } from "../src/mobile/push/store.js";
import { accessReads, makeApp, usePartialDatabases } from "./helpers.js";
import { prefix } from "./mobile-personal-test-helpers.js";
import { makeLeakTracker, type LeakTracker } from "./project-leaks-data.js";
import type { Account } from "./project-leaks-matrix.js";

/** What could tell that an item has a past which somebody isn't given, without showing any of it. The past itself: `project-leaks-past.test.ts`. */
let app: FastifyInstance;
let tracker: LeakTracker;
type Json = Record<string, any>;
const ok = (answer: { statusCode: number; body: string; json(): Json }) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const later = () => new Promise((done) => setTimeout(done, 5));
beforeAll(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
}, 60_000);
afterAll(async () => {
  usePartialDatabases(false);
  await app.close();
});
const url = (id: string) => `/api/databases/${tracker.page.items}/rows/${id}`;
const make = async (title: string, project = tracker.page.b) =>
  ok(await tracker.client.O.post(`/api/databases/${tracker.page.items}/rows`, { title, values: { [tracker.column.project]: [project] } })).row.id as string;
const move = async (id: string, project: string) => {
  await later();
  ok(await tracker.client.O.patch(url(id), { values: { [tracker.column.project]: [project] } }));
  await later();
};
const say = async (by: Account, id: string, body: string, format = "plain") =>
  ok(await tracker.client[by].post(`/api/pages/${id}/comments`, { body, format })).thread as CommentThread;
const reply = async (by: Account, id: string, body: string) => ok(await tracker.client[by].post(`/api/comments/threads/${id}/replies`, { body }));
const onDevice = async (account: Account, id: string) =>
  mobilePersonalCommentPageResult.parse(
    ok(await app.inject({ url: `${prefix}/comments/page?id=${id}&incarnation=${mobileGeneration(app.db)}`, headers: await tracker.device(account) })),
  );

it("answers alike when somebody deletes their last comment in a thread, whether others are left there that they aren't given or not", async () => {
  const { client, page, share, unshare } = tracker;
  const [answered, alone] = [await make("Answered"), await make("Alone")];
  share("G", page.b, "commenter");
  const [one, two] = [await say("G", answered, "Mine"), await say("G", alone, "Mine")];
  await reply("O", one.id, "HIDDEN answer");
  unshare("G", page.b);
  for (const id of [answered, alone]) await move(id, page.a);
  const [first, second] = [await client.G.delete(`/api/comments/${one.comments[0]!.id}`), await client.G.delete(`/api/comments/${two.comments[0]!.id}`)];
  expect([second.statusCode, second.body]).toEqual([200, '{"thread":null}']);
  expect([first.statusCode, first.body]).toEqual([second.statusCode, second.body]);
});

it("lets somebody with full access to a project delete comments on it, not on its items, and says nothing of those they aren't given", async () => {
  const { client, page, share, unshare } = tracker;
  const id = await make("Answered by others");
  const old = await say("O", id, "HIDDEN question");
  const gone = await say("O", id, "HIDDEN and deleted");
  await move(id, page.a);
  const answer = ok(await client.O.post(`/api/comments/threads/${old.id}/replies`, { body: "Since then" })).thread.comments[1].id as string;
  const [first, second] = [(await say("O", page.a, "On the project")).comments[0]!.id, (await say("O", page.a, "Again")).comments[0]!.id];
  unshare("G", page.a);
  share("G", page.a, "editor");
  expect((await client.G.delete(`/api/comments/${first}`)).statusCode).toBe(403);
  unshare("G", page.a);
  share("G", page.a, "full");
  for (const comment of [first, second]) expect(ok(await client.G.delete(`/api/comments/${comment}`))).toEqual({ thread: null });
  // Of the items a project gives an editor's rights at most, whatever it gives of itself.
  expect((await client.G.delete(`/api/comments/${answer}`)).statusCode).toBe(403);
  // Written before the item came: answered like one that never was.
  const missing = await client.G.delete("/api/comments/nothing");
  const hidden = await client.G.delete(`/api/comments/${old.comments[0]!.id}`);
  expect([hidden.statusCode, hidden.body]).toEqual([404, missing.body]);

  // Nor are they told that a comment is gone which they weren't given, though it is deleted while they read the item.
  unshare("T", page.items);
  share("T", page.items, "full");
  for (const comment of [gone.comments[0]!.id, answer]) ok(await client.T.delete(`/api/comments/${comment}`));
  const deleted = async (account: Account) =>
    (ok(await client[account].get(`/api/pages/${id}/activity?filter=comments`)).entries as Json[]).filter(({ kind }) => kind === "comment.deleted").length;
  expect([await deleted("G"), await deleted("O")]).toEqual([1, 2]);
  for (const [account, on, role] of [
    ["G", page.a, "commenter"],
    ["T", page.items, "viewer"],
  ] as const) {
    unshare(account, on);
    share(account, on, role);
  }
});

it("doesn't tell a device that an older thread was resolved and opened again before", async () => {
  const { client, page } = tracker;
  const clocks: string[][] = [];
  for (const reopened of [true, false]) {
    const id = await make("Reopened");
    const thread = await say("O", id, "HIDDEN question");
    if (reopened) for (const resolved of [true, false]) ok(await client.O.post(`/api/comments/threads/${thread.id}/resolve`, { resolved }));
    await move(id, page.a);
    await reply("O", thread.id, "Since then");
    const { target } = (await onDevice("E", id)).threads[0]!;
    clocks.push([target!.revision.split(".")[0]!, target!.fields.resolved!.revision.split(".")[0]!]);
  }
  expect(clocks).toEqual([
    ["0", "0"],
    ["0", "0"],
  ]);
});

it("counts no notice about a comment from before that named them after the item came", async () => {
  const { client, page, ids, share, unshare } = tracker;
  share("V", page.b, "viewer");
  const id = await make("Named later");
  const thread = await say("O", id, "HIDDEN");
  await move(id, page.a);
  ok(await client.O.patch(`/api/comments/${thread.comments[0]!.id}`, { body: `HIDDEN <@${ids.V}>`, format: "markdown" }));
  const numbers = async () => [
    ok(await client.V.get("/api/notices/count")).unread,
    ok(await client.V.get("/api/notices?list=open")).groups.length,
    ok(await app.inject({ method: "POST", url: `${prefix}/snapshot`, payload: { limit: 200, reminderBadge: true }, headers: await tracker.device("V") }))
      .reminderBadge,
  ];
  expect(await numbers()).toEqual([1, 1, 1]);
  unshare("V", page.b);
  expect(await numbers()).toEqual([0, 0, 0]);
});

it("does no more work the more threads there are that aren't given", async () => {
  const { client, page } = tracker;
  const [many, none] = [await make("Many"), await make("None")];
  for (let i = 0; i < 12; i++) await say("O", many, "HIDDEN");
  for (const id of [many, none]) {
    await move(id, page.a);
    await say("O", id, "Since then");
  }
  const reads = (id: string) => accessReads(app.db, async () => ok(await client.V.get(`/api/pages/${id}/comments`)));
  expect(await reads(many)).toBe(await reads(none));
  await onDevice("V", none);
  expect(await accessReads(app.db, () => onDevice("V", many))).toBe(await accessReads(app.db, () => onDevice("V", none)));
  // Nor does the feed of a device ask for the rights once more for each thread.
  const headers = await tracker.device("O");
  const feed = async () => ok(await app.inject({ method: "POST", url: `${prefix}/snapshot`, payload: { limit: 200 }, headers }));
  await feed();
  const before = await accessReads(app.db, feed);
  for (let i = 0; i < 12; i++) await say("O", none, "More");
  expect(await accessReads(app.db, feed)).toBe(before);
});

it("sends no push that waited while the item went away and came back", async () => {
  const { page, ids } = tracker;
  const id = await make("Away and back", page.a);
  await say("O", id, `Hello <@${ids.V}>`, "markdown");
  const sqlite = app.db.$client;
  const mention = "a mention in the text";
  sqlite
    .prepare("INSERT INTO page_mentions (id, page_id, mention_id, user_id, actor_id, excerpt, created_at) VALUES (?, ?, 'one', ?, ?, '', ?)")
    .run(mention, id, ids.V, ids.O, Date.now());
  const notice = sqlite.prepare("SELECT n.id FROM comment_notifications n ORDER BY n.rowid DESC LIMIT 1").pluck().get() as string;
  const waiting = () =>
    [
      { kind: "mention", source: "comment", source_id: notice },
      { kind: "mention", source: "page_mention", source_id: mention },
    ].map((event) => !!eventDestination(app.db, { ...event, user_id: ids.V, source_version: 0, again: 0 } as never, true));
  expect(waiting()).toEqual([true, true]);
  await move(id, page.b);
  expect(waiting()).toEqual([false, false]);
  await move(id, page.a);
  expect(waiting()).toEqual([false, false]);
});

it("tells a device of the first answer it is given in an older thread as of a new comment, like the history", async () => {
  const { client, page, ids } = tracker;
  const id = await make("Answered since");
  const thread = await say("O", id, "HIDDEN question");
  await move(id, page.a);
  for (const words of ["First", "Second"])
    ok(await client.O.post(`/api/comments/threads/${thread.id}/replies`, { body: `${words} <@${ids.V}>`, format: "markdown" }));
  const kinds = async (account: Account) => {
    const answer = ok(await app.inject({ method: "POST", url: `${prefix}/snapshot`, payload: { limit: 200 }, headers: await tracker.device(account) }));
    const frames = (answer.changes as Json[]).flatMap(({ frame }) => (frame?.kind === "event" && frame.pageId === id ? [frame.value.kind] : []));
    return frames.filter((kind) => kind !== "mention").sort();
  };
  expect(await kinds("V")).toEqual(["new_comment", "reply"]);
  expect(await kinds("O")).toEqual(["new_comment", "reply", "reply"]);
});
