import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { CONTENT_FIELD, editContent, readContent, writeInitialContent } from "../../../server/src/collab.ts";
import { createRevisions } from "../../../server/src/mobile/commands/revisions.ts";
import { Client, inviteUser, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { AccountRecovery } from "../../src/account/recovery/flow";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { tIn } from "../../src/reuse/i18n";
import { describeNotSent } from "../../src/sidebar/notSent";
import { dayString, taskDateGroup } from "../../src/reuse/tasks";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { pendingSyncWork, planBatch } from "../../src/sync/outbox";
import { markReset } from "../../src/sync/catalog";
import { removePersonalPage, scrubPersonal } from "../../src/sync/personal/store";
import { personalTransport } from "../../src/sync/personal/wire";
import { reconcileTaskChecks } from "../../src/tasks/replica";
import { taskLists } from "../../src/tasks/model";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const disposers = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const close of disposers.splice(0).reverse()) await close();
});

function json(response, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}

function task(key, title, { date, repeat, mentions } = {}) {
  const content = [{ type: "text", text: title }];
  if (date) content.push({ type: "dateMention", attrs: { id: key + "-date", date } });
  if (mentions) content.push({ type: "userMention", attrs: { userId: mentions, name: "Reader" } });
  return { type: "taskItem", attrs: { blockId: key, checked: false, ...(repeat && { repeat }) }, content: [{ type: "paragraph", content }] };
}

async function setup({ role = "editor", guest = false, regularCommands = false } = {}) {
  const app = await makeApp();
  disposers.push(async () => {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  });
  const owner = await setupAdmin(app);
  const reader = await inviteUser(app, owner, { name: "Reader", email: "tasks@example.test", password: "passphrase-tasks" });
  const readerId = await reader.id();
  if (guest) app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(readerId);
  const browser = reader;
  const accountId = await browser.id();
  const personal = await owner.personalWorkspace();
  const spaceId = role === "member" ? json(await owner.post("/api/workspaces", { name: "Team tasks" })).workspace.id : personal;
  if (role === "member") json(await owner.put(`/api/workspaces/${spaceId}/members`, { userId: readerId, role: "editor" }));
  const pageId = await owner.createPage(spaceId, "Project notes");
  if (role !== "member") json(await owner.put(`/api/pages/${pageId}/shares`, { userId: readerId, role }));

  function seed(id, ...items) {
    writeInitialContent(app.db, id, { type: "doc", content: [{ type: "taskList", content: items }] });
  }
  seed(pageId, task("z-first", "Réviser the outline", { mentions: accountId }), task("a-repeat", "Water plants", { repeat: "1d" }));
  let token = await signInDevice(new Client(app), browser);
  const path = await mkdtemp(join(tmpdir(), "nibloft-tasks-"));
  disposers.push(() => removeTestTempDir(path));
  const files = nodeFiles(path);
  const identity = { canonicalOrigin: "https://tasks.test", instanceId: "1".repeat(32), accountId };
  const writes = [];
  let offline = false;
  let dropReply = false;
  let onWritten;
  let beforeWrite;
  let syncNow = Date.now();
  let decoratePersonal;
  const personalPulls = [];
  let failPersonal = false;
  let refuseCommands = false;
  const manager = new ReplicaManager(nodeSql, files);
  manager.registerUnsentWork(pendingSyncWork);
  const services = { now: () => syncNow, randomBytes };
  const support = { stream: true, pages: false, comments: false, tasks: true };

  async function request(_session, route, options = {}) {
    if (offline) throw new ConnectionError("offline");
    const isPull = route === "/personal/snapshot" || route === "/personal/changes";
    if (isPull) {
      personalPulls.push(route);
      if (failPersonal) throw failPersonal === true ? new ConnectionError("throttled", { retryAfterMs: 1000 }) : failPersonal;
    }
    if (route === "/personal/commands" && beforeWrite) await beforeWrite(options.body);
    const result = await app.inject({
      method: options.method ?? "GET",
      url: "/api/mobile/v1" + route,
      headers: bearer(token.access_token),
      payload: options.body,
    });
    if (result.statusCode >= 400) throw apiError(result.statusCode, result.json());
    const body = json(result);
    if (isPull) decoratePersonal?.(body);
    if (route === "/personal/commands") {
      writes.push({ input: options.body, result: body });
      if (onWritten) await onWritten();
      if (dropReply) {
        dropReply = false;
        throw new ConnectionError("timeout", { delivery: "unknown" });
      }
    }
    return body;
  }
  const transport = {
    supportsSidebarCommands: () => true,
    session: async () => (await request("", "/sessions/current")).session.id,
    snapshot: (cursor, session) => request(session, "/catalog/snapshot" + (cursor ? "?cursor=" + cursor : "")),
    changes: (body, session) => request(session, "/catalog/changes", { method: "POST", body }),
    commands: (body, session) => {
      if (refuseCommands) throw apiError(403, { error: "mobile_route_not_allowed", message: "Not allowed" });
      if (regularCommands) return request(session, "/commands", { method: "POST", body });
      throw new Error("Tasks must use the personal route.");
    },
    revisions: (id, session) => {
      if (regularCommands) return request(session, "/commands/revisions?id=" + encodeURIComponent(id));
      throw new Error("Task revisions come from personal frames.");
    },
    personal: personalTransport(request, () => support),
  };

  async function open(id = identity) {
    const replica = await manager.open(id);
    disposers.push(() => replica.close());
    const engine = SyncEngine.open(replica, {
      transport,
      digest: async (bytes) => createHash("sha256").update(bytes).digest(),
      ...services,
    });
    return { replica, engine };
  }

  return {
    app,
    owner,
    readerId,
    accountId,
    pageId,
    spaceId,
    personal,
    browser,
    seed,
    open,
    writes,
    identity,
    manager,
    services,
    support,
    personalPulls,
    decoratePersonal(fn) {
      decoratePersonal = fn;
    },
    /** Fail the next Tasks reads, with a throttle for true or with the given error. */
    failPersonal(value) {
      failPersonal = value;
    },
    refuseCommands(value) {
      refuseCommands = value;
    },
    online(value) {
      offline = !value;
    },
    dropNext() {
      dropReply = true;
    },
    beforeWrite(callback) {
      beforeWrite = callback;
    },
    afterWrite(callback) {
      onWritten = callback;
    },
    clock(now) {
      syncNow = now;
    },
    advance() {
      syncNow += 60_000;
    },
    signIn: async () => {
      token = await signInDevice(new Client(app), browser);
    },
    content: () => readContent(null, app.db, pageId).content[0].content,
    async webCheck(row, checked, today = "2026-03-08") {
      const { pageId, key, text } = row.value;
      json(await owner.post("/api/tasks/check", { pageId, key, text, checked, today }));
    },
  };
}

