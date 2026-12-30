import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { DatabaseTransport } from "../../src/database/model";
import { ActivityFeed } from "../../src/database/model/rowActivity";
import { clearDatabaseProjections, clearSelection, purgeDatabasePage } from "../../src/database/model/purge";
import { selectionKey } from "../../src/database/model/selection";
import type { ActivityEntry, ActivityFilter, ActivityPage } from "../../src/reuse/activity";
import { mobileDatabaseFrameKey } from "../../src/reuse/database";
import { purgeReplicaDerivedData } from "../../src/storage/base/purge";
import { page } from "../downloads/fixtures";
import { device, fakeProjection, follow, property, row, selection, session } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => unknown)[] = [];
beforeEach(() => void vi.useRealTimers());
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const person = { id: "ada", name: "Ada", avatarUrl: null };
const base = (id: string) => ({ id, at: "2026-12-28T10:00:00.000Z", person });
const changed = (id: string, linked?: string): ActivityEntry => ({
  ...base(id),
  type: "change",
  kind: "row.changed",
  source: "web",
  via: null,
  cells: [
    {
      propertyId: "p",
      name: "Project",
      type: "relation",
      change: { type: "list", removed: [], added: linked ? [{ type: "row", id: linked, title: "Linked", icon: null, pageType: "document", key: null }] : [], moreRemoved: 0, moreAdded: 0 },
    },
  ],
});
const comment = (id: string): ActivityEntry => ({ ...base(id), type: "comment", threadId: "thread", reply: false, text: "Looks good" });

type Ask = { rowId: string; filter: ActivityFilter; cursor: string | null };
/** A device whose server has these entries of each row, `size` to a page. */
async function world(entries: Record<string, ActivityEntry[]>, { size = 50, supported = true } = {}) {
  const projection = fakeProjection([
    { type: "schema", ...selection, role: "full", properties: [property("name", "title"), property("budget", "number")] },
    row("one", null, { budget: 1 }),
    row("two", "one", { budget: 2 }),
  ]);
  const asked: Ask[] = [];
  let answer: ((ask: Ask, signal?: AbortSignal) => Promise<ActivityPage | void>) | undefined;
  const transport: DatabaseTransport = {
    ...projection.transport,
    pinnedSession: () => session,
    supportsActivity: () => supported,
    async activity(ask, by, signal) {
      expect(by).toBe(session);
      asked.push(ask);
      const special = await answer?.(ask, signal);
      if (special) return special;
      const all = (entries[ask.rowId] ?? []).filter(({ type }) => ask.filter === "all" || (type === "comment") === (ask.filter === "comments"));
      const from = Number(ask.cursor ?? 0);
      const more = all.length > from + size;
      return { entries: all.slice(from, from + size), next: more ? String(from + size) : null, unrecorded: !more };
    },
  };
  const d = await device(transport, undefined, { catalog: [{ ...page(selection.databaseId), kind: "database" as const, role: "full" }] });
  cleanup.push(d.close);
  expect(await follow(d.model)).toBe("current");
  const feed = (rowId = "one", online = true) => {
    const opened = new ActivityFeed(d.model.activity, selection, rowId);
    cleanup.push(() => opened.close());
    opened.setOnline(online);
    return opened;
  };
  const ids = (one: ActivityFeed) => one.getSnapshot().list?.entries.map(({ id }) => id);
  const kept = async () => (await d.replica.read<{ row_id: string }>("SELECT row_id FROM database_row_activity ORDER BY row_id")).map(({ row_id }) => row_id);
  return {
    ...d,
    projection,
    entries,
    asked,
    feed,
    ids,
    kept,
    until: (check: () => unknown) => vi.waitFor(check, { interval: 5, timeout: 5000 }),
    answer: (next: typeof answer) => void (answer = next),
    refresh: async () => expect(await d.model.refresh(selection)).toBe("current"),
  };
}

