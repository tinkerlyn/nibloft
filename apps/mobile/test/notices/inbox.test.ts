import { expect, it, vi } from "vitest";
import { emptyInbox, inboxGroups, itemOf, upcomingReminders } from "../../src/notices/model";
import type { NoticeAction } from "../../src/notices/replica";
import { NOTICES_READ, type NoticeList } from "../../src/reuse/notices";
import { tIn } from "../../src/reuse/i18n";
import { indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import type { Replica } from "../../src/storage";
import { markReset } from "../../src/sync/catalog";
import type { SyncEngine } from "../../src/sync";
import { removePersonalPage, writePersonalBatch, type PersonalState } from "../../src/sync/personal/store";
import { catalog, generation, now, page, space } from "../downloads/fixtures";
import { answer, fixture, notice, plan, reminder, state } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const MINUTE = 60_000;
const at = (ms: number) => new Date(ms).toISOString();
type Frames = Parameters<typeof writePersonalBatch>[4];
const fill = (replica: Replica, frames: Frames, more: Partial<PersonalState> = {}) =>
  replica.write((tx) => writePersonalBatch(tx, { ...state("one"), ...more }, undefined, [], frames));
const queue = (engine: SyncEngine, type: NoticeAction["type"], ids: string[], until?: string | null) =>
  engine.queueNotices({ type, payload: { ids, ...(until !== undefined && { until }) } } as NoticeAction);
const lists = async (engine: SyncEngine, time = now) => {
  const inbox = await engine.readInbox();
  const list = (name: NoticeList) => inboxGroups(inbox, name, time).flatMap(({ items }) => items.map(({ id, unread }) => id + (unread ? "*" : "")));
  return { open: list("open"), later: list("later"), done: list("done") };
};
const commands = async (replica: Replica) =>
  (await replica.read<{ command: string }>("SELECT command FROM sync_outbox ORDER BY sequence")).map(({ command }) => JSON.parse(command));

it("groups by item like the browser: latest first, the soonest first in Later, a reminder with its item's other notices", () => {
  const items = [
    notice("a", "one", now - 5 * MINUTE),
    { ...reminder("due", "two", now - 4 * MINUTE), databaseId: "db", source: "db" },
    notice("b", "two", now - 6 * MINUTE, { read: true, page: { key: "WEB-1", databaseId: "db", source: "db" } }),
    notice("c", "one", now - 3 * MINUTE),
    notice("far", "one", now - 9 * MINUTE, { read: true, laterUntil: at(now + 9 * MINUTE) }),
    notice("near", "two", now - 9 * MINUTE, { read: true, laterUntil: at(now + MINUTE) }),
    notice("done", "two", now - 9 * MINUTE, { doneAt: at(now - MINUTE) }),
    reminder("coming", "one", now + 2 * MINUTE),
    notice("taken away", "one", now + 2 * MINUTE, { kind: "reminder", doneAt: at(now) }),
  ].map(itemOf);
  const shown = (list: NoticeList, time = now) =>
    inboxGroups({ ...emptyInbox, items }, list, time).map(({ pageId, page, items }) => [pageId, page.key, items.map(({ id, unread }) => id + (unread ? "*" : ""))]);
  expect(shown("open")).toEqual([
    ["one", null, ["c*", "a*"]],
    ["two", "WEB-1", ["due*", "b"]],
  ]);
  expect(shown("later")).toEqual([
    ["two", null, ["near"]],
    ["one", null, ["far"]],
  ]);
  expect(shown("done")).toEqual([["two", null, ["done"]]]);
  expect(upcomingReminders({ ...emptyInbox, items }, now).map(({ id }) => id)).toEqual(["coming"]);
  // It came back, unread again; and the reminder came.
  expect(shown("open", now + 2 * MINUTE).map(([, , ids]) => ids)).toEqual([
    ["coming*", "c*", "a*"],
    ["near*", "due*", "b"],
  ]);
});

it("shows at once what was done here without a connection, as the server will have it", async () => {
  const { engine, replica, clock } = await fixture();
  await fill(replica, [
    notice("a", "download", now - 3 * MINUTE),
    notice("b", "download", now - 2 * MINUTE),
    notice("c", "download", now - MINUTE),
    { ...reminder("due", "download", now - MINUTE) },
    { ...reminder("coming", "download", now + 5 * MINUTE) },
  ]);
  expect(await lists(engine)).toEqual({ open: ["c*", "due*", "b*", "a*"], later: [], done: [] });
  await queue(engine, "notices.read", ["a", "due"]);
  clock.now += 1000;
  await queue(engine, "notices.later", ["b"], at(now + MINUTE));
  clock.now += 1000;
  await queue(engine, "notices.done", ["c", "due", "coming"]);
  // A reminder is never read, and one still to come isn't done with the others.
  expect(await lists(engine)).toEqual({ open: ["a"], later: ["b"], done: ["c", "due"] });
  expect(await lists(engine, now + 6 * MINUTE)).toMatchObject({ open: ["coming*", "b*", "a"], done: ["c", "due"] });
  clock.now += 1000;
  await queue(engine, "notices.later", ["b"], null);
  await queue(engine, "notices.later", ["c"], at(now + MINUTE));
  expect(await lists(engine)).toEqual({ open: ["b", "a"], later: [], done: ["c", "due"] });
});

it("sends what was read as one command, and not again what is on its way", async () => {
  const { engine, replica } = await fixture();
  await fill(replica, [notice("a", "download", now), notice("b", "download", now)]);
  await queue(engine, "notices.read", ["a"]);
  await queue(engine, "notices.read", ["a", "b"]);
  expect((await commands(replica)).map(({ payload }) => payload.ids)).toEqual([["a", "b"]]);
  await replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'sent', wire_command = command"));
  await queue(engine, "notices.read", ["c"]);
  expect((await commands(replica)).map(({ payload }) => payload.ids)).toEqual([["a", "b"], ["c"]]);
  // Nor what the server answered with "later" or refused: it is the same command that goes on.
  for (const change of ["state = 'queued', wire_command = command", "state = 'not_sent', reason = 'expired', wire_command = NULL"]) {
    await replica.write((tx) => tx.run({ table: "sync_outbox" }, `UPDATE sync_outbox SET ${change} WHERE json_extract(command, '$.payload.ids[0]') = 'a'`));
    await queue(engine, "notices.read", ["c"]);
    expect((await commands(replica)).map(({ payload }) => payload.ids)).toEqual([["a", "b"], ["c"]]);
  }
  const many = Array.from({ length: NOTICES_READ }, (_, i) => "n" + i);
  await queue(engine, "notices.read", many);
  expect((await commands(replica)).map(({ payload }) => payload.ids.length)).toEqual([2, 1, NOTICES_READ]);
  await queue(engine, "notices.read", []);
  expect(await commands(replica)).toHaveLength(3);
});

it("sends a command as it was made, also under another sign-in and after the server started anew", async () => {
  const { engine, replica } = await fixture();
  await fill(replica, [notice("a", "download", now)]);
  await queue(engine, "notices.done", ["a"]);
  const [made] = await commands(replica);
  expect((await plan(replica, { context: { session: "another", generation } })).map(({ command }) => command)).toEqual([made]);
  // Its answer didn't come: the very same command again.
  await replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'sent', wire_command = command"));
  expect((await plan(replica, { context: { session: "a third", generation: "f".repeat(32) } })).map(({ command }) => command)).toEqual([made]);

  // Too old for the server to know whether it had it before.
  await expect(plan(replica, { time: now + 400 * 24 * 60 * MINUTE })).resolves.toEqual([]);
  expect(await replica.read("SELECT state, reason FROM sync_outbox")).toEqual([{ state: "not_sent", reason: "expired" }]);
});

it("holds what an older server doesn't know, and says so", async () => {
  const { engine, replica } = await fixture();
  await fill(replica, [notice("a", "download", now)]);
  await queue(engine, "notices.done", ["a"]);
  expect(await plan(replica, { notices: false })).toEqual([]);
  const [held] = await engine.readNotSent();
  const index = indexCatalog({ ...(await engine.readPageTree()), recents: [] });
  const t = (key: Parameters<typeof tIn>[1], args?: Parameters<typeof tIn>[2]) => tIn("en", key, args);
  expect(describeNotSent(held!, index, t)).toMatchObject({ title: "Notifications", label: "Done", message: tIn("en", "mobileReminders.olderServer"), canRetry: true });
  // It isn't shown as done meanwhile.
  expect(await lists(engine)).toMatchObject({ open: ["a*"], done: [] });
  expect(await plan(replica)).toHaveLength(1);
});

it("keeps showing what the server did until its list has it, and tries a refused one again with a new command", async () => {
  const { engine, replica } = await fixture();
  await fill(replica, [notice("a", "download", now)]);
  await queue(engine, "notices.done", ["a"]);
  await answer(replica, await plan(replica), { outcome: "applied", target: { id: "notices", revision: "r", fields: {} } });
  expect(await lists(engine)).toMatchObject({ open: [], done: ["a"] });
  await replica.write((tx) => writePersonalBatch(tx, state("two"), state("one"), [notice("a", "download", now)], [notice("a", "download", now, { read: true, doneAt: at(now) })]));
  expect(await commands(replica)).toEqual([]);
  expect(await lists(engine)).toMatchObject({ open: [], done: ["a"] });

  await fill(replica, [notice("b", "download", now)]);
  await queue(engine, "notices.done", ["b"]);
  const [refused] = await commands(replica);
  await replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'expired'"));
  expect(await lists(engine)).toMatchObject({ open: ["b*"] });
  await engine.resubmitNotSent(refused.id);
  const [again] = await commands(replica);
  expect(again).toMatchObject({ type: "notices.done", payload: { ids: ["b"] } });
  expect(again.id).not.toBe(refused.id);
  expect(await commands(replica)).toHaveLength(1);
});

it("tries an old app's read of a mention again as a notice", async () => {
  const { engine, replica } = await fixture();
  await fill(replica, [notice("a", "download", now)]);
  await queue(engine, "notices.read", ["a"]);
  await replica.write((tx) =>
    tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'conflicted', command = json_object('id', id, 'type', 'notification.read', 'payload', json('{\"id\":\"a\"}'), 'base', json('{\"read\":\"r\"}'), 'dependsOn', json('[]'))"),
  );
  const [old] = await commands(replica);
  await engine.resubmitNotSent(old.id);
  expect(await commands(replica)).toEqual([expect.objectContaining({ type: "notices.read", payload: { id: "notices", ids: ["a"] } })]);
});

it("shows nothing of a page that this account can't open, also when the list wasn't read again yet", async () => {
  const { engine, replica } = await fixture();
  const reached = { page: { databaseId: "db", source: "catalog-only" } };
  const frames = [
    notice("page", "download", now),
    notice("row", "row", now, reached),
    notice("gone", "elsewhere", now),
    notice("other db", "row2", now, { page: { databaseId: "gone-db", source: "gone-db" } }),
    { ...reminder("row reminder", "row", now), databaseId: "db", source: "catalog-only" },
    { ...reminder("gone reminder", "row2", now), databaseId: "gone-db", source: "gone-db" },
  ];
  await fill(replica, frames);
  const ids = async () => (await engine.readInbox()).items.map(({ id }) => id).sort();
  expect(await ids()).toEqual(["page", "row", "row reminder"]);
  // The project or database that it was reached by is taken away: nothing of it stays on the device either.
  await replica.write((tx) => removePersonalPage(tx, "catalog-only"));
  expect((await replica.read<{ id: string }>("SELECT id FROM personal_frames ORDER BY id")).map(({ id }) => id)).toEqual(["gone", "gone reminder", "other db", "page"]);
  expect(await ids()).toEqual([]);
});

it("is empty for another sign-in, another generation of the server, an access change, a recovery and another account", async () => {
  const { engine, replica, open } = await fixture();
  const one = notice("a", "download", now);
  const count = async () => (await engine.readInbox()).items.length;
  await fill(replica, [one]);
  expect(await count()).toBe(1);
  expect((await (await open({ canonicalOrigin: "https://downloads.example", instanceId: "a".repeat(32), accountId: "other" })).engine.readInbox()).items).toEqual([]);
  await fill(replica, [one], state("one", "old"));
  expect(await count()).toBe(0);
  await fill(replica, [one], { cursor: { stream: "personal", generation: "f".repeat(32), position: "one" } });
  expect(await count()).toBe(0);
  await fill(replica, [one]);
  expect(await count()).toBe(1);
  await replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery(singleton, reason, phase) VALUES (1, 'signed_out', 'purge')"));
  expect(await count()).toBe(0);
  await replica.write((tx) => tx.run({ table: "sync_recovery" }, "DELETE FROM sync_recovery"));
  await replica.write((tx) => markReset(tx, "access_changed"));
  expect(await count()).toBe(0);
  await catalog(replica, [space(), page("download")]);
  await fill(replica, [one]);
  engine.freeze();
  expect(await count()).toBe(0);
  await expect(queue(engine, "notices.done", ["a"])).rejects.toThrow();
});
