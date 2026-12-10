import assert from "node:assert/strict";
import type { Db } from "../src/db/index.js";

export const pageId = (index: number) => `0abc1234-0000-4000-8000-${String(index).padStart(12, "0")}`;

export function seedCatalog(sqlite: Db["$client"], pageCount: number, rowCount = 0) {
  const insert = sqlite.prepare("INSERT INTO pages (id, workspace_id, title, parent_id, position) VALUES (?, ?, ?, ?, ?)");
  sqlite.transaction(() => {
    sqlite.exec(`
    INSERT INTO users (id, email, name, password_hash) VALUES ('reader', 'reader@example.test', 'Reader', 'bench');
    INSERT INTO workspaces (id, name, kind) VALUES ('team', 'Team', 'shared'), ('external', 'External', 'shared');
    INSERT INTO groups (id, name) VALUES ('readers', 'Readers');
    INSERT INTO group_members (group_id, user_id) VALUES ('readers', 'reader');
    INSERT INTO workspace_group_members (workspace_id, group_id, role) VALUES ('team', 'readers', 'viewer');
  `);
    insert.run("private-ancestor", "external", "Private root", null, 0);
    insert.run("shared-root", "external", "Shared root", "private-ancestor", 0);
    insert.run("private-move", "external", "Unrelated to the shared branch", "private-ancestor", 1);
    sqlite.exec("INSERT INTO page_group_permissions (page_id, group_id, role) VALUES ('shared-root', 'readers', 'commenter')");
    const boundary = Math.floor(pageCount * 0.8);
    for (let i = 0; i < pageCount - 1; i++) {
      const workspace = i < boundary ? "team" : "external";
      const parent =
        i < 10 || i === boundary
          ? workspace === "external"
            ? "shared-root"
            : null
          : pageId(Math.max(workspace === "external" ? boundary : 0, Math.floor(i / 10)));
      insert.run(pageId(i), workspace, `Catalog page ${i} in the benchmark tree`, parent, i % 10);
    }
    if (rowCount) {
      sqlite.exec("INSERT INTO pages (id, workspace_id, title, kind) VALUES ('large-db', 'team', 'Large database', 'database')");
      const seq = () => sqlite.prepare("SELECT max(seq) FROM mobile_catalog_changes").pluck().get();
      const before = seq();
      const insertRow = sqlite.prepare("INSERT INTO pages (id, workspace_id, parent_id, title, position, kind) VALUES (?, 'team', 'large-db', ?, ?, 'row')");
      for (let i = 0; i < rowCount; i++) insertRow.run(`row-${i}`, `Row ${i} in the large database`, i);
      assert.equal(seq(), before, "ordinary row import must not advance the catalog watermark");
      sqlite.exec(`
      INSERT INTO favorites (user_id, page_id, position) VALUES ('reader', 'row-0', 0);
      INSERT INTO page_visits (user_id, page_id, visited_at) VALUES ('reader', 'row-1', 42);
      INSERT INTO page_group_permissions (page_id, group_id, role) VALUES ('row-2', 'readers', 'commenter');
    `);
    }
  })();
}
