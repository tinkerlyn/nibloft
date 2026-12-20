// A replica saved by the app from before files could be added to a database file cell (fixtures/old-replica, made by
// make.sh from the commit in its COMMIT file) upgrades through 503 with every table unchanged, and its queued cell
// edit, Document edit and File page each reach the server once.
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { buildApp } from "../../../server/src/app.ts";
import { loadConfig } from "../../../server/src/config.ts";
import { openDb } from "../../../server/src/db/index.ts";
import { fileCellUploadMigration } from "../../src/database/files/migration";
import { pendingFileCellWork } from "../../src/database/files/uploads";
import { DatabaseModel } from "../../src/database/model";
import { databaseTransport } from "../../src/database/model/wire";
import { DocumentDrafts } from "../../src/document/drafts";
import { documentUpdateWire } from "../../src/document/edit/send";
import { pendingFileWork } from "../../src/file/queue";
import { databaseName } from "../../src/storage/layout";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { SyncEngine } from "../../src/sync";
import { pendingSyncWork, uuid7 } from "../../src/sync/outbox";
import { connectionTransport } from "../../src/sync/wire";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { injectConnection } from "./fixtures/old-replica/inject-connection.mjs";

const fixtureDir = new URL("./fixtures/old-replica/", import.meta.url);
const disposers = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of disposers.splice(0).reverse()) await close();
});

const unpack = async (file) => {
  await writeFile(file.slice(0, -3), gunzipSync(await readFile(file)));
  await rm(file);
};

/** Every table row by row, and the schema of every table. */
function dump(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const rows = {};
    for (const { name, sql } of tables) {
      if (/VIRTUAL TABLE/i.test(sql)) continue;
      rows[name] = db
        .prepare(`SELECT * FROM "${name}"`)
        .all()
        .map((row) => JSON.stringify(row, (_, value) => (value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value)))
        .sort();
    }
    const schema = Object.fromEntries(
      db
        .prepare("SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
        .all()
        .map(({ name, sql }) => [name, sql]),
    );
    return { rows, schema };
  } finally {
    db.close();
  }
}

