import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { alertId, presentPending, scheduleReminders, matchesPushHandle, type AlertCenter, type DeliveryAccount } from "../../src/notifications/delivery";
import { readRemoteAlert } from "../../src/notifications/delivery";
import { inboxSections, localReminders, reminderBadge, reminderTimes, visitedUnread, type ActivityFrame, type ReminderFrame } from "../../src/reminders/model";
import { emptyInbox, queueInboxAction } from "../../src/reminders/replica";
import { intlLocale, tIn } from "../../src/reuse/i18n";
import { describeNotSent } from "../../src/sidebar/notSent";
import { indexCatalog } from "../../src/sidebar/model";
import type { DeliveredNotification } from "../../modules/notifications";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { base64url, markReset } from "../../src/sync/catalog";
import { clearPersonalReceipts, removePersonalPage, writePersonalBatch } from "../../src/sync/personal/store";
import { catalog, generation, identity, now, page, space } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import pushFixtures from "../../../../packages/mobile-push-contract/test/fixtures/messages.json";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const fp = (n: number) => base64url(new Uint8Array(32).fill(n));
const revision = (version: number) => version + ".0." + "a".repeat(64) + "." + "b".repeat(64);
const reminder = (id: string, pageId: string, at: number, version = 1): ReminderFrame => ({
  kind: "reminder",
  id,
  pageId,
  fingerprint: fp(version),
  value: { id, pageId, pageTitle: pageId, pageIcon: null, text: id, date: "2027-03-14T09:00", remindAt: new Date(at).toISOString(), due: false },
  target: { id, revision: "target", fields: { dismissed: { value: false, revision: revision(version) } } },
});
const activity = (id: string, pageId: string, at: number, read = false): ActivityFrame => ({
  kind: "notification",
  id,
  pageId,
  fingerprint: fp(read ? 3 : 2),
  value: {
    id,
    pageId,
    pageTitle: pageId,
    pageIcon: null,
    actorName: "Ada",
    kind: "mention",
    threadId: "thread",
    excerpt: "Review this",
    createdAt: new Date(at).toISOString(),
    read,
  },
  target: { id, revision: "target", fields: { read: { value: read, revision: revision(read ? 2 : 1) } } },
});
it("counts due reminders and all unread activity and identifies the next offline badge change", () => {
  const inbox = {
    limited: false,
    reminders: [reminder("later", "download", now + 120000), reminder("due", "download", now), reminder("next", "download", now + 60000)],
    activity: [...Array.from({ length: 100 }, (_, i) => activity(String(i), "download", now)), activity("read", "download", now, true)],
  };
  expect(reminderBadge(inbox, now)).toEqual({ count: 101, next: now + 60000 });
  expect(reminderBadge(inbox, now + 120000)).toEqual({ count: 103, next: undefined });
  expect(reminderBadge({ ...inbox, activity: [] }, now - 1)).toEqual({ count: 0, next: now });
});

const state = (position: string, session = "session") => ({
  session,
  cursor: { stream: "personal" as const, generation, position },
  limited: [],
});
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-reminders-"));
  cleanup.push(() => removeTestTempDir(root));
  const files = nodeFiles(root);
  const transport: SyncTransport = {
    session: async () => "session",
    snapshot: vi.fn(),
    changes: vi.fn(),
    commands: vi.fn(),
    revisions: vi.fn(),
  };
  async function open(account = identity) {
    const replica = await new ReplicaManager(nodeSql, files).open(account);
    cleanup.push(() => replica.close());
    return {
      replica,
      engine: SyncEngine.open(replica, { transport, digest: async (bytes) => createHash("sha256").update(bytes).digest(), now: () => now, randomBytes }),
    };
  }
  const { replica, engine } = await open();
  await catalog(replica, [space(), { ...page("download"), role: "viewer" }, page("catalog-only")]);
  return { replica, engine, open };
}

it("groups due and upcoming in browser order, puts recent comment activity first and derives due without the server", async () => {
  const { engine, replica } = await fixture();
  await replica.write((tx) =>
    writePersonalBatch(
      tx,
      state("one"),
      undefined,
      [],
      [
        reminder("a", "download", now + 60_000),
        reminder("z", "download", now - 60_000),
        reminder("c", "download", now),
        activity("first", "download", now - 200),
        activity("last", "download", now - 100, true),
      ],
    ),
  );
  const result = inboxSections(await engine.readReminderInbox(), now);
  expect(result.due.map(({ id }) => id)).toEqual(["z", "c"]);
  expect(result.upcoming.map(({ id }) => id)).toEqual(["a"]);
  expect(result.activity.map(({ id, value }) => [id, value.read])).toEqual([
    ["last", true],
    ["first", false],
  ]);
});