const one = async (engine, key = "a-repeat") => {
  const row = (await engine.readTasks()).rows.find((item) => item.value.key === "b:" + key);
  expect(row).toBeDefined();
  return row;
};
const idle = async (engine) => expect(await engine.sync()).toEqual({ phase: "idle" });

it.each([{ role: "member" }, { role: "editor" }, { role: "viewer" }, { role: "viewer", guest: true }])(
  "matches browser task order, groups and filters for $role (guest=$guest)",
  async (options) => {
    const f = await setup(options);
    const { engine } = await f.open();
    const now = new Date();
    const today = dayString(now);
    const p2 = await f.owner.createPage(f.spaceId, "Another page");
    f.seed(p2, task("x-today", "An item due today", { date: today }), task("o-overdue", "Late item", { date: "2020-01-01" }));
    if (options.role !== "member") json(await f.owner.put(`/api/pages/${p2}/shares`, { userId: f.readerId, role: options.role }));
    const hidden = await f.owner.createPage(f.personal, "Private");
    f.seed(hidden, task("private", "Unshared task"));
    const [booked] = json(await f.owner.get("/api/tasks")).tasks.filter(({ pageId }) => pageId === f.pageId);
    await f.webCheck({ value: booked }, true);
    await idle(engine);

    const compare = async () => {
      const stored = (await engine.readTasks()).rows;
      for (const [filters, query] of [
        [{}, ""],
        [{ mine: true }, "?mine=1"],
        [{ dated: true }, "?dated=1"],
        [{ workspaceId: f.spaceId }, "?workspaceId=" + f.spaceId],
      ]) {
        const web = json(await f.browser.get("/api/tasks" + query));
        const byPage = taskLists(stored, { groupBy: "page", ...filters }, today, +now);
        expect(byPage.groups.flatMap(({ data }) => data.map(({ value }) => value))).toEqual(web.tasks);
        expect(byPage.done.map(({ value }) => value)).toEqual(web.done);
        const byCalendar = taskLists(stored, { groupBy: "date", ...filters }, today, +now);
        const expected = [...web.tasks].sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999"));
        expect(byCalendar.groups.flatMap(({ data }) => data.map(({ value }) => value))).toEqual(expected);
        expect(byCalendar.groups.map(({ id }) => id)).toEqual([...new Set(expected.map(({ date }) => taskDateGroup(date, today)))]);
      }
    };

    await compare();
  },
);

it("persists an offline completion, reopens it after relaunch, and sends both intended states once", async () => {
  const f = await setup();
  const first = await f.open();
  await idle(first.engine);
  f.online(false);
  await first.engine.queueTask(await one(first.engine), true);
  expect((await one(first.engine)).value.checked).toBe(true);
  await first.replica.close();
  const second = await f.open();
  expect(await one(second.engine)).toMatchObject({ pending: true, value: { checked: true } });
  expect(f.writes).toEqual([]);
  f.online(true);
  await idle(second.engine);
  expect(f.content()[1].attrs.checked).toBe(true);
  f.online(false);
  await second.engine.queueTask(await one(second.engine), false);
  await second.replica.close();
  const { engine } = await f.open();
  expect(await one(engine)).toMatchObject({ pending: true, value: { checked: false } });
  f.online(true);
  await idle(engine);
  expect(f.content()[1].attrs.checked).toBe(false);
  expect(f.writes.flatMap(({ input }) => input.commands.map(({ payload }) => payload.checked))).toEqual([true, false]);
});