it("upgrades a replica saved before file cells through 503 without changing a row, and sends its cell edit, Document edit and File page once each", async () => {
  const fixture = JSON.parse(await readFile(new URL("fixture.json", fixtureDir), "utf8"));
  // Run a minute after the fixture was made, so its sign-in is still valid.
  vi.useFakeTimers({ now: fixture.madeAt + 60_000, toFake: ["Date"], shouldAdvanceTime: true });
  const root = await mkdtemp(join(tmpdir(), "nibloft-old-replica-"));
  disposers.push(() => removeTestTempDir(root));
  await cp(new URL("server.sqlite.gz", fixtureDir), join(root, "server", "nibloft.sqlite.gz"), { recursive: true });
  await unpack(join(root, "server", "nibloft.sqlite.gz"));
  await cp(new URL("replica/", fixtureDir), join(root, "replica"), { recursive: true });
  for (const file of fixture.files.filter((name) => name.endsWith(".gz"))) await unpack(join(root, "replica", file));
  const [account] = await readdir(join(root, "replica", "accounts"));
  // A second copy, upgraded as main does: every migration but 503, including any main added after the fixture was made.
  await cp(join(root, "replica"), join(root, "replica-main"), { recursive: true });
  const database = join(root, "replica", "accounts", account, databaseName);

  // The secret the fixture's server was made with (the server test helpers' default): it signs the revisions.
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: join(root, "data"),
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  const app = await buildApp({ db: openDb(join(root, "server", "nibloft.sqlite")), config });
  disposers.push(async () => {
    await app.close();
    app.db.$client.close();
  });
  const sqlite = app.db.$client;

  // The upgrade: every table and row the older app wrote is unchanged, and compared with main's upgrade of the same
  // replica, 503 adds only its empty table, its schema entries and its record.
  const before = dump(database);
  expect(before.schema.database_file_uploads).toBeUndefined();
  const { identity } = fixture;
  const replicaIdentity = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
  // Later migrations are left out here so the comparison sees 503 alone; the current app opens the replica below.
  const at503 = replicaMigrations.indexOf(fileCellUploadMigration);
  const unsentWork = [pendingSyncWork, pendingFileWork, pendingFileCellWork];
  const throughFileCells = new ReplicaManager(nodeSql, nodeFiles(join(root, "replica")), replicaMigrations.slice(0, at503 + 1));
  for (const work of unsentWork) throughFileCells.registerUnsentWork(work);
  await (await throughFileCells.open(replicaIdentity)).close();
  const after = dump(database);
  await (await new ReplicaManager(nodeSql, nodeFiles(join(root, "replica-main")), replicaMigrations.slice(0, at503)).open(replicaIdentity)).close();
  const onMain = dump(join(root, "replica-main", "accounts", account, databaseName));
  expect(Object.keys(after.rows).filter((name) => !(name in onMain.rows))).toEqual(["database_file_uploads"]);
  expect(Object.keys(onMain.rows).filter((name) => !(name in after.rows))).toEqual([]);
  expect(after.rows.database_file_uploads).toEqual([]);
  for (const [name, rows] of Object.entries(before.rows)) {
    if (name === "replica_migrations") continue;
    expect(after.rows[name], name).toEqual(rows);
  }
  for (const [name, rows] of Object.entries(onMain.rows)) {
    if (name === "replica_migrations") continue;
    expect(after.rows[name], name).toEqual(rows);
  }
  const migrationIds = (rows) => rows.map((row) => JSON.parse(row).id).sort((a, b) => a - b);
  expect(migrationIds(after.rows.replica_migrations)).toEqual(
    [...migrationIds(onMain.rows.replica_migrations), fileCellUploadMigration.id].sort((a, b) => a - b),
  );
  for (const [name, sql] of Object.entries(before.schema)) expect(after.schema[name], name).toBe(sql);
  for (const [name, sql] of Object.entries(onMain.schema)) expect(after.schema[name], name).toBe(sql);
  expect(
    Object.keys(after.schema)
      .filter((name) => !(name in onMain.schema))
      .sort(),
  ).toEqual(
    ["database_file_upload_cells", "database_file_uploads", "release_database_file_upload", "sqlite_autoindex_database_file_uploads_1"].filter(
      (name) => name in after.schema,
    ),
  );

  // The queue the older app left: unchanged after the upgrade.
  const connection = injectConnection(app, fixture.token, identity);
  await connection.checkServerProfile();
  const manager = new ReplicaManager(nodeSql, nodeFiles(join(root, "replica")), replicaMigrations);
  for (const work of unsentWork) manager.registerUnsentWork(work);
  const replica = await manager.open(replicaIdentity);
  disposers.push(() => replica.close());
  expect(await replica.read("SELECT sequence, id, command, state FROM sync_outbox ORDER BY sequence")).toEqual(fixture.queued.outbox);
  expect(await replica.read("SELECT operation_id, page_id, hex(bytes) AS bytes FROM document_updates WHERE origin = 'local' AND acknowledged = 0")).toEqual(
    fixture.queued.documentUpdates,
  );
  expect(await replica.read("SELECT * FROM file_page_outbox ORDER BY sequence")).toEqual(fixture.queued.filePages);

  const engine = SyncEngine.open(replica, {
    transport: connectionTransport(connection, identity),
    randomBytes,
    now: () => Date.now(),
    digest: async (value) => createHash("sha256").update(value).digest(),
    jitter: () => 0.5,
  });
  const model = new DatabaseModel(replica, { accountId: identity.userId, sync: engine, transport: databaseTransport(connection, identity), plugins: () => [] });
  const drafts = new DocumentDrafts(
    replica,
    () => true,
    () => uuid7(randomBytes(16), Date.now()),
  );
  const wire = documentUpdateWire(connection, identity);
  const send = async () => {
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await engine.filePages.drain();
    await drafts.sender.flush({ wire, online: () => true, refresh: async () => void (await engine.sync()) });
    expect(await engine.sync()).toEqual({ phase: "idle" });
  };
  await send();
  await send();

  // Each once: the cell edit, the Document update and the File page.
  const posts = (path) => connection.state.sent.filter((request) => request.method === "POST" && request.path === path);
  const cellEdits = posts("/api/mobile/v1/commands").flatMap(({ body }) => body.commands.filter(({ type }) => type === "row.setCells"));
  expect(cellEdits.map(({ id }) => id)).toEqual([fixture.cellEdit]);
  expect(cellEdits[0].payload).toMatchObject({ id: fixture.rowId, databaseId: fixture.databaseId, values: { [fixture.amountId]: 7 } });
  const documentUpdates = posts("/api/mobile/v1/documents/updates").flatMap(({ body }) => body.updates);
  expect(documentUpdates.map(({ id }) => id)).toEqual(fixture.queued.documentUpdates.map(({ operation_id }) => operation_id));
  expect(posts("/api/file-pages").map(({ idempotencyKey }) => idempotencyKey)).toEqual([fixture.filePage]);

  // The server has all three.
  expect(JSON.parse(sqlite.prepare("SELECT props FROM pages WHERE id = ?").get(fixture.rowId).props)[fixture.amountId]).toBe(7);
  expect(sqlite.prepare("SELECT content_text FROM pages WHERE id = ?").get(fixture.pageId).content_text).toContain("Written offline on the iPad");
  expect(sqlite.prepare("SELECT title FROM pages WHERE page_type = 'file' AND deleted_at IS NULL").all()).toEqual([{ title: "Rent" }]);

  // Nothing is left to send, and nothing waits in the new table.
  expect(await engine.readNotSent()).toEqual([]);
  expect(await replica.read("SELECT id FROM sync_outbox WHERE state IN ('queued', 'sent', 'not_sent')")).toEqual([]);
  expect(await replica.read("SELECT 1 FROM document_updates WHERE origin = 'local' AND acknowledged = 0")).toEqual([]);
  expect(await replica.read("SELECT 1 FROM file_page_outbox")).toEqual([]);
  expect(await replica.read("SELECT 1 FROM database_file_uploads")).toEqual([]);
  await model.follow({ databaseId: fixture.databaseId });
  expect(await model.refresh({ databaseId: fixture.databaseId })).toBe("current");
  expect((await model.readLiveRow({ databaseId: fixture.databaseId }, fixture.rowId)).row.values[fixture.amountId]).toBe(7);
}, 60_000);
