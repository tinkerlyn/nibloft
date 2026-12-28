import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client, makeApp, setupAdmin } from "./helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const MIGRATIONS = path.resolve(import.meta.dirname, "../migrations");
// The search indexes, the table that gives each item its line in it, and that item's id column.
const INDEXES = [
  { fts: "pages_fts", rowids: "search_page_rowids", id: "page_id", source: "pages" },
  { fts: "attachments_fts", rowids: "search_attachment_rowids", id: "attachment_id", source: "attachments" },
  { fts: "annotations_fts", rowids: "search_annotation_rowids", id: "annotation_id", source: "file_annotations" },
] as const;

/** Every line of an index belongs to one item, by the number its item was given, and each item has one line at most. */
function expectConsistent(client: Database.Database) {
  for (const { fts, rowids, id } of INDEXES) {
    const lines = client.prepare(`SELECT f.rowid, f.${id} AS item, r.fts_rowid AS mapped FROM ${fts} f LEFT JOIN ${rowids} r ON r.${id} = f.${id}`).all() as {
      rowid: number;
      item: string;
      mapped: number | null;
    }[];
    for (const line of lines) expect(line.mapped, `${fts} ${line.item}`).toBe(line.rowid);
    expect(new Set(lines.map((l) => l.item)).size).toBe(lines.length);
  }
}

describe("search index", () => {
  let app: FastifyInstance;
  let boris: Client;
  let ws: string;
  const ids = async (q: string) => ((await boris.get(`/api/search?q=${encodeURIComponent(q)}`)).json().results as { id: string }[]).map((r) => r.id);

  beforeEach(async () => {
    app = await makeApp();
    boris = await setupAdmin(app);
    ws = await boris.personalWorkspace();
  });

  it("follows renames, content and cells, and forgets deleted pages", async () => {
    const page = await boris.createPage(ws, "Quarterly zeppelin report");
    const other = await boris.createPage(ws, "Zeppelin museum");
    expect((await ids("zeppelin")).sort()).toEqual([page, other].sort());

    // Renamed: found under the new title only.
    await boris.patch(`/api/pages/${page}`, { title: "Quarterly balloon report" });
    expect(await ids("zeppelin")).toEqual([other]);
    expect(await ids("balloon")).toEqual([page]);

    // Content written (as collaborative editing saves it): the old text leaves the index, the title stays.
    await boris.put(`/api/pages/${page}/content`, { markdown: "Figures for the hovercraft fleet" });
    expect(await ids("hovercraft")).toEqual([page]);
    await boris.put(`/api/pages/${page}/content`, { markdown: "Figures for the submarine fleet" });
    expect(await ids("hovercraft")).toEqual([]);
    expect(await ids("submarine")).toEqual([page]);
    expect(await ids("balloon")).toEqual([page]);

    // A cell changed: the background indexer writes cells_text again.
    const d = (await boris.post("/api/databases", { workspaceId: ws, parentId: null, title: "Fleet" })).json().database;
    const model = (await boris.post(`/api/databases/${d.id}/properties`, { name: "Model", type: "text", config: {} })).json().property;
    const row = (await boris.post(`/api/databases/${d.id}/rows`, { values: { [d.properties[0].id]: "Craft 1", [model.id]: "Albatross" } })).json().row.id;
    expect(await ids("albatross")).toEqual([row]);
    await boris.patch(`/api/databases/${d.id}/rows/${row}`, { values: { [model.id]: "Pelican" } });
    expect(await ids("albatross")).toEqual([]);
    expect(await ids("pelican")).toEqual([row]);
    expectConsistent(app.db.$client);

    // Trashed: out of the results; deleted for good: out of the index too.
    expect((await boris.delete(`/api/pages/${page}`)).statusCode).toBe(200);
    expect(await ids("submarine")).toEqual([]);
    expect((await boris.delete(`/api/pages/${page}/permanent`)).statusCode).toBe(200);
    const left = (table: string, column: string) => app.db.$client.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`).get(page) as { n: number };
    expect(left("pages_fts", "page_id").n).toBe(0);
    expect(left("search_page_rowids", "page_id").n).toBe(0);
    expect(await ids("zeppelin")).toEqual([other]);
    expectConsistent(app.db.$client);
  });

  it("stays right after VACUUM renumbers the pages", async () => {
    const created: string[] = [];
    for (let i = 0; i < 6; i++) created.push(await boris.createPage(ws, `Page ${i} walrus`));
    // Gaps in the implicit rowids of pages, which VACUUM may close.
    for (const id of created.slice(0, 3)) app.db.$client.prepare("DELETE FROM pages WHERE id = ?").run(id);
    app.db.$client.exec("VACUUM");
    await boris.patch(`/api/pages/${created[4]}`, { title: "Page 4 narwhal" });
    expect(await ids("walrus")).toEqual([created[3], created[5]].sort((a, b) => created.indexOf(a) - created.indexOf(b)));
    expect(await ids("narwhal")).toEqual([created[4]]);
    expectConsistent(app.db.$client);
  });

  it("finds the line to change by its number, never by reading the whole index", () => {
    const client = app.db.$client;
    const triggers = client.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%\\_fts%' ESCAPE '\\'`).all() as {
      name: string;
      sql: string;
    }[];
    const writes = triggers.flatMap(({ name, sql }) =>
      sql
        .slice(sql.indexOf("BEGIN") + 5, sql.lastIndexOf("END"))
        .split(";")
        .map((s) => s.trim())
        .filter((s) => /^(DELETE FROM|UPDATE)\s+`?\w+_fts`?/i.test(s))
        .map((s) => ({ name, statement: s.replace(/\b(old|new)\.\w+/g, "'x'") })),
    );
    // A delete in the insert, update and delete triggers of each of the three indexes.
    expect(writes.length).toBe(9);
    for (const { name, statement } of writes) {
      const plan = (client.prepare(`EXPLAIN QUERY PLAN ${statement}`).all() as { detail: string }[]).map((r) => r.detail);
      const fts = plan.filter((d) => /_fts VIRTUAL TABLE/.test(d));
      // "INDEX 0:" alone is a full scan; "INDEX 0:=" is a lookup by rowid.
      expect(fts, `${name}: ${plan.join(" / ")}`).toEqual([expect.stringMatching(/VIRTUAL TABLE INDEX \d+:=$/)]);
    }
  });
});