it("replays the exact original envelope after a lost reply across relaunch", async () => {
  const f = await setup();
  const { replica, engine } = await f.open();
  await idle(engine);
  await engine.queueTask(await one(engine), true);
  f.dropNext();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  expect(f.content()[1].attrs.checked).toBe(true);
  await replica.close();
  const reopened = await f.open();
  f.advance();
  await idle(reopened.engine);
  expect(f.writes).toHaveLength(2);
  expect(f.writes[0]).toEqual(f.writes[1]);
  expect(await reopened.engine.readNotSent()).toEqual([]);
});

it("folds a double tap offline, and sequences a later tap behind an immutable send", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await Promise.all([engine.queueTask(row, undefined), engine.queueTask(row, undefined)]);
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  await idle(engine);
  expect(f.writes).toEqual([]);
  await engine.queueTask(row, true);
  f.afterWrite(async () => {
    f.afterWrite(undefined);
    await engine.queueTask(await one(engine), false);
  });
  await idle(engine);
  expect(f.writes.flatMap(({ input }) => input.commands.map(({ payload }) => payload.checked))).toEqual([true, false]);
  expect(f.content()[1].attrs.checked).toBe(false);
  expect(await engine.readNotSent()).toEqual([]);
});

it.each(["web", "iPad"])("keeps a single repeat when %s completes first", async (firstClient) => {
  const f = await setup();
  const { engine } = await f.open();
  await idle(engine);
  const row = await one(engine);
  const tapped = new Date(2026, 2, 8, 1, 45);
  await engine.queueTask(row, true, tapped);
  if (firstClient === "web") {
    await f.webCheck(row, true, "2026-03-08");
    await idle(engine);
    expect(f.writes).toEqual([]);
  } else {
    await idle(engine);
    expect(f.writes).toHaveLength(1);
    await f.webCheck(row, true, "2026-03-08");
    await idle(engine);
  }
  expect(
    f
      .content()
      .filter(({ attrs }) => attrs.repeat)
      .map(({ attrs }) => attrs),
  ).toMatchObject([{ checked: true, repeatAt: "2026-03-09" }]);
  expect(await engine.readNotSent()).toEqual([]);
});

it("keeps the original local day and schedules across DST, rollover and a zone change", async () => {
  const f = await setup();
  const { engine } = await f.open();
  await idle(engine);
  vi.stubEnv("TZ", "America/New_York");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-08T04:55:00Z")); // Saturday in New York
  await engine.queueTask(await one(engine), true, new Date());
  vi.stubEnv("TZ", "Europe/Amsterdam");
  vi.setSystemTime(new Date("2026-03-09T01:00:00Z"));
  vi.useRealTimers();
  await idle(engine);
  expect(f.writes[0].input.commands[0].payload.today).toBe("2026-03-07");
  expect(f.content()[1].attrs.repeatAt).toBe("2026-03-08");
});

it("holds an ambiguous edit even if the web checked the renamed task, then retries the reviewed text", async () => {
  const f = await setup();
  const { engine } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await engine.queueTask(row, true);
  f.seed(f.pageId, task("a-repeat", "Replace the plant", { repeat: "1d" }));
  await f.webCheck({ value: { ...row.value, text: "Replace the plant" } }, true);
  await idle(engine);
  expect(f.writes).toEqual([]);
  const [held] = await engine.readNotSent();
  expect(held).toMatchObject({ reason: "conflicted", currentTaskText: "Replace the plant", command: { payload: { text: "Water plants", checked: true } } });
  await expect(engine.resubmitNotSent(held.command.id)).rejects.toThrow("Review");
  await f.webCheck({ value: { ...row.value, text: "Replace the plant" } }, false);
  await expect(engine.resubmitNotSent(held.command.id, { expectedTaskText: "Replace the plant" })).resolves.toEqual(expect.any(String));
  await idle(engine);
  expect(f.content()[0].attrs.checked).toBe(true);
  expect(await engine.readNotSent()).toEqual([]);
});