describe("what is loaded", () => {
  it("is shown again without a connection, with when it was loaded, and one kind of it too", async () => {
    const w = await world({ one: [comment("c"), changed("b"), changed("a")] });
    const online = w.feed();
    await w.until(() => expect(online.getSnapshot()).toMatchObject({ loading: false, failed: false, oldFrom: undefined }));
    expect(w.ids(online)).toEqual(["c", "b", "a"]);
    expect(w.asked).toEqual([{ rowId: "one", filter: "all", cursor: null }]);
    online.close();

    const offline = w.feed("one", false);
    await w.until(() => expect(w.ids(offline)).toEqual(["c", "b", "a"]));
    const { oldFrom, loading } = offline.getSnapshot();
    expect([typeof oldFrom, loading]).toEqual(["number", false]);
    offline.setFilter("comments");
    expect(w.ids(offline)).toEqual(["c"]);
    offline.setFilter("changes");
    expect(w.ids(offline)).toEqual(["b", "a"]);
    // Of another row nothing is known.
    const other = w.feed("two", false);
    await w.until(() => expect(other.getSnapshot()).toMatchObject({ loading: false, list: undefined, failed: false }));
    expect(w.asked).toHaveLength(1);
  });

  it("is old once the connection is gone, and asked for again when it is back", async () => {
    const w = await world({ one: [changed("a")] });
    const feed = w.feed();
    await w.until(() => expect(w.ids(feed)).toEqual(["a"]));
    feed.setOnline(false);
    expect(feed.getSnapshot().oldFrom).toEqual(expect.any(Number));
    w.entries.one!.unshift(changed("b"));
    feed.setOnline(true);
    await w.until(() => expect(w.ids(feed)).toEqual(["b", "a"]));
    expect(feed.getSnapshot().oldFrom).toBeUndefined();
  });

  it("goes on with older ones, and one kind has pages of its own", async () => {
    const w = await world({ one: [changed("e"), comment("d"), changed("c"), changed("b"), changed("a")] }, { size: 2 });
    const feed = w.feed();
    await w.until(() => expect(w.ids(feed)).toEqual(["e", "d"]));
    expect(feed.getSnapshot().list).toMatchObject({ next: "2", unrecorded: false });
    feed.showOlder();
    expect(feed.getSnapshot()).toMatchObject({ older: true, loading: false });
    await w.until(() => expect(w.ids(feed)).toEqual(["e", "d", "c", "b"]));
    feed.showOlder();
    await w.until(() => expect(w.ids(feed)).toEqual(["e", "d", "c", "b", "a"]));
    expect(feed.getSnapshot().list).toMatchObject({ next: null, unrecorded: true });
    feed.setFilter("changes");
    await w.until(() => expect(feed.getSnapshot().loading).toBe(false));
    expect(w.ids(feed)).toEqual(["e", "c"]);
    // All of them are kept, a filtered list isn't.
    const again = w.feed("one", false);
    await w.until(() => expect(w.ids(again)).toHaveLength(5));
  });
});

describe("a change", () => {
  it("of the row or a comment on it is asked about as soon as this iPad hears of it, and another row isn't", async () => {
    const w = await world({ one: [changed("a")] });
    const feed = w.feed();
    await w.until(() => expect(w.ids(feed)).toEqual(["a"]));
    w.entries.one!.unshift(changed("b"));
    w.projection.nextFrames([row("two", "one", { budget: 9 })]);
    await w.refresh();
    expect(w.asked).toHaveLength(1);
    w.projection.nextFrames([row("one", null, { budget: 5 })]);
    await w.refresh();
    // Not more often than a page on screen asks about its copy.
    expect(feed.getSnapshot().loading).toBe(true);
    w.clock.advance(2000);
    await w.until(() => expect(w.ids(feed)).toEqual(["b", "a"]));
    expect(w.asked).toHaveLength(2);

    w.entries.one!.unshift(comment("c"));
    await w.replica.write(function* (tx) {
      yield* tx.run({ table: "personal_comment_pages" }, "INSERT INTO personal_comment_pages(page_id) VALUES ('one')");
      yield* tx.run({ table: "personal_comment_threads" }, "INSERT INTO personal_comment_threads VALUES ('one', 'thread', '{}')");
    });
    await w.until(() => expect(feed.getSnapshot().loading).toBe(true));
    w.clock.advance(2000);
    await w.until(() => expect(w.ids(feed)).toEqual(["c", "b", "a"]));
    expect(w.asked).toHaveLength(3);
  });

  it("while the list is asked for is asked about once more, with as much of it as was shown", async () => {
    const w = await world({ one: ["d", "c", "b", "a"].map((id) => changed(id)) }, { size: 2 });
    const feed = w.feed();
    await w.until(() => expect(w.ids(feed)).toHaveLength(2));
    feed.showOlder();
    await w.until(() => expect(w.ids(feed)).toHaveLength(4));
    w.asked.length = 0;
    let go!: () => void;
    w.answer(() => new Promise<void>((done) => (go = done)));
    feed.retry();
    await w.until(() => expect(w.asked).toHaveLength(1));
    for (const budget of [5, 6, 7]) {
      w.projection.nextFrames([row("one", null, { budget })]);
      await w.refresh();
    }
    w.answer(undefined);
    go();
    await w.until(() => expect(feed.getSnapshot().loading).toBe(false));
    await w.until(() => expect(w.asked.map(({ cursor }) => cursor)).toEqual([null, "2", null, "2"]));
    expect(w.ids(feed)).toEqual(["d", "c", "b", "a"]);
  });
});

