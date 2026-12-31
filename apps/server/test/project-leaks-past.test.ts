import { randomUUID } from "node:crypto";
import {
  mobileCommandResultsSchema,
  mobilePersonalCommentPageResult,
  mobilePersonalPageSchema,
  type CommentNotification,
  type CommentThread,
  type MobilePersonalCommand,
  type NoticesAnswer,
  type PageVersion,
} from "@nibloft/shared";
import type { ActivityPage } from "@nibloft/shared/activity";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createApiToken } from "../src/api-tokens.js";
import { eventForPerson } from "../src/event-readers.js";
import { eventDestination, type PushEvent } from "../src/mobile/push/store.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { readContent, writeContent } from "../src/collab.js";
import { documentPageLabels } from "../src/item-links.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { findTasks, taskText } from "../src/tasks.js";
import { insertUser } from "../src/users.js";
import { told } from "./activity-text.js";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { edit, prefix, uuidAt } from "./mobile-personal-test-helpers.js";
import { bearer } from "./mobile-session-helpers.js";
import { makeLeakTracker, searched, SECRET, withoutTrace, type LeakTracker } from "./project-leaks-data.js";
import { matrix, type Account } from "./project-leaks-matrix.js";
import { body, line as paragraph, text, titled } from "./stored-links.js";

/**
 * What came before an item was in somebody's project: its versions, its comments with their files and reactions, and what tells
 * of them, in the browser, on a device, with an API token and through an assistant. Also the texts of items, who has access, the
 * activity of a token, tasks and people. In a file of its own, as it moves items and shares.
 */

let app: FastifyInstance;
let tracker: LeakTracker;
type Json = Record<string, any>;

const ok = (answer: LightMyRequestResponse): Json => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const readers = ["G", "E", "V", "H"] as const;
const partial = [...readers, "S"] as const;
const later = () => new Promise((done) => setTimeout(done, 5));
const sqlite = () => app.db.$client;

