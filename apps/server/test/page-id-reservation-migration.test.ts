import path from "node:path";
import { expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { openDb } from "../src/db/index.js";
import { pageIdMigration, writeLegacyPageIdMigrations } from "./fixtures/page-id-migrations.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

it("keeps both reservation triggers on pages after all migrations", () => {
  const { $client } = openDb(":memory:");
  try {
    expect(
      $client
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'pages' AND name LIKE 'surface_%page_id' ORDER BY name")
        .pluck()
        .all(),
    ).toEqual(["surface_reserved_page_id", "surface_retire_page_id"]);
  } finally {
    $client.close();
  }
});

it("keeps existing reservations and recovers known deletes without reserving live or ambiguous old desktop IDs", () => {
  const dir = makeTestTempDir("page-id-reservation-upgrade-");
  const legacyMigrations = path.join(dir, "legacy");
  const file = path.join(dir, "test.db");
  try {
    writeLegacyPageIdMigrations(legacyMigrations);
    vi.stubEnv("MIGRATIONS_DIR", legacyMigrations);
    const old = openDb(file);
    vi.unstubAllEnvs();
    try {
      old.$client.exec(`
        INSERT INTO workspaces (id, name, kind) VALUES ('old-space', 'Old', 'shared'), ('new-space', 'New', 'shared');
        INSERT INTO pages (id, workspace_id, kind, page_type) VALUES
          ('notebook', 'old-space', 'page', 'notebook'),
          ('desktop-journal', 'old-space', 'row', 'document'),
          ('mobile-journal', 'old-space', 'page', 'document'),
          ('audit', 'old-space', 'page', 'document'),
          ('offline-key', 'old-space', 'page', 'whiteboard'),
          ('live-offline-key', 'old-space', 'page', 'notebook'),
          ('already-reused', 'old-space', 'page', 'document'),
          ('moved', 'old-space', 'page', 'document'),
          ('ambiguous-pull', 'old-space', 'page', 'document');
        INSERT INTO surface_create_keys (actor, op_id, hash, page_id)
        VALUES ('actor', randomblob(16), randomblob(32), 'offline-key'),
          ('actor', randomblob(16), randomblob(32), 'live-offline-key');
        DELETE FROM pages WHERE id IN ('notebook', 'desktop-journal', 'mobile-journal', 'audit', 'offline-key', 'already-reused');
        INSERT INTO pages (id, workspace_id) VALUES ('already-reused', 'old-space');
        UPDATE pages SET workspace_id = 'new-space' WHERE id = 'moved';
        INSERT INTO sync_changes (entity, entity_id, workspace_id, deleted, at)
        VALUES ('page', 'moved', 'old-space', 1, 0), ('property', 'property-only', 'old-space', 1, 0), ('page', 'not-a-delete', 'old-space', 0, 0);
        INSERT INTO mobile_catalog_changes (entity, entity_id, deleted)
        VALUES ('property', 'mobile-property-only', 1), ('page', 'trash-change', 1);
        INSERT INTO audit_events (id, action, target_type, target_id)
        VALUES ('audit-event', 'page.deleted', 'page', 'audit'), ('audit-other', 'page.restored', 'page', 'restored-only');
        INSERT INTO sync_state (key, value) VALUES ('applying', 'server');
        DELETE FROM pages WHERE id = 'ambiguous-pull';
        DELETE FROM sync_state WHERE key = 'applying';
        DELETE FROM sync_changes WHERE entity_id IN ('notebook', 'mobile-journal', 'audit', 'offline-key');
        DELETE FROM mobile_catalog_changes WHERE entity_id IN ('notebook', 'desktop-journal', 'audit', 'offline-key');
      `);
    } finally {
      old.$client.close();
    }

    const upgraded = openDb(file);
    try {
      const raw = upgraded.$client;
      const reservations = () => raw.prepare("SELECT id FROM surface_retired_pages ORDER BY id").pluck().all();
      const retired = ["audit", "desktop-journal", "mobile-journal", "notebook", "offline-key"];
      expect(reservations()).toEqual(retired);
      expect(raw.prepare("SELECT wr FROM pragma_table_list WHERE name = 'surface_retired_pages'").pluck().get()).toBe(1);
      const insert = raw.prepare("INSERT INTO pages (id, workspace_id) VALUES (?, 'new-space')");
      for (const id of retired) expect(() => insert.run(id)).toThrow("page_id_unavailable");
      for (const id of ["ambiguous-pull", "property-only", "not-a-delete", "mobile-property-only", "trash-change", "restored-only"]) insert.run(id);
      raw.exec("UPDATE pages SET title = 'Still editable' WHERE id IN ('moved', 'already-reused')");
      raw.exec("DELETE FROM pages WHERE id IN ('moved', 'already-reused')");
      expect(reservations()).toEqual(["already-reused", "audit", "desktop-journal", "mobile-journal", "moved", "notebook", "offline-key"]);
      expect(raw.pragma("foreign_key_check")).toEqual([]);
    } finally {
      upgraded.$client.close();
    }
    const again = openDb(file);
    try {
      expect(again.$client.prepare("SELECT count(*) FROM _nibloft_mobile_migrations WHERE tag = ?").pluck().get(pageIdMigration)).toBe(1);
    } finally {
      again.$client.close();
    }
  } finally {
    vi.unstubAllEnvs();
    removeTestTempDirSync(dir);
  }
});
