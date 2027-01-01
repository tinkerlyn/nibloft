import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { readContent, writeInitialContent } from "../src/collab.js";
import { openDb, type Db } from "../src/db/index.js";
import { migrateMobile, readMobileMigrationJournal } from "../src/db/mobile-migrations.js";
import { pages, workspaces } from "../src/db/schema.js";
import { rebuildPageTasks, refreshPageTasks } from "../src/tasks.js";

// Some tests migrate a new database in each of six orders.
vi.setConfig({ testTimeout: 30_000 });

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const mobileDir = path.join(migrations, "mobile");
const taskSlot = "0033_s20_task_commands";
const pageSlot = "0032_s19_page_commands";
const librarySlot = "0031_s18_library_device_api";
const journal = readMobileMigrationJournal(mobileDir);
let db: Db | undefined;
let dir: string | undefined;
afterEach(() => {
  db?.$client.close();
  db = undefined;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/** Without the given ones, and without later ones that need them. */
function stageMobile(target: string, excluded: readonly string[]) {
  const needs = (tag: string): string[] => {
    const file = path.join(mobileDir, `${tag}.json`);
    return (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).dependsOn) || [];
  };
  const left = new Set(excluded);
  for (const tag of journal) if (needs(tag).some((needed) => left.has(needed))) left.add(tag);
  fs.cpSync(mobileDir, target, { recursive: true, filter: (source) => ![...left].some((slot) => path.basename(source).startsWith(slot.slice(0, 4))) });
  fs.writeFileSync(path.join(target, "journal.json"), JSON.stringify(journal.filter((tag) => !left.has(tag))));
  return target;
}

it.each([true, false])("applies 0033 on populated data with 0032 already present = %s and accepts the Library migration later", (hasPageSlot) => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-s20-migration-"));
  const excluded = hasPageSlot ? [librarySlot, taskSlot] : [librarySlot, pageSlot, taskSlot];
  const before = path.join(dir, "before");
  fs.cpSync(migrations, before, { recursive: true, filter: (source) => source !== mobileDir });
  stageMobile(path.join(before, "mobile"), excluded);
  vi.stubEnv("MIGRATIONS_DIR", before);
  try {
    db = openDb(":memory:");
  } finally {
    vi.unstubAllEnvs();
  }
  const sqlite = db.$client;
  const pageId = "task-page";
  db.insert(workspaces).values({ id: "space", name: "Space", kind: "shared" }).run();
  db.insert(pages).values({ id: pageId, workspaceId: "space", title: "Tasks" }).run();
  writeInitialContent(db, pageId, {
    type: "doc",
    content: [
      {
        type: "taskList",
        content: [
          { type: "taskItem", attrs: { blockId: "a", checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "Existing" }] }] },
        ],
      },
    ],
  });
  rebuildPageTasks(db, pageId, readContent(null, db, pageId));
  sqlite.exec("DELETE FROM page_tasks_stale");
  expect(sqlite.prepare("SELECT count(*) FROM page_tasks WHERE page_id = ?").pluck().get(pageId)).toBe(1);
  expect(sqlite.prepare("SELECT count(*) FROM page_tasks_stale").pluck().get()).toBe(0);
  expect(sqlite.prepare("SELECT count(*) FROM mobile_personal_task_clocks").pluck().get()).toBe(1);
  sqlite.prepare("INSERT INTO mobile_personal_field_orders VALUES (?, ?, ?, ?, ?)").run("task:task:old", "checked", pageId, "state", 1);
  sqlite.prepare("INSERT INTO mobile_personal_field_orders VALUES (?, ?, ?, ?, ?)").run("thread:old", "resolved", pageId, "state", 1);

  const taskOnly = stageMobile(
    path.join(dir, "with-task-slot"),
    excluded.filter((tag) => tag !== taskSlot),
  );
  migrateMobile(sqlite, taskOnly, { strict: true });
  expect(sqlite.prepare("SELECT count(*) FROM page_tasks_stale WHERE page_id = ?").pluck().get(pageId)).toBe(1);
  expect(sqlite.prepare("SELECT name FROM sqlite_schema WHERE name = 'mobile_personal_task_clocks'").get()).toBeUndefined();
  expect(sqlite.prepare("SELECT target FROM mobile_personal_field_orders").pluck().all()).toEqual(["thread:old"]);
  refreshPageTasks(db);
  expect(sqlite.prepare("SELECT count(*) FROM mobile_personal_task_lines WHERE page_id = ?").pluck().get(pageId)).toBe(1);

  migrateMobile(sqlite, mobileDir, { strict: true });
  // Later migrations may follow these in the journal, so compare only the three slots under test.
  const slots = [librarySlot, pageSlot, taskSlot];
  const applied = sqlite.prepare("SELECT tag FROM _nibloft_mobile_migrations ORDER BY rowid").pluck().all() as string[];
  expect(applied.filter((tag) => slots.includes(tag))).toEqual(hasPageSlot ? [pageSlot, taskSlot, librarySlot] : [taskSlot, librarySlot, pageSlot]);
});

it.each([
  ["Library, page commands and task commands", [librarySlot, pageSlot, taskSlot]],
  ["task commands, retired page IDs and catalog positions", [taskSlot, "0034_s19_retired_page_ids", "0035_s05b_catalog_reader_positions"]],
] as const)("gets the fresh schema in all six arrival orders for %s", (_name, slots: readonly string[]) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-s20-orders-"));
  dir = root;
  function run(steps: string[], order: readonly string[]) {
    const sqlite = new Database(":memory:");
    try {
      sqlite.pragma("foreign_keys = ON");
      migrate(drizzle(sqlite), { migrationsFolder: migrations });
      for (const step of steps) migrateMobile(sqlite, step, { strict: true });
      const applied = sqlite.prepare("SELECT tag FROM _nibloft_mobile_migrations ORDER BY rowid").pluck().all() as string[];
      expect(applied.filter((tag) => slots.includes(tag))).toEqual(order);
      return sqlite.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
    } finally {
      sqlite.close();
    }
  }
  const fresh = run([mobileDir], slots);
  const base = stageMobile(path.join(root, "base"), slots);
  for (const first of slots) {
    for (const second of slots.filter((slot) => slot !== first)) {
      const third = slots.find((slot) => slot !== first && slot !== second)!;
      const firstStage = stageMobile(path.join(root, first, second, "first"), [second, third]);
      const secondStage = stageMobile(path.join(root, first, second, "second"), [third]);
      const order = [first, second, third];
      expect(run([base, firstStage, secondStage, mobileDir], order), order.join(", ")).toEqual(fresh);
    }
  }
});