it.each(["pre-upgrade base", "browser formatting", "linked title"])("holds a queued check for review after a %s change", async (change) => {
  const f = await setup();
  let linked;
  if (change === "linked title") {
    linked = await f.owner.createPage(f.personal, "Old title");
    json(await f.owner.put(`/api/pages/${linked}/shares`, { userId: f.readerId, role: "viewer" }));
    const item = task("a-repeat", "Water plants ", { repeat: "1d" });
    item.content[0].content.push({ type: "pageLink", attrs: { pageId: linked, title: "Stale embedded title" } });
    f.seed(f.pageId, task("z-first", "Other"), item);
  }
  const { engine, replica } = await f.open();
  await idle(engine);
  if (change === "pre-upgrade base") {
    // Simulate the cached field proof from the previous clock-based server.
    const row = await one(engine);
    const { session, generation } = (await engine.readTasks()).context;
    const revisions = createRevisions({ userId: f.accountId, sessionId: session, incarnation: generation }, f.app.config.appSecret);
    const [, created] = row.target.fields.checked.revision.split(".");
    const hash = createHash("sha256").update(JSON.stringify([false, ["a-repeat", "Water plants", 0, null, "1d"]])).digest("hex");
    const old = revisions.reissue({ ...row.target, fields: { checked: { value: false, revision: `${Date.now()}.${created}.${hash}.00` } } });
    const fingerprint = createHash("sha256").update(JSON.stringify(old)).digest("base64url");
    await replica.write((tx) =>
      tx.run({ table: "personal_frames" }, "UPDATE personal_frames SET frame = json_set(frame, '$.target', json(?), '$.fingerprint', ?) WHERE id = ?", [
        JSON.stringify(old), fingerprint, row.id,
      ]),
    );
  }
  const old = await one(engine);
  await engine.queueTask(old, true);
  if (linked) {
    expect(old.value.text).toBe("Water plants Old title");
    json(await f.owner.patch(`/api/pages/${linked}`, { title: "New title" }));
  } else if (change === "browser formatting") {
    await editContent(f.app.collab, f.app.db, f.pageId, (doc) => {
      const line = doc.getXmlFragment(CONTENT_FIELD).get(0).get(1).get(0);
      line.get(0).format(0, 5, { bold: {} });
    });
  }
  await idle(engine);
  const [held] = await engine.readNotSent();
  expect(held).toMatchObject({
    reason: "conflicted",
    currentTaskText: linked ? "Water plants New title" : "Water plants",
    values: { checked: { intent: true, current: false } },
  });
  const catalog = { pages: new Map([[f.pageId, { id: f.pageId, title: "Project notes", role: "editor" }]]) };
  expect(describeNotSent(held, catalog, (key, params) => tIn("en", key, params))).toMatchObject({
    message: tIn("en", "tasks.changed"),
    canRetry: true,
  });
  expect(f.writes).toEqual([]);
  expect(f.content()[1].attrs.checked).toBe(false);
});

it("shows a reviewable change when a fresh check reaches the server with mismatched text", async () => {
  const f = await setup();
  const { engine } = await f.open();
  await idle(engine);
  await engine.queueTask(await one(engine), true);
  f.beforeWrite((body) => {
    body.commands[0].payload.text = "Mismatched text";
  });
  await idle(engine);
  expect(f.writes[0].result.outcomes).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  // The next Tasks preflight refreshes the values used to review a refusal.
  await idle(engine);
  const [held] = await engine.readNotSent();
  expect(held).toMatchObject({ reason: "conflicted", currentTaskText: "Water plants" });
  const catalog = { pages: new Map([[f.pageId, { id: f.pageId, title: "Project notes", role: "editor" }]]) };
  expect(describeNotSent(held, catalog, (key, params) => tIn("en", key, params))).toMatchObject({
    message: tIn("en", "tasks.changed"),
    canRetry: true,
  });
  expect(f.content()[1].attrs.checked).toBe(false);
});

it.each(["lock", "viewer", "trash", "revoke"])("blocks a queued edit and a stale row after %s", async (change) => {
  const f = await setup();
  const { replica, engine } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await engine.queueTask(row, true);
  if (change === "lock") json(await f.owner.request("PATCH", `/api/pages/${f.pageId}`, { locked: true }));
  if (change === "viewer") json(await f.owner.put(`/api/pages/${f.pageId}/shares`, { userId: f.readerId, role: "viewer" }));
  if (change === "trash") json(await f.owner.request("DELETE", `/api/pages/${f.pageId}`));
  if (change === "revoke") json(await f.owner.request("DELETE", `/api/pages/${f.pageId}/shares/${f.readerId}`));
  await idle(engine);
  expect(f.writes).toEqual([]);
  await expect(engine.queueTask(row, false)).rejects.toThrow("unavailable");
  const snapshot = await engine.readTasks();
  if (change === "lock" || change === "viewer") {
    expect(snapshot.rows.find(({ id }) => id === row.id)).toMatchObject({ readOnly: change === "lock" ? "locked" : "access", value: { checked: false } });
  } else {
    expect(taskLists(snapshot.rows, { groupBy: "page", query: "Water plants" }, "2026-03-08", Date.now()).count).toBe(0);
    expect(await engine.readNotSent()).toEqual([]);
    expect(await replica.read("SELECT frame FROM personal_frames WHERE page_id = ?", [f.pageId])).toEqual([]);
    expect(await replica.read("SELECT command->>'type' AS type, wire_command FROM sync_outbox WHERE json_extract(effect, '$.personal.pageId') = ?", [f.pageId])).toEqual([
      { type: "task.check", wire_command: null },
    ]);
  }
});

it("re-signs a queued completion against the new session and verifies the original tap day", async () => {
  const f = await setup();
  const { engine } = await f.open();
  await idle(engine);
  await engine.queueTask(await one(engine), true, new Date(2026, 2, 8, 12));
  await f.signIn();
  expect(await engine.signedIn()).toEqual({ phase: "idle" });
  expect(f.writes[0].input.commands[0].payload.today).toBe("2026-03-08");
  expect(f.content()[1].attrs.checked).toBe(true);
  expect(await engine.readNotSent()).toEqual([]);
});

