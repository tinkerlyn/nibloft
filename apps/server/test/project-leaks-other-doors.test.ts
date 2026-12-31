import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { prefix } from "./mobile-personal-test-helpers.js";
import { makeLeakTracker, SECRET, type LeakTracker } from "./project-leaks-data.js";
import type { Account } from "./project-leaks-matrix.js";

let app: FastifyInstance;
let tracker: LeakTracker;
type Json = Record<string, any>;
const ok = (answer: { statusCode: number; body: string; json(): any }): Json => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};

beforeAll(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
}, 60_000);
afterAll(async () => {
  usePartialDatabases(false);
  await app.close();
});

it("a button that writes to another database quotes nothing of its steps to whoever has a part of the button's", async () => {
  const { client, page } = tracker;
  const add = async (databaseId: string, name: string, type: string, config = {}) =>
    ok(await client.O.post(`/api/databases/${databaseId}/properties`, { name, type, config })).property.id as string;
  const go = await add(page.items, "Go", "button", { button: { label: "Go", color: "blue", steps: [], form: null } });
  const who = await add(page.reports, "Who", "person");
  const amount = await add(page.reports, "Amount", "number");
  const unread = await add(page.sprints, `${SECRET} amount`, "number");
  let pressed = 0;
  const press = async (account: Account, databaseId: string, values: Json) => {
    const steps = [{ type: "add_row", databaseId, values }];
    ok(await client.O.patch(`/api/databases/${page.items}/properties/${go}`, { config: { button: { label: "Go", color: "blue", steps, form: null } } }));
    const payload = { now: "2026-11-02T08:30", source: { kind: "column", databaseId: page.items, propertyId: go, rowId: page.plain } };
    const headers = { cookie: client[account].cookie, origin: "http://localhost:3000" };
    return app.inject({ method: "POST", url: "/api/buttons/run", headers, payload, remoteAddress: `10.9.0.${pressed++}` });
  };
  for (const account of ["E", "V", "G", "H"] as const) {
    for (const [databaseId, values] of [
      [page.reports, { [who]: `${SECRET} person` }],
      [page.reports, { [amount]: `${SECRET} many` }],
      [page.sprints, { [unread]: `${SECRET} many` }],
    ] as const) {
      const answer = await press(account, databaseId, values);
      expect(answer.statusCode, account).toBe(400);
      expect(answer.body, account).not.toContain(SECRET);
    }
  }
  // Whoever set it up is told what is wrong.
  expect((await press("O", page.reports, { [amount]: `${SECRET} many` })).body).toContain(SECRET);
});

it("whoever reads the whole tracker keeps the usual order of the search, also with a share of one project", async () => {
  const { client, page, column } = tracker;
  const make = async (title: string) => ok(await client.O.post(`/api/databases/${page.items}/rows`, { title, values: { [column.project]: [page.a] } })).row.id;
  const [best, newest] = [await make("One"), await make("Two")];
  const set = app.db.$client.prepare("UPDATE pages SET content_text = ?, updated_at = ? WHERE id = ?");
  set.run("echidna echidna echidna", 1000, best);
  set.run(`echidna ${"other words ".repeat(400)}`, Date.now(), newest);
  const found = async (account: Account) => ok(await client[account].get("/api/search?q=echidna")).results.map(({ id }: Json) => id);
  expect(await found("O")).toEqual([best, newest]);
  expect(await found("T")).toEqual([best, newest]);
  // Of a part, an order that nothing hidden changes.
  expect(await found("E")).toEqual([newest, best]);
});

// Passes without the cures, and fails without `told` on the events meant for one person (`threadFrames`), which no other test notices.
it("an iPad isn't sent again that a comment named its person, when the item left and came back since", async () => {
  const { client, page, column, ids } = tracker;
  const id = ok(await client.O.post(`/api/databases/${page.items}/rows`, { title: "Comes back", values: { [column.project]: [page.a] } })).row.id as string;
  const { thread } = ok(await client.O.post(`/api/pages/${id}/comments`, { body: `First <@${ids.V}>`, format: "markdown" }));
  for (const project of [page.b, page.a]) {
    await new Promise((done) => setTimeout(done, 5));
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: { [column.project]: [project] } }));
  }
  await new Promise((done) => setTimeout(done, 5));
  ok(await client.O.post(`/api/comments/threads/${thread.id}/replies`, { body: `Since then <@${ids.V}>`, format: "markdown" }));
  const answer = await app.inject({ method: "POST", url: `${prefix}/snapshot`, headers: await tracker.device("V"), payload: { limit: 200 } });
  const events = ok(answer).changes.flatMap(({ frame }: Json) => (frame?.kind === "event" ? [frame.value] : []));
  expect(events.length).toBeGreaterThan(0);
  expect(answer.body).not.toContain(thread.comments[0].id);
});

// Passes without the cures, and fails without the question for the trash in `partsOf`, which no other test notices.
it("the list of databases doesn't name a tracker below a page in the trash", async () => {
  const { client, page, workspaceId } = tracker;
  const sqlite = app.db.$client;
  const above = await client.O.createPage(workspaceId, "Above");
  const listed = async () => ok(await client.E.get("/api/databases?partial=1")).databases.map(({ id }: Json) => id);
  sqlite.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(above, page.items);
  expect(await listed()).toContain(page.items);
  sqlite.prepare("UPDATE pages SET deleted_at = ? WHERE id = ?").run(Date.now(), above);
  expect(await listed()).not.toContain(page.items);
});
