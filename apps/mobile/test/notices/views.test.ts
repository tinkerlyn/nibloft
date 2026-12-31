import { expect, it, vi } from "vitest";
import { clearDatabaseProjections, purgeDatabasePage } from "../../src/database/model/purge";
import { forgetUnreadableWatching } from "../../src/notices/watching/store";
import { keepViews, receiveViewWatching, watchedViewsMigration } from "../../src/notices/watching/views/store";
import { tIn } from "../../src/reuse/i18n";
import type { WatchedView } from "../../src/reuse/notices";
import { indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { purgePageData, purgeReplicaDerivedData, type Replica, type Task, type WriteTransaction } from "../../src/storage";
import { replicaMigrations } from "../../src/storage/migrations";
import type { SyncEngine } from "../../src/sync";
import { fencePersonal, scrubPersonal } from "../../src/sync/personal/store";
import { catalog, identity, now, page, space } from "../downloads/fixtures";
import { answer, fixture, plan } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 });

// Two databases of the catalog, as far as watching their views is concerned.
const target = { id: "view", databaseId: "download" };
const listed = (id: string, databaseId = "download", on: WatchedView["page"] = null, name = id): WatchedView => ({
  id,
  name,
  type: "table",
  database: { id: databaseId, title: databaseId, icon: null },
  page: on,
});
const names = async (engine: SyncEngine) => (await engine.readWatchedViews())?.views.map(({ name, database }) => [database.title, name]);
const queued = (replica: Replica) =>
  replica.read<{ watching: number }>("SELECT json_extract(command, '$.payload.watching') AS watching FROM sync_outbox ORDER BY sequence");
const stored = async (replica: Replica) => {
  const [row] = await replica.read<{ views: string | null; answers: string }>("SELECT views, answers FROM watched_views");
  return (row!.views ?? "") + row!.answers;
};
const applied = (watching: boolean) => ({
  outcome: "applied",
  target: { id: "view", revision: "r", fields: { watching: { value: watching, revision: "r" } } },
});

/** What a copy of a database here has of one of its views, or of its items. */
function* frame(tx: WriteTransaction, kind: "view" | "row", id: string, body: object, database = "download"): Task<void> {
  const key = JSON.stringify([database, null, null, null]);
  yield* tx.run({ table: "database_selections" }, "INSERT OR IGNORE INTO database_selections(key, database_id) VALUES (?, ?)", [key, database]);
  yield* tx.run({ table: "database_frames" }, "INSERT INTO database_frames(selection, key, kind, subject, source, body, bytes) VALUES (?, ?, ?, ?, ?, ?, 2)", [
    key,
    kind + id,
    kind,
    id,
    database,
    JSON.stringify(body),
  ]);
}

it("watches a view and stops, shows it at once, and sends only the last decision", async () => {
  const { engine, replica } = await fixture();
  expect(await engine.readWatchedView(target)).toEqual({ watching: undefined, waiting: false });
  expect(await engine.readWatchedViews()).toEqual({ views: [], known: false, waiting: false });
  await engine.askWatchedViews(async () => []);
  expect(await engine.readWatchedView(target)).toEqual({ watching: false, waiting: false });
  await engine.queueViewWatching(target, false);
  expect(await queued(replica)).toEqual([]);

  // The name of one that the server hasn't listed is the copy's.
  await replica.write((tx) => frame(tx, "view", "view", { type: "view", view: { id: "view", name: "Finished", type: "board" } }));
  await engine.queueViewWatching(target, true);
  expect(await engine.readWatchedView(target)).toEqual({ watching: true, waiting: true });
  expect(await engine.readWatchedViews()).toMatchObject({
    views: [{ id: "view", name: "Finished", type: "board", database: { id: "download" } }],
    waiting: true,
  });
  await engine.queueViewWatching(target, false);
  expect(await queued(replica)).toEqual([]);

  await engine.queueViewWatching(target, true);
  await answer(replica, await plan(replica, { views: true }), applied(true));
  expect(await queued(replica)).toEqual([]);
  expect(await engine.readWatchedView(target)).toEqual({ watching: true, waiting: false });
  expect(await names(engine)).toEqual([["download", "Finished"]]);
  // On another device they stopped since: the server says what counts.
  await engine.queueViewWatching(target, false);
  await engine.queueViewWatching(target, true);
  await engine.queueViewWatching(target, false);
  await answer(replica, await plan(replica, { views: true }), applied(false));
  expect(await names(engine)).toEqual([]);
});