it("fences old tasks during replica reset and across account partitions", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const task = await one(engine);
  const other = await f.open({ ...f.identity, accountId: "another-account" });
  expect((await other.engine.readTasks()).rows).toEqual([]);
  await replica.write((tx) => markReset(tx, "generation_changed"));
  expect((await engine.readTasks()).rows).toEqual([]);
  await expect(engine.queueTask(task, true)).rejects.toThrow("unavailable");
});

it("shows a real state conflict after the browser checks and reopens the same task", async () => {
  const f = await setup();
  const { engine } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await engine.queueTask(row, true);
  await f.webCheck(row, true);
  await f.webCheck(row, false);
  await idle(engine);
  expect(f.writes).toEqual([]);
  expect(await engine.readNotSent()).toMatchObject([{ reason: "conflicted", values: { checked: { intent: true, current: false } } }]);
});

it("fences an orphaned task frame and a held command before any Tasks search can use their text", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await engine.queueTask(row, true);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'conflicted'");
    yield* tx.run({ table: "sync_frames" }, "DELETE FROM sync_frames WHERE key = ?", ["page:" + f.pageId]);
  });
  expect(await replica.read("SELECT id FROM personal_frames WHERE page_id = ?", [f.pageId])).not.toEqual([]);
  expect((await engine.readTasks()).rows).toEqual([]);
  expect(await engine.readNotSent()).toEqual([]);
  await expect(engine.queueTask(row, true)).rejects.toThrow("unavailable");
});

it("hides the cached list and held intents while account recovery is pending", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await engine.queueTask(row, true);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'conflicted'");
    yield* tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'needs_sign_in', 'choice')");
  });
  expect((await engine.readTasks()).rows).toEqual([]);
  expect(await engine.readNotSent()).toEqual([]);
  await expect(engine.queueTask(row, true)).rejects.toThrow("unavailable");
});

it("uses the current viewer grant while the personal stream still holds an editor target", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = json_set(frame, '$.role', 'viewer') WHERE key = ?", ["page:" + f.pageId]);
  });
  expect(await one(engine)).toMatchObject({ readOnly: "access" });
  await expect(engine.queueTask(row, true)).rejects.toThrow("unavailable");
  expect(await replica.read("SELECT command FROM sync_outbox")).toEqual([]);
});

it("does not resend an already attempted wire envelope after the page is locked", async () => {
  const f = await setup();
  const { engine } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await engine.queueTask(row, true);
  f.dropNext();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  json(await f.owner.request("PATCH", `/api/pages/${f.pageId}`, { locked: true }));
  f.advance();
  await idle(engine);
  expect(f.writes).toHaveLength(1);
  expect(await one(engine)).toMatchObject({ readOnly: "locked", value: { checked: true } });
  expect(await engine.readNotSent()).toEqual([]);
});

it("suppresses a conflicted receipt only after confirming the web made the same change", async () => {
  const f = await setup();
  const { engine } = await f.open();
  await idle(engine);
  const row = await one(engine);
  f.clock(Date.now() - 60_000);
  await engine.queueTask(row, true, new Date(2026, 2, 8, 12));
  f.beforeWrite(async () => {
    f.beforeWrite(undefined);
    await f.webCheck(row, true, "2026-03-08");
  });
  await idle(engine);
  expect(f.writes[0].result.outcomes).toMatchObject([{ outcome: "conflicted", current: { fields: { checked: { value: true } } } }]);
  expect(f.content()[1].attrs).toMatchObject({ checked: true, repeatAt: "2026-03-09" });
  expect(await engine.readNotSent()).toEqual([]);
});

it("purges raw task text and wire state in the page revocation transaction itself", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await engine.queueTask(row, true);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'sent', wire_command = command");
    yield* removePersonalPage(tx, f.pageId);
  });
  expect(await replica.read("SELECT frame FROM personal_frames WHERE page_id = ?", [f.pageId])).toEqual([]);
  expect(await replica.read("SELECT command, wire_command FROM sync_outbox")).toEqual([]);
});

it("scrubs task frames while preserving the authored check for account recovery", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  await engine.queueTask(await one(engine), true);
  await replica.write(scrubPersonal);
  expect(await replica.read("SELECT frame FROM personal_frames WHERE kind = 'task'")).toEqual([]);
  expect(await replica.read("SELECT state, json_extract(command, '$.payload.text') AS text FROM sync_outbox")).toEqual([
    { state: "queued", text: "Water plants" },
  ]);
});

it("does not display task frames from an earlier session", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await replica.write((tx) => tx.run({ table: "personal_sync" }, "UPDATE personal_sync SET session = 'older-session'"));
  expect((await engine.readTasks()).rows).toEqual([]);
  await expect(engine.queueTask(row, true)).rejects.toThrow("unavailable");
});

