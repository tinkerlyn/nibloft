import { expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { clearDatabaseProjections, clearSelection, purgeDatabasePage } from "../../src/database/model/purge";
import { forgetUnreadableWatching, keepWatching, pageWatchingMigration, receiveWatching } from "../../src/notices/watching/store";
import { tIn } from "../../src/reuse/i18n";
import type { WatchInfo } from "../../src/reuse/notices";
import { indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { purgePageData, purgeReplicaDerivedData, type Replica, type Task, type WriteTransaction } from "../../src/storage";
import { replicaMigrations } from "../../src/storage/migrations";
import type { SyncEngine } from "../../src/sync";
import { fencePersonal, scrubPersonal } from "../../src/sync/personal/store";
import { catalog, identity, now, page, space } from "../downloads/fixtures";
import { answer, fixture, plan } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const bo = { id: "bo", name: "Bo", avatarUrl: null };
const info = (watching = false, more: Partial<WatchInfo> = {}): WatchInfo => ({ watching, reason: null, changes: true, people: [bo], ...more });
const me = { id: "owner", name: "Ada" };
const shown = (engine: SyncEngine, id = "download") => engine.readWatching(id, me);
const kept = async (replica: Replica) => (await replica.read<{ page_id: string }>("SELECT page_id FROM page_watching ORDER BY page_id")).map((row) => row.page_id);
const made = async (replica: Replica) =>
  (await replica.read<{ command: string; state: string }>("SELECT command, state FROM sync_outbox ORDER BY sequence")).map(({ command, state }) => [
    JSON.parse(command).payload.watching,
    state,
  ]);
const applied = (watching: boolean) => ({ outcome: "applied", target: { id: "download", revision: "r", fields: { watching: { value: watching, revision: "r" } } } });

/** An item that a copy of its database has: no page of the catalog. */
function* item(tx: WriteTransaction, id: string, database = "db"): Task<void> {
  const key = JSON.stringify([database, null, null, null]);
  yield* tx.run({ table: "database_selections" }, "INSERT OR IGNORE INTO database_selections(key, database_id) VALUES (?, ?)", [key, database]);
  yield* tx.run(
    { table: "database_frames" },
    "INSERT INTO database_frames(selection, key, kind, subject, source, body, bytes) VALUES (?, ?, 'row', ?, ?, '{}', 2)",
    [key, "row:" + id, id, database],
  );
}

it("puts oneself among the others at once, and takes oneself away", async () => {
  const { engine, replica } = await fixture();
  expect(await shown(engine)).toEqual({ watching: undefined, waiting: false, comments: false });
  expect(await shown(engine, "catalog-only")).toMatchObject({ comments: true });
  await replica.write((tx) => keepWatching(tx, "download", info(false, { people: [bo, { id: "zoe", name: "Zoe", avatarUrl: null }] })));
  await engine.queueWatching("download", true);
  expect(await shown(engine)).toMatchObject({ watching: true, waiting: true, info: { reason: "manual", people: [{ name: "Ada" }, { name: "Bo" }, { name: "Zoe" }] } });
  await replica.write((tx) => keepWatching(tx, "download", info(true, { reason: "assigned", people: [{ ...me, avatarUrl: null }, bo] })));
  await engine.queueWatching("download", false);
  expect(await shown(engine)).toMatchObject({ watching: false, waiting: true, info: { people: [{ name: "Bo" }] } });
});

it("sends only the last decision, and nothing that changes nothing", async () => {
  const { engine, replica } = await fixture();
  await replica.write((tx) => keepWatching(tx, "download", info(false)));
  await engine.queueWatching("download", false);
  expect(await made(replica)).toEqual([]);
  await engine.queueWatching("download", true);
  await engine.queueWatching("download", false);
  expect(await made(replica)).toEqual([]);
  await engine.queueWatching("download", true);
  await engine.queueWatching("catalog-only", true);
  const batch = await plan(replica);
  expect(batch).toHaveLength(2);
  await replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'sent', wire_command = command"));
  // On its way: another decision goes after it.
  await engine.queueWatching("download", false);
  expect(await made(replica)).toEqual([
    [true, "sent"],
    [true, "sent"],
    [false, "queued"],
  ]);
  expect(await shown(engine)).toMatchObject({ watching: false, waiting: true });
});

it("keeps the server's answer, and not a list that was asked for before it", async () => {
  const { engine, replica } = await fixture();
  let release!: (value: WatchInfo) => void;
  const asking = engine.askWatching("download", () => new Promise((resolve) => void (release = resolve)));
  await vi.waitFor(() => expect(release).toBeDefined());
  await engine.queueWatching("download", true);
  await answer(replica, await plan(replica), applied(true));
  expect(await made(replica)).toEqual([]);
  expect(await shown(engine)).toEqual({ watching: true, waiting: false, comments: false });
  release(info(false));
  await asking;
  expect(await shown(engine)).toEqual({ watching: true, waiting: false, comments: false });
  await engine.askWatching("download", async () => info(true, { reason: "manual" }));
  expect(await shown(engine)).toMatchObject({ watching: true, waiting: false, info: { reason: "manual" } });
  // Somebody else decided otherwise since, on another device: the server says what counts.
  await engine.queueWatching("download", false);
  await answer(replica, await plan(replica), applied(true));
  expect(await shown(engine)).toMatchObject({ watching: true, waiting: false });
});

it("forgets who watches when the server says that there is nothing here for this person", async () => {
  const { engine, replica } = await fixture();
  for (const status of [400, 403, 404]) {
    await replica.write((tx) => keepWatching(tx, "download", info()));
    const refuse = async () => Promise.reject(new ConnectionError("api_error", { status }));
    await expect(engine.askWatching("download", refuse)).rejects.toThrow();
    expect(await kept(replica), String(status)).toEqual([]);
  }
  await replica.write((tx) => keepWatching(tx, "download", info()));
  await expect(engine.askWatching("download", async () => Promise.reject(new ConnectionError("offline")))).rejects.toThrow();
  expect(await kept(replica)).toEqual(["download"]);

  await engine.queueWatching("download", true);
  await answer(replica, await plan(replica), { outcome: "refused", reason: "no_permission", message: "Not found" });
  expect(await kept(replica)).toEqual([]);
  const [held] = await engine.readNotSent();
  const index = async () => indexCatalog({ ...(await engine.readPageTree()), recents: [] });
  const t = (key: Parameters<typeof tIn>[1], args?: Parameters<typeof tIn>[2]) => tIn("en", key, args);
  expect(describeNotSent(held!, await index(), t)).toMatchObject({ title: "download", label: "Watch", canRetry: false });
  // Not even the title of a page that isn't theirs any more.
  await catalog(replica, [space(), page("catalog-only")], "2");
  expect(describeNotSent(held!, await index(), t)).toMatchObject({ title: "Notifications", label: "Watch" });
});

it("keeps nothing of an answer that comes after the page, the sign-in or the account went", async () => {
  const { engine, replica } = await fixture();
  const during = async (change: () => Promise<unknown>) => {
    await engine.askWatching("download", async () => {
      await change();
      return info();
    });
    expect(await replica.read("SELECT info FROM page_watching WHERE info IS NOT NULL")).toEqual([]);
  };
  await during(() => catalog(replica, [space(), page("catalog-only")], "2"));
  await catalog(replica, [space(), page("download")], "3");
  await during(() => replica.write((tx) => tx.run({ table: "sync_catalog" }, "UPDATE sync_catalog SET session = 'another'")));
  await catalog(replica, [space(), page("download")], "4");
  await during(() => replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery(singleton, reason, phase) VALUES (1, 'signed_out', 'purge')")));
  await replica.write((tx) => tx.run({ table: "sync_recovery" }, "DELETE FROM sync_recovery"));
  await during(async () => engine.freeze());
});

it("knows nothing of a page that this account can't open, and changes nothing there", async () => {
  const { engine, replica, open } = await fixture();
  await replica.write(function* (tx) {
    yield* keepWatching(tx, "elsewhere", info());
    yield* receiveWatching(tx, "nowhere", true);
  });
  expect(await kept(replica)).toEqual(["elsewhere"]);
  expect(await shown(engine, "elsewhere")).toBeUndefined();
  await expect(engine.queueWatching("elsewhere", true)).rejects.toThrow();
  const ask = vi.fn();
  await engine.askWatching("elsewhere", ask);
  expect(ask).not.toHaveBeenCalled();
  await replica.write((tx) => keepWatching(tx, "download", info()));
  const other = await open({ ...identity, accountId: "other" });
  expect(await shown(other.engine)).toBeUndefined();
  expect(await kept(other.replica)).toEqual([]);
  await replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery(singleton, reason, phase) VALUES (1, 'signed_out', 'purge')"));
  expect(await shown(engine)).toBeUndefined();
});

it.each<[string, (tx: WriteTransaction) => Task<unknown>, string[]]>([
  ["the page is taken away", (tx) => purgePageData(tx, "download", false, now, false), ["catalog-only", "item"]],
  ["the item is taken away", (tx) => purgeDatabasePage(tx, "item"), ["catalog-only", "download"]],
  ["the copy of the database goes", (tx) => clearSelection(tx, JSON.stringify(["db", null, null, null])), ["catalog-only", "download"]],
  ["its grants change", (tx) => clearDatabaseProjections(tx), []],
  ["the account is signed out", (tx) => purgeReplicaDerivedData(tx), []],
  ["its own things are fenced", (tx) => fencePersonal(tx), []],
  ["its own things are deleted", (tx) => scrubPersonal(tx), []],
])("keeps no watchers once %s", async (_when, change, left) => {
  const { replica } = await fixture();
  await replica.write(function* (tx) {
    yield* item(tx, "item");
    for (const id of ["download", "catalog-only", "item"]) yield* keepWatching(tx, id, info());
  });
  expect(await kept(replica)).toEqual(["catalog-only", "download", "item"]);
  await replica.write(change);
  expect(await kept(replica)).toEqual(left);
});

it("keeps no watchers of an item that was taken away before a copy had it", async () => {
  const { replica } = await fixture();
  await replica.write(function* (tx) {
    yield* keepWatching(tx, "item", info());
    yield* purgeDatabasePage(tx, "item");
  });
  expect(await kept(replica)).toEqual([]);
});

it("keeps those of an item as long as one copy of its database has it", async () => {
  const { engine, replica } = await fixture();
  await replica.write(function* (tx) {
    yield* item(tx, "item");
    yield* item(tx, "other");
    yield* keepWatching(tx, "item", info(true));
    yield* keepWatching(tx, "other", info());
    yield* tx.run({ table: "database_frames" }, "DELETE FROM database_frames WHERE subject = 'other'");
    yield* forgetUnreadableWatching(tx);
  });
  expect(await kept(replica)).toEqual(["item"]);
  expect(await shown(engine, "item")).toMatchObject({ watching: true });
});

it("is one of the migrations, once", () => {
  expect(replicaMigrations.filter(({ owner, id }) => owner === pageWatchingMigration.owner && id === pageWatchingMigration.id)).toHaveLength(1);
});
