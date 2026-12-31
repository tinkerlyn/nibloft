import type { FastifyInstance } from "fastify";
import type { CommentThread } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { prefix } from "./mobile-personal-test-helpers.js";
import { makeLeakTracker, type LeakTracker } from "./project-leaks-data.js";

/** The limits of what an iPad is sent of the comments: what somebody isn't given neither reaches them nor takes the place of anything. */
let app: FastifyInstance;
let tracker: LeakTracker;
type Json = Record<string, any>;
const ok = (answer: { statusCode: number; body: string; json(): Json }) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const later = () => new Promise((done) => setTimeout(done, 5));
beforeEach(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
}, 60_000);
afterEach(async () => {
  usePartialDatabases(false);
  await app.close();
});
const make = async (title: string, project = tracker.page.b) =>
  ok(await tracker.client.O.post(`/api/databases/${tracker.page.items}/rows`, { title, values: { [tracker.column.project]: [project] } })).row.id as string;
/** Moves an item to A, and says since when it is there. */
const toA = async (id: string) => {
  await later();
  ok(await tracker.client.O.patch(`/api/databases/${tracker.page.items}/rows/${id}`, { values: { [tracker.column.project]: [tracker.page.a] } }));
  await later();
  return app.db.$client.prepare("SELECT since FROM row_scopes WHERE row_id = ?").pluck().get(id) as number;
};
/** Threads that name V, by the database: the routes would take minutes for as many. */
function fill(page: string, name: string, count: number, at: (i: number) => number) {
  const sqlite = app.db.$client;
  const thread = sqlite.prepare("INSERT INTO comment_threads (id, page_id, created_at) VALUES (?, ?, ?)");
  const comment = sqlite.prepare("INSERT INTO comments (id, thread_id, author_id, body, format, created_at) VALUES (?, ?, ?, ?, 'markdown', ?)");
  sqlite.transaction(() => {
    for (let i = 0; i < count; i++) {
      thread.run(`${name}-${i}`, page, at(i));
      comment.run(`${name}-comment-${i}`, `${name}-${i}`, tracker.ids.O, `Hello <@${tracker.ids.V}>`, at(i));
    }
  })();
}
/** What V's iPad is sent, all of its pages. */
async function sent() {
  const headers = await tracker.device("V");
  const threads: string[] = [];
  for (let cursor: Json | undefined; ;) {
    const answer = ok(await app.inject({ method: "POST", url: `${prefix}/snapshot`, headers, payload: { limit: 200, cursor } }));
    for (const { frame } of answer.changes) if (frame?.kind === "thread") threads.push(frame.id);
    if (!answer.more) return { threads, limited: (answer.limited as Json[]).map(({ category }) => category) };
    cursor = answer.cursor;
  }
}

it("sends as many threads as fit, whatever threads there are that aren't given", { timeout: 60_000 }, async () => {
  const [item, other] = [await make("Many threads"), await make("Another", tracker.page.a)];
  const start = await toA(item);
  fill(item, "given", 2400, (i) => start + 10_000 + i * 10);
  const before = await sent();
  expect([before.threads.length, before.limited]).toEqual([2400, []]);
  fill(item, "hidden", 300, () => start - 1000);
  // Something happened in them before, between and after the others.
  const happened = app.db.$client.prepare("UPDATE mobile_personal_thread_activity SET last_at = ? WHERE thread_id = ?");
  for (let i = 0; i < 300; i++) happened.run(start + (i < 100 ? 0 : i < 200 ? 10_000 + i * 100 : 1_000_000), `hidden-${i}`);
  expect(await sent()).toEqual(before);
  // One more that is given, and the oldest has no place.
  fill(other, "newest", 1, () => start + 100_000);
  expect(await sent()).toEqual({ threads: ["newest-0", ...before.threads.slice(0, -1)], limited: ["comments"] });
});

it.each([
  ["long", 850, 10_000],
  ["many", 6100, 1],
])("sends a thread in which there are too %s comments that aren't given", { timeout: 60_000 }, async (_, count, length) => {
  const { client, ids } = tracker;
  const item = await make("One thread");
  const said = await client.O.post(`/api/pages/${item}/comments`, { body: `HIDDEN <@${ids.V}>`, format: "markdown" });
  const { id } = ok(said).thread as CommentThread;
  const comment = app.db.$client.prepare("INSERT INTO comments (id, thread_id, author_id, body, created_at) VALUES (?, ?, ?, ?, ?)");
  const now = Date.now();
  app.db.$client.transaction(() => {
    for (let i = 0; i < count; i++) comment.run(`hidden-${i}`, id, ids.O, "x".repeat(length), now);
  })();
  await toA(item);
  ok(await client.O.post(`/api/comments/threads/${id}/replies`, { body: "Since then" }));
  expect(await sent()).toEqual({ threads: [id], limited: [] });
});

it("asks the database no more questions the more threads there are that aren't given", async () => {
  const item = await make("Hidden threads");
  const start = await toA(item);
  const questions = async () => {
    const prepare = vi.spyOn(app.db.$client, "prepare");
    try {
      await sent();
      return prepare.mock.calls.length;
    } finally {
      prepare.mockRestore();
    }
  };
  fill(item, "one", 1, () => start - 1000);
  await questions();
  const one = await questions();
  fill(item, "hidden", 200, () => start - 1000);
  // The first after a change asks for more.
  await questions();
  expect(await questions()).toBe(one);
});