it("rejects a stale document task when its page no longer has a document body", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await replica.write((tx) =>
    tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = json_set(frame, '$.pageType', 'file') WHERE key = ?", ["page:" + f.pageId]),
  );
  expect(await one(engine)).toMatchObject({ readOnly: "access" });
  await expect(engine.queueTask(row, true)).rejects.toThrow("unavailable");
});

it("hides descendant tasks and held text immediately when a parent is queued for Trash", async () => {
  const f = await setup();
  const child = await f.owner.createPage(f.spaceId, "Child page", f.pageId);
  f.seed(child, task("child", "An item under the trashed page"));
  const { engine, replica } = await f.open();
  await idle(engine);
  const row = await one(engine, "child");
  await engine.queueTask(row, true);
  await replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'conflicted'"));
  expect(await engine.readNotSent()).toHaveLength(1);
  const { context } = await engine.readTasks();
  await engine.enqueue(
    {
      type: "page.trash",
      payload: { id: f.pageId },
      base: { lifecycle: "0.1." + "a".repeat(64) + "." + "b".repeat(64) },
      dependsOn: [],
    },
    {},
    context,
  );
  expect((await engine.readTasks()).rows).toEqual([]);
  expect(await engine.readNotSent()).toEqual([]);
  await expect(engine.queueTask(row, false)).rejects.toThrow("unavailable");
});

it("fences an otherwise current Tasks snapshot during a grant reset", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await replica.write((tx) => tx.run({ table: "sync_catalog" }, "UPDATE sync_catalog SET reset = 'grants_changed'"));
  expect((await engine.readTasks()).rows).toEqual([]);
  await expect(engine.queueTask(row, true)).rejects.toThrow("unavailable");
});

it("shows both dates and refuses to retry a held completion against the next repeat", async () => {
  const f = await setup();
  const seed = (date) => f.seed(f.pageId, task("a-repeat", "Water plants", { repeat: "1d", date }));
  seed("2026-03-08");
  const { engine } = await f.open();
  await idle(engine);
  const row = await one(engine);
  f.online(false);
  await engine.queueTask(row, true, new Date(2026, 2, 8, 9));
  await f.webCheck(row, true, "2026-03-08");
  // The browser editor's rollover leaves the original block unchecked on Monday.
  seed("2026-03-09");
  f.online(true);
  await idle(engine);
  const [held] = await engine.readNotSent();
  expect(held).toMatchObject({
    reason: "conflicted",
    currentTaskText: "Water plants",
    taskDates: { intended: "2026-03-08", current: "2026-03-09", repeated: true },
  });
  const catalog = { pages: new Map([[f.pageId, { id: f.pageId, title: "Project notes", role: "editor" }]]) };
  const description = describeNotSent(held, catalog, (key, params) => tIn("en", key, params));
  expect(description).toMatchObject({ canRetry: false, message: "This task already repeated. Your edit applies to the earlier occurrence." });
  await expect(engine.resubmitNotSent(held.command.id)).rejects.toThrow("already repeated");
  await expect(
    engine.resubmitNotSent(held.command.id, { expectedTaskText: "Water plants", expectedTaskChecked: false, expectedTaskDate: "2026-03-09" }),
  ).rejects.toThrow("already repeated");
  expect(f.writes).toEqual([]);
  expect(f.content()[0].attrs.checked).toBe(false);
  expect(await engine.discardNotSent(held.command.id)).toBe(true);
});

it.each([false, true])("applies changed deltas and resumes from the cursor after relaunch (order key=$0)", async (hasOrder) => {
  const f = await setup();
  const first = await f.open();
  let order = ["b:z-first", "b:a-repeat"];
  // The real server always sends the browser's order. Without the key, model a server from before it existed.
  f.decoratePersonal((response) => {
    for (const change of response.changes) {
      if (change.op === "upsert" && change.frame.kind === "task") {
        if (hasOrder) change.frame.order = { updatedAt: 1234, position: order.indexOf(change.frame.value.key) };
        else delete change.frame.order;
      }
    }
  });
  await idle(first.engine);
  expect((await first.engine.readTasks()).rows.map(({ value }) => value.key)).toEqual(order);
  f.personalPulls.length = 0;
  order = ["b:a-repeat", "b:z-first"];
  f.seed(f.pageId, task("a-repeat", "Water the plants", { repeat: "1d" }), task("z-first", "A revised outline"));
  await idle(first.engine);
  expect(f.personalPulls).toEqual(["/personal/changes"]);
  const expected = hasOrder ? order : [...order].reverse();
  expect((await first.engine.readTasks()).rows.map(({ value }) => value.key)).toEqual(expected);
  f.personalPulls.length = 0;
  await first.replica.close();
  const reloaded = await f.open();
  await idle(reloaded.engine);
  expect(f.personalPulls).toEqual(["/personal/changes"]);
  expect((await reloaded.engine.readTasks()).rows.map(({ value }) => value.key)).toEqual(expected);
});