it("persists one dismiss and one read through reopening SQLite while offline, including repeated taps", async () => {
  const { engine, replica, open } = await fixture();
  const due = reminder("due", "download", now + 5000);
  const unread = activity("unread", "download", now - 5000);
  await replica.write((tx) => writePersonalBatch(tx, state("one"), undefined, [], [due, unread]));
  await Promise.all([queueInboxAction(engine, due), queueInboxAction(engine, due), queueInboxAction(engine, unread), queueInboxAction(engine, unread)]);
  const commands = await replica.read("SELECT id, command FROM sync_outbox");
  expect(commands).toHaveLength(2);
  await replica.close();
  const reopened = await open();
  const result = await reopened.engine.readReminderInbox();
  expect(result.reminders).toEqual([]);
  expect(result.activity.map(({ value }) => value.read)).toEqual([true]);
  expect(await reopened.replica.read("SELECT id, command FROM sync_outbox")).toEqual(commands);
  const other = await open({ ...identity, accountId: "other" });
  expect((await other.engine.readReminderInbox()).activity).toEqual([]);
});

it("reopens a rescheduled date and rejects a tap carrying the old date revision", async () => {
  const { engine, replica } = await fixture();
  const due = reminder("due", "download", now + 5000);
  const changed = reminder(due.id, due.pageId, now + 60_000, 2);
  await replica.write((tx) => writePersonalBatch(tx, state("one"), undefined, [], [due]));
  await queueInboxAction(engine, due);
  await replica.write((tx) => writePersonalBatch(tx, state("two"), state("one"), [due], [changed]));
  expect((await engine.readReminderInbox()).reminders).toEqual([changed]);
  await expect(queueInboxAction(engine, due)).rejects.toThrow("The inbox item changed.");
  expect(await replica.read("SELECT id FROM sync_outbox")).toHaveLength(1);
});