it("lists them by database and name, and keeps no list that was asked for before a change arrived", async () => {
  const { engine, replica } = await fixture();
  const all = [listed("b"), listed("c", "catalog-only"), listed("a")];
  await engine.askWatchedViews(async () => all);
  expect(await names(engine)).toEqual([
    ["catalog-only", "c"],
    ["download", "a"],
    ["download", "b"],
  ]);
  await engine.queueViewWatching({ id: "a", databaseId: "download" }, false);
  expect((await engine.readWatchedViews())?.views.map(({ id }) => id)).toEqual(["c", "b"]);
  await engine.askWatchedViews(async () => {
    await answer(replica, await plan(replica, { views: true }), applied(false));
    return all;
  });
  expect((await engine.readWatchedViews())?.views.map(({ id }) => id)).toEqual(["c", "b"]);
  await engine.askWatchedViews(async () => [listed("a")]);
  expect(await names(engine)).toEqual([["download", "a"]]);
});

it("waits for a server that knows it, and for the view", async () => {
  const { engine, replica } = await fixture();
  await engine.queueViewWatching(target, true);
  await engine.queueWatching("download", true);
  // A server of before has the bell of a page only.
  expect((await plan(replica)).map(({ command }) => command.type)).toEqual(["page.watch"]);
  const [held] = await engine.readNotSent();
  expect(held).toMatchObject({ reason: "inbox_unavailable" });
  expect((await plan(replica, { views: true })).map(({ command }) => command.type).sort()).toEqual(["page.watch", "view.watch"]);
});

it("says in plain words what the server refused, without the name of what isn't theirs any more", async () => {
  const { engine, replica } = await fixture();
  await engine.queueViewWatching(target, true);
  await answer(replica, await plan(replica, { views: true }), { outcome: "refused", reason: "no_permission", message: "Not found" });
  expect(await engine.readWatchedView(target)).toEqual({ watching: false, waiting: false });
  const [held] = await engine.readNotSent();
  const index = async () => indexCatalog({ ...(await engine.readPageTree()), recents: [] });
  const t = (key: Parameters<typeof tIn>[1], args?: Parameters<typeof tIn>[2]) => tIn("en", key, args);
  expect(describeNotSent(held!, await index(), t)).toMatchObject({ title: "download", label: "Watch this view", canRetry: false });
  await catalog(replica, [space(), page("catalog-only")], "2");
  expect(describeNotSent(held!, await index(), t)).toMatchObject({ title: "Notifications" });
});

it("can be tried again after another refusal, once", async () => {
  const { engine, replica } = await fixture();
  await engine.queueViewWatching(target, true);
  await answer(replica, await plan(replica, { views: true }), { outcome: "refused", reason: "validation", message: "No" });
  const [held] = await engine.readNotSent();
  await engine.resubmitNotSent(held!.command.id);
  expect(await queued(replica)).toEqual([{ watching: 1 }]);
  expect(await engine.readNotSent()).toEqual([]);
});

it("shows and keeps no name of a view whose database or page this account can't open here", async () => {
  const { engine, replica, open } = await fixture();
  const secret = listed("secret", "elsewhere", null, "Secret view");
  await engine.askWatchedViews(async () => [secret, listed("linked", "download", { id: "nowhere", title: "Secret page" }, "Linked"), listed("b")]);
  expect(await names(engine)).toEqual([["download", "b"]]);
  expect(await stored(replica)).not.toMatch(/Secret|Linked/);
  expect(await engine.readWatchedView({ id: "secret", databaseId: "elsewhere" })).toBeUndefined();
  await expect(engine.queueViewWatching({ id: "secret", databaseId: "elsewhere" }, false)).rejects.toThrow();
  // Its bell is right all the same.
  expect(await engine.readWatchedView({ id: "linked", databaseId: "download" })).toMatchObject({ watching: true });
  const other = await open({ ...identity, accountId: "other" });
  expect(await other.engine.readWatchedViews()).toEqual({ views: [], known: false, waiting: false });
  await replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery(singleton, reason, phase) VALUES (1, 'signed_out', 'purge')"));
  expect(await engine.readWatchedViews()).toMatchObject({ views: [] });
  expect(await engine.readWatchedView(target)).toBeUndefined();
});

it("keeps nothing of an answer that comes after the sign-in or the account went", async () => {
  const { engine, replica } = await fixture();
  const during = async (change: () => Promise<unknown>) => {
    await engine.askWatchedViews(async () => {
      await change();
      return [listed("b")];
    });
    expect(await stored(replica)).toBe("{}");
  };
  await during(() => replica.write((tx) => tx.run({ table: "sync_catalog" }, "UPDATE sync_catalog SET session = 'another'")));
  await catalog(replica, [space(), page("download")], "4");
  await during(() =>
    replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery(singleton, reason, phase) VALUES (1, 'signed_out', 'purge')")),
  );
  await replica.write((tx) => tx.run({ table: "sync_recovery" }, "DELETE FROM sync_recovery"));
  await during(async () => engine.freeze());
});