describe("search index migration", () => {
  it("rebuilds the indexes of an existing database from its pages, files and annotations", () => {
    // The migrations as they were before this one.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-migrations-"));
    fs.cpSync(MIGRATIONS, dir, { recursive: true });
    const journal = JSON.parse(fs.readFileSync(path.join(dir, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
    const at = journal.entries.findIndex((e) => e.tag === "0060_search_index_rowids");
    expect(at).toBeGreaterThan(0);
    journal.entries = journal.entries.slice(0, at);
    fs.writeFileSync(path.join(dir, "meta/_journal.json"), JSON.stringify(journal));

    const client = new Database(":memory:");
    const db = drizzle(client);
    migrate(db, { migrationsFolder: dir });
    expect(client.prepare("SELECT name FROM sqlite_master WHERE name = 'search_page_rowids'").get()).toBeUndefined();

    client.pragma("foreign_keys = OFF");
    const page = client.prepare("INSERT INTO pages (id, workspace_id, kind, title, content_text, cells_text) VALUES (?, 'w', ?, ?, ?, ?)");
    page.run("p1", "page", "Lighthouse keeper", "Notes on the foghorn", null);
    page.run("p2", "row", "Row two", null, "Colour: Vermilion");
    page.run("p3", "page", "Untouched", "", null);
    client
      .prepare("INSERT INTO attachments (id, page_id, filename, mime_type, size, text) VALUES (?, 'p1', ?, 'application/pdf', 1, ?)")
      .run("a1", "tides.pdf", "Spring tides and neap tides");
    const annotation = client.prepare(
      "INSERT INTO file_annotations (id, attachment_id, kind, color, page, anchor, seq, updated_at, quote, comment, deleted_at) VALUES (?, 'a1', 'highlight', 'yellow', 1, '{}', ?, 0, ?, ?, ?)",
    );
    annotation.run("n1", 1, "a quote about plankton", "check this", null);
    annotation.run("n2", 2, "a deleted quote about krill", null, 5);
    // An index that had drifted: a line lost, a stale one left behind.
    client.prepare("DELETE FROM pages_fts WHERE page_id = 'p1'").run();
    client.prepare("INSERT INTO pages_fts (page_id, title, body, cells) VALUES ('p3', 'Obsolete', 'mothballed', '')").run();
    client.pragma("foreign_keys = ON");

    migrate(db, { migrationsFolder: MIGRATIONS });
    const match = (fts: string, id: string, q: string) =>
      (client.prepare(`SELECT ${id} AS id FROM ${fts} WHERE ${fts} MATCH ? ORDER BY ${id}`).all(q) as { id: string }[]).map((r) => r.id);
    expect(match("pages_fts", "page_id", "lighthouse")).toEqual(["p1"]);
    expect(match("pages_fts", "page_id", "foghorn")).toEqual(["p1"]);
    expect(match("pages_fts", "page_id", "vermilion")).toEqual(["p2"]);
    expect(match("pages_fts", "page_id", "mothballed")).toEqual([]);
    expect(match("pages_fts", "page_id", "untouched")).toEqual(["p3"]);
    expect(match("attachments_fts", "attachment_id", "neap")).toEqual(["a1"]);
    expect(match("annotations_fts", "annotation_id", "plankton")).toEqual(["n1"]);
    expect(match("annotations_fts", "annotation_id", "krill")).toEqual([]);
    for (const { fts, rowids, source } of INDEXES) {
      const count = (table: string) => (client.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
      expect(count(rowids), rowids).toBe(count(source));
      expect(count(fts), fts).toBe(source === "file_annotations" ? 1 : count(source));
    }
    expectConsistent(client);

    // The new triggers take over: a change, a tombstone, a deletion.
    client.prepare("UPDATE pages SET title = 'Harbour master' WHERE id = 'p1'").run();
    client.prepare("UPDATE attachments SET filename = 'currents.pdf' WHERE id = 'a1'").run();
    client.prepare("UPDATE file_annotations SET deleted_at = 9 WHERE id = 'n1'").run();
    client.prepare("UPDATE file_annotations SET deleted_at = NULL WHERE id = 'n2'").run();
    client.prepare("DELETE FROM pages WHERE id = 'p2'").run();
    expect(match("pages_fts", "page_id", "lighthouse")).toEqual([]);
    expect(match("pages_fts", "page_id", "harbour foghorn")).toEqual(["p1"]);
    expect(match("pages_fts", "page_id", "vermilion")).toEqual([]);
    expect(match("attachments_fts", "attachment_id", "currents")).toEqual(["a1"]);
    expect(match("annotations_fts", "annotation_id", "plankton")).toEqual([]);
    expect(match("annotations_fts", "annotation_id", "krill")).toEqual(["n2"]);
    expectConsistent(client);
    client.close();
    removeTestTempDirSync(dir);
  });
});