it("treats a comment already marked read in the browser as a successful no-op", async () => {
  const { engine, replica } = await fixture();
  const old = activity("mention", "download", now);
  const read = activity(old.id, old.pageId, now, true);
  await replica.write((tx) => writePersonalBatch(tx, state("one"), undefined, [], [read]));
  await expect(queueInboxAction(engine, old)).resolves.toBeUndefined();
  expect((await engine.readReminderInbox()).activity).toEqual([read]);
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("filters frames and alerts after losing page access, a session mismatch, recovery or a catalog reset", async () => {
  const { engine, replica } = await fixture();
  const due = reminder("allowed", "download", now + 5000);
  const ghost = reminder("stale", "revoked", now + 100);
  await replica.write((tx) => writePersonalBatch(tx, state("one", "old"), undefined, [], [due, ghost]));
  expect((await engine.readReminderInbox()).reminders).toEqual([]);
  await replica.write((tx) => writePersonalBatch(tx, state("two"), undefined, [], [due, ghost]));
  expect((await engine.readReminderInbox()).reminders).toEqual([due]);
  await replica.write((tx) => markReset(tx, "access_changed"));
  expect((await engine.readReminderInbox()).reminders).toEqual([]);
  await catalog(replica, [page("download")]);
  engine.freeze();
  expect((await engine.readReminderInbox()).reminders).toEqual([]);
  expect(await engine.readDownloadedReminders()).toEqual([]);
});

it("uses the device language and displays both the same wall time and the changed offset across daylight saving", () => {
  vi.stubEnv("TZ", "America/New_York");
  const source = reminder("due", "download", Date.parse("2027-03-14T07:30:00Z")).value;
  const before = reminderTimes({ ...source, date: "2027-03-13T09:00", remindAt: "2027-03-14T06:30:00Z" }, "en", "mdy");
  const after = reminderTimes(source, "en", "mdy");
  const french = reminderTimes(source, "fr", "dmy");
  expect(before.date).toContain("9:00");
  expect(after.date).toContain("9:00");
  expect(before.due).toContain("1:30");
  expect(after.due).toContain("3:30");
  expect(french.date).toContain("mars");
  expect(french.due).toContain("03:30");
});

function device() {
  const pending = new Map<string, number>();
  const shown = new Map<string, DeliveredNotification>();
  const center: AlertCenter = {
    scheduled: async () => [...pending.keys()],
    delivered: async () => [...shown.values()],
    removeScheduled: async (ids) => {
      ids.forEach((id) => pending.delete(id));
    },
    removeDelivered: async (ids) => {
      ids.forEach((id) => shown.delete(id));
    },
    schedule: vi.fn(async (id, _title, _body, due) => {
      if (due) pending.set(id, due);
      else shown.set(id, { id });
      return true;
    }),
  };
  return { pending, shown, center };
}

it("schedules only ready downloads, cancels after dismissal and after losing access, and clears the previous account", async () => {
  const { engine, replica } = await fixture();
  const due = reminder("due", "download", now + 5_000);
  const remote = reminder("undownloaded", "catalog-only", now + 60_000);
  await replica.write(function* (tx) {
    yield* writePersonalBatch(tx, state("one"), undefined, [], [due, remote]);
    yield* tx.run(
      { table: "download_pages" },
      "INSERT INTO download_pages(page_id, kind, generation, version, body, manifest) VALUES (?, 'document', ?, '1', x'00', 1)",
      ["download", generation],
    );
  });
  const { center, pending, shown } = device();
  const copy = { title: "Due", body: "Open the app" };
  const time = now / 1000;
  const reconcile = async (partition = "one") =>
    scheduleReminders(center, [{ partition, reminders: await engine.readDownloadedReminders(), live: () => true, copy }], time, true);
  await reconcile();
  const id = alertId("one", "reminder_due:due");
  expect([...pending.keys()]).toEqual([id]);
  await reconcile("two");
  const newId = alertId("two", "reminder_due:due");
  expect([...pending.keys()]).toEqual([newId]);
  shown.set(newId, { id: newId, reminderDue: time + 5 });
  await queueInboxAction(engine, due);
  await reconcile("two");
  expect([...pending.keys()]).toEqual([]);
  expect([...shown.keys()]).toEqual([]);
  await replica.write((tx) => writePersonalBatch(tx, state("two"), state("one"), [due], [reminder(due.id, due.pageId, now + 7000, 2)]));
  await reconcile("two");
  expect([...pending.keys()]).toEqual([newId]);
  await catalog(replica, [page("catalog-only")]);
  await reconcile("two");
  expect([...pending.keys()]).toEqual([]);
});

it("retains a just-due scheduled alert and uses the same key for an injected push before and after the OS fires it", async () => {
  const { center, pending, shown } = device();
  const time = now / 1000;
  const id = alertId("one", "reminder_due:due");
  const copy = { title: "Due", body: "Open the app" };
  const local = { partition: "one", reminders: [{ reminderId: "due", pageId: "download", dueAt: time + 1 }], live: () => true, copy };
  await scheduleReminders(center, [local], time, true);
  await scheduleReminders(center, [local], time + 1, true);
  expect([...pending.keys()]).toEqual([id]);
  const push = readRemoteAlert(JSON.stringify(pushFixtures.messages.alert));
  expect(push).toBeDefined();
  const account: DeliveryAccount = {
    partition: "one",
    installationId: push!.installationId,
    categories: ["reminder_due"],
    live: () => true,
    copy: async () => copy,
    server: vi.fn(),
    seen: async () => false,
    claim: async () => true,
  };
  const event = { kind: "reminder_due" as const, occurredAt: time + 1, eventHandle: push!.eventHandle, destination: { reminderId: "due", pageId: "download" } };
  const receipt = { receipts: new Map([[push!.eventHandle, { receivedAt: time + 1, presented: false }]]) };
  expect(await presentPending(center, account, [event], time + 1, () => time + 1, receipt)).toBe(false);
  pending.delete(id);
  shown.set(id, { id, reminderDue: time + 1 });
  expect(await presentPending(center, account, [event], time + 2, () => time + 2, receipt)).toBe(false);
  expect(center.schedule).toHaveBeenCalledTimes(1);
  await scheduleReminders(center, [], time + 2, true);
  expect([...shown.keys()]).toEqual([]);
});

it("removes a local alert that finishes scheduling after the account changes", async () => {
  const { center, pending } = device();
  const time = now / 1000;
  let live = true;
  const schedule = center.schedule;
  center.schedule = async (...args) => {
    const result = await schedule(...args);
    live = false;
    return result;
  };
  await scheduleReminders(
    center,
    [
      {
        partition: "old",
        reminders: [{ reminderId: "due", pageId: "download", dueAt: time + 10 }],
        copy: { title: "Due", body: "Open the app" },
        live: () => live,
      },
    ],
    time,
    true,
  );
  expect(schedule).toHaveBeenCalledOnce();
  expect(pending.size).toBe(0);
});

it("keeps the browser highlight only for the current visit and caps comment activity", () => {
  const values = Array.from({ length: 22 }, (_, i) => activity("n" + i, "download", now + i, i !== 0));
  const read = activity(values[0]!.id, "download", now, true);
  expect(visitedUnread([read], visitedUnread(values))).toEqual(new Set([read.id]));
  expect(visitedUnread([read])).toEqual(new Set());
  expect(inboxSections({ ...emptyInbox, activity: values }, now).activity.map(({ id }) => id)).toEqual(Array.from({ length: 20 }, (_, i) => "n" + (21 - i)));
});

it("rounds fractional due times up to avoid an early alert", () => {
  const item = reminder("fractional", "download", now + 501);
  expect(localReminders({ ...emptyInbox, reminders: [item] }, () => true)[0]?.dueAt).toBe(now / 1000 + 1);
});

it("sorts with the Hermes array API and preserves the replica snapshot order", () => {
  const reminders = [reminder("later", "download", now + 60_000), reminder("earlier", "download", now + 100)];
  const comments = [activity("older", "download", now - 60_000), activity("newer", "download", now)];
  Object.defineProperty(reminders, "toSorted", { value: undefined });
  Object.defineProperty(comments, "toSorted", { value: undefined });
  const result = inboxSections({ ...emptyInbox, reminders, activity: comments }, now);
  expect(result.upcoming.map(({ id }) => id)).toEqual(["earlier", "later"]);
  expect(result.activity.map(({ id }) => id)).toEqual(["newer", "older"]);
  expect(reminders.map(({ id }) => id)).toEqual(["later", "earlier"]);
  expect(comments.map(({ id }) => id)).toEqual(["older", "newer"]);
});

it("formats the due time with the account's day-first order and language", () => {
  vi.stubEnv("TZ", "Europe/London");
  const value = reminder("due", "download", Date.parse("2027-03-14T09:00:00Z")).value;
  const expected = new Date(value.remindAt).toLocaleString(intlLocale("en", "dmy"), { dateStyle: "medium", timeStyle: "short" });
  expect(reminderTimes(value, "en", "dmy").due).toBe(expected);
  expect(reminderTimes(value, "en", "dmy").date).toContain("14 Mar 2027");
  expect(reminderTimes(value, "en", "mdy").due).not.toBe(expected);
  expect(reminderTimes(value, "fr", "dmy").due).toContain("mars");
});

it.each([
  ["a different page", "effect = ?", JSON.stringify({ personal: { pageId: "catalog-only", authorName: "" } })],
  ["a different incarnation", "generation = ?", "f".repeat(32)],
  ["a different session", "session = ?", "old-session"],
  ["a clock-skew refusal", "state = 'sent', reason = ?", "clock_skew"],
  ["an unconfirmed applied receipt", "state = 'applied', receipt = ?", JSON.stringify({ outcome: "conflicted" })],
])("does not overlay a dismissal with %s", async (_label, assignment, value) => {
  const { engine, replica } = await fixture();
  const due = reminder("due", "download", now + 5000);
  await replica.write((tx) => writePersonalBatch(tx, state("one"), undefined, [], [due]));
  await queueInboxAction(engine, due);
  expect((await engine.readReminderInbox()).reminders).toEqual([]);
  await replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET " + assignment, [value]));
  expect((await engine.readReminderInbox()).reminders).toEqual([due]);
});

it("fences both projections during recovery", async () => {
  const { engine, replica } = await fixture();
  const due = reminder("due", "download", now + 5000);
  await replica.write(function* (tx) {
    yield* writePersonalBatch(tx, state("one"), undefined, [], [due]);
    yield* tx.run(
      { table: "download_pages" },
      "INSERT INTO download_pages(page_id, kind, generation, version, body, manifest) VALUES (?, 'document', ?, '1', x'00', 1)",
      ["download", generation],
    );
  });
  expect(await engine.readDownloadedReminders()).toHaveLength(1);
  await replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery(singleton, reason, phase) VALUES (1, 'signed_out', 'purge')"));
  expect((await engine.readReminderInbox()).reminders).toEqual([]);
  expect(await engine.readDownloadedReminders()).toEqual([]);
});

it("fences a personal cursor from another incarnation and reports projection limits", async () => {
  const { engine, replica } = await fixture();
  const due = reminder("due", "download", now + 5000);
  await replica.write((tx) =>
    writePersonalBatch(tx, { ...state("one"), cursor: { ...state("one").cursor, generation: "f".repeat(32) } }, undefined, [], [due]),
  );
  expect((await engine.readReminderInbox()).reminders).toEqual([]);
  await replica.write((tx) =>
    writePersonalBatch(tx, { ...state("two"), limited: [{ category: "reminders", reason: "projection_limit" }] }, undefined, [], [due]),
  );
  expect((await engine.readReminderInbox()).limited).toBe(true);
});

it("filters a projected dismissed reminder even without a journal row", async () => {
  const { engine, replica } = await fixture();
  const due = reminder("due", "download", now + 5000);
  due.target!.fields.dismissed!.value = true;
  await replica.write((tx) => writePersonalBatch(tx, state("one"), undefined, [], [due]));
  expect((await engine.readReminderInbox()).reminders).toEqual([]);
});

it("rejects a target for another reminder without entering the journal", async () => {
  const { engine, replica } = await fixture();
  const due = reminder("due", "download", now + 5000);
  await replica.write((tx) => writePersonalBatch(tx, state("one"), undefined, [], [due]));
  await expect(queueInboxAction(engine, { ...due, target: { ...due.target!, id: "another" } })).resolves.toBeUndefined();
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("rolls back the journal if the row moved pages or the account became inactive before committing", async () => {
  const { engine, replica } = await fixture();
  const due = reminder("due", "download", now + 5000);
  await replica.write((tx) => writePersonalBatch(tx, state("one"), undefined, [], [due]));
  await expect(queueInboxAction(engine, { ...due, pageId: "catalog-only" })).rejects.toThrow("The inbox item changed");
  const active = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
  await expect(queueInboxAction(engine, due, active)).rejects.toThrow("The inbox item changed");
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("schedules a complete download and skips a stale or incomplete download", async () => {
  const { engine, replica } = await fixture();
  const due = reminder("due", "download", now + 5000);
  await replica.write(function* (tx) {
    yield* writePersonalBatch(tx, state("one"), undefined, [], [due]);
    yield* tx.run(
      { table: "download_pages" },
      "INSERT INTO download_pages(page_id, kind, generation, version, body, manifest) VALUES (?, 'document', ?, '1', x'00', 1)",
      ["download", generation],
    );
  });
  const changed = vi.fn();
  const stop = engine.subscribeReminders(changed);
  try {
    expect(await engine.readDownloadedReminders()).toHaveLength(1);
    await replica.write((tx) => tx.run({ table: "personal_comment_pages" }, "INSERT INTO personal_comment_pages(page_id, retained) VALUES ('download', 1)"));
    expect(changed).not.toHaveBeenCalled();
    await replica.write((tx) => tx.run({ table: "download_pages" }, "UPDATE download_pages SET wanted_version = '2'"));
    expect(changed).toHaveBeenCalledOnce();
    expect(await engine.readDownloadedReminders()).toEqual([]);
    await replica.write((tx) => tx.run({ table: "download_pages" }, "UPDATE download_pages SET wanted_version = NULL, manifest = 0"));
    expect(await engine.readDownloadedReminders()).toEqual([]);
  } finally {
    stop();
  }
});

it("only retires comments after a comment refresh and drops inbox receipts on page removal", async () => {
  const { engine, replica } = await fixture();
  const due = reminder("due", "download", now + 5000);
  await replica.write((tx) => writePersonalBatch(tx, state("one"), undefined, [], [due]));
  await queueInboxAction(engine, due);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'");
    yield* tx.run(
      { table: "sync_outbox" },
      "INSERT INTO sync_outbox(id, command, effect, generation, session, state) SELECT 'comment', json_object('type', 'comment.reply'), effect, generation, session, state FROM sync_outbox",
    );
    yield* clearPersonalReceipts(tx, "download");
  });
  expect(await replica.read("SELECT json_extract(command, '$.type') AS type FROM sync_outbox")).toEqual([{ type: "reminder.dismiss" }]);
  await replica.write((tx) => removePersonalPage(tx, "download"));
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});

it("describes retryable reminder refusals and blocks generic resubmission of other inbox failures", async () => {
  const { engine, replica } = await fixture();
  const due = reminder("due", "download", now + 5000);
  await replica.write((tx) => writePersonalBatch(tx, state("one"), undefined, [], [due]));
  const id = (await queueInboxAction(engine, due))!;
  await replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'expired'"));
  await expect(engine.resubmitNotSent(id)).rejects.toThrow("Refresh the action definition");
  const [held] = await engine.readNotSent();
  const indexed = indexCatalog({ ...(await engine.readPageTree()), recents: [page("download")] });
  const t = (key: Parameters<typeof tIn>[1], args?: Parameters<typeof tIn>[2]) => tIn("en", key, args);
  expect(describeNotSent({ ...held!, reason: "inbox_unavailable" }, indexed, t)).toMatchObject({ label: "Done", canRetry: true });
  expect(describeNotSent({ ...held!, reason: "conflicted" }, indexed, t)).toMatchObject({ label: "Done", canRetry: true });
  expect(describeNotSent(held!, indexed, t)).toMatchObject({ label: "Done", canRetry: false });
});

it("reconciles a background push and a fired local alert into one delivered entry", async () => {
  const { center, shown } = device();
  const time = now / 1000;
  const push = readRemoteAlert(JSON.stringify(pushFixtures.messages.alert))!;
  const localId = alertId("one", "reminder_due:due");
  shown.set(localId, { id: localId, reminderDue: time, installationId: push.installationId, deliveredAt: time });
  shown.set("apns", { id: "apns", remote: true, installationId: push.installationId, eventHandle: push.eventHandle, deliveredAt: time + 20 });
  const account = deliveryAccount(push.installationId);
  const event = { kind: "reminder_due" as const, occurredAt: time, eventHandle: push.eventHandle, destination: { reminderId: "due", pageId: "download" } };
  await presentPending(center, account, [event], time + 120, () => time + 120, { withdraw: true });
  await scheduleReminders(
    center,
    [
      {
        partition: "one",
        reminders: [{ reminderId: "due", pageId: "download", dueAt: time }],
        copy: { title: "Due", body: "Open" },
        live: () => true,
      },
    ],
    time + 120,
    true,
  );
  expect([...shown.keys()]).toEqual([localId]);
});

function deliveryAccount(installationId: string): DeliveryAccount {
  return {
    partition: "one",
    installationId,
    categories: ["reminder_due"],
    live: () => true,
    copy: async () => ({ title: "Due", body: "Open" }),
    server: vi.fn(),
    seen: async () => false,
    claim: async () => true,
  };
}

it("matches only the exact handle in the same installation, including two reminders at the same time", async () => {
  const { center, shown } = device();
  const push = readRemoteAlert(JSON.stringify(pushFixtures.messages.alert))!;
  const time = now / 1000;
  const handles = new Set([push.eventHandle]);
  const other = { id: "other", installationId: push.installationId, eventHandle: "another-handle", deliveredAt: time };
  expect(matchesPushHandle({ ...other, eventHandle: push.eventHandle }, push.installationId, handles)).toBe(true);
  expect(matchesPushHandle({ ...other, eventHandle: push.eventHandle }, "another-installation", handles)).toBe(false);
  expect(matchesPushHandle(other, push.installationId, handles)).toBe(false);
  shown.set(other.id, other);
  const event = {
    kind: "reminder_due" as const,
    occurredAt: time,
    eventHandle: push.eventHandle,
    destination: { reminderId: "different", pageId: "download" },
  };
  expect(await presentPending(center, deliveryAccount(push.installationId), [event], time)).toBe(true);
  expect(shown.has(alertId("one", "reminder_due:different"))).toBe(true);
});

it("does not re-add a reminder whose push beat the local clock, including after a replica reopen", async () => {
  const { center, pending, shown } = device();
  const { replica, open } = await fixture();
  const time = now / 1000;
  const due = time + 60;
  const push = readRemoteAlert(JSON.stringify(pushFixtures.messages.alert))!;
  const local = {
    partition: "one",
    installationId: push.installationId,
    reminders: [{ reminderId: "due", pageId: "download", dueAt: due }],
    copy: { title: "Due", body: "Open" },
    live: () => true,
  };
  const id = alertId("one", "reminder_due:due");
  await scheduleReminders(center, [local], time, true);
  expect(pending.has(id)).toBe(true);
  shown.set("apns", { id: "apns", remote: true, installationId: push.installationId, eventHandle: push.eventHandle, deliveredAt: time });
  const event = { kind: "reminder_due" as const, occurredAt: due, eventHandle: push.eventHandle, destination: { reminderId: "due", pageId: "download" } };
  const { deliveryLedger } = await import("../../src/notifications/store");
  const account = { ...deliveryAccount(push.installationId), rememberReminder: deliveryLedger(replica).rememberReminder };
  await presentPending(center, account, [event], time, () => time, {
    receipts: new Map([[push.eventHandle, { receivedAt: time, presented: true }]]),
    withdraw: true,
  });
  expect(pending.has(id)).toBe(false);
  await scheduleReminders(center, [local], time + 5, true);
  expect(pending.has(id)).toBe(false);
  await replica.close();
  const reopened = await open();
  const newCenter = device();
  const presented = await deliveryLedger(reopened.replica).presentedReminders(time + 5);
  expect(await deliveryLedger(reopened.replica).presentedReminders(time + 86_401)).toEqual(new Map());
  await scheduleReminders(newCenter.center, [{ ...local, presented }], time + 5, true);
  expect(newCenter.pending.has(id)).toBe(false);
  await scheduleReminders(newCenter.center, [{ ...local, presented, reminders: [{ ...local.reminders[0]!, dueAt: due + 300 }] }], time + 5, true);
  expect(newCenter.pending.get(id)).toBe(due + 300);
});

it("does zero native writes on an unchanged 2,000-reminder plan and replaces a changed deadline", async () => {
  const { center, pending } = device();
  center.removeDelivered = vi.fn(center.removeDelivered);
  center.removeScheduled = vi.fn(center.removeScheduled);
  const time = now / 1000;
  const reminders = Array.from({ length: 2000 }, (_, i) => ({ reminderId: "r" + i, pageId: "download", dueAt: time + 60 + i }));
  const account = { partition: "one", reminders, copy: { title: "Due", body: "Open" }, live: () => true };
  await scheduleReminders(center, [account], time, true);
  expect(center.schedule).toHaveBeenCalledTimes(63);
  await scheduleReminders(center, [account], time, true);
  expect(center.schedule).toHaveBeenCalledTimes(63);
  expect(center.removeScheduled).not.toHaveBeenCalled();
  expect(center.removeDelivered).not.toHaveBeenCalled();
  reminders[0] = { ...reminders[0]!, dueAt: time + 59 };
  await scheduleReminders(center, [account], time, true);
  expect(pending.get(alertId("one", "reminder_due:r0"))).toBe(time + 59);
  expect(center.schedule).toHaveBeenCalledTimes(64);
});

it("reuses matching native pending metadata on a cold scheduler pass", async () => {
  const { center } = device();
  const time = now / 1000;
  const id = alertId("one", "reminder_due:r");
  const copy = { title: "Due", body: "Open" };
  center.scheduledAlerts = async () => [{ id, dueAt: time + 60, target: "one:download", installationId: "installation", ...copy }];
  const account = {
    partition: "one",
    installationId: "installation",
    reminders: [{ reminderId: "r", pageId: "download", dueAt: time + 60 }],
    copy,
    live: () => true,
  };
  await scheduleReminders(center, [account], time, true);
  expect(center.schedule).not.toHaveBeenCalled();
  await scheduleReminders(center, [{ ...account, copy: { ...copy, title: "Rappel" } }], time, true);
  expect(center.schedule).toHaveBeenCalledOnce();
});

it.each(["target", "installationId", "body"] as const)("replaces a pending request when its %s changes", async (field) => {
  const { center } = device();
  const time = now / 1000;
  const id = alertId("one", "reminder_due:r");
  const copy = { title: "Due", body: "Open" };
  center.scheduledAlerts = async () => [{ id, dueAt: time + 60, target: "one:download", installationId: "installation", ...copy, [field]: "old" }];
  const account = {
    partition: "one",
    installationId: "installation",
    reminders: [{ reminderId: "r", pageId: "download", dueAt: time + 60 }],
    copy,
    live: () => true,
  };
  await scheduleReminders(center, [account], time, true);
  expect(center.schedule).toHaveBeenCalledOnce();
});