it("holds an undo when the original iPad write lost its race to a browser completion", async () => {
  const f = await setup();
  const { engine } = await f.open();
  await idle(engine);
  const row = await one(engine);
  f.clock(Date.now() - 60_000);
  await engine.queueTask(row, true);
  f.beforeWrite(async () => {
    f.beforeWrite(undefined);
    await f.webCheck(row, true, "2026-03-08");
  });
  f.afterWrite(async () => {
    f.afterWrite(undefined);
    await engine.queueTask(await one(engine), false);
  });
  await idle(engine);
  expect(f.writes).toHaveLength(1);
  expect(f.writes[0].result.outcomes).toMatchObject([{ outcome: "conflicted" }]);
  expect(f.content()[1].attrs).toMatchObject({ checked: true, repeatAt: "2026-03-09" });
  expect(await engine.readNotSent()).toMatchObject([{ reason: "conflicted", values: { checked: { intent: false, current: true } } }]);
});

it.each(["sign_out", "session_revoked"])("retains queued task completion at the %s choice and checks export access", async (reason) => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  await engine.queueTask(await one(engine), true);
  let intent = null;
  const recovery = new AccountRecovery(f.manager, f.identity, {
    load: async () => intent,
    save: async (value) => {
      intent = value;
    },
    remove: async () => {
      intent = null;
    },
  });
  await recovery.begin(reason, replica);
  expect(await recovery.finish()).toBe(false);
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice", scrubbed: true });
  expect(await recovery.deletionCounts()).toMatchObject({ queued: 1 });
  expect((await engine.readTasks()).rows).toEqual([]);
  const share = vi.fn(async () => false);
  await recovery.export(share, (count) => `Pending: ${count}`);
  if (reason === "session_revoked") expect(share).not.toHaveBeenCalled();
  else {
    expect(share).toHaveBeenCalledOnce();
    const [summary, payload] = share.mock.calls[0][0].split("\n\n");
    expect(summary).toBe("Pending: 1");
    expect(JSON.parse(payload).commands).toMatchObject([{ command: { type: "task.check", payload: { checked: true, text: "Water plants" } } }]);
  }
  expect(await recovery.deletionCounts()).toMatchObject({ queued: 1 });
});

it("drains six quick online taps within the real personal batch budget", async () => {
  const f = await setup();
  const { engine } = await f.open();
  await idle(engine);
  f.personalPulls.length = 0;
  for (let i = 0; i < 6; i++) {
    await engine.queueTask(await one(engine, i % 2 ? "z-first" : "a-repeat"), undefined);
    expect(await engine.syncTaskChanges()).toEqual({ phase: "idle" });
  }
  expect(f.personalPulls).toEqual(Array(6).fill("/personal/changes"));
  expect(f.writes.flatMap(({ result }) => result.outcomes).map(({ outcome }) => outcome)).toEqual(Array(6).fill("applied"));
  expect(f.content().map(({ attrs }) => attrs.checked)).toEqual([true, true]);
});

it("sends a page edit while the personal stream rejects task preflight", async () => {
  const f = await setup({ role: "member", regularCommands: true });
  const { engine } = await f.open();
  await idle(engine);
  await engine.queueTask(await one(engine), true);
  const observation = await engine.revisions(f.pageId);
  await engine.enqueue(
    {
      type: "page.rename",
      payload: { id: f.pageId, title: "Renamed during Tasks throttling" },
      base: { title: observation.target.fields.title.revision },
      dependsOn: [],
    },
    {},
    observation,
  );
  f.failPersonal(true);
  f.personalPulls.length = 0;
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "throttled" });
  expect(json(await f.owner.get(`/api/pages/${f.pageId}`)).page.title).toBe("Renamed during Tasks throttling");
  expect(f.personalPulls).toEqual(["/personal/changes"]);
  expect(f.writes).toEqual([]);
  f.failPersonal(false);
  f.advance();
  await idle(engine);
  expect(f.writes).toHaveLength(1);
});

it("pauses at once when the Tasks read needs a new sign-in in a pass whose command route is refused", async () => {
  const f = await setup({ role: "member", regularCommands: true });
  const { engine } = await f.open();
  await idle(engine);
  await engine.queueTask(await one(engine), true);
  const observation = await engine.revisions(f.pageId);
  await engine.enqueue(
    { type: "page.rename", payload: { id: f.pageId, title: "Renamed later" }, base: { title: observation.target.fields.title.revision }, dependsOn: [] },
    {},
    observation,
  );
  f.refuseCommands(true);
  // A Tasks read that only failed for now does not hide the refusal.
  f.failPersonal(true);
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "commands_refused" });
  f.advance();
  // A Tasks read that needs a new sign-in pauses syncing in the same pass.
  f.failPersonal(new ConnectionError("session_expired"));
  expect(await engine.sync()).toEqual({ phase: "paused", reason: "session_expired" });
  expect(json(await f.owner.get(`/api/pages/${f.pageId}`)).page.title).toBe("Project notes");
  expect(f.writes).toEqual([]);
});