it.each<[string, (tx: WriteTransaction) => Task<unknown>]>([
  ["the database is taken away", (tx) => purgePageData(tx, "download", false, now, false)],
  ["the page that a linked view lies on is taken away", (tx) => purgeDatabasePage(tx, "item")],
  [
    "the item it lies on is in no copy any more",
    function* (tx) {
      yield* tx.run({ table: "database_frames" }, "DELETE FROM database_frames");
      yield* forgetUnreadableWatching(tx);
    },
  ],
  ["its grants change", (tx) => clearDatabaseProjections(tx)],
  ["the account is signed out", (tx) => purgeReplicaDerivedData(tx)],
  ["its own things are fenced", (tx) => fencePersonal(tx)],
  ["its own things are deleted", (tx) => scrubPersonal(tx)],
])("keeps no watched views once %s", async (_when, change) => {
  const { engine, replica } = await fixture();
  await replica.write(function* (tx) {
    yield* frame(tx, "row", "item", { type: "row", row: { title: "Item" } });
    yield* keepViews(tx, [listed("a"), listed("linked", "download", { id: "item", title: "Item" })]);
    yield* receiveViewWatching(tx, "c", { databaseId: "download", watching: true });
  });
  expect(await names(engine)).toEqual([
    ["download", "a"],
    ["download", "linked"],
  ]);
  // A list that was asked for before that isn't kept either.
  await engine.askWatchedViews(async () => {
    await replica.write(change);
    return [listed("a")];
  });
  expect(await stored(replica)).toBe("{}");
});

it.each<[string, string, (tx: WriteTransaction) => Task<void>]>([
  [
    "a list that names a page which is taken away",
    "catalog-only",
    (tx) => keepViews(tx, [listed("linked", "download", { id: "catalog-only", title: "Secret page" })]),
  ],
  [
    "what the server said of a view of a database that is taken away",
    "download",
    (tx) => receiveViewWatching(tx, "c", { databaseId: "download", watching: true }),
  ],
])("forgets %s", async (_what, gone, keep) => {
  const { replica } = await fixture();
  await replica.write(keep);
  expect(await stored(replica)).not.toBe("{}");
  await replica.write((tx) => purgePageData(tx, gone, false, now, false));
  expect(await stored(replica)).toBe("{}");
});

// Between a change of the catalog and the clean-up, or where that was missed: what is shown is decided when it is read.
it("doesn't show a view whose database or page can't be opened here any more, though it is still kept", async () => {
  const { engine, replica } = await fixture();
  await replica.write(function* (tx) {
    yield* frame(tx, "view", "view", { type: "view", view: { id: "view", name: "Finished", type: "board" } });
    yield* frame(tx, "row", "item", { type: "row", row: { title: "Item" } }, "catalog-only");
    yield* keepViews(tx, [listed("linked", "catalog-only", { id: "item", title: "Item" })]);
    yield* receiveViewWatching(tx, "view", { databaseId: "download", watching: true });
  });
  expect(await names(engine)).toEqual([
    ["catalog-only", "linked"],
    ["download", "Finished"],
  ]);
  await replica.write((tx) => tx.run({ table: "database_frames" }, "DELETE FROM database_frames WHERE kind = 'row'"));
  expect(await names(engine)).toEqual([["download", "Finished"]]);
  await replica.write((tx) => tx.run({ table: "sync_frames" }, "DELETE FROM sync_frames WHERE key = 'page:download'"));
  expect(await names(engine)).toEqual([]);
});

it("stays when something else is taken away", async () => {
  const { engine, replica } = await fixture();
  await engine.askWatchedViews(async () => [listed("a")]);
  await replica.write((tx) => purgePageData(tx, "catalog-only", false, now, false));
  expect(await names(engine)).toEqual([["download", "a"]]);
});

it("has no bell for a view that the server hasn't got yet", async () => {
  const { engine, replica } = await fixture();
  await replica.write((tx) =>
    tx.run(
      { table: "sync_outbox" },
      `INSERT INTO sync_outbox(id, command, effect, generation, session, state, base_values)
       VALUES ('new', '{"type":"view.create","payload":{"id":"view","databaseId":"download"}}', '{}', 'g', 's', 'queued', '{}')`,
    ),
  );
  expect(await engine.readWatchedView(target)).toBeUndefined();
});

it("comes after the other migrations of its range, once", () => {
  expect(replicaMigrations.filter(({ owner }) => owner === watchedViewsMigration.owner).at(-1)).toBe(watchedViewsMigration);
  expect(replicaMigrations.filter(({ owner, id }) => owner === watchedViewsMigration.owner && id === watchedViewsMigration.id)).toHaveLength(1);
});
