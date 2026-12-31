import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Client, inviteUser, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { inboxGroups, upcomingReminders } from "../../src/notices/model";
import { dismissReminder } from "../../src/reminders/replica";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { personalTransport } from "../../src/sync/personal/wire";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { oldActivity, queueOldRead } from "./old-read.mjs";

const disposers = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

// The server these tests talk to has no `notices` for the app: what the app does with one from before the one inbox.
const idsOf = (inbox) => inbox.items.map(({ id }) => id);

function json(response, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}

async function setup({ sameTime = false, pages = false } = {}) {
  const app = await makeApp();
  disposers.push(async () => {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  });
  const browser = await setupAdmin(app);
  const member = await inviteUser(app, browser, { name: "Inbox recipient", email: "reminder@test.example", password: "fixture-password" });
  const userId = await member.id();
  const pageId = await browser.createPage(await browser.personalWorkspace(), "Study dates");
  json(await browser.put("/api/pages/" + pageId + "/shares", { userId, role: "viewer" }));
  const db = app.db.$client;
  const at = Date.now();
  const seed = db.prepare("INSERT INTO reminders (id, page_id, mention_id, user_id, date, remind_at, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const dates = sameTime
    ? [
        ["zz-first", 60_000],
        ["aa-second", 60_000],
        ["mm-third", 60_000],
      ]
    : [
        ["dismiss", 60_000],
        ["moved", 120_000],
        ["due", -60_000],
      ];
  for (const [id, delta] of dates) {
    seed.run(id, pageId, id, userId, "2030-01-01", at + delta, id, at);
  }
  json(await browser.post("/api/pages/" + pageId + "/comments", { body: `Study with <@${userId}>` }));
  const device = await signInDevice(new Client(app), member);
  const headers = bearer(device.access_token);
  const requests = [];
  const commentHeads = [];
  let offline = false;
  let dropReply = false;
  let reminders = true;

  async function request(_session, path, options = {}) {
    if (offline) throw new ConnectionError("offline");
    const result = await app.inject({ method: options.method ?? "GET", url: "/api/mobile/v1" + path, headers, payload: options.body });
    if (result.statusCode >= 400) throw apiError(result.statusCode, result.json());
    const data = json(result);
    if (path === "/personal/comments/pages") commentHeads.push(options.body);
    if (path === "/personal/commands") {
      requests.push({ input: options.body, result: data });
      if (dropReply) {
        dropReply = false;
        throw new ConnectionError("timeout", { delivery: "unknown" });
      }
    }
    return data;
  }

  const transport = {
    async session() {
      return (await request("", "/sessions/current")).session.id;
    },
    snapshot: (cursor, session) => request(session, "/catalog/snapshot" + (cursor ? "?cursor=" + cursor : "")),
    changes: (body, session) => request(session, "/catalog/changes", { method: "POST", body }),
    commands: () => {
      throw new Error("Personal commands must use the personal route.");
    },
    revisions: () => {
      throw new Error("Personal commands use the observed personal revision.");
    },
    personal: personalTransport(request, () => ({ stream: true, pages, comments: false, reminders, notifications: true })),
  };
  const path = await mkdtemp(join(tmpdir(), "nibloft-reminders-server-"));
  disposers.push(() => removeTestTempDir(path));
  const files = nodeFiles(path);
  const identity = { canonicalOrigin: "https://reminders.test", instanceId: "1".repeat(32), accountId: userId };
  let now = Date.now();
  async function reopen() {
    const replica = await new ReplicaManager(nodeSql, files).open(identity);
    disposers.push(() => replica.close());
    const engine = SyncEngine.open(replica, { transport, digest: async (bytes) => createHash("sha256").update(bytes).digest(), now: () => now, randomBytes });
    return { replica, engine };
  }
  return {
    at,
    db,
    pageId,
    member,
    browser,
    reopen,
    requests,
    commentHeads,
    userId,
    enableReminders() {
      reminders = true;
    },
    offline(value) {
      offline = value;
    },
    advanced() {
      now = Date.now() + 60_000;
    },
    dropNextReceipt() {
      dropReply = true;
    },
    disableReminders() {
      reminders = false;
    },
  };
}

it("replays the same dispatch IDs after a lost response and keeps the browser's rescheduled occurrence", async () => {
  const test = await setup();
  const first = await test.reopen();
  expect(await first.engine.sync()).toEqual({ phase: "idle" });
  const before = await first.engine.readInbox();
  const inBrowser = json(await test.member.get("/api/reminders")).reminders;
  const due = inboxGroups(before, "open", test.at).flatMap(({ items }) => items);
  expect([...due, ...upcomingReminders(before, test.at)].map(({ id }) => id)).toEqual(inBrowser.map(({ id }) => id));
  expect(before.complete).toBe(false);
  const [mention] = await oldActivity(first.replica);
  test.offline(true);
  for (const id of ["moved", "dismiss"])
    await dismissReminder(
      first.engine,
      before.items.find((item) => item.id === id),
    );
  await queueOldRead(first.engine, mention);
  expect(test.requests).toEqual([]);
  await first.replica.close();
  const restarted = await test.reopen();
  expect(idsOf(await restarted.engine.readInbox())).toEqual(["due"]);
  test.db.prepare("UPDATE reminders SET remind_at = ?, date = ? WHERE id = 'moved'").run(test.at + 240_000, "2030-01-02");
  test.offline(false);
  test.dropNextReceipt();
  expect((await restarted.engine.sync()).phase).toBe("retry");
  await restarted.replica.close();
  const afterKill = await test.reopen();
  test.advanced();
  expect(await afterKill.engine.sync()).toEqual({ phase: "idle" });
  const [firstRequest, retry] = test.requests;
  expect(test.requests).toHaveLength(2);
  expect(retry).toEqual(firstRequest);
  expect(retry.result.outcomes.map(({ outcome }) => outcome).sort()).toEqual(["applied", "applied", "conflicted"]);
  expect(json(await test.member.get("/api/reminders")).reminders.map(({ id }) => id)).toEqual(["due", "moved"]);
  expect(json(await test.member.get("/api/comments/notifications")).notifications.every(({ read }) => read)).toBe(true);
  expect(idsOf(await afterKill.engine.readInbox())).toEqual(["due", "moved"]);
  const [held] = await afterKill.engine.readNotSent();
  expect(held?.reason).toBe("conflicted");
  await afterKill.engine.resubmitNotSent(held.command.id);
  expect(await afterKill.engine.sync()).toEqual({ phase: "idle" });
  expect(json(await test.member.get("/api/reminders")).reminders.map(({ id }) => id)).toEqual(["due"]);
  expect(await afterKill.replica.read("SELECT state FROM sync_outbox")).toEqual([]);
});

it("keeps a browser read and holds a dismissal if discovery no longer advertises reminders", async () => {
  const test = await setup();
  const { engine, replica } = await test.reopen();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const before = await engine.readInbox();
  const [activity] = await oldActivity(replica);
  await queueOldRead(engine, activity);
  await dismissReminder(
    engine,
    before.items.find(({ id }) => id === "dismiss"),
  );
  const [original] = await replica.read("SELECT id FROM sync_outbox WHERE json_extract(command, '$.type') = 'reminder.dismiss'");
  json(await test.member.post("/api/comments/notifications/read", { ids: [activity.id] }));
  test.disableReminders();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(test.requests.flatMap(({ input }) => input.commands.map(({ type }) => type))).toEqual(["notification.read"]);
  expect((await oldActivity(replica))[0].value.read).toBe(true);
  expect(idsOf(await engine.readInbox())).toContain("dismiss");
  expect(await replica.read("SELECT state, reason FROM sync_outbox WHERE json_extract(command, '$.type') = 'reminder.dismiss'")).toEqual([
    { state: "not_sent", reason: "inbox_unavailable" },
  ]);
  test.enableReminders();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(test.requests[1].input.commands).toEqual([expect.objectContaining({ type: "reminder.dismiss", id: original.id })]);
  expect(json(await test.member.get("/api/reminders")).reminders.map(({ id }) => id)).not.toContain("dismiss");
});

it("keeps the browser's insertion order for same-time reminders after a reload and a dismissal", async () => {
  const test = await setup({ sameTime: true });
  // A covering index may otherwise change the order between equal remind_at values.
  test.db.exec("DROP INDEX reminders_user_idx; CREATE INDEX reminders_user_idx ON reminders(user_id, remind_at, id)");
  const first = await test.reopen();
  expect(await first.engine.sync()).toEqual({ phase: "idle" });
  const expected = json(await test.member.get("/api/reminders")).reminders.map(({ id }) => id);
  expect(expected).toEqual(["zz-first", "aa-second", "mm-third"]);
  const order = async (engine) => upcomingReminders(await engine.readInbox(), test.at).map(({ id }) => id);
  expect(await order(first.engine)).toEqual(expected);
  await first.replica.close();
  const reopened = await test.reopen();
  expect(await order(reopened.engine)).toEqual(expected);
  json(await test.member.post("/api/reminders/zz-first/dismiss"));
  expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
  expect(await order(reopened.engine)).toEqual(["aa-second", "mm-third"]);
});

it("holds an inbox action without sending it after a catalog grant is revoked", async () => {
  const test = await setup();
  const { engine, replica } = await test.reopen();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const inbox = await engine.readInbox();
  await dismissReminder(engine, inbox.items[0]);
  json(await test.browser.delete("/api/pages/" + test.pageId + "/shares/" + test.userId));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(test.requests).toEqual([]);
  expect(await engine.readNotSent()).toEqual([]);
  expect(await replica.read("SELECT id FROM sync_outbox WHERE state <> 'applied'")).toHaveLength(1);
});

it("does not prioritize comment-page fetches for inbox-only journal commands", async () => {
  const test = await setup({ pages: true });
  const { engine, replica } = await test.reopen();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const inbox = await engine.readInbox();
  await dismissReminder(engine, inbox.items[0]);
  await queueOldRead(engine, (await oldActivity(replica))[0]);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(test.commentHeads).toEqual([]);
});
