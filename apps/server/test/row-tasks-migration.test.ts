import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { openDb } from "../src/db/index.js";
import { listRowTasks } from "../src/row-tasks.js";
import { addMobileMigrations } from "./old-migrations.js";

const migrations = fileURLToPath(new URL("../migrations", import.meta.url));
const tag = "0119_row_tasks";
const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string; when: number }[] };
const index = journal.entries.findIndex((entry) => entry.tag === tag);

let dir = "";
afterEach(() => {
  vi.unstubAllEnvs();
  if (dir) removeTestTempDirSync(dir);
});

it("is applied after every earlier migration", () => {
  expect(Math.max(...journal.entries.slice(0, index).map(({ when }) => when))).toBeLessThan(journal.entries[index]!.when);
});

it("finds the rows of the task lists that a server had before, and changes none", () => {
  dir = makeTestTempDir("nibloft-row-tasks-migration-");
  const older = path.join(dir, "old");
  const entries = journal.entries.slice(0, index);
  fs.mkdirSync(path.join(older, "meta"), { recursive: true });
  for (const entry of entries) fs.copyFileSync(path.join(migrations, `${entry.tag}.sql`), path.join(older, `${entry.tag}.sql`));
  fs.writeFileSync(path.join(older, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  addMobileMigrations(older, entries);
  const file = path.join(dir, "nibloft.db");
  vi.stubEnv("MIGRATIONS_DIR", older);
  const { $client: old } = openDb(file);
  vi.unstubAllEnvs();
  const config = (value: object) => `'${JSON.stringify(value)}'`;
  const options = ["todo", "done", "cancelled"].map((group) => ({ id: group, name: group, color: "gray", group }));
  old.exec(`
    INSERT INTO users (id, name, email, password_hash, role) VALUES ('anna', 'Anna', 'anna@example.test', 'unused', 'admin');
    INSERT INTO workspaces (id, name, kind) VALUES ('space', 'Space', 'shared');
    INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('space', 'anna', 'owner');
    INSERT INTO pages (id, workspace_id, kind, title) VALUES ('list', 'space', 'database', 'List'), ('other', 'space', 'database', 'Other');
    INSERT INTO database_properties (id, database_id, name, type, config) VALUES
      ('state', 'list', 'State', 'status', ${config({ options, meaning: ["task.status"] })}), ('who', 'list', 'Who', 'person', ${config({ meaning: ["task.assignee"] })}),
      ('by', 'list', 'By', 'date', ${config({ meaning: ["task.due"] })}), ('someone', 'other', 'Who', 'person', '{}');
    INSERT INTO pages (id, workspace_id, parent_id, kind, title, props) VALUES
      ('open', 'space', 'list', 'row', 'Open', ${config({ who: ["anna"], by: { start: "2027-01-02" } })}),
      ('finished', 'space', 'list', 'row', 'Finished', ${config({ who: ["anna"], state: "todo" })}),
      ('nobody', 'space', 'list', 'row', 'Nobody', NULL),
      ('plain', 'space', 'other', 'row', 'In no task list', ${config({ someone: ["anna"] })});
  `);
  // Later than it was made, as somebody does it.
  while (
    old.prepare("SELECT CAST(unixepoch('subsec') * 1000 AS integer) <= json_extract(field_clock, '$.parentId') FROM pages WHERE id = 'finished'").pluck().get()
  );
  old.prepare("UPDATE pages SET props = json_set(props, '$.state', 'done') WHERE id = 'finished'").run();
  const stored = (client: typeof old) => client.prepare("SELECT id, props, field_clock, updated_at FROM pages ORDER BY id").all();
  const before = stored(old);
  old.close();

  const db = openDb(file);
  try {
    const answer = listRowTasks(db, "anna", { limit: 10 });
    expect(answer.tasks).toMatchObject([{ id: "open", due: "2027-01-02" }]);
    expect(answer.done).toMatchObject([{ id: "finished" }]);
    expect(stored(db.$client)).toEqual(before);
  } finally {
    db.$client.close();
  }
});
