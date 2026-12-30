import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { makeApp } from "./helpers.js";
import { rowWritePlaces, serverSources } from "./row-write-places.js";

/**
 * Every place in the server that adds a row, or changes its title, its cells, its database or whether it is in the trash.
 * All of them have to run inside `recordChanges`, so that the change record (docs/TRACKER_CONTRACTS.md, "The change record
 * and events") knows who did it and by which way, and events are raised.
 *
 * Is this test failing? Then there is a new place. See that whoever starts the operation wraps it in `recordChanges`, with
 * a source from "Where each source is set" in the contracts, add a test that the line is there, and list the place here
 * with how many writes it has.
 */
const SHARED = "a function of the everyday ways: its callers record";
const COLUMN = "a changed column: the way of the person who changed it";
const NO_ROW = "makes or changes no row of a database";
const PLACES: Record<string, [writes: number, how: string]> = {
  "capture-migration.ts › migrateLegacyInboxes": [1, NO_ROW],
  "capture.ts › insertCapturePage": [1, NO_ROW],
  "collab.ts › saveDocumentContent": [1, "the text of a page, which isn't recorded"],
  "database-mutations.ts › deleteDatabaseProperty": [1, COLUMN],
  "database-mutations.ts › updateDatabaseProperty": [2, COLUMN],
  "databases.ts › createDatabase": [1, NO_ROW],
  "databases.ts › syncTwinsOfNewRows": [1, "other_side"],
  "databases.ts › takeOutOfLists": [1, "other_side"],
  "databases.ts › writeTwin": [1, "other_side"],
  "demo.ts › writePage": [1, "copy"],
  "file-pages.ts › insertFilePage": [1, NO_ROW],
  "file-pages.ts › insertFilePageRecord": [1, "import"],
  "gallery.ts › insertBuiltin": [1, "copy"],
  "history.ts › finishHistoryRestore": [1, "the person's way"],
  "home.ts › ensureHomePage": [1, NO_ROW],
  "import-files.ts › runFileImport › createDatabase": [1, NO_ROW],
  "import-files.ts › undoFileImport": [1, "the person's way"],
  "import-surface-workspace.ts › importSurfaceWorkspace › publish": [1, "import"],
  "import.ts › preparePageInsert": [1, "import"],
  "item-keys.ts › clearNumbers": [1, COLUMN],
  "item-keys.ts › writeProps": [1, SHARED],
  "link-kinds.ts › completeLinks": [1, "column"],
  "link-kinds.ts › removeColumns": [1, "column"],
  "notion/importer.ts › importPages": [4, "import"],
  "notion/importer.ts › importPages › placeSynced": [2, NO_ROW],
  "notion/importer.ts › importPages › setImageIcon": [1, "the icon, which isn't recorded"],
  "notion/importer.ts › importPages › writeColumn": [1, "import"],
  "own-space.ts › keepInAccountSpace": [1, NO_ROW],
  "page-creation.ts › insertPage": [1, NO_ROW],
  "page-editing.ts › writePageEdit": [1, SHARED],
  "page-editing.ts › writePageMove": [1, "the person's way. Rows can't be moved so far"],
  "page-links.ts › cleanContent › write": [1, "the text of a page, which isn't recorded"],
  "property-meanings.ts › settleOwnedLists": [1, "column, in an import other_side"],
  "routes/databases.ts › databaseRoutes › POST /:id/rows/delete": [1, "the person's way"],
  "routes/databases.ts › databaseRoutes › POST /:id/templates": [1, "row templates have no lines"],
  "row-creation.ts › insertRow": [1, SHARED],
  "row-creation.ts › writeRowEdit": [1, SHARED],
  "row-duplication.ts › duplicateRow › onCreate": [1, "copy"],
  "sidebar-actions.ts › writeLifecycle": [1, "the person's way"],
  "standard-row-creation.ts › withStandardRowCreation › onCreate": [1, SHARED],
  "subitems.ts › moveDates": [1, "date_shift"],
  "surface-import.ts › importSingleSurface": [1, "import"],
  "synced-blocks.ts › createSyncedBlock": [1, NO_ROW],
  "templates.ts › copyTree › writeRows › writeCopy": [2, "copy. A new row from a template: like any new row"],
};

describe("the places that change rows", () => {
  it("are all listed, each with how it is recorded", () => {
    expect(rowWritePlaces(serverSources())).toEqual(Object.fromEntries(Object.entries(PLACES).map(([place, [writes]]) => [place, writes])));
  });

  it("a new one is found, in Drizzle and in SQL, and one that touches nothing recorded is not", () => {
    const found = (body: string) => Object.keys(rowWritePlaces([["new.ts", `function change(db, changes) { ${body} }`]]));
    for (const body of [
      "db.insert(pages).values({}).run()",
      "db.update(pages).set({ title: 'x' }).run()",
      "db.update(pages).set({ icon: null, props }).run()",
      "db.update(schema.pages).set({ deletedAt: null }).run()",
      "db.update(pages).set(changes).run()",
      "db.update(pages).set({ ...changes }).run()",
      "const change = db.update(pages); change.set({ icon: null })",
      "client.prepare('UPDATE pages SET props = ? WHERE id = ?')",
      "client.exec(`INSERT INTO pages (id) VALUES ('x')`)",
      "db.run(sql`UPDATE ${pages} SET parent_id = ${to}`)",
      "db.run(sql`UPDATE pages SET ${sql.raw(column)} = 1`)",
    ])
      expect(found(body), body).toEqual(["new.ts › change"]);
    for (const body of [
      "db.update(pages).set({ icon: null, position: 1 }).run()",
      "db.update(databaseViews).set({ title: 'x' }).run()",
      "client.prepare('UPDATE pages SET cells_text = ? WHERE title = ?')",
      "client.prepare('SELECT title FROM pages')",
      "client.prepare('INSERT INTO pages_fts (title) VALUES (?)')",
    ])
      expect(found(body), body).toEqual([]);
    expect(Object.keys(rowWritePlaces([["routes.ts", "const routes = async (app) => { app.post('/:id/x', async (req) => { db.insert(pages) }) }"]]))).toEqual([
      "routes.ts › routes › POST /:id/x",
    ]);
  });
});

describe("the triggers of the database", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = await makeApp();
  });
  afterAll(() => app.close());

  // Written by SQLite itself, no code of the server shows it.
  it("change nothing that is recorded", () => {
    const triggers = app.db.$client.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all() as { name: string; sql: string }[];
    expect(triggers.length).toBeGreaterThan(20);
    const writing = triggers.flatMap(({ name, sql }) =>
      [...sql.matchAll(/\b(?:UPDATE\s+pages\s+SET|INSERT\s+INTO\s+pages\b|REPLACE\s+INTO\s+pages\b)([\s\S]*?)(?:\bWHERE\b|;)/gi)]
        .filter(([all, set]) => !/^UPDATE/i.test(all) || /\b(title|props|parent_id|deleted_at)\s*=/i.test(set!))
        .map(() => name),
    );
    expect(writing).toEqual([]);
  });
});