it.each(["fields.checked.revision", "value.text"])("requires the task's observed %s before queueing", async (property) => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const row = await one(engine);
  const field = property === "value.text" ? "$.value.text" : "$.target.fields.checked.revision";
  const revision = row.target.fields.checked.revision;
  const changed = property === "value.text" ? "A changed task" : revision.slice(0, -1) + (revision.endsWith("0") ? "1" : "0");
  await replica.write((tx) =>
    tx.run({ table: "personal_frames" }, "UPDATE personal_frames SET frame = json_set(frame, ?, ?) WHERE id = ?", [field, changed, row.id]),
  );
  await expect(engine.queueTask(row, true)).rejects.toThrow("unavailable");
});

it("requires the original task date before adopting a browser's matching checked state", async () => {
  const f = await setup();
  f.seed(f.pageId, task("a-repeat", "Water plants", { repeat: "1d", date: "2026-03-08" }));
  const { engine } = await f.open();
  await idle(engine);
  await engine.queueTask(await one(engine), true);
  f.seed(f.pageId, task("a-repeat", "Water plants", { repeat: "1d", date: "2026-03-09" }));
  const webTask = json(await f.owner.get("/api/tasks")).tasks[0];
  await f.webCheck({ value: webTask }, true, "2026-03-09");
  await idle(engine);
  expect(await engine.readNotSent()).toMatchObject([{ reason: "conflicted", taskDates: { repeated: true } }]);
  expect(f.writes).toEqual([]);
});

it("holds a check from another generation even when its signed revision body matches", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  await engine.queueTask(await one(engine), true);
  const { context } = await engine.readTasks();
  await replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET generation = 'old-generation'"));
  const ready = await replica.write((tx) => reconcileTaskChecks(tx, f.services, context));
  expect(ready.size).toBe(0);
  expect(await engine.readNotSent()).toMatchObject([{ reason: "conflicted" }]);
});

it("deletes an unreadable page's pending command during reconciliation even with no purge notification", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  await engine.queueTask(await one(engine), true);
  const { context } = await engine.readTasks();
  await replica.write((tx) => tx.run({ table: "sync_frames" }, "DELETE FROM sync_frames WHERE key = ?", ["page:" + f.pageId]));
  await replica.write((tx) => reconcileTaskChecks(tx, f.services, context));
  expect(await replica.read("SELECT command FROM sync_outbox")).toEqual([]);
});

function taskDispatch(f, replica, context, ready, deferred = new Set()) {
  return planBatch(
    replica,
    context,
    async () => false,
    deferred,
    f.services,
    async () => undefined,
    50,
    f.support,
    ready,
  );
}

it("the planner waits for an earlier in-flight tap even if the successor was included as ready", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const first = await engine.queueTask(await one(engine), true);
  await replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'sent', wire_command = command WHERE id = ?", [first]));
  const next = await engine.queueTask(await one(engine), false);
  const { context } = await engine.readTasks();
  expect(await taskDispatch(f, replica, context, new Set([next]), new Set([first]))).toEqual([]);
});

it("the planner sends only tasks marked ready by reconciliation", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const id = await engine.queueTask(await one(engine), true);
  const { context } = await engine.readTasks();
  expect(await taskDispatch(f, replica, context, undefined)).toEqual([]);
  expect(await taskDispatch(f, replica, context, new Set([id]))).toMatchObject([{ command: { type: "task.check" } }]);
});

it("the planner refuses a locked catalog page even with an otherwise ready task", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const id = await engine.queueTask(await one(engine), true);
  const { context } = await engine.readTasks();
  await replica.write((tx) =>
    tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = json_set(frame, '$.locked', json('true')) WHERE key = ?", ["page:" + f.pageId]),
  );
  expect(await taskDispatch(f, replica, context, new Set([id]))).toEqual([]);
  expect(await engine.readNotSent()).toMatchObject([{ reason: "access_changed" }]);
});

it("marks a catalog-locked page read-only while the personal task still says it is editable", async () => {
  const f = await setup();
  const { engine, replica } = await f.open();
  await idle(engine);
  const row = await one(engine);
  await replica.write((tx) =>
    tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = json_set(frame, '$.locked', json('true')) WHERE key = ?", ["page:" + f.pageId]),
  );
  expect(await one(engine)).toMatchObject({ readOnly: "locked", value: { canEdit: true } });
  await expect(engine.queueTask(row, true)).rejects.toThrow("unavailable");
});

it("carries an explicit server truncation flag and uses the legacy 2,000-task fallback", async () => {
  const f = await setup();
  f.decoratePersonal((response) => {
    response.tasksTruncated = true;
  });
  const { engine, replica } = await f.open();
  await idle(engine);
  expect(await engine.readTasks()).toMatchObject({ truncated: true, fetchedAt: expect.any(Number) });
  f.decoratePersonal(undefined);
  await idle(engine);
  expect((await engine.readTasks()).truncated).toBe(false);
  const row = await one(engine);
  await replica.write(function* (tx) {
    for (let i = 0; i < 1998; i++) {
      const id = "limit-" + i;
      yield* tx.run({ table: "personal_frames" }, "INSERT INTO personal_frames VALUES ('task', ?, ?, ?)", [id, row.pageId, JSON.stringify({ ...row, id })]);
    }
  });
  expect(await engine.readTasks()).toMatchObject({ truncated: true });
});
