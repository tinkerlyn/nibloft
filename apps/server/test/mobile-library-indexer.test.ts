import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pages } from "../src/db/schema.js";
import { libraryLinkIndexer } from "../src/mobile/library/link-index.js";
import { makeApp, setupAdmin, type Client } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
});
afterEach(async () => {
  await app.close();
  app.db.$client.close();
  rmSync(app.config.dataDir, { recursive: true, force: true });
});

it("logs malformed bodies once, removes stale edges and continues with later pages", async () => {
  const ws = await admin.personalWorkspace();
  const [poisoned, later] = [await admin.createPage(ws, "First"), await admin.createPage(ws, "Second")].sort() as [string, string];
  const bad = { type: "doc", content: [{ type: "text", text: "x", marks: { type: "link" } }] };
  const linked = (pageId: string) => ({ type: "doc", content: [{ type: "pageMention", attrs: { pageId } }] });
  const save = (id: string, pageId: string) =>
    app.db
      .update(pages)
      .set({ contentJson: linked(pageId) })
      .where(eq(pages.id, id))
      .run();
  const log = vi.fn();
  const index = libraryLinkIndexer(app.db, log);
  save(poisoned, later);
  index(100_000, Infinity);
  const targets = app.db.$client.prepare<[string], string>("SELECT target_id FROM mobile_library_links WHERE body_id = ? AND kind = 'body'").pluck();
  expect(targets.all(poisoned)).toEqual([later]);
  app.db.$client.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(JSON.stringify(bad), poisoned);
  save(later, poisoned);
  const queued = () => app.db.$client.prepare<[], string>("SELECT page_id FROM mobile_library_link_work ORDER BY page_id").pluck().all();
  expect(queued()).toEqual([poisoned, later]);
  expect(index(2, Infinity)).toBe(2);
  expect(queued()).toEqual([]);
  expect(targets.all(poisoned)).toEqual([]);
  expect(targets.all(later)).toEqual([poisoned]);
  expect(index()).toBe(0);
  expect(log).toHaveBeenCalledExactlyOnceWith(poisoned, expect.any(TypeError));
  save(poisoned, later);
  expect(index(1, Infinity)).toBe(1);
  expect(targets.all(poisoned)).toEqual([later]);
  expect(log).toHaveBeenCalledTimes(1);
});
const deepJson = '{"type":"doc","content":[' + '{"type":"paragraph","content":['.repeat(20000) + '{"type":"text","text":"x"}' + "]}".repeat(20000) + "]}";
const bodies: [string, string][] = [
  ["marks is an object", JSON.stringify({ type: "doc", content: [{ type: "text", text: "x", marks: { type: "link" } }] })],
  ["content is a string", JSON.stringify({ type: "doc", content: "abc" })],
  ["null child", JSON.stringify({ type: "doc", content: [null] })],
  ["top-level array", JSON.stringify([1, 2])],
  ["top-level number", "5"],
  ["not JSON", "{oops"],
  ["href is a number", JSON.stringify({ type: "doc", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: 5 } }] }] })],
  ["attrs null on mention", JSON.stringify({ type: "doc", content: [{ type: "pageMention", attrs: null }] })],
  ["pageId is an object", JSON.stringify({ type: "doc", content: [{ type: "pageMention", attrs: { pageId: { a: 1 } } }] })],
  ["20,000 levels deep", deepJson],
];
it.each(bodies)("a stored body where %s does not stall the index", async (_label, bad) => {
  const ws = await admin.personalWorkspace();
  const target = await admin.createPage(ws, "target");
  const poisoned = await admin.createPage(ws, "poisoned");
  const later = await admin.createPage(ws, "later");
  const index = libraryLinkIndexer(app.db);
  index(100_000, Infinity);
  const sql = app.db.$client;
  sql.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(bad, poisoned);
  sql
    .prepare("UPDATE pages SET content_json = ? WHERE id = ?")
    .run(JSON.stringify({ type: "doc", content: [{ type: "pageMention", attrs: { pageId: target } }] }), later);
  let thrown: unknown;
  for (let i = 0; i < 3; i++)
    try {
      index();
    } catch (e) {
      thrown = e;
    }
  expect(String(thrown ?? "")).toBe("");
  expect(sql.prepare("SELECT count(*) AS n FROM mobile_library_link_work").get()).toEqual({ n: 0 });
  expect(sql.prepare("SELECT count(*) AS n FROM mobile_library_links WHERE source_id = ? AND target_id = ?").get(later, target)).toEqual({ n: 1 });
});
