import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { MobilePersonalFrame, MobilePersonalPage } from "@nibloft/shared";
import { writeInitialContent } from "../src/collab.js";
import * as projection from "../src/mobile/personal/projection.js";
import * as tasks from "../src/tasks.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const path = "/api/mobile/v1/personal/snapshot";
const changes = "/api/mobile/v1/personal/changes";
let app: FastifyInstance;
let browser: Client;
let anon: Client;
let pageId: string;
let threadId: string;
let userId: string;

beforeEach(async () => {
  // Requests drive the real task indexer here so its timer cannot drain a fixture backlog.
  vi.spyOn(tasks, "createTaskIndexer").mockReturnValueOnce({ wake() {}, stop() {} });
  app = await makeApp();
  browser = await setupAdmin(app);
  anon = new Client(app);
  userId = await browser.id();
  pageId = await browser.createPage(await browser.personalWorkspace(), "Personal limits");
  threadId = (await browser.post(`/api/pages/${pageId}/comments`, { body: "Started" })).json().thread.id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

const token = async (client = browser) => bearer((await signInDevice(anon, client)).access_token);
type Authorization = Awaited<ReturnType<typeof token>>;
const snapshot = (auth: Authorization, body: unknown = {}) => anon.post(path, body, auth);

function expectThrottle(result: LightMyRequestResponse) {
  expect(result.statusCode, result.body).toBe(429);
  expect(result.json().error).toBe("too_many_requests");
  expect(Number(result.headers["retry-after"])).toBeGreaterThan(0);
}

it("bounds operation bytes per page and isolates an over-budget comment category", async () => {
  const write = app.db.$client.prepare("INSERT INTO comments (id, thread_id, author_id, body) VALUES (?, ?, ?, ?)");
  const insert = app.db.$client.transaction((from: number, to: number, body: string) => {
    for (let i = from; i < to; i++) write.run(`fixture-${i}`, threadId, userId, body);
  });
  const auth = await token();
  const long = '"'.repeat(10_000);
  insert(0, 40, long);
  const split = await snapshot(auth, { limit: 200 });
  expect(split.statusCode, split.body.slice(0, 300)).toBe(200);
  expect(split.json().more).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(split.json().changes))).toBeLessThanOrEqual(512 * 1024);
  writeInitialContent(app.db, pageId, {
    type: "doc",
    content: [
      {
        type: "taskList",
        content: [
          {
            type: "taskItem",
            attrs: { checked: false },
            content: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: "Still available" },
                  {
                    type: "dateMention",
                    attrs: {
                      id: "due",
                      date: "2026-12-10",
                      remindAt: "2026-12-10T12:00Z",
                      remindUser: userId,
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  const reader = await inviteUser(app, browser, { name: "Reader", email: "reader@limit.test", password: "passphrase" });
  const readerId = await reader.id();
  expect((await browser.put(`/api/pages/${pageId}/shares`, { userId: readerId, role: "commenter" })).statusCode).toBe(200);
  expect((await reader.post(`/api/comments/threads/${threadId}/replies`, { body: `Ping <@${userId}>` })).statusCode).toBe(200);
  // Keep the frame size individually valid while crossing the aggregate 8 MiB limit.
  insert(40, 57, '"'.repeat(250_000));
  const tooManyBytes = await finish(auth);
  expect(tooManyBytes.limited).toEqual([{ category: "comments", reason: "projection_limit" }]);
  expect(tooManyBytes.frames.map(({ kind }) => kind).sort()).toEqual(["notification", "reminder", "task"]);

  const db = app.db.$client;
  db.prepare("DELETE FROM comments WHERE thread_id = ? AND id LIKE 'fixture-%'").run(threadId);
  db.prepare(
    `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000)
    INSERT INTO mobile_personal_thread_events (id, thread_id, kind, created_at)
    SELECT 'event-limit-' || i, ?, 'resolve', 0 FROM n
  `,
  ).run(threadId);
  const tooManyFrames = await finish(auth);
  expect(tooManyFrames.limited).toEqual([{ category: "comments", reason: "projection_limit" }]);
  expect(tooManyFrames.frames.map(({ kind }) => kind).sort()).toEqual(["notification", "reminder", "task"]);

  db.prepare("DELETE FROM mobile_personal_thread_events WHERE id LIKE 'event-limit-%'").run();
  const recovered = await finish(auth);
  expect(recovered.limited).toEqual([]);
  expect(recovered.frames.some(({ kind }) => kind === "thread")).toBe(true);
});

it("limits staged batches per account and process and expires pending cursors", { timeout: 30_000 }, async () => {
  const first = await token();
  const second = await token();
  const third = await token();
  const start = (auth: Authorization) => snapshot(auth, { limit: 1 });
  const initial = await start(first);
  expect(initial.statusCode, initial.body).toBe(200);
  expect((await start(second)).statusCode).toBe(200);
  expectThrottle(await start(third));

  for (let i = 0; i < 7; i++) {
    const member = await inviteUser(app, browser, { name: `Member ${i}`, email: `member-${i}@example.test`, password: "passphrase" });
    expect((await browser.put(`/api/pages/${pageId}/shares`, { userId: await member.id(), role: "commenter" })).statusCode).toBe(200);
    expect((await member.post(`/api/pages/${pageId}/comments`, { body: "Group member thread" })).statusCode).toBe(200);
    expect((await start(await token(member))).statusCode).toBe(200);
    expect((await start(await token(member))).statusCode).toBe(200);
  }
  const extra = await inviteUser(app, browser, { name: "Extra", email: "extra@example.test", password: "passphrase" });
  expect((await browser.put(`/api/pages/${pageId}/shares`, { userId: await extra.id(), role: "commenter" })).statusCode).toBe(200);
  expect((await extra.post(`/api/pages/${pageId}/comments`, { body: "Extra account thread" })).statusCode).toBe(200);
  const extraAuth = await token(extra);
  expectThrottle(await start(extraAuth));

  const later = Date.now() + 6 * 60_000;
  vi.spyOn(Date, "now").mockReturnValue(later);
  const expired = await snapshot(first, { cursor: initial.json().cursor });
  expect(expired.statusCode, expired.body).toBe(409);
  expect(expired.json()).toMatchObject({ error: "personal_reset", reason: "batch_unavailable" });
  expect((await start(extraAuth)).statusCode).toBe(200);
});

async function finish(auth: Authorization, limit = 200) {
  const frames: MobilePersonalFrame[] = [];
  let pages = 0;
  let cursor: MobilePersonalPage["cursor"] | undefined;
  for (;;) {
    const response = await snapshot(auth, { limit, ...(cursor ? { cursor } : {}) });
    expect(response.statusCode, response.body.slice(0, 200)).toBe(200);
    const page: MobilePersonalPage = response.json();
    pages++;
    for (const change of page.changes) if (change.op === "upsert") frames.push(change.frame);
    if (!page.more) return { frames, cursor: page.cursor, limited: page.limited, pages };
    cursor = page.cursor;
  }
}

it("releases per-account slots after finishing snapshots and after a reset", async () => {
  const first = await token();
  const second = await token();
  const third = await token();
  expect((await finish(first, 1)).pages).toBeGreaterThan(1);
  expect((await finish(second, 1)).pages).toBeGreaterThan(1);
  expect((await finish(third, 1)).pages).toBeGreaterThan(1);

  const pending = await snapshot(first, { limit: 1 });
  expect(pending.statusCode).toBe(200);
  expect((await snapshot(second, { limit: 1 })).statusCode).toBe(200);
  expectThrottle(await snapshot(third, { limit: 1 }));
  const reset = await anon.post(changes, { cursor: pending.json().cursor }, first);
  expect(reset.statusCode).toBe(409);
  expect((await snapshot(third, { limit: 1 })).statusCode).toBe(200);
});

it("releases process slots after 17 accounts complete multi-page snapshots", { timeout: 60_000 }, async () => {
  for (let index = 0; index < 17; index++) {
    const invitation = await browser.post("/api/admin/invitations", { role: "member" });
    const invite = invitation.json().url.split("/invite/")[1];
    const accepted = await app.inject({
      method: "POST",
      url: `/api/invitations/${invite}/accept`,
      remoteAddress: `10.1.0.${index + 1}`,
      payload: { name: `Reader ${index}`, email: `reader-${index}@limit.test`, password: "passphrase" },
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    const member = new Client(app);
    member.cookie = `nibloft_session=${accepted.cookies.find(({ name }) => name === "nibloft_session")!.value}`;
    const memberId = await member.id();
    expect((await browser.put(`/api/pages/${pageId}/shares`, { userId: memberId, role: "commenter" })).statusCode).toBe(200);
    expect((await member.post(`/api/pages/${pageId}/comments`, { body: "My thread" })).statusCode).toBe(200);
    expect((await finish(await token(member), 1)).pages).toBeGreaterThan(1);
  }
});

const pageCounts = process.env.REVIEW_PAGES ? [Number(process.env.REVIEW_PAGES)] : [400, 480];
it.each(pageCounts)("keeps %i pages of comment activity usable and skips projection on an empty delta", { timeout: 60_000 }, async (count) => {
  const db = app.db.$client;
  const page = db.prepare("INSERT INTO pages (id, workspace_id, title, created_by) VALUES (?, ?, ?, ?)");
  const thread = db.prepare("INSERT INTO comment_threads (id, page_id) VALUES (?, ?)");
  const comment = db.prepare("INSERT INTO comments (id, thread_id, author_id, body) VALUES (?, ?, ?, ?)");
  const workspace = await browser.personalWorkspace();
  db.transaction(() => {
    for (let index = 0; index < count; index++) {
      const id = randomUUID();
      page.run(id, workspace, `Page ${index}`, userId);
      for (let discussion = 0; discussion < 3; discussion++) {
        const threadId = randomUUID();
        thread.run(threadId, id);
        for (let message = 0; message < 3; message++) {
          comment.run(randomUUID(), threadId, userId, `Comment ${index}/${discussion}/${message} `.repeat(5));
        }
      }
    }
  })();
  const auth = await token();
  const firstStart = performance.now();
  const first = await snapshot(auth, { limit: 200 });
  const firstMs = performance.now() - firstStart;
  expect(first.statusCode, first.body.slice(0, 200)).toBe(200);
  const initial = await finish(auth);
  expect(initial.limited).toEqual([]);
  expect(initial.frames).toHaveLength(count * 21 + 3);
  const baseline = Buffer.concat(initial.frames.map(({ fingerprint }) => Buffer.from(fingerprint, "base64url"))).toString("base64url");
  const project = vi.spyOn(projection, "projectPersonal");

  const emptyStart = performance.now();
  const empty = await anon.post(changes, { cursor: initial.cursor, baseline }, auth);
  const emptyMs = performance.now() - emptyStart;
  expect(empty.statusCode, empty.body.slice(0, 200)).toBe(200);
  expect(empty.json()).toMatchObject({ changes: [], more: false, limited: [] });
  expect(project).not.toHaveBeenCalled();

  db.prepare("UPDATE comments SET body = 'Changed' WHERE id = (SELECT id FROM comments LIMIT 1)").run();
  const changedStart = performance.now();
  const changed = await anon.post(changes, { cursor: initial.cursor, baseline }, auth);
  const changedMs = performance.now() - changedStart;
  expect(changed.statusCode, changed.body.slice(0, 200)).toBe(200);
  expect(changed.json().changes.map(({ op }: { op: string }) => op)).toEqual(["remove", "upsert"]);
  expect(project).toHaveBeenCalledTimes(1);
  console.log(
    `Personal ${count} pages, ${initial.frames.length} frames: first page ${firstMs.toFixed(1)} ms, empty delta ${emptyMs.toFixed(1)} ms, changed delta ${changedMs.toFixed(1)} ms`,
  );
});

it("keeps the newest readable threads when account activity spans 801 pages", { timeout: 60_000 }, async () => {
  const db = app.db.$client;
  const page = db.prepare("INSERT INTO pages (id, workspace_id, title, created_by, deleted_at) VALUES (?, ?, ?, ?, ?)");
  const thread = db.prepare("INSERT INTO comment_threads (id, page_id, created_at) VALUES (?, ?, ?)");
  const comment = db.prepare("INSERT INTO comments (id, thread_id, author_id, body, created_at) VALUES (?, ?, ?, ?, ?)");
  const workspace = await browser.personalWorkspace();
  const other = await inviteUser(app, browser, { name: "Other", email: "private@limit.test", password: "passphrase" });
  const privateWorkspace = await other.personalWorkspace();
  db.transaction(() => {
    for (let index = 0; index <= 800; index++) {
      const id = `page-${index}`;
      page.run(id, workspace, id, userId, null);
      for (let discussion = 0; discussion < 3; discussion++) {
        const threadId = `thread-${index}-${discussion}`;
        thread.run(threadId, id, index);
        for (let message = 0; message < 3; message++) comment.run(`${threadId}-${message}`, threadId, userId, "Message", 100 + index * 10 + message);
      }
    }
    // Activity on a now-private page and in the trash has a newer timestamp than everything readable.
    page.run("private", privateWorkspace, "Private", userId, null);
    page.run("trashed", workspace, "Trashed", userId, Date.now());
    for (let index = 0; index <= 2400; index++) {
      const id = `private-${index}`;
      thread.run(id, "private", 100000);
      comment.run(`comment-${id}`, id, userId, "Former activity", 100000);
    }
    thread.run("trashed", "trashed", 100000);
    comment.run("comment-trashed", "trashed", userId, "Former activity", 100000);
    // This small older thread would fit after the first thread that exhausts the remaining budget.
    thread.run("older-small", "page-0", 0);
    comment.run("comment-older-small", "older-small", userId, "Older activity", 2401);
    // Editing an old thread puts it back at the front of the activity list.
    db.prepare("UPDATE comments SET body = 'Updated', edited_at = 99999 WHERE id = 'thread-0-0-0'").run();
  })();

  const replica = await finish(await token());
  expect(replica.limited).toEqual([{ category: "comments", reason: "projection_limit" }]);
  const threads = replica.frames.filter(({ kind }) => kind === "thread");
  expect(threads).toHaveLength(1714);
  expect(threads.slice(0, 5).map(({ id }) => id)).toEqual([threadId, "thread-0-0", "thread-800-2", "thread-800-1", "thread-800-0"]);
  expect(threads.some(({ id, pageId }) => ["thread-0-1", "older-small"].includes(id) || pageId === "private" || pageId === "trashed")).toBe(false);
  expect(replica.frames).toHaveLength(11_994);
});

function smallThreads(count: number) {
  const db = app.db.$client;
  db.transaction(() => {
    db.prepare(
      `
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO comment_threads (id, page_id, created_at)
      SELECT 'small-' || i, ?, i FROM n
    `,
    ).run(count, pageId);
    db.prepare(
      `
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO comments (id, thread_id, author_id, body, created_at)
      SELECT 'small-comment-' || i, 'small-' || i, ?, 'Short', i FROM n
    `,
    ).run(count, userId);
  })();
}

function threadIds(frames: MobilePersonalFrame[]) {
  return frames.filter(({ kind }) => kind === "thread").map(({ id }) => id);
}

function completedChanges(auth: Authorization, replica: Awaited<ReturnType<typeof finish>>) {
  const baseline = Buffer.concat(replica.frames.map(({ fingerprint }) => Buffer.from(fingerprint, "base64url"))).toString("base64url");
  return anon.post(changes, { cursor: replica.cursor, baseline }, auth);
}

it("limits 2,401 small readable discussions by thread count", { timeout: 60_000 }, async () => {
  smallThreads(2400);
  const replica = await finish(await token());
  expect(replica.limited).toEqual([{ category: "comments", reason: "projection_limit" }]);
  expect(threadIds(replica.frames)).toHaveLength(2400);
  expect(threadIds(replica.frames)).not.toContain("small-1");
  expect(replica.frames).toHaveLength(7200);
});

it.each(["reply", "resolve"] as const)("returns an older capped thread to the replica after a %s", { timeout: 60_000 }, async (action) => {
  smallThreads(2400);
  const auth = await token();
  const replica = await finish(auth);
  expect(threadIds(replica.frames)).not.toContain("small-1");

  const update =
    action === "reply"
      ? browser.post("/api/comments/threads/small-1/replies", { body: "A new reply" })
      : browser.post("/api/comments/threads/small-1/resolve", { resolved: true });
  const result = await update;
  expect(result.statusCode, result.body).toBe(200);

  const changed = await completedChanges(auth, replica);
  expect(changed.statusCode, changed.body.slice(0, 400)).toBe(200);
  const delta: MobilePersonalPage = changed.json();
  expect(delta.limited).toEqual([{ category: "comments", reason: "projection_limit" }]);
  expect(delta.changes).toContainEqual(expect.objectContaining({ op: "upsert", frame: expect.objectContaining({ kind: "thread", id: "small-1" }) }));
});

it("skips a 12,001-comment newest thread and retains ten smaller discussions", { timeout: 60_000 }, async () => {
  smallThreads(9);
  const reader = await inviteUser(app, browser, { name: "Reader", email: "oversized@limit.test", password: "passphrase" });
  const readerId = await reader.id();
  expect((await browser.put(`/api/pages/${pageId}/shares`, { userId: readerId, role: "commenter" })).statusCode).toBe(200);
  const author = app.db.$client;
  const recent = Date.now() + 1000;
  author.transaction(() => {
    author.prepare("INSERT INTO comment_threads (id, page_id, created_at) VALUES ('oversized', ?, ?)").run(pageId, recent);
    author
      .prepare(
        `
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12001)
      INSERT INTO comments (id, thread_id, author_id, body, created_at)
      SELECT 'oversized-' || i, 'oversized', CASE WHEN i = 1 THEN ? ELSE ? END, 'Short', ? + i FROM n
    `,
      )
      .run(userId, readerId, recent);
  })();

  const replica = await finish(await token());
  expect(replica.limited).toEqual([{ category: "comments", reason: "projection_limit" }]);
  expect(threadIds(replica.frames)).toEqual([threadId, ...Array.from({ length: 9 }, (_, i) => `small-${9 - i}`)]);
  expect(replica.frames).toHaveLength(30);
});

it("runs the delta projector when the first 500 dirty task pages leave more work", async () => {
  const auth = await token();
  const first = await finish(auth);
  const workspace = await browser.personalWorkspace();
  const db = app.db.$client;
  db.transaction(() => {
    db.prepare(
      `
      WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 499)
      INSERT INTO pages (id, workspace_id, title, created_by)
      SELECT printf('empty-%04d', i), ?, '', ? FROM n
    `,
    ).run(workspace, userId);
    db.exec("INSERT INTO page_tasks_stale SELECT id FROM pages WHERE id LIKE 'empty-%' ORDER BY id");
    db.prepare("INSERT INTO pages (id, workspace_id, title, created_by, content_json) VALUES ('waiting-task', ?, 'Pending task', ?, ?)").run(
      workspace,
      userId,
      JSON.stringify({
        type: "doc",
        content: [{ type: "taskList", content: [{ type: "taskItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Last task" }] }] }] }],
      }),
    );
  })();
  expect(db.prepare("SELECT count(*) FROM page_tasks_stale").pluck().get()).toBe(501);

  const project = vi.spyOn(projection, "projectPersonal");
  const result = await completedChanges(auth, first);
  expect(result.statusCode, result.body.slice(0, 400)).toBe(200);
  expect(project).toHaveBeenCalledOnce();
  expect(result.json().changes).toContainEqual(
    expect.objectContaining({ op: "upsert", frame: expect.objectContaining({ kind: "task", pageId: "waiting-task" }) }),
  );
});