describe("a failure", () => {
  it("leaves what is there, says since when it is old, and is over with the next answer", async () => {
    const w = await world({ one: [changed("a")] });
    w.answer(async () => {
      throw new ConnectionError("server_error", { status: 500 });
    });
    const feed = w.feed();
    await w.until(() => expect(feed.getSnapshot()).toMatchObject({ failed: true, loading: false, list: undefined }));
    w.answer(undefined);
    feed.retry();
    await w.until(() => expect(feed.getSnapshot()).toMatchObject({ failed: false, loading: false, oldFrom: undefined }));
    w.answer(async () => {
      throw new ConnectionError("malformed");
    });
    feed.retry();
    await w.until(() => expect(feed.getSnapshot()).toMatchObject({ failed: true, oldFrom: expect.any(Number) }));
    expect(w.ids(feed)).toEqual(["a"]);
  });

  it("because too much was asked waits as long as the server says", async () => {
    const w = await world({ one: [changed("a")] });
    w.answer(async () => {
      w.answer(undefined);
      throw new ConnectionError("throttled", { status: 429, retryAfterMs: 30 });
    });
    const feed = w.feed();
    await w.until(() => expect(w.ids(feed)).toEqual(["a"]));
    expect(w.asked).toHaveLength(2);
  });

  it("is asked nothing by an iPad whose server can't tell, or that may not read now", async () => {
    const w = await world({ one: [changed("a")] }, { supported: false });
    w.feed();
    await w.refresh();
    expect(w.model.activity.supported()).toBe(false);
    expect(w.asked).toEqual([]);
  });
});

describe("what is kept goes", () => {
  const both = () => ({ one: [changed("a", "elsewhere")], two: [changed("b")] });
  async function loaded(entries: Record<string, ActivityEntry[]> = both()) {
    const w = await world(entries);
    for (const id of ["one", "two"]) {
      const feed = w.feed(id);
      await w.until(() => expect(feed.getSnapshot().list).toBeDefined());
      feed.close();
    }
    expect(await w.kept()).toEqual(["one", "two"]);
    return w;
  }

  it("with the row, when that leaves the copy", async () => {
    const w = await loaded();
    w.projection.next([{ op: "remove", key: mobileDatabaseFrameKey(row("two", "one", {})) }]);
    await w.refresh();
    expect(await w.kept()).toEqual(["one"]);
  });

  it("with the row, when a new copy comes without it", async () => {
    const w = await loaded();
    const { replica, projection } = w;
    projection.snapshot(selection.databaseId, [{ type: "schema", ...selection, role: "full", properties: [property("name", "title")] }, row("two", null, {})]);
    await replica.write(function* (tx) {
      yield* tx.run({ table: "database_selections" }, "UPDATE database_selections SET position = NULL, generation = NULL");
    });
    await w.refresh();
    expect(await w.kept()).toEqual(["two"]);
  });

  it("where it names a page that this account can't open any more, also from the screen", async () => {
    const w = await loaded();
    const feed = w.feed("one", false);
    await w.until(() => expect(w.ids(feed)).toEqual(["a"]));
    await w.replica.write((tx) => purgeDatabasePage(tx, "elsewhere"));
    expect(await w.kept()).toEqual(["two"]);
    await w.until(() => expect(feed.getSnapshot().list).toBeUndefined());
  });

  it("with the copy the row is in, and with everything else", async () => {
    const w = await loaded();
    await w.replica.write((tx) => purgeDatabasePage(tx, selection.databaseId));
    expect(await w.kept()).toEqual([]);
    const again = await loaded();
    await again.replica.write((tx) => purgeReplicaDerivedData(tx));
    expect(await again.kept()).toEqual([]);
  });

  it("when the copy the row is in is cleared, or all of them are", async () => {
    const w = await loaded();
    await w.replica.write((tx) => clearSelection(tx, selectionKey(selection)));
    expect(await w.kept()).toEqual([]);
    const again = await loaded();
    await again.replica.write((tx) => clearDatabaseProjections(tx));
    expect(await again.kept()).toEqual([]);
  });

  it.each([403, 404])("when the server answers %i", async (status) => {
    const w = await loaded();
    w.answer(async () => {
      throw new ConnectionError("api_error", { status });
    });
    const feed = w.feed();
    await w.until(() => expect(feed.getSnapshot()).toMatchObject({ failed: true, list: undefined, loading: false }));
    expect(await w.kept()).toEqual(["two"]);
    // It isn't asked again and again.
    const asked = w.asked.length;
    await new Promise((done) => setTimeout(done, 50));
    expect(w.asked).toHaveLength(asked);
  });

  it("and what comes for a copy that was cleared meanwhile isn't kept", async () => {
    const w = await world({ one: [changed("a")] });
    let go!: () => void;
    w.answer(() => new Promise<void>((done) => (go = done)));
    const feed = w.feed();
    await w.until(() => expect(w.asked).toHaveLength(1));
    await w.replica.write((tx) => purgeDatabasePage(tx, selection.databaseId));
    w.answer(undefined);
    go();
    await w.until(() => expect(feed.getSnapshot().loading).toBe(false));
    expect([await w.kept(), feed.getSnapshot().list]).toEqual([[], undefined]);
  });

  it("nor what comes for one that was cleared and is there again", async () => {
    const w = await world({ one: [changed("a")] });
    let go!: () => void;
    w.answer(() => new Promise<void>((done) => (go = done)));
    const loading = w.model.activity.load(selection, "one", { filter: "all" }, new AbortController().signal);
    await w.until(() => expect(w.asked).toHaveLength(1));
    await w.replica.write((tx) => clearSelection(tx, selectionKey(selection)));
    await w.refresh();
    w.answer(undefined);
    go();
    expect([await loading, await w.kept()]).toEqual([undefined, []]);
  });
});
