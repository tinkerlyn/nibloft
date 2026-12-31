import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { type Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

/** The work of a search: what its reader can reach is read once, and a full trash costs little. */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let hers: string;

beforeEach(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  hers = (await alice.post("/api/workspaces", { name: "Alice's" })).json().workspace.id;
});
afterEach(() => app.close());

const ids = async (q: string, limit = 20) =>
  ((await alice.get(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}`)).json().results as { id: string }[]).map(({ id }) => id);

async function many(count: number, title: (i: number) => string, parentId: string | null = null) {
  const user = await alice.id();
  const insert = app.db.$client.prepare(
    "INSERT INTO pages (id, workspace_id, parent_id, kind, title, created_by, created_at, updated_at) VALUES (?, ?, ?, 'page', ?, ?, ?, ?)",
  );
  app.db.$client.transaction(() => {
    for (let i = 0; i < count; i++) insert.run(randomUUID(), hers, parentId, title(i), user, Date.now() + i, Date.now() + i);
  })();
}

/** The statements of an answer, and how many rows each gave. */
async function work(run: () => Promise<unknown>) {
  const statement = Object.getPrototypeOf(app.db.$client.prepare("SELECT 1")) as { source: string; all: (...params: unknown[]) => unknown[] };
  const { all } = statement;
  const log: [string, number][] = [];
  statement.all = function (...params) {
    const rows = all.apply(this, params);
    log.push([this.source, rows.length]);
    return rows;
  };
  try {
    await run();
    return log;
  } finally {
    statement.all = all;
  }
}

describe("the work of a search", () => {
  it("reads once what its reader can reach, apart from the words", async () => {
    const page = await alice.createPage(hers, "Heron");
    const other = await alice.createPage(hers, "Lake");
    await many(20, (i) => `Page ${i}`);
    // With a link, and with a text that waits to be made again and can't be.
    const content = { type: "doc", content: [{ type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: page } }] }] };
    expect((await alice.put(`/api/pages/${other}/content`, { content })).statusCode).toBe(200);
    app.db.$client.prepare("UPDATE pages SET content_state = CAST('pageLink' AS BLOB) WHERE id = ?").run(other);
    app.db.$client.prepare("INSERT INTO page_link_work (page_id) VALUES (?)").run(other);
    await ids("warm");
    const statements = (
      await work(async () => {
        expect(await ids("heron page")).toEqual([]);
        expect(await ids("lake heron")).toEqual([other]);
      })
    ).map(([source]) => source);
    const matching = statements.filter((source) => /pages_fts MATCH|attachments_fts MATCH|annotations_fts MATCH/.test(source));
    expect(matching.length).toBeGreaterThan(3);
    for (const source of matching) expect(source).not.toMatch(/IN reach_|@reach|page_link_work|f\.rowid IN \(SELECT value/);
    expect(await ids("heron")).toEqual([page, other]);
    // The texts it made extracts of are kept nowhere.
    expect(app.db.$client.prepare("SELECT count(*) FROM temp.reader_extract_fts").pluck().get()).toBe(0);
  });

  it("leaves out what is deep in the trash before it reads any of it", async () => {
    const mine = await alice.createPage(hers, "Wombat");
    const folder = await alice.createPage(hers, "Folder");
    const below = await alice.createPage(hers, "Below", folder);
    await many(1000, (i) => `Wombat ${i}`, below);
    expect((await alice.delete(`/api/pages/${folder}`)).statusCode).toBe(200);
    const log = await work(async () => expect(await ids("wombat")).toEqual([mine]));
    expect(Math.max(...log.map(([, rows]) => rows))).toBeLessThan(50);
  });
});

it("goes from a title to the pages in its reader's reach that link to it, and to no others", async () => {
  const page = await alice.createPage(hers, "Heron");
  const lake = await alice.createPage(hers, "Lake");
  await many(20, (i) => `Page ${i}`);
  const board = (await boris.post("/api/workspaces", { name: "Board" })).json().workspace.id;
  const other = await boris.createPage(board, "Notes");
  const gone = await alice.createPage(hers, "Old notes");
  const content = (words: string) => ({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: words },
          { type: "pageLink", attrs: { pageId: page } },
        ],
      },
    ],
  });
  for (const [client, id, words] of [
    [alice, lake, "calm water "],
    [boris, other, "clear water "],
    [alice, gone, "marsh water "],
  ] as const)
    expect((await client.put(`/api/pages/${id}/content`, { content: content(words) })).statusCode).toBe(200);
  expect((await alice.delete(`/api/pages/${gone}`)).statusCode).toBeLessThan(300);
  await ids("heron");
  const linking = async (q: string) => (await work(() => ids(q))).filter(([source]) => source.includes("mobile_library_links l")).map(([, rows]) => rows);
  expect(await linking("heron")).toEqual([1]);
  expect(await ids("heron water")).toEqual([lake]);
  expect(await linking("heron water")).toEqual([1]);
  // Shared with her, it is one of them.
  expect((await boris.put(`/api/pages/${other}/shares`, { userId: await alice.id(), role: "viewer" })).statusCode).toBe(200);
  expect(await linking("heron")).toEqual([2]);
  expect((await ids("heron water")).sort()).toEqual([lake, other].sort());
});

it("a title that is what was typed comes first among hundreds with the word", async () => {
  const page = await alice.createPage(hers, "Meetings");
  app.db.$client.prepare("UPDATE pages SET updated_at = 1000 WHERE id = ?").run(page);
  await many(320, (i) => `Meetings of week ${i}`);
  for (const q of ["meetings", "Meet"]) expect((await ids(q))[0], q).toBe(page);
});

it("a search goes on while another server writes to the database", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-search-"));
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
    RATE_LIMIT: "false",
  });
  const server = await buildApp({ db: openDb(path.join(dir, "nibloft.db")), config });
  const other = new Database(path.join(dir, "nibloft.db"));
  try {
    const carol = await setupAdmin(server);
    const page = await carol.createPage(await carol.personalWorkspace(), "Heron");
    server.db.$client.pragma("busy_timeout = 20");
    for (const list of ["page_link_work", "mobile_library_link_work", "search_stale"]) {
      server.db.$client.prepare(`INSERT OR IGNORE INTO ${list} (page_id) VALUES (?)`).run(page);
      other.exec("BEGIN IMMEDIATE");
      const answer = await carol.get("/api/search?q=heron");
      other.exec("ROLLBACK");
      expect(answer.statusCode, list).toBe(200);
      expect((answer.json().results as { id: string }[]).map(({ id }) => id)).toEqual([page]);
      expect((await carol.get("/api/search?q=heron")).statusCode).toBe(200);
      // The next search has done what was left.
      expect(server.db.$client.prepare(`SELECT count(*) FROM ${list}`).pluck().get(), list).toBe(0);
    }
    // It doesn't wait long either, however many words there are, and leaves the setting as it was.
    server.db.$client.pragma("busy_timeout = 5000");
    const long = await carol.createPage(await carol.personalWorkspace(), "Heron lake");
    for (const list of ["page_link_work", "mobile_library_link_work", "search_stale"])
      server.db.$client.prepare(`INSERT OR IGNORE INTO ${list} (page_id) VALUES (?)`).run(long);
    other.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    const answer = await carol.get("/api/search?q=heron%20lake");
    const took = performance.now() - start;
    other.exec("ROLLBACK");
    expect((answer.json().results as { id: string }[]).map(({ id }) => id)).toEqual([long]);
    expect(took).toBeLessThan(4000);
    expect(server.db.$client.pragma("busy_timeout", { simple: true })).toBe(5000);
  } finally {
    other.close();
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
