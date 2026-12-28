// Rows found by their keys (WEB-12) in the copies on this iPad: what the index holds after each change of a copy, and what search says.
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { findRowKeys } from "../../src/database/model/keyLookup";
import { clearDatabaseProjections, purgeDatabasePage } from "../../src/database/model/purge";
import type { RowFrame } from "../../src/database/model/types";
import type { DatabaseProperty, MobileDatabaseFrame } from "../../src/reuse/database";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { findItemsByKey, querySearch } from "../../src/search/query";
import type { Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { markReset } from "../../src/sync/catalog";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";
import { device, fakeProjection, follow, opened, property, row, selection, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const page = (id: string, title = id, parentId: string | null = null, workspaceId = "space"): MobileCatalogEntry => ({
  type: "page",
  id,
  workspaceId,
  parentId,
  title,
  icon: null,
  pageType: null,
  kind: id === "area" ? "page" : "database",
  role: "full",
  position: 0,
  tree: null,
});
const title = property("title", "title", "Name");
const byProject = property("ref", "unique_id", "ID", { prefix: "TASK", numberBy: { relationPropertyId: "project", keyPropertyId: "key" } });
const plain = property("ref", "unique_id", "ID", { prefix: "Task" });
const schema = (properties: DatabaseProperty[] = [title, byProject], databaseId = selection.databaseId): MobileDatabaseFrame => ({
  type: "schema",
  databaseId,
  database: opened,
  properties,
  role: "full",
});
/** A row with its number, and the key that goes with it unless its column counts all rows together. */
function item(id: string, after: string | null, number: number, key?: string, formerKeys?: string[]): RowFrame & { formerKeys?: string[] } {
  const frame = row(id, after, { ref: number });
  return { ...frame, row: { ...frame.row, title: `Item ${id}`, ...(key && { keys: { ref: key } }) }, ...(formerKeys && { formerKeys }) };
}
const items = [schema(), item("a", null, 1, "WEB-1"), item("b", "a", 2, "WEB-2"), item("c", "b", 12, "WEB-12", ["APP-3"]), item("d", "c", 1, "APP-1")];

async function setup(frames: MobileDatabaseFrame[] = items) {
  const projection = fakeProjection(frames);
  const local = await device(projection.transport, undefined, { catalog: [page("area", "Area"), page("source", "Items", "area"), page("target", "Bugs", null, "other")] });
  cleanup.push(local.close);
  await follow(local.model);
  const pull = async (changes: MobileDatabaseFrame[], sequence?: number) => {
    projection.nextFrames(changes, sequence);
    await local.model.refresh(selection);
  };
  return { ...local, projection, pull };
}
/** Each row found as "id:shown", with "old" for a key it no longer has. */
const found = async (replica: Replica, text: string, longer = 0) =>
  (await replica.readSnapshot((tx) => findRowKeys(tx, text, "me", { longer }))).map(({ row, shown, current }) => `${row.id}:${shown}${current ? "" : ":old"}`);
const stored = (replica: Replica) =>
  replica.read<{ key: string }>("SELECT prefix || '-' || number || ':' || row_id || CASE former WHEN 1 THEN ':old' ELSE '' END AS key FROM database_row_keys ORDER BY 1");
/** What the index would hold if it were made anew from the frames. */
async function consistent(replica: Replica) {
  const keys = (await stored(replica)).map(({ key }) => key);
  const frames = await replica.read<{ body: string }>("SELECT body FROM database_frames WHERE kind = 'row'");
  const wanted = frames.flatMap(({ body }) => {
    const { row, formerKeys = [] } = JSON.parse(body) as RowFrame & { formerKeys?: string[] };
    const own = row.keys?.ref;
    return [...(own ? [`${own}:${row.id}`] : []), ...formerKeys.filter((key) => key !== own).map((key) => `${key}:${row.id}:old`)];
  });
  expect(keys).toEqual(wanted.sort());
}

it("finds a row by its key in any case, by a former one, and by the beginning of it", async () => {
  const { replica } = await setup();
  expect(await found(replica, "WEB-12")).toEqual(["c:WEB-12"]);
  expect(await found(replica, " web-12 ")).toEqual(["c:WEB-12"]);
  expect(await found(replica, "app-3")).toEqual(["c:WEB-12:old"]);
  expect(await found(replica, "WEB-1", 10)).toEqual(["a:WEB-1", "c:WEB-12"]);
  expect(await found(replica, "WEB-1")).toEqual(["a:WEB-1"]);
  for (const text of ["WEB-3", "WEB", "12", "WEB-", "TASK-1", "WEB-9999999999999999"]) expect(await found(replica, text, 10), text).toEqual([]);
  await consistent(replica);
});

it("gives at most ten longer keys, the smallest numbers first", async () => {
  const numbers = [100, 19, 1, 1000, 11, 10, 12, 13, 14, 15, 16, 17, 18, 2];
  const { replica } = await setup([schema(), ...numbers.map((number, i) => item(`r${number}`, i ? `r${numbers[i - 1]}` : null, number, `WEB-${number}`))]);
  expect(await found(replica, "WEB-1", 10)).toEqual([1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map((number) => `r${number}:WEB-${number}`));
  expect(await found(replica, "WEB-10", 10)).toEqual(["r10:WEB-10", "r100:WEB-100", "r1000:WEB-1000"]);
});

it("follows a column that counts all its rows together, also when its prefix changes", async () => {
  const { replica, pull } = await setup([schema([title, plain]), item("a", null, 7), item("b", "a", 8)]);
  expect(await found(replica, "task-7")).toEqual(["a:Task-7"]);
  // Only the columns came, and none of the rows.
  await pull([schema([title, { ...plain, config: { prefix: "BUG" } }])]);
  expect(await found(replica, "TASK-7")).toEqual([]);
  expect(await found(replica, "BUG-8")).toEqual(["b:BUG-8"]);
  await pull([schema([title, { ...plain, config: {} }])]);
  expect(await stored(replica)).toEqual([]);
  await pull([schema([title])]);
  expect(await stored(replica)).toEqual([]);
});

it("keeps up when a row changes its project and comes back, and when it comes with fewer keys", async () => {
  const { replica, pull } = await setup();
  await pull([item("a", null, 2, "APP-2", ["WEB-1"])]);
  expect([await found(replica, "WEB-1"), await found(replica, "APP-2")]).toEqual([["a:APP-2:old"], ["a:APP-2"]]);
  await pull([item("a", null, 1, "WEB-1", ["APP-2"])]);
  expect([await found(replica, "WEB-1"), await found(replica, "APP-2")]).toEqual([["a:WEB-1"], ["a:WEB-1:old"]]);
  await consistent(replica);
  // The server no longer says the key it had: the reader lost the project it names. Nothing of it stays behind.
  await pull([item("a", null, 1, "WEB-1")]);
  expect(await found(replica, "APP-2")).toEqual([]);
  await pull([item("a", null, 1)]);
  expect(await found(replica, "WEB-1")).toEqual([]);
  await consistent(replica);
});

it("keeps up when numbering by project is switched on and off", async () => {
  const { replica, pull } = await setup([schema([title, plain]), item("a", null, 1), item("b", "a", 2)]);
  expect(await found(replica, "TASK-2")).toEqual(["b:Task-2"]);
  await pull([schema(), item("a", null, 1, "WEB-1", ["TASK-1"]), item("b", "a", 1, "APP-1", ["TASK-2"])]);
  expect([await found(replica, "APP-1"), await found(replica, "TASK-2")]).toEqual([["b:APP-1"], ["b:APP-1:old"]]);
  await consistent(replica);
  await pull([schema([title, plain]), item("a", null, 1, undefined, ["WEB-1"]), item("b", "a", 2, undefined, ["APP-1"])]);
  expect([await found(replica, "TASK-2"), await found(replica, "APP-1")]).toEqual([["b:Task-2"], ["b:Task-2:old"]]);
});

it("forgets a row that is gone, a database that can't be read any more, and everything when access is checked anew", async () => {
  const { replica, projection, model } = await setup();
  projection.next([{ op: "remove", key: '["row","d"]' }]);
  await model.refresh(selection);
  expect(await found(replica, "APP-1")).toEqual([]);
  await consistent(replica);
  // Back from the trash.
  projection.nextFrames([item("d", "c", 1, "APP-1")]);
  await model.refresh(selection);
  expect(await found(replica, "APP-1")).toEqual(["d:APP-1"]);

  await replica.write((tx) => purgeDatabasePage(tx, selection.databaseId));
  expect(await stored(replica)).toEqual([]);
  await follow(model);
  expect(await found(replica, "WEB-12")).toEqual(["c:WEB-12"]);
  await replica.write((tx) => clearDatabaseProjections(tx));
  expect(await stored(replica)).toEqual([]);
});

it("finds nothing while access is checked anew, and nothing from the copy of an earlier sign-in", async () => {
  const { replica } = await setup();
  await replica.write((tx) => tx.run({ table: "database_selections" }, "UPDATE database_selections SET session = 'before'"));
  expect(await found(replica, "WEB-12", 10)).toEqual([]);
  await replica.write((tx) => tx.run({ table: "database_selections" }, "UPDATE database_selections SET session = 'database-fixture'"));
  expect(await found(replica, "WEB-12", 10)).toEqual(["c:WEB-12"]);
  await replica.write((tx) => markReset(tx, "access_changed"));
  expect(await found(replica, "WEB-12", 10)).toEqual([]);
});

it("believes the newest of several copies that hold a row", async () => {
  const { replica, model, projection } = await setup();
  // The row alone, from before it moved, and the database since.
  projection.snapshot(selection.databaseId, [schema(), item("a", null, 1, "WEB-1")]);
  await follow(model, { ...selection, rowId: "a" });
  projection.nextFrames([item("a", null, 5, "APP-5")], 9);
  await model.refresh(selection);
  expect(await found(replica, "WEB-1")).toEqual([]);
  expect(await found(replica, "APP-5")).toEqual(["a:APP-5"]);
});

it("has the keys of the copies that were here before the update, at once", async () => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-row-keys-"));
  cleanup.push(() => removeTestTempDir(root));
  const files = nodeFiles(root);
  const position = replicaMigrations.findIndex(({ id }) => id === 507);
  const command = JSON.stringify({ id: "c1", type: "row.setCells", payload: { id: "a", databaseId: "source", values: { x: 1 } }, base: {}, dependsOn: [] });
  const before = await new ReplicaManager(nodeSql, files, replicaMigrations.slice(0, position)).open(testIdentity);
  try {
    await before.write(function* (tx) {
      for (const [key, frames] of [
        ["one", items],
        ["two", [schema([title, plain], "target"), item("z", null, 4)]],
      ] as const) {
        yield* tx.run({ table: "database_selections" }, "INSERT INTO database_selections(key, database_id, state) VALUES (?, 'x', '{}')", [key]);
        for (const frame of frames)
          yield* tx.run(
            { table: "database_frames" },
            "INSERT INTO database_frames(selection, key, kind, subject, source, body, bytes) VALUES (?, ?, ?, ?, 'x', ?, 1)",
            // As the version before stored them: without the keys that rows had before.
            [key, frame.type === "row" ? `["row","${frame.row.id}"]` : "schema", frame.type, frame.type === "row" ? frame.row.id : "", JSON.stringify({ ...frame, formerKeys: undefined })],
          );
      }
      yield* tx.run(
        { table: "sync_outbox" },
        "INSERT INTO sync_outbox(sequence,id,command,effect,generation,session,state,base_values) VALUES (NULL,'c1',?,'{}','g','s','queued','{}')",
        [command],
      );
    });
  } finally {
    await before.close();
  }
  const after = await new ReplicaManager(nodeSql, files).open(testIdentity);
  try {
    expect((await stored(after)).map(({ key }) => key)).toEqual(["APP-1:d", "TASK-4:z", "WEB-12:c", "WEB-1:a", "WEB-2:b"].sort());
    expect(await after.read("SELECT id, state FROM sync_outbox")).toEqual([{ id: "c1", state: "queued" }]);
    expect(await after.read("SELECT count(*) AS n FROM database_frames")).toEqual([{ n: items.length + 2 }]);
  } finally {
    await after.close();
  }
});

it("search puts the row with the key first, says where it is, and honours the filters", async () => {
  const { replica, model, projection } = await setup();
  projection.snapshot(target.databaseId, [schema([title, { ...plain, config: { prefix: "WEB" } }], "target"), item("bug", null, 1)]);
  await follow(model, target);
  const search = async (text: string, filters = {}) => {
    const { status, hits } = await querySearch(replica, text, { filters });
    expect(status).toBe("ready");
    return hits;
  };
  expect(await search("web-1")).toEqual([
    expect.objectContaining({ id: "a", databaseId: "source", key: "WEB-1", title: "Item a", kind: "row", path: ["Area", "Items"], excerpt: "", locator: { pageId: "a" } }),
    expect.objectContaining({ id: "bug", databaseId: "target", key: "WEB-1", path: ["Bugs"] }),
    expect.objectContaining({ id: "c", key: "WEB-12" }),
  ]);
  // An old key says what the item shows today.
  expect((await search("APP-3")).map(({ id, key }) => [id, key])).toEqual([["c", "WEB-12"]]);
  const ids = async (filters: object) => (await search("WEB-1", filters)).map(({ id }) => id);
  expect(await ids({ databaseId: "target" })).toEqual(["bug"]);
  expect(await ids({ workspaceId: "space" })).toEqual(["a", "c"]);
  expect(await ids({ kind: "row" })).toEqual(["a", "bug", "c"]);
  for (const filters of [{ kind: "page" }, { kind: "file" }, { authorId: "someone" }, { editedSince: "1d" }]) expect(await ids(filters), JSON.stringify(filters)).toEqual([]);
});

it("search doesn't find a row that is being deleted here, and shows a title changed here", async () => {
  const { replica, model } = await setup();
  await model.setCells(selection, "a", { title: "Renamed here" });
  await replica.write((tx) =>
    tx.run(
      { table: "sync_outbox" },
      "INSERT INTO sync_outbox(sequence,id,command,effect,generation,session,state,base_values) VALUES (NULL,'t1',?,'{}','g','s','queued','{}')",
      [JSON.stringify({ id: "t1", type: "page.trash", payload: { id: "c" }, base: {}, dependsOn: [] })],
    ),
  );
  expect(await found(replica, "WEB-1", 10)).toEqual(["a:WEB-1"]);
  expect((await querySearch(replica, "WEB-1")).hits).toMatchObject([{ id: "a", key: "WEB-1", title: "Renamed here" }]);
});

it("the address of an item finds it by its key today and by a former one, and never by the beginning of a key", async () => {
  const { replica } = await setup();
  const ids = async (key: string) => (await findItemsByKey(replica, key)).map(({ id, databaseId, key: shown, path }) => ({ id, databaseId, shown, path }));
  expect(await ids("WEB-12")).toEqual([{ id: "c", databaseId: "source", shown: "WEB-12", path: ["Area", "Items"] }]);
  expect(await ids("APP-3")).toEqual([{ id: "c", databaseId: "source", shown: "WEB-12", path: ["Area", "Items"] }]);
  expect((await ids("WEB-1")).map(({ id }) => id)).toEqual(["a"]);
  expect(await ids("WEB-99")).toEqual([]);
});
