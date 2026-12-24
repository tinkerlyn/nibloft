import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { encodeContent, setProsemirrorJSON } from "../src/collab.js";
import { openDb } from "../src/db/index.js";

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));

it("upgrades the populated pre-type SQLite schema without changing any existing page or body bytes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-page-type-migration-"));
  const file = path.join(dir, "database.sqlite");
  try {
    const oldMigrations = path.join(dir, "legacy-migrations");
    fs.mkdirSync(path.join(oldMigrations, "meta"), { recursive: true });
    const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta", "_journal.json"), "utf8")) as { entries: { tag: string }[] };
    const newEntry = journal.entries.findIndex(({ tag }) => tag === "0061_page_types");
    expect(newEntry).toBeGreaterThan(0);
    journal.entries = journal.entries.slice(0, newEntry);
    for (const { tag } of journal.entries) fs.copyFileSync(path.join(migrations, `${tag}.sql`), path.join(oldMigrations, `${tag}.sql`));
    fs.writeFileSync(path.join(oldMigrations, "meta", "_journal.json"), JSON.stringify(journal));

    const pageData = [
      { id: "document", kind: "page", parent: null, template: false, props: null },
      { id: "database", kind: "database", parent: "document", template: false, props: null },
      { id: "row", kind: "row", parent: "database", template: false, props: { course: "Physics" } },
      { id: "page-template", kind: "page", parent: null, template: true, props: null },
      { id: "row-template", kind: "row", parent: "database", template: true, props: { course: "Chemistry" } },
      { id: "home", kind: "page", parent: null, template: false, props: null },
      { id: "synced", kind: "block", parent: "document", template: false, props: null },
    ];
    const extraTables = ["users", "workspaces", "database_properties", "attachments", "file_annotations", "page_snapshots", "public_links", "sync_changes"];
    const capture = (sqlite: Database.Database, pageColumns: string[]) => ({
      pages: sqlite.prepare(`SELECT ${pageColumns.join(", ")} FROM pages ORDER BY id`).all(),
      ...Object.fromEntries(extraTables.map((t) => [t, sqlite.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()])),
    });

    const old = new Database(file);
    const columns = (() => {
      try {
        old.pragma("foreign_keys = ON");
        migrate(drizzle(old), { migrationsFolder: oldMigrations });
        old.exec(`
          INSERT INTO users (id, name, email, password_hash, home_page_id) VALUES ('owner', 'Owner', 'owner@example.test', 'fixture', 'home');
          INSERT INTO workspaces (id, name, kind, created_by) VALUES ('space', 'Fixture', 'shared', 'owner');
          INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('space', 'owner', 'owner');
        `);
        const add = old.prepare(`
          INSERT INTO pages (id, workspace_id, title, kind, parent_id, template, created_by, props, content_state, content_json, content_text)
          VALUES (?, 'space', ?, ?, ?, ?, 'owner', ?, ?, ?, ?)
        `);
        for (const { id, kind, parent, template, props } of pageData) {
          const ydoc = new Y.Doc();
          setProsemirrorJSON(ydoc, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `Before upgrade: ${id}` }] }] });
          const { state, json, text } = encodeContent(ydoc);
          add.run(
            id,
            id,
            kind,
            parent,
            Number(template),
            props ? JSON.stringify(props) : null,
            kind === "database" ? null : state,
            kind === "database" ? null : JSON.stringify(json),
            kind === "database" ? null : text,
          );
          ydoc.destroy();
        }
        old.exec(`
          INSERT INTO database_properties (id, database_id, name, type) VALUES ('course', 'database', 'Course', 'text');
          INSERT INTO attachments (id, page_id, filename, mime_type, size) VALUES ('pdf', 'row', 'lecture.pdf', 'application/pdf', 30);
          INSERT INTO file_annotations (id, attachment_id, kind, color, page, anchor, seq, updated_at)
            VALUES ('annotation', 'pdf', 'highlight', 'yellow', 0, '{}', 1, 1);
          INSERT INTO page_snapshots (id, page_id, title, content) SELECT 'snapshot', id, title, content_json FROM pages WHERE id = 'document';
          INSERT INTO public_links (page_id, token) VALUES ('document', 'original-link');
        `);
        return (old.pragma("table_info(pages)") as { name: string }[]).map(({ name }) => name);
      } catch (error) {
        old.close();
        throw error;
      }
    })();
    expect(columns).not.toContain("page_type");
    const before = capture(old, columns);
    old.close();

    const migrated = openDb(file);
    try {
      const sqlite = migrated.$client;
      expect(sqlite.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
      // Links made before a link could choose the views it publishes: no choice made, and not whole databases.
      const links = (before as Record<string, unknown[]>).public_links!.map((link) => ({ ...(link as object), views: "{}", whole_databases: 0 }));
      expect(capture(sqlite, columns)).toEqual({ ...before, public_links: links });
      const types = sqlite.prepare("SELECT page_type FROM pages").pluck().all();
      expect(types).toEqual(pageData.map(() => null));
      expect(sqlite.prepare("SELECT COUNT(*) FROM file_page_bodies").pluck().get()).toBe(0);
    } finally {
      migrated.$client.close();
    }
  } finally {
    removeTestTempDirSync(dir);
  }
});