beforeAll(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
  const { client, page, column } = tracker;
  ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.moved}`, { values: { [column.area]: null } }));
}, 60_000);
afterAll(async () => {
  usePartialDatabases(false);
  await app.close();
});
beforeEach(() => usePartialDatabases());

const tested = new Set<string>();
const line = (place: string) => {
  tested.add(place);
  return place;
};

const make = async (title: string, project: string, values: Json = {}) =>
  ok(await tracker.client.O.post(`/api/databases/${tracker.page.items}/rows`, { title, values: { [tracker.column.project]: [project], ...values } })).row
    .id as string;
const move = async (id: string, project: string) => {
  await later();
  ok(await tracker.client.O.patch(`/api/databases/${tracker.page.items}/rows/${id}`, { values: { [tracker.column.project]: [project] } }));
  await later();
};
const say = async (by: Account, on: string, body: string, more: Json = {}) =>
  ok(await tracker.client[by].post(`/api/pages/${on}/comments`, { body, ...more })).thread as CommentThread;
const reply = async (by: Account, thread: string, body: string) =>
  ok(await tracker.client[by].post(`/api/comments/threads/${thread}/replies`, { body })).thread as CommentThread;
/** A version as the editor leaves one, with who edited. */
const version = (id: string, words: string, authors: string[], more: { agent?: string; restored?: number; title?: string } = {}) => {
  const made = randomUUID();
  sqlite()
    .prepare("INSERT INTO page_snapshots (id, page_id, title, content, created_at, authors, agent, restored_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(
      made,
      id,
      more.title ?? "Version",
      JSON.stringify(body(paragraph(text(words)))),
      Date.now(),
      JSON.stringify(authors),
      more.agent ?? null,
      more.restored ?? null,
    );
  return made;
};
const upload = async (by: Account, on: string, name: string) => {
  const mark = "----past";
  const payload = `--${mark}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${name}\r\n--${mark}--\r\n`;
  const headers = { "content-type": `multipart/form-data; boundary=${mark}` };
  return ok(await tracker.client[by].request("POST", `/api/pages/${on}/comments/files`, payload, headers)).file.id as string;
};

/** On a device of the account; of somebody with a part, every answer is searched. */
async function device(account: Account, method: "GET" | "POST", url: string, payload?: Json, headers = {}) {
  const answer = await app.inject({ method, url, payload, headers: { ...(await tracker.device(account)), ...headers } });
  if (account !== "T" && account !== "O")
    withoutTrace(tracker, `${JSON.stringify(answer.headers)}\n${answer.body}`, `${account}: ${method} ${url} on the device`);
  return answer;
}
const send = async (account: Account, command: MobilePersonalCommand) =>
  mobileCommandResultsSchema.parse(ok(await device(account, "POST", `${prefix}/commands`, { incarnation: mobileGeneration(app.db), commands: [command] })))
    .outcomes[0]!;
/** The comments of a page as the browser gets them, and the two copies of an iPad. */
async function commentsOf(account: Account, id: string) {
  const client = account === "O" || account === "T" ? tracker.client[account] : searched(tracker, account);
  const threads = ok(await client.get(`/api/pages/${id}/comments`)).threads as CommentThread[];
  const onDevice = mobilePersonalCommentPageResult.parse(
    ok(await device(account, "GET", `${prefix}/comments/page?id=${id}&incarnation=${mobileGeneration(app.db)}`)),
  );
  const bodies = (list: { comments: { body: string }[] }[]) => list.map(({ comments }) => comments.map(({ body }) => body)).sort();
  expect(bodies(onDevice.threads), `${account}: on the device`).toEqual(bodies(threads));
  expect(onDevice.threads.map(({ id, quote, resolvedAt }) => [id, quote, resolvedAt]).sort()).toEqual(
    threads.map(({ id, quote, resolvedAt }) => [id, quote, resolvedAt]).sort(),
  );
  expect(onDevice.cursor).toBeNull();
  return { threads, bodies: bodies(threads), sequence: onDevice.sequence };
}
const snapshotOf = async (account: Account) =>
  mobilePersonalPageSchema
    .parse(ok(await device(account, "POST", `${prefix}/snapshot`, { limit: 200 })))
    .changes.flatMap((change) => (change.op === "upsert" ? [change.frame] : []));
const activityOf = async (account: Account, id: string) => {
  const client = account === "O" || account === "T" ? tracker.client[account] : searched(tracker, account);
  return (ok(await client.get(`/api/pages/${id}/activity`)) as ActivityPage).entries;
};
const versionsOf = async (account: Account, id: string) => {
  const client = account === "O" || account === "T" ? tracker.client[account] : searched(tracker, account);
  const answer = ok(await client.get(`/api/pages/${id}/history`)) as { versions: PageVersion[]; projectSince?: string };
  const there = ok(await device(account, "GET", `/api/mobile/v1/content/history?id=${id}`));
  expect(there.versions, `${account}: on the device`).toEqual(answer.versions);
  // In portions, where nothing may say that there is more.
  const last = ok(await device(account, "GET", `/api/mobile/v1/content/history?id=${id}&limit=${Math.max(answer.versions.length, 1)}`));
  expect(last.nextOffset).toBeNull();
  return answer;
};

describe(line("Text of the item: JSON, Markdown, editing session, old version"), () => {
  it("has the title of a hidden item, and of a page below one, nowhere", async () => {
    const { page, client } = tracker;
    const links = [
      [page.inB, `${SECRET} item of B`],
      [page.belowB, `${SECRET} page below B`],
      [page.plain, "Plain item"],
    ] as const;
    const content = body(paragraph(...links.flatMap(([id, title]) => [titled(id, title), titled(id, title, "pageMention"), text(" ")])));
    await writeContent(app.collab, app.db, page.inA, content);
    const old = version(page.inA, "old", []);
    sqlite().prepare("UPDATE page_snapshots SET content = ? WHERE id = ?").run(JSON.stringify(content), old);
    // What the server sends whoever opens the editor.
    const stored = sqlite().prepare("SELECT content_state FROM pages WHERE id = ?").pluck().get(page.inA) as Buffer;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, stored);
    expect(doc.getXmlFragment("default").toString()).toContain(page.inB);
    expect(doc.getXmlFragment("default").toString()).not.toMatch(/HIDDEN|Plain item/);
    expect(stored.toString("latin1")).not.toContain(SECRET);

    const urls = [`content`, `content?format=markdown`, `body`, `links`, `history/${old}`].map((path) => `/api/pages/${page.inA}/${path}`);
    for (const url of urls) {
      const whole = await client.O.get(url);
      if (whole.statusCode === 400) continue;
      if (!url.endsWith("body")) expect(whole.body, url).toContain(SECRET);
      for (const account of readers) {
        const answer = await client[account].get(url);
        expect(answer.statusCode, url).toBe(200);
        expect(answer.body, `${account}: ${url}`).not.toContain(SECRET);
        if (!url.endsWith("body")) expect(answer.body, `${account}: ${url}`).toContain("Plain item");
      }
    }
    for (const account of ["E", "V", "H"] as const) {
      const { token } = createApiToken(app.db, tracker.ids[account], {
        name: "Reads",
        workspaceIds: [tracker.workspaceId],
        readOnly: false,
        expiresInDays: null,
      });
      const payload = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_page", arguments: { pageId: page.inA } } };
      const headers = { ...bearer(token), accept: "application/json, text/event-stream" };
      const { body: said } = await app.inject({ method: "POST", url: "/mcp", headers, payload });
      expect(said).toContain("Plain item");
      expect(said).not.toContain(SECRET);
    }
    for (const account of readers) {
      const there = await app.inject({
        method: "GET",
        url: `/api/mobile/v1/content/history/version?id=${page.inA}&versionId=${old}`,
        headers: await tracker.device(account),
      });
      expect(there.statusCode).toBe(200);
      expect(there.body).toContain("Plain item");
      expect(there.body).not.toContain(SECRET);
    }
    // A text of a hidden item is unknown, however it is asked for.
    const unknown = (await client.G.get(`/api/pages/${randomUUID()}/content`)).body;
    for (const account of readers)
      for (const id of [page.inB, page.belowB, page.none]) expect((await client[account].get(`/api/pages/${id}/content`)).body).toBe(unknown);
  });
});

describe(line("The past: versions, comments"), () => {
  /** An item with a past in B, that is now in A, and what is there since. */
  async function movedItem() {
    const { page, ids, share, unshare } = tracker;
    const { a, b } = page;
    const id = await make("Moved", b);
    // Was in B for a while, and left it.
    share("G", b, "commenter");
    const quoted = { anchor: { start: "AAAA", end: "AAAA" }, quote: `${SECRET} passage` };
    const file = await upload("O", id, `${SECRET}.txt`);
    const old = await say("O", id, `${SECRET} first`, {
      ...quoted,
      files: [file],
      body: `${SECRET} first ![@](/api/comments/files/${file})`,
      format: "markdown",
    });
    ok(await tracker.client.O.put(`/api/comments/${old.comments[0]!.id}/reactions/heart`, {}));
    const answered = await say("O", id, `${SECRET} question`, quoted);
    const mine = await say("G", id, "Mine", { ...quoted, quote: "Passage of G" });
    await reply("O", mine.id, `${SECRET} to G`);
    ok(await tracker.client.O.post(`/api/comments/threads/${mine.id}/resolve`, { resolved: true }));
    await reply("G", answered.id, "Mine, too");
    unshare("G", b);
    const versions = { old: version(id, `${SECRET} text`, [ids.O], { title: `${SECRET} title` }) } as Record<"old" | "first" | "agent" | "restored", string>;
    await move(id, a);
    versions.first = version(id, "Since then", [ids.T]);
    await later();
    versions.agent = version(id, "By an agent", [ids.O], { agent: `${SECRET} agent` });
    await later();
    versions.restored = version(id, "Restored", [ids.O], { restored: 1000 });
    return { id, old, answered, mine, file, versions };
  }
  type Moved = Awaited<ReturnType<typeof movedItem>>;
  let moved: Moved;
  beforeAll(async () => {
    usePartialDatabases();
    moved = await movedItem();
  });

  it("has no version from before the item came, in any list, by its id or to restore", async () => {
    const { client, ids } = tracker;
    const { id, versions } = moved;
    expect((await versionsOf("O", id)).versions.map((one) => one.id)).toContain(versions.old);
    for (const account of readers) {
      const { versions: list, projectSince } = await versionsOf(account, id);
      expect(projectSince).toBeUndefined();
      expect(
        list.map((one) => one.id),
        account,
      ).toEqual([versions.restored, versions.agent, versions.first]);
      // Who edited before, when that one was made that was restored, and what others call their tokens.
      expect(
        list.map(({ authors, restoredFrom, agent }) => [authors.map((one) => one.id), restoredFrom, agent]),
        account,
      ).toEqual([
        [[ids.O], null, null],
        [[ids.O], null, ""],
        [[], null, null],
      ]);
      const reader = searched(tracker, account);
      const unknown = await reader.get(`/api/pages/${id}/history/${randomUUID()}`);
      const hidden = await reader.get(`/api/pages/${id}/history/${versions.old}`);
      expect([hidden.statusCode, hidden.body]).toEqual([404, unknown.body]);
      expect(ok(await reader.get(`/api/pages/${id}/history/${versions.first}`)).title).toBe("Version");
      const onDevice = (one: string) => device(account, "GET", `/api/mobile/v1/content/history/version?id=${id}&versionId=${one}`);
      const [there, missing] = [await onDevice(versions.old), await onDevice(randomUUID())];
      expect([there.statusCode, there.body]).toEqual([404, missing.body]);
      ok(await onDevice(versions.first));
    }
    const state = () => sqlite().prepare("SELECT title, content_json, updated_at FROM pages WHERE id = ?").get(id);
    const before = state();
    for (const account of ["E", "H"] as const) {
      const reader = searched(tracker, account);
      const restore = (one: string) => reader.post(`/api/pages/${id}/history/${one}/restore`);
      const [refused, unknown] = [await restore(versions.old), await restore(randomUUID())];
      expect([refused.statusCode, refused.body]).toEqual([404, unknown.body]);
      const { revision, incarnation } = ok(await device(account, "GET", `/api/mobile/v1/content/history?id=${id}`));
      const onDevice = (one: string) =>
        device(
          account,
          "POST",
          "/api/mobile/v1/content/history/restore",
          { id, versionId: one, revision },
          { "x-nibloft-generation": incarnation, "idempotency-key": uuidAt() },
        );
      const [there, missing] = [await onDevice(versions.old), await onDevice(randomUUID())];
      expect([there.statusCode, there.body]).toEqual([404, missing.body]);
      expect(state()).toEqual(before);
      ok(await onDevice(versions.first));
      sqlite()
        .prepare("DELETE FROM page_snapshots WHERE page_id = ? AND id NOT IN (SELECT value FROM json_each(?))")
        .run(id, JSON.stringify(Object.values(versions)));
      const { title, content_json, updated_at } = before as Json;
      sqlite()
        .prepare("UPDATE pages SET title = ?, content_json = ?, content_state = NULL, updated_at = ? WHERE id = ?")
        .run(title, content_json, updated_at, id);
    }
    // Its owner is told the name of a token, as before.
    expect((await versionsOf("O", id)).versions.find((one) => one.id === versions.agent)?.agent).toBe(`${SECRET} agent`);
    expect((await versionsOf("T", id)).versions.find((one) => one.id === versions.agent)?.agent).toBe(`${SECRET} agent`);
    expect((await client.O.get(`/api/pages/${id}/history/${versions.old}`)).body).toContain(SECRET);
  });

  it("has no comment from before, except somebody's own, with nothing around it", async () => {
    const { id, old, answered, mine } = moved;
    expect((await commentsOf("O", id)).bodies.flat()).toHaveLength(5);
    for (const account of ["E", "V", "H"] as const) expect((await commentsOf(account, id)).threads, account).toEqual([]);
    const { threads } = await commentsOf("G", id);
    expect(threads.map((thread) => [thread.id, thread.comments.map(({ body }) => body), thread.quote]).sort()).toEqual(
      [
        [answered.id, ["Mine, too"], ""],
        [mine.id, ["Mine"], "Passage of G"],
      ].sort(),
    );
    // That it is resolved is so now. Who did it, and when, was before.
    const { resolvedAt, resolvedByName } = threads.find((thread) => thread.id === mine.id)!;
    const since = sqlite().prepare("SELECT since FROM row_scopes WHERE row_id = ?").pluck().get(id) as number;
    expect([resolvedAt, resolvedByName]).toEqual([new Date(since).toISOString(), null]);
    const onDevice = mobilePersonalCommentPageResult.parse(
      ok(await device("G", "GET", `${prefix}/comments/page?id=${id}&incarnation=${mobileGeneration(app.db)}`)),
    );
    const { target } = onDevice.threads.find((thread) => thread.id === mine.id)!;
    expect(target!.fields.resolved!.revision.split(".").slice(0, 2).map(Number)).toEqual([since, since]);
    for (const account of readers) {
      const frames = (await snapshotOf(account)).filter((frame) => frame.pageId === id);
      const theirs = frames.flatMap((frame) => (frame.kind === "comment" ? [frame.value.body] : []));
      expect(theirs.sort(), account).toEqual(account === "G" ? ["Mine", "Mine, too"] : []);
      // Nor what happened to the others: that is told in frames of its own.
      const events = frames.flatMap((frame) => (frame.kind === "event" ? [frame.value] : []));
      const own = new Set(threads.flatMap(({ comments }) => comments.map((one) => one.id)));
      expect(
        events.every(({ commentId }) => commentId !== null && own.has(commentId!)),
        `${account}: ${JSON.stringify(events)}`,
      ).toBe(true);
      expect(frames.some((frame) => frame.kind === "thread" && frame.id === old.id)).toBe(false);
      const entries = await activityOf(account, id);
      expect(entries.filter(({ type }) => type === "comment").map(told), account).toHaveLength(account === "G" ? 2 : 0);
      expect(entries.some((entry) => entry.type === "text" && entry.agent === `${SECRET} agent`)).toBe(false);
      expect(
        entries
          .filter((entry) => entry.type === "text")
          .map(told)
          .join(),
        account,
      ).toContain("via the API");
    }
    expect((await snapshotOf("O")).filter((frame) => frame.kind === "event" && frame.pageId === id).length).toBeGreaterThan(5);
  });

  it("answers whatever names a comment, a thread or a file from before like one that never was", async () => {
    const { page } = tracker;
    const { id, old, file } = moved;
    const thread = old.id;
    const comment = old.comments[0]!.id;
    const none = randomUUID();
    const stored = () =>
      JSON.stringify(
        ["comments", "comment_threads", "comment_reactions", "comment_attachments"].map((table) => sqlite().prepare(`SELECT * FROM ${table}`).all()),
      );
    const before = stored();
    for (const account of readers) {
      const reader = searched(tracker, account);
      const { token } = createApiToken(app.db, tracker.ids[account], {
        name: "Mine",
        workspaceIds: [tracker.workspaceId],
        readOnly: false,
        expiresInDays: null,
      });
      const requests = (one: string, other: string, its: string): [string, string, Json?][] => [
        ["POST", `/api/comments/threads/${one}/replies`, { body: "Hello" }],
        ["POST", `/api/comments/threads/${one}/resolve`, { resolved: true }],
        ["PATCH", `/api/comments/${other}`, { body: "Changed" }],
        ["DELETE", `/api/comments/${other}`],
        ["PUT", `/api/comments/${other}/reactions/heart`, {}],
        ["DELETE", `/api/comments/${other}/reactions/heart`],
        ["GET", `/api/comments/files/${its}`],
        ["DELETE", `/api/comments/files/${its}`],
      ];
      const unknown = requests(none, none, none);
      for (const [i, [method, url, payload]] of requests(thread, comment, file).entries()) {
        const [theirs, missing] = [await reader.request(method, url, payload), await reader.request(method, unknown[i]![1], payload)];
        expect([theirs.statusCode, theirs.body], `${account}: ${method} ${url}`).toEqual([404, missing.body]);
        // Guests have no tokens.
        if (account === "G") continue;
        const [withToken, without] = await Promise.all(
          [url, unknown[i]![1]].map((url) => app.inject({ method: method as "GET", url, payload, headers: bearer(token) })),
        );
        expect([withToken!.statusCode, withToken!.body], `${account}: ${method} ${url} with a token`).toEqual([404, without!.body]);
      }
      const revision = `0.0.${"a".repeat(64)}.${"b".repeat(64)}`;
      const commands = (one: string, other: string): MobilePersonalCommand[] => [
        edit("comment.reply", { id: one, body: "Hello" }),
        edit("comment.resolve", { id: one, resolved: true }, { resolved: revision }),
        edit("comment.edit", { id: other, body: "Changed" }, { body: revision }),
        edit("comment.delete", { id: other }),
        edit("comment.react", { id: other, sign: "heart", given: true }),
      ];
      const missing = commands(none, none);
      for (const [i, command] of commands(thread, comment).entries()) {
        const { id: _one, ...theirs } = await send(account, command);
        const { id: _other, ...unknown } = await send(account, missing[i]!);
        expect(theirs, `${account}: ${command.type}`).toEqual(unknown);
        expect(theirs.outcome).toBe("refused");
      }
      const files = await Promise.all([file, none].map((one) => device(account, "GET", `${prefix}/comments/file?id=${one}`)));
      expect([files[0]!.statusCode, files[0]!.body]).toEqual([404, files[1]!.body]);
    }
    expect(stored()).toBe(before);
    // The same requests, by who has all of it.
    ok(await device("O", "GET", `${prefix}/comments/page?id=${id}&incarnation=${mobileGeneration(app.db)}`));
    expect((await device("O", "GET", `${prefix}/comments/file?id=${file}`)).statusCode).toBe(200);
    expect((await send("O", edit("comment.react", { id: comment, sign: "heart", given: true }))).outcome).toBe("applied");
    // What a page that only a hidden comment links to says of it.
    const linked = await say("O", moved.id, `${SECRET} [@](/page/${page.plain})`, { format: "markdown" });
    sqlite().prepare("UPDATE comments SET created_at = 1000 WHERE thread_id = ?").run(linked.id);
    sqlite().prepare("UPDATE comment_threads SET created_at = 1000 WHERE id = ?").run(linked.id);
    for (const account of readers) {
      expect((await searched(tracker, account).get(`/api/pages/${page.plain}/backlinks`)).body).not.toContain(moved.id);
      expect((await searched(tracker, account).get(`/api/pages/${moved.id}/comments/links`)).body).not.toContain(page.plain);
    }
    expect((await tracker.client.O.get(`/api/pages/${page.plain}/backlinks`)).body).toContain(moved.id);
    ok(await tracker.client.O.delete(`/api/comments/${linked.comments[0]!.id}`));
  });

  it("tells an assistant as much as the browser", async () => {
    const { ids } = tracker;
    for (const account of ["E", "V", "H", "T"] as const) {
      const { token } = createApiToken(app.db, ids[account], { name: "Assistant", workspaceIds: [tracker.workspaceId], readOnly: false, expiresInDays: null });
      const call = async (name: string, given: Json) => {
        const payload = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: given } };
        const { body } = await app.inject({
          method: "POST",
          url: "/mcp",
          headers: { ...bearer(token), accept: "application/json, text/event-stream" },
          payload,
        });
        if (account !== "T") withoutTrace(tracker, body, `${account}: ${name}`);
        return body;
      };
      const read = await call("read_comments", { pageId: moved.id });
      expect(read.includes("Mine, too"), account).toBe(account === "T");
      if (account === "T") continue;
      expect(await call("reply_to_comment", { threadId: moved.old.id, text: "Hello" })).toBe(
        await call("reply_to_comment", { threadId: randomUUID(), text: "Hello" }),
      );
      expect(await call("resolve_comment", { threadId: moved.old.id })).toBe(await call("resolve_comment", { threadId: randomUUID() }));
    }
  });

  it("shows a reply to an older thread alone, which can be answered, as its beginning", async () => {
    const { id, answered, old } = moved;
    await later();
    await reply("O", answered.id, "The answer");
    for (const account of ["E", "V", "H"] as const) {
      const { threads } = await commentsOf(account, id);
      expect(
        threads.map((thread) => [thread.id, thread.quote, thread.comments.map(({ body }) => body)]),
        account,
      ).toEqual([[answered.id, "", ["The answer"]]]);
      const frames = (await snapshotOf(account)).filter((frame) => frame.pageId === id);
      expect(JSON.stringify(frames)).not.toContain(old.id);
      const [said] = (await activityOf(account, id)).filter(({ type }) => type === "comment");
      expect(told(said!), account).toMatch(/ commented/);
    }
    // They have a part in it from before.
    expect((await activityOf("G", id)).filter(({ type }) => type === "comment").map(told)[0]).toMatch(/ replied/);
    expect((await activityOf("O", id)).filter(({ type }) => type === "comment").map(told)[0]).toMatch(/ replied/);
    // The clocks in what a device sends back begin no earlier than what it is given.
    const { threads } = mobilePersonalCommentPageResult.parse(
      ok(await device("E", "GET", `${prefix}/comments/page?id=${id}&incarnation=${mobileGeneration(app.db)}`)),
    );
    const since = sqlite().prepare("SELECT since FROM row_scopes WHERE row_id = ?").pluck().get(id) as number;
    expect(Number(threads[0]!.target!.revision.split(".")[1])).toBe(since);

    expect((await reply("E", answered.id, "Thanks")).comments.map(({ body }) => body)).toEqual(["The answer", "Thanks"]);
    expect((await send("H", edit("comment.reply", { id: answered.id, body: "From the iPad" }))).outcome).toBe("applied");
    const { target } = threads[0]!;
    expect((await send("E", edit("comment.resolve", { id: answered.id, resolved: true }, { resolved: target!.fields.resolved!.revision }))).outcome).toBe(
      "applied",
    );
    expect((await commentsOf("V", id)).threads[0]).toMatchObject({
      resolvedByName: "Account E",
      comments: [{ body: "The answer" }, { body: "Thanks" }, { body: "From the iPad" }],
    });
    // With a limit, the next portion doesn't say that there are threads that aren't told of.
    const portion = mobilePersonalCommentPageResult.parse(
      ok(await device("V", "GET", `${prefix}/comments/page?id=${id}&incarnation=${mobileGeneration(app.db)}&limit=3`)),
    );
    expect([portion.threads.length, portion.cursor]).toEqual([1, null]);
  });

  it("sends no notice of it, counts none, and tells nobody of a comment from before that is changed to name them", async () => {
    const { client, ids } = tracker;
    const { id, old } = moved;
    const noticesOf = async (account: Account) => {
      const reader = searched(tracker, account);
      const older = ok(await reader.get("/api/comments/notifications")).notifications as CommentNotification[];
      const { groups } = ok(await reader.get("/api/notices?list=open")) as NoticesAnswer;
      const { unread } = ok(await reader.get("/api/notices/count"));
      const theirs = groups.filter(({ pageId }) => pageId === id).flatMap(({ notices }) => notices);
      return {
        older: older.filter(({ pageId }) => pageId === id),
        theirs,
        count: unread as number,
        all: groups.flatMap(({ notices }) => notices).filter(({ unread }) => unread).length,
      };
    };
    // G was told of the reply in B, then.
    expect(sqlite().prepare("SELECT count(*) FROM comment_notifications WHERE user_id = ?").pluck().get(ids.G)).toBeGreaterThan(1);
    const before = await noticesOf("G");
    expect(before.older.map(({ excerpt }) => excerpt)).toEqual(expect.arrayContaining(["The answer"]));
    expect(before.older.some(({ excerpt }) => excerpt.includes("to G"))).toBe(false);
    expect(before.theirs.some(({ comment }) => comment?.excerpt.includes("to G"))).toBe(false);
    expect(before.count).toBe(before.all);
    // The number on the icon of its iPad.
    const badge = async () => ok(await device("G", "POST", `${prefix}/snapshot`, { limit: 200, reminderBadge: true })).reminderBadge as number;
    expect(await badge()).toBe(before.older.filter(({ read }) => !read).length);
    expect(await badge()).toBeGreaterThan(0);
    // Also in what its iPad keeps.
    expect(JSON.stringify((await snapshotOf("G")).filter((frame) => frame.kind === "notification" || frame.kind === "notice"))).not.toContain("to G");

    const told = () => sqlite().prepare("SELECT count(*) FROM comment_notifications WHERE user_id IN (?, ?)").pluck().get(ids.E, ids.T) as number;
    const count = told();
    ok(await client.O.patch(`/api/comments/${old.comments[0]!.id}`, { body: `${SECRET} <@${ids.E}> <@${ids.T}>`, format: "markdown" }));
    // T reads all of it.
    expect(told()).toBe(count + 1);
    expect(sqlite().prepare("SELECT user_id FROM comment_notifications WHERE comment_id = ?").pluck().all(old.comments[0]!.id)).toEqual([ids.T]);

    // A reaction to their own comment from before is of now, and of theirs.
    ok(await client.O.put(`/api/comments/${moved.mine.comments[0]!.id}/reactions/heart`, {}));
    await app.eventDelivery.idle();
    await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
    expect((await noticesOf("G")).theirs).toContainEqual(expect.objectContaining({ kind: "reaction", comment: expect.objectContaining({ excerpt: "Mine" }) }));

    // A mention in the text, from when the item wasn't theirs.
    const mention = (at: number) =>
      sqlite()
        .prepare("INSERT INTO page_mentions (id, page_id, mention_id, user_id, actor_id, excerpt, created_at) VALUES (?, ?, ?, ?, ?, '', ?)")
        .run(randomUUID(), id, randomUUID(), ids.E, ids.O, at);
    const none = await noticesOf("E");
    mention(1000);
    expect(await noticesOf("E")).toEqual(none);
    mention(Date.now());
    const one = await noticesOf("E");
    expect([one.older.length, one.count]).toEqual([none.older.length + 1, none.count + 1]);

    // The same as pushes, when they are sent and when they are tapped, also for what was put off and comes back.
    const pushed = (user: string, source: "comment" | "page_mention" | "notice", kind: "comment_reply" | "mention" | "assigned", from: string) => {
      const found = sqlite().prepare(from).all(user, id) as { id: string; at: number }[];
      const leads = found.map(({ id: source_id, at }) => {
        const event = { user_id: user, source, source_id, source_version: 0, kind, again: 0 } as PushEvent;
        const to = [event, { ...event, again: 1 }].map((one) => !!eventDestination(app.db, one, false));
        return { old: at < Date.now() - 1_800_000, to };
      });
      expect(leads.map(({ old }) => old).sort()).toEqual([false, true]);
      for (const { old, to } of leads) expect(to, source).toEqual([!old, !old]);
    };
    pushed(ids.E, "page_mention", "mention", "SELECT id, created_at AS at FROM page_mentions WHERE user_id = ? AND page_id = ?");
    const earlier = (table: string, one: string) => sqlite().prepare(`UPDATE ${table} SET created_at = 1000 WHERE id = ?`).run(one);
    const replies = [await say("O", id, `<@${ids.E}> before`), await say("O", id, `<@${ids.E}> now`)].map(({ comments }) => comments[0]!.id);
    earlier("comments", replies[0]!);
    const those = `SELECT n.id, c.created_at AS at FROM comment_notifications n JOIN comments c ON c.id = n.comment_id JOIN comment_threads t ON t.id = c.thread_id
      WHERE n.user_id = ? AND t.page_id = ? AND c.id IN ('${replies.join("', '")}')`;
    pushed(ids.E, "comment", "mention", those);
    const notice = (at: number) =>
      sqlite()
        .prepare(
          "INSERT INTO notifications (id, user_id, kind, page_id, actor_id, content, group_key, created_at, ready_at, delivered_at) VALUES (?, ?, 'assigned', ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(randomUUID(), ids.E, id, ids.O, JSON.stringify({ assigned: tracker.column.lead }), randomUUID(), at, at, at);
    notice(1000);
    notice(Date.now());
    pushed(ids.E, "notice", "assigned", "SELECT id, created_at AS at FROM notifications WHERE user_id = ? AND page_id = ? AND kind = 'assigned'");
  });

  it("is lost to nobody who may read both projects, and shorter for who loses one", async () => {
    const { client, page, share, unshare } = tracker;
    const id = await make("Between two", page.b);
    share("V", page.b, "viewer");
    try {
      const said = await say("O", id, "Said in B");
      const kept = version(id, "Kept", []);
      await move(id, page.a);
      expect((await commentsOf("V", id)).threads.map((thread) => thread.id)).toEqual([said.id]);
      expect((await versionsOf("V", id)).versions.map((one) => one.id)).toContain(kept);
      // Not searched: B is theirs, too, for now.
      expect(ok(await client.V.get(`/api/pages/${id}/activity`)).entries.map(({ type }: Json) => type)).toContain("comment");
      expect((await commentsOf("E", id)).threads).toEqual([]);
      const { sequence } = await commentsOf("V", id);
      unshare("V", page.b);
      const after = await commentsOf("V", id);
      expect(after.threads).toEqual([]);
      expect(after.sequence).not.toBe(sequence);
    } finally {
      unshare("V", page.b);
    }
  });

  it("is that of the item above for a page below it", async () => {
    const { page, client } = tracker;
    const id = await make("With a page", page.b);
    const below = await client.O.createPage(tracker.workspaceId, "Below", id);
    await say("O", below, `${SECRET} below`);
    const old = version(below, `${SECRET} below`, []);
    await move(id, page.a);
    for (const account of readers) {
      expect((await commentsOf(account, below)).threads).toEqual([]);
      expect((await versionsOf(account, below)).versions).toEqual([]);
      expect((await searched(tracker, account).get(`/api/pages/${below}/history/${old}`)).statusCode).toBe(404);
    }
    expect((await commentsOf("O", below)).threads).toHaveLength(1);
  });

  it("is opened for the people of the project by who may edit the whole database, and nobody else", async () => {
    const { client, page } = tracker;
    const { id, versions } = moved;
    const url = (row: string, database = page.items) => `/api/databases/${database}/rows/${row}/earlier-history`;
    const unknown = (await client.E.put(url(randomUUID()), {})).body;
    for (const account of [...partial, "T"] as const)
      for (const one of [id, page.inA, page.inB, randomUUID()]) {
        const answer = await client[account].put(url(one), {});
        expect([answer.statusCode, answer.body], account).toEqual([404, unknown]);
      }
    expect((await client.O.put(url(id, page.notes), {})).statusCode).toBe(404);
    const { projectSince } = await versionsOf("O", id);
    expect(Date.parse(projectSince!)).toBe(sqlite().prepare("SELECT since FROM row_scopes WHERE row_id = ?").pluck().get(id));
    expect((await versionsOf("T", id)).projectSince).toBeUndefined();
    const before = await commentsOf("E", id);
    const clock = () => sqlite().prepare("SELECT seq FROM mobile_personal_clock WHERE id = 1").pluck().get() as number;
    const seq = clock();

    usePartialDatabases(false);
    expect((await client.O.put(url(id), {})).statusCode).toBe(404);
    expect((await versionsOf("O", id)).projectSince).toBeUndefined();
    usePartialDatabases();
    ok(await client.O.put(url(id), {}));
    expect(clock()).toBe(seq + 1);
    ok(await client.O.put(url(id), {}));
    expect((await versionsOf("O", id)).projectSince).toBeUndefined();

    const all = (await client.O.get(`/api/pages/${id}/comments`)).json();
    for (const account of readers) {
      expect((await client[account].get(`/api/pages/${id}/comments`)).json().threads.length, account).toBe(all.threads.length);
      expect((await client[account].get(`/api/pages/${id}/history`)).json().versions.map((one: PageVersion) => one.id)).toContain(versions.old);
      ok(await client[account].get(`/api/pages/${id}/history/${versions.old}`));
      expect((await client[account].get(`/api/pages/${id}/activity`)).json().entries.length).toBeGreaterThan(5);
    }
    // An iPad is sent all comments of the item again.
    const heads = { incarnation: mobileGeneration(app.db), pages: [{ id, sequence: before.sequence }] };
    const changed = await app.inject({ method: "POST", url: `${prefix}/comments/pages`, payload: heads, headers: await tracker.device("E") });
    expect(ok(changed).changed.map((one: Json) => one.id)).toEqual([id]);
    // Names of tokens don't come with it.
    expect((await client.E.get(`/api/pages/${id}/history`)).body).not.toContain(`${SECRET} agent`);
    // After the next move it is the past again, for who has only the next project.
    await move(id, page.b);
    expect((await client.E.get(`/api/pages/${id}/comments`)).statusCode).toBe(404);
  });

  it("names no token of others in the activity, and one's own", async () => {
    const { page, column, ids } = tracker;
    const id = await make("By tokens", page.a);
    for (const [account, name] of [
      ["O", `${SECRET} token`],
      ["E", "Token of E"],
    ] as const) {
      const { token } = createApiToken(app.db, ids[account], { name, workspaceIds: [tracker.workspaceId], readOnly: false, expiresInDays: null });
      const headers = bearer(token);
      ok(
        await app.inject({
          method: "PATCH",
          url: `/api/databases/${page.items}/rows/${id}`,
          headers,
          payload: { values: { [column.estimate]: account === "O" ? 1 : 2 } },
        }),
      );
      ok(await app.inject({ method: "PUT", url: `/api/pages/${id}/content`, headers, payload: { content: body(paragraph(text(name.replace(SECRET, "")))) } }));
      await later();
    }
    for (const account of ["O", "T"] as const) expect(JSON.stringify(await activityOf(account, id))).toContain(`${SECRET} token`);
    for (const account of readers) {
      const entries = await activityOf(account, id);
      const said = entries.map(told).join("\n");
      expect(said, account).toContain("via the API");
      expect(said.includes("Token of E"), account).toBe(account === "E");
      const wrote = entries.flatMap((entry) => (entry.type === "change" && entry.via?.type === "token" ? [entry.via.name] : []));
      expect(wrote, account).toEqual([account === "E" ? "Token of E" : null, null]);
      const { versions } = await versionsOf(account, id);
      expect(
        versions.slice(0, 2).map(({ agent }) => agent),
        account,
      ).toEqual([account === "E" ? "Token of E" : "", ""]);
    }
    // Of an item shared by itself, which there is today: as today, until this is switched on.
    version(page.alone, "By an agent", [ids.O], { agent: `${SECRET} agent` });
    const first = async () => (ok(await tracker.client.S.get(`/api/pages/${page.alone}/history`)).versions as PageVersion[])[0]!.agent;
    expect(await first()).toBe("");
    usePartialDatabases(false);
    expect(await first()).toBe(`${SECRET} agent`);
  });

  it("has no link to an item from before that item came", async () => {
    const { page, column, client, ids } = tracker;
    const [id, linked] = [await make("Links", page.a), await make("Comes later", page.b)];
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: { [column.blockedBy]: [linked] } }));
    const then = Date.now();
    await move(linked, page.a);
    /** The same from an event that is delivered late. */
    const event = (account: Account, at: number) => {
      const link: [string[], string[]] = [[], [linked]];
      const known = { id: 1, kind: "row.changed", source: "app", rowId: id, databaseId: page.items, changeId: 1, actorId: ids.O, depth: 0 };
      return eventForPerson(app.db, ids[account], { ...known, at, cells: { [column.blockedBy]: link }, snapshot: { [column.blockedBy]: [linked] } } as never);
    };
    for (const account of readers) {
      expect(event(account, then), account).toBeNull();
      expect(event(account, Date.now())?.cells, account).toEqual({ [column.blockedBy]: [[], [linked]] });
    }
    expect(event("O", then)?.cells).toEqual({ [column.blockedBy]: [[], [linked]] });
    for (const account of readers) {
      const said = (await activityOf(account, id)).map(told).join("\n");
      expect(said, account).not.toContain("Comes later");
      // It is linked now, which they see.
      expect((await client[account].get(`/api/databases/${page.items}/rows/${id}`)).body).toContain(linked);
    }
    expect((await activityOf("O", id)).map(told).join("\n")).toContain("Comes later");
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: { [column.blockedBy]: [] } }));
    for (const account of readers) expect((await activityOf(account, id)).map(told).join("\n"), account).toContain("Comes later");
  });
});

describe(line("Who has access"), () => {
  it("names nobody who has a share of a page that the reader can't open, nor that page", async () => {
    const { page, client, ids, share, unshare } = tracker;
    const people = async (account: Account, id: string) => ok(await searched(tracker, account).get(`/api/pages/${id}/shares`));
    expect(JSON.stringify(ok(await client.O.get(`/api/pages/${page.inA}/shares`)))).toContain(ids.T);
    for (const account of readers) {
      expect((await people(account, page.inA)).shares, account).toEqual([]);
      const ofProject = (await people(account, page.a)).shares.map(({ userId }: Json) => userId).sort();
      expect(ofProject, account).toEqual([ids.G, ids.E, ids.V, ids.T].sort());
      const unknown = await client[account].get(`/api/pages/${randomUUID()}/shares`);
      for (const id of [page.inB, page.belowB, page.b, page.items]) {
        const answer = await client[account].get(`/api/pages/${id}/shares`);
        expect([answer.statusCode, answer.body]).toEqual([404, unknown.body]);
      }
      expect(await people(account, page.inA)).not.toHaveProperty("othersAbove");
    }
    // Whoever manages the sharing of one item learns that there are others, and nothing more.
    unshare("S", page.alone);
    share("S", page.alone, "full");
    const answer = await people("S", page.alone);
    expect(answer.shares.map(({ userId }: Json) => userId)).toEqual([ids.S]);
    expect(answer.othersAbove).toBe(true);
    expect(ok(await client.O.get(`/api/pages/${page.alone}/shares`))).not.toHaveProperty("othersAbove");
    usePartialDatabases(false);
    expect(await people("S", page.alone)).not.toHaveProperty("othersAbove");
    unshare("S", page.alone);
    share("S", page.alone, "editor");
  });
});

describe(line("Activity of a token"), () => {
  it("has neither the title nor the id of an item that left the project", async () => {
    const { page, column, ids } = tracker;
    const id = await make("Written by a token", page.a);
    const { token } = createApiToken(app.db, ids.E, { name: "Mine", workspaceIds: [tracker.workspaceId], readOnly: false, expiresInDays: null });
    ok(
      await app.inject({
        method: "PATCH",
        url: `/api/databases/${page.items}/rows/${id}`,
        headers: bearer(token),
        payload: { values: { [column.estimate]: 1 } },
      }),
    );
    const list = async () => (await searched(tracker, "E").get("/api/tokens/activity")).body;
    const before = await list();
    ok(await tracker.client.O.patch(`/api/pages/${id}`, { title: `${SECRET} title` }));
    await move(id, page.b);
    const after = await list();
    expect(JSON.parse(after).activity.length).toBe(JSON.parse(before).activity.length);
    expect(after).not.toContain(id);
  });
});

describe(line("Tasks"), () => {
  it("are those of items they read, ticked by who edits them, and go with the item", async () => {
    const { page, ids, client } = tracker;
    const [here, there] = [await make("To do", page.a), await make(`${SECRET} to do`, page.b)];
    const task = (words: string, who: string) => {
      const named = { type: "userMention", attrs: { id: randomUUID(), userId: who, name: "Somebody" } };
      const said = paragraph(named, text(words), titled(page.inB, `${SECRET} link`));
      return body({ type: "taskList", content: [{ type: "taskItem", attrs: { checked: false, blockId: "one" }, content: [said] }] });
    };
    await writeContent(app.collab, app.db, here, task(" do this ", ids.E));
    await writeContent(app.collab, app.db, there, task(` ${SECRET} `, ids.E));
    await writeContent(app.collab, app.db, page.alone, task(" do that ", ids.S));
    const tasksOf = async (account: Account) => {
      const answer = await client[account].get("/api/tasks");
      const frames = await app.inject({ method: "POST", url: `${prefix}/snapshot`, payload: { limit: 200 }, headers: await tracker.device(account) });
      if (account !== "O") expect(ok(answer) && ok(frames) && answer.body + frames.body, account).not.toContain(SECRET);
      return { pages: ok(answer).tasks.map(({ pageId }: Json) => pageId) as string[], frames: frames.body };
    };
    expect((await tasksOf("O")).pages).toEqual(expect.arrayContaining([here, there, page.alone]));
    expect((await tasksOf("S")).pages).toEqual([page.alone]);
    expect((await tasksOf("S")).frames).toContain("do that");
    for (const account of readers) {
      const found = await tasksOf(account);
      expect(found.pages, account).toContain(here);
      expect(found.pages, account).not.toContain(there);
      expect(found.frames, account).toContain("do this");
    }

    const [found] = findTasks(readContent(app.collab, app.db, here));
    const words = taskText(found!.line, documentPageLabels(app.db, ids.E, [found!.line]));
    const tick = (account: Account, pageId: string, checked = true) => client[account].post("/api/tasks/check", { pageId, key: "b:one", text: words, checked });
    const unknown = (await tick("E", randomUUID())).body;
    const refused = async (account: Account, pageId: string) => {
      const answer = await tick(account, pageId);
      expect([answer.statusCode, answer.body], account).toEqual([404, unknown]);
    };
    for (const account of readers) await refused(account, there);
    await refused("S", here);
    await refused("V", here);
    ok(await tick("E", here));
    ok(await tick("E", here, false));
    await move(here, page.b);
    for (const account of readers) await refused(account, here);
  });
});

describe(line("People in pickers, on the web and the device, for G and E"), () => {
  it("are those of the pages shared with them, and nobody of another project", async () => {
    const { page, client, ids, column } = tracker;
    const stranger = app.db.transaction((tx) =>
      insertUser(tx, { name: `${SECRET} person of B`, email: "of-b@example.test", role: "member", locale: "en", passwordHash: "fixture" }),
    ).id;
    sqlite().prepare("INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, 'editor')").run(page.b, stranger);
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.inB}`, { values: { [column.lead]: [stranger] } }));
    for (const account of ["G", "E"] as const) {
      const reader = searched(tracker, account);
      const web = ok(await reader.get("/api/users")).users.map(({ id }: Json) => id) as string[];
      expect(web).toEqual(expect.arrayContaining([ids.G, ids.E, ids.V]));
      expect(web).not.toContain(stranger);
      const looked = await reader.get(`/api/users/lookup?email=of-b@example.test`);
      expect(looked.body).toBe((await reader.get(`/api/users/lookup?email=nobody@example.test`)).body);
      const assignees = await device(account, "GET", `${prefix}/tasks/assignees?pageId=${page.inA}`);
      if (account === "E") expect(assignees.statusCode, assignees.body).toBe(200);
      expect(assignees.body).not.toContain(stranger);
      const cells = await reader.get(`/api/databases/${page.items}/rows/${page.inA}/people`);
      expect(cells.statusCode).toBe(account === "E" ? 200 : 404);
      expect(cells.body).not.toContain(stranger);
    }
    const onDevice = await device("E", "GET", `/api/mobile/v1/database/people?databaseId=${page.items}&rowId=${page.inA}`);
    expect(ok(onDevice).users.map(({ id }: Json) => id)).toEqual(expect.arrayContaining([ids.G, ids.V]));
    // Naming somebody whom they weren't offered is refused like somebody who doesn't exist.
    const name = (who: string) => client.E.patch(`/api/databases/${page.items}/rows/${page.inA}`, { values: { [column.lead]: [who] } });
    const [refused, unknown] = [await name(stranger), await name(randomUUID())];
    expect([refused.statusCode, refused.body]).toEqual([unknown.statusCode, unknown.body]);
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
  });
});

it("a reminder in an item is told while its person reads the item", async () => {
  const { page, ids, client } = tracker;
  const id = await make("Remember", page.a);
  const due = { type: "dateMention", attrs: { id: "due", date: "2020-01-10", remindAt: "2020-01-10T12:00:00.000Z", remindUser: ids.E, reminder: 0 } };
  await writeContent(app.collab, app.db, id, body(paragraph(text("Call them "), due, titled(page.inB, `${SECRET} link`))));
  const list = async () => (await client.E.get("/api/reminders")).body;
  expect(await list()).toContain("Call them");
  expect(await list()).not.toContain(SECRET);
  // It is in the text as it is now, whenever it was written.
  await move(id, page.b);
  expect(await list()).not.toContain("Call them");
  await move(id, page.a);
  expect(await list()).toContain("Call them");
  expect((await searched(tracker, "E").get("/api/notices?list=open")).body).toContain("Call them");
});

it("tests every line of the matrix that names this suite", () => {
  expect([...tested].sort()).toEqual(matrix.flatMap(({ place, suite }) => (suite === "past" ? [place] : [])).sort());
});
