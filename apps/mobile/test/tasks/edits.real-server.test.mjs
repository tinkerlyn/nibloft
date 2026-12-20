// Due dates and assignees set from the Tasks screen, against the real server: every command and refusal, the order
// of the three commands on one task, relaunch, two devices with a browser, and a queue written before the edits existed.
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { readContent, writeInitialContent } from "../../../server/src/collab.ts";
import { Client, inviteUser, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { queueDiscussion } from "../../src/discussion/model";
import { queueInboxAction } from "../../src/reminders/replica";
import { tIn } from "../../src/reuse/i18n";
import { describeNotSent } from "../../src/sidebar/notSent";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { pendingSyncWork } from "../../src/sync/outbox";
import { personalTransport } from "../../src/sync/personal/wire";
import { assigneeChoices, toggleAssignee } from "../../src/tasks/assignees";
import { displayedTask, taskLists } from "../../src/tasks/model";
import { reconcileTaskChecks } from "../../src/tasks/replica";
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

const person = (id, name) => ({ type: "userMention", attrs: { id: "mention-" + id, userId: id, name } });
function task(key, title, { date, repeat, people = [] } = {}) {
  const content = [{ type: "text", text: title }, ...people.map(({ id, name }) => person(id, name))];
  if (date) content.push({ type: "dateMention", attrs: { id: key + "-date", date } });
  return { type: "taskItem", attrs: { blockId: key, checked: false, ...(repeat && { repeat }) }, content: [{ type: "paragraph", content }] };
}

const t = (key, params) => tIn("en", key, params);
const allFlags = { taskSetDueDate: true, taskSetAssignees: true, taskAssigneeDirectory: true };

async function setup() {
  const app = await makeApp();
  disposers.push(async () => {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  });
  const owner = await setupAdmin(app);
  const ownerId = await owner.id();
  const reader = await inviteUser(app, owner, { name: "Reader", email: "edits@example.test", password: "passphrase-edits" });
  const readerId = await reader.id();
  // Invited, but shares nothing with the reader: the reader's @ directory doesn't name this person.
  const hidden = await inviteUser(app, owner, { name: "Hidden", email: "hidden@example.test", password: "passphrase-hidden" });
  const hiddenId = await hidden.id();
  const colleague = await inviteUser(app, owner, { name: "Colleague", email: "colleague@example.test", password: "passphrase-colleague" });
  const colleagueId = await colleague.id();
  const spaceId = await owner.personalWorkspace();
  const pageId = await owner.createPage(spaceId, "Project notes");
  json(await owner.put(`/api/pages/${pageId}/shares`, { userId: readerId, role: "editor" }));
  json(await owner.put(`/api/pages/${pageId}/shares`, { userId: colleagueId, role: "viewer" }));
  const seed = (...items) => writeInitialContent(app.db, pageId, { type: "doc", content: [{ type: "taskList", content: items }] });
  seed(task("plan", "Plan the launch", { people: [{ id: hiddenId, name: "Hidden" }] }), task("water", "Water plants", { repeat: "1d", date: "2026-03-08" }));

  async function device(label = "first") {
    let token = await signInDevice(new Client(app), reader);
    const support = { stream: true, pages: false, comments: false, tasks: true, ...allFlags };
    const writes = [];
    let offline = false;
    let dropReply = false;
    let beforeCommands;
    let now = Date.now();
    async function request(_session, route, options = {}) {
      if (offline) throw new ConnectionError("offline");
      if (route === "/personal/commands" && beforeCommands) {
        const run = beforeCommands;
        beforeCommands = undefined;
        await run();
      }
      const result = await app.inject({
        method: options.method ?? "GET",
        url: "/api/mobile/v1" + route,
        headers: bearer(token.access_token),
        payload: options.body,
      });
      if (result.statusCode >= 400) throw apiError(result.statusCode, result.json());
      const body = json(result);
      if (route === "/personal/commands") {
        writes.push({ input: options.body, result: body });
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
      commands: () => {
        throw new Error("Tasks must use the personal route.");
      },
      revisions: () => {
        throw new Error("Task revisions come from personal frames.");
      },
      personal: personalTransport(request, () => support),
    };
    const path = await mkdtemp(join(tmpdir(), "nibloft-task-edits-" + label + "-"));
    disposers.push(() => removeTestTempDir(path));
    const files = nodeFiles(path);
    const identity = { canonicalOrigin: "https://tasks.test", instanceId: "1".repeat(32), accountId: readerId };
    return {
      support,
      writes,
      commands: () => writes.flatMap(({ input }) => input.commands),
      online(value) {
        offline = !value;
      },
      dropNext() {
        dropReply = true;
      },
      /** Run once just before the next command request reaches the server, after the fresh pull. */
      beforeNextCommands(run) {
        beforeCommands = run;
      },
      advance() {
        now += 60_000;
      },
      signIn: async () => {
        token = await signInDevice(new Client(app), reader);
      },
      /** What signing out does to the device: the account's replica is deleted. */
      signOut: () => new ReplicaManager(nodeSql, files).delete(identity),
      async open() {
        const manager = new ReplicaManager(nodeSql, files);
        manager.registerUnsentWork(pendingSyncWork);
        const replica = await manager.open(identity);
        disposers.push(() => replica.close());
        const engine = SyncEngine.open(replica, {
          transport,
          digest: async (bytes) => createHash("sha256").update(bytes).digest(),
          now: () => now,
          randomBytes,
        });
        return { replica, engine };
      },
    };
  }

  return {
    app,
    owner,
    reader,
    ownerId,
    readerId,
    hiddenId,
    colleagueId,
    pageId,
    spaceId,
    seed,
    device,
    catalog: (role = "editor", locked = false) => ({ pages: new Map([[pageId, { id: pageId, title: "Project notes", role, locked }]]) }),
    /** The task lines as stored on the server. */
    lines: () => readContent(null, app.db, pageId).content[0].content,
    line(key) {
      return this.lines().find(({ attrs }) => attrs.blockId === key);
    },
    async web() {
      return json(await reader.get("/api/tasks")).tasks.filter((value) => value.pageId === pageId);
    },
  };
}

const row = async (engine, key) => {
  const found = (await engine.readTasks()).rows.find((item) => item.value.key === "b:" + key);
  expect(found).toBeDefined();
  return found;
};
const idle = async (engine) => expect(await engine.sync()).toEqual({ phase: "idle" });
const dateOf = (line) => line.content[0].content.find(({ type }) => type === "dateMention")?.attrs.date ?? null;
const peopleOf = (line) =>
  line.content[0].content
    .filter(({ type }) => type === "userMention")
    .map(({ attrs }) => attrs.userId)
    .sort();
const setDate = (date, timeZone = "Europe/Amsterdam") => ({ type: "task.setDueDate", date, timeZone });
const assign = (userIds, groupIds = []) => ({ type: "task.setAssignees", userIds, groupIds });

it("hides the controls and never queues an edit on a server without the two operations", async () => {
  const f = await setup();
  const d = await f.device();
  delete d.support.taskSetDueDate;
  delete d.support.taskSetAssignees;
  const { engine, replica } = await d.open();
  await idle(engine);
  expect(engine.supportsTaskEdits()).toEqual({ dueDate: false, assignees: false });
  const plan = await row(engine, "plan");
  await expect(engine.queueTaskEdit(plan, setDate("2031-02-22"))).rejects.toThrow("unavailable");
  await expect(engine.queueTaskEdit(plan, assign([f.ownerId]))).rejects.toThrow("unavailable");
  await expect(engine.taskAssignees.load(f.pageId)).rejects.toThrow("unavailable");
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  // The directory flag alone doesn't enable assignees either.
  d.support.taskSetAssignees = true;
  delete d.support.taskAssigneeDirectory;
  expect(engine.supportsTaskEdits()).toEqual({ dueDate: false, assignees: false });
  await expect(engine.queueTaskEdit(plan, assign([f.ownerId]))).rejects.toThrow("unavailable");
  expect(d.writes).toEqual([]);
});

it("sets and clears a due date offline, keeps it across relaunch, and sends each intended value once", async () => {
  const f = await setup();
  const d = await f.device();
  const first = await d.open();
  await idle(first.engine);
  d.online(false);
  await first.engine.queueTaskEdit(await row(first.engine, "plan"), setDate("2031-02-22"));
  const queued = await row(first.engine, "plan");
  expect(queued).toMatchObject({ pending: true, edits: { date: "2031-02-22" }, value: { date: null } });
  expect(displayedTask(queued).date).toBe("2031-02-22");
  // The queued date moves the task at once.
  expect(taskLists([queued], { groupBy: "date", dated: true }, "2026-03-08", Date.now()).groups.map(({ id }) => id)).toEqual(["later"]);
  await first.replica.close();

  const second = await d.open();
  expect(await row(second.engine, "plan")).toMatchObject({ pending: true, edits: { date: "2031-02-22" } });
  expect(d.writes).toEqual([]);
  d.online(true);
  await idle(second.engine);
  expect(dateOf(f.line("plan"))).toBe("2031-02-22");
  expect((await f.web()).find(({ key }) => key === "b:plan").date).toBe("2031-02-22");

  d.online(false);
  await second.engine.queueTaskEdit(await row(second.engine, "plan"), setDate(null));
  await second.replica.close();
  const { engine } = await d.open();
  expect(displayedTask(await row(engine, "plan")).date).toBeNull();
  d.online(true);
  await idle(engine);
  expect(dateOf(f.line("plan"))).toBeNull();
  expect(d.commands().map(({ type, payload }) => [type, payload.date, payload.timeZone])).toEqual([
    ["task.setDueDate", "2031-02-22", "Europe/Amsterdam"],
    ["task.setDueDate", null, undefined],
  ]);
  expect(await row(engine, "plan")).not.toHaveProperty("edits");
  expect(await engine.readNotSent()).toEqual([]);
});

it("folds repeated changes of one field offline and skips a change back to the current value", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine, replica } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-23"));
  expect(await replica.read("SELECT json_extract(command, '$.payload.date') AS date FROM sync_outbox")).toEqual([{ date: "2031-02-23" }]);
  expect(await engine.queueTaskEdit(await row(engine, "plan"), setDate(null))).toBeNull();
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  d.online(true);
  await idle(engine);
  expect(d.writes).toEqual([]);
});

it("keeps a date-only value as the same day in every time zone and a timed value as wall time", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine } = await d.open();
  await idle(engine);
  vi.stubEnv("TZ", "Pacific/Kiritimati");
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22", "Pacific/Kiritimati"));
  vi.stubEnv("TZ", "Pacific/Pago_Pago");
  await idle(engine);
  expect(dateOf(f.line("plan"))).toBe("2031-02-22");
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22T09:30", "Pacific/Pago_Pago"));
  vi.stubEnv("TZ", "Europe/Amsterdam");
  await idle(engine);
  expect(dateOf(f.line("plan"))).toBe("2031-02-22T09:30");
  expect((await f.web()).find(({ key }) => key === "b:plan").date).toBe("2031-02-22T09:30");
});

it("replaces assignees from the device directory and keeps a person the iPad cannot name", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine } = await d.open();
  await idle(engine);
  const plan = await row(engine, "plan");
  expect(plan.assignees).toEqual({ userIds: [f.hiddenId], groupIds: [] });
  const directory = await engine.taskAssignees.load(f.pageId);
  expect(directory.users.map(({ id }) => id)).toEqual(expect.arrayContaining([f.ownerId, f.colleagueId]));
  expect(directory.users.map(({ id }) => id)).not.toContain(f.hiddenId);
  const choices = assigneeChoices(directory, plan.assignees);
  expect(choices).toMatchObject({ selected: [], unnamed: 1 });
  const colleague = choices.others.find(({ id }) => id === f.colleagueId);
  const next = toggleAssignee(plan.assignees, colleague, true);
  expect(next.userIds).toEqual([f.hiddenId, f.colleagueId]);
  d.online(false);
  await engine.queueTaskEdit(plan, assign(next.userIds));
  // Offline, the picker still has the directory it read.
  expect(await engine.taskAssignees.load(f.pageId)).toEqual(directory);
  expect(displayedTask(await row(engine, "plan")).assignees.userIds).toEqual([f.colleagueId, f.hiddenId].sort());
  d.online(true);
  await idle(engine);
  expect(peopleOf(f.line("plan"))).toEqual([f.colleagueId, f.hiddenId].sort());
  // Removing the named person leaves the unnamed one in place.
  const current = await row(engine, "plan");
  await engine.queueTaskEdit(current, assign(toggleAssignee(current.assignees, colleague, false).userIds));
  await idle(engine);
  expect(peopleOf(f.line("plan"))).toEqual([f.hiddenId]);
  expect(await engine.readNotSent()).toEqual([]);
});

it("keeps the assignee directory for a relaunch offline and forgets it when access ends and at sign-out", async () => {
  const f = await setup();
  const keptTask = (replica) => replica.read("SELECT page_id FROM person_directories WHERE kind = 'task'");
  const d = await f.device();
  const first = await d.open();
  await idle(first.engine);
  const directory = await first.engine.taskAssignees.load(f.pageId);
  expect(await keptTask(first.replica)).toEqual([{ page_id: f.pageId }]);
  await first.replica.close();
  // A relaunch offline: the app session's memory is gone, the replica's copy is not.
  d.online(false);
  const relaunched = await d.open();
  expect(relaunched.engine.taskAssignees.cached(f.pageId)).toBeUndefined();
  expect(await relaunched.engine.taskAssignees.load(f.pageId)).toEqual(directory);
  // Access ends: the catalog's purge removes it, and offline nothing is offered any more.
  d.online(true);
  json(await f.owner.request("DELETE", `/api/pages/${f.pageId}/shares/${f.readerId}`));
  await idle(relaunched.engine);
  expect(await keptTask(relaunched.replica)).toEqual([]);
  await relaunched.replica.close();
  d.online(false);
  const after = await d.open();
  await expect(after.engine.taskAssignees.load(f.pageId)).rejects.toThrow();
  await after.replica.close();

  // Sign-out deletes the replica with the copy.
  json(await f.owner.put(`/api/pages/${f.pageId}/shares`, { userId: f.readerId, role: "editor" }));
  const other = await f.device("second");
  const signedIn = await other.open();
  await idle(signedIn.engine);
  await signedIn.engine.taskAssignees.load(f.pageId);
  expect(await keptTask(signedIn.replica)).toHaveLength(1);
  await signedIn.replica.close();
  await other.signOut();
  other.online(false);
  const fresh = await other.open();
  expect(await keptTask(fresh.replica)).toEqual([]);
  await expect(fresh.engine.taskAssignees.load(f.pageId)).rejects.toThrow();
});

it.each(["lock", "viewer", "trash", "revoke"])("holds or drops queued due date and assignee edits after %s", async (change) => {
  const f = await setup();
  const d = await f.device();
  const { engine, replica } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  await engine.queueTaskEdit(await row(engine, "plan"), assign([f.hiddenId, f.ownerId]));
  if (change === "lock") json(await f.owner.request("PATCH", `/api/pages/${f.pageId}`, { locked: true }));
  if (change === "viewer") json(await f.owner.put(`/api/pages/${f.pageId}/shares`, { userId: f.readerId, role: "viewer" }));
  if (change === "trash") json(await f.owner.request("DELETE", `/api/pages/${f.pageId}`));
  if (change === "revoke") json(await f.owner.request("DELETE", `/api/pages/${f.pageId}/shares/${f.readerId}`));
  d.online(true);
  await idle(engine);
  expect(d.writes).toEqual([]);
  expect(dateOf(f.line("plan"))).toBeNull();
  const held = await engine.readNotSent();
  if (change === "lock" || change === "viewer") {
    const reason = change === "lock" ? "locked" : "access_changed";
    expect(held.map(({ command, reason }) => [command.type, reason])).toEqual([
      ["task.setDueDate", reason],
      ["task.setAssignees", reason],
    ]);
    for (const record of held) {
      expect(describeNotSent(record, f.catalog(change === "lock" ? "editor" : "viewer", change === "lock"), t)).toMatchObject({
        message: t(change === "lock" ? "error.pageLocked" : "tasks.readOnly"),
        canRetry: false,
      });
    }
    await expect(engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-23"))).rejects.toThrow("unavailable");
  } else {
    expect(held).toEqual([]);
    expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
  }
});

it("holds a queued edit on a page this iPad's catalog shows as locked, before the task list catches up", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine, replica } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  await replica.write((tx) =>
    tx.run({ table: "sync_frames" }, "UPDATE sync_frames SET frame = json_set(frame, '$.locked', json('true')) WHERE key = ?", ["page:" + f.pageId]),
  );
  const { context } = await engine.readTasks();
  const ready = await replica.write((tx) => reconcileTaskChecks(tx, { now: Date.now, randomBytes }, context));
  expect([...ready]).toEqual([]);
  expect((await engine.readNotSent()).map(({ reason }) => reason)).toEqual(["locked"]);
  expect(d.writes).toEqual([]);
});

it("holds an edit when the line changed elsewhere and sends it again on the reviewed line", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  f.seed(
    task("plan", "Plan the big launch", { people: [{ id: f.hiddenId, name: "Hidden" }] }),
    task("water", "Water plants", { repeat: "1d", date: "2026-03-08" }),
  );
  d.online(true);
  await idle(engine);
  expect(d.writes).toEqual([]);
  const [held] = await engine.readNotSent();
  expect(held).toMatchObject({
    reason: "conflicted",
    currentTaskText: "Plan the big launch",
    values: { dueDate: { intent: "2031-02-22", current: null } },
  });
  expect(describeNotSent(held, f.catalog(), t)).toMatchObject({
    label: t("mobileTasks.setDueDate"),
    message: t("mobileTasks.editChanged"),
    canRetry: true,
  });
  await expect(engine.resubmitNotSent(held.command.id, { expectedTaskText: "Plan the launch" })).rejects.toThrow("changed again");
  await engine.resubmitNotSent(held.command.id, { expectedTaskText: "Plan the big launch", expectedTaskDate: null });
  await idle(engine);
  expect(dateOf(f.line("plan"))).toBe("2031-02-22");
  expect(await engine.readNotSent()).toEqual([]);
});

it("refuses to retry a held edit once the repeating task rolled over", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "water"), assign([f.ownerId]));
  // The browser completes the repeating task: its date moves to the next occurrence.
  f.seed(
    task("plan", "Plan the launch", { people: [{ id: f.hiddenId, name: "Hidden" }] }),
    task("water", "Water plants", { repeat: "1d", date: "2026-03-09" }),
  );
  d.online(true);
  await idle(engine);
  const [held] = await engine.readNotSent();
  expect(held).toMatchObject({ reason: "conflicted", taskDates: { intended: "2026-03-08", current: "2026-03-09", repeated: true } });
  expect(describeNotSent(held, f.catalog(), t)).toMatchObject({ message: t("mobileTasks.alreadyRepeated"), canRetry: false });
  expect(peopleOf(f.line("water"))).toEqual([]);
});

it("shows an assignee who is no longer available, without stranding the next edit of the same task", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), assign([f.hiddenId, f.colleagueId]));
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  f.app.db.$client.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(f.colleagueId);
  d.online(true);
  await idle(engine);
  expect(d.commands().map(({ type }) => type)).toEqual(["task.setAssignees", "task.setDueDate"]);
  expect(peopleOf(f.line("plan"))).toEqual([f.hiddenId]);
  expect(dateOf(f.line("plan"))).toBe("2031-02-22");
  const [held] = await engine.readNotSent();
  expect(held).toMatchObject({ reason: "validation", command: { type: "task.setAssignees" } });
  expect(describeNotSent(held, f.catalog(), t)).toMatchObject({
    label: t("mobileTasks.setAssignees"),
    message: t("mobileTasks.assigneeUnavailable"),
    canRetry: false,
  });
  expect(await engine.discardNotSent(held.command.id)).toBe(true);
});

it("surfaces queued edits as not sent after the server drops the operations, and still sends a queued check", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  await engine.queueTaskEdit(await row(engine, "plan"), assign([f.hiddenId, f.ownerId]));
  await engine.queueTask(await row(engine, "water"), true, new Date(2026, 2, 8, 9));
  delete d.support.taskSetDueDate;
  delete d.support.taskSetAssignees;
  d.online(true);
  await idle(engine);
  expect(d.commands().map(({ type }) => type)).toEqual(["task.check"]);
  expect(f.line("water").attrs.checked).toBe(true);
  const held = await engine.readNotSent();
  expect(held.map(({ command, reason }) => [command.type, reason])).toEqual([
    ["task.setDueDate", "tasks_unavailable"],
    ["task.setAssignees", "tasks_unavailable"],
  ]);
  for (const record of held) expect(describeNotSent(record, f.catalog(), t)).toMatchObject({ message: t("mobileTasks.editsUnavailable"), canRetry: false });
  expect(dateOf(f.line("plan"))).toBeNull();
});

it("still sends a completion queued after a due date edit when the server drops due dates", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  await engine.queueTask(await row(engine, "plan"), true);
  delete d.support.taskSetDueDate;
  d.online(true);
  await idle(engine);
  await idle(engine);
  expect(d.commands().map(({ type }) => type)).toEqual(["task.check"]);
  expect(f.line("plan").attrs.checked).toBe(true);
  expect(dateOf(f.line("plan"))).toBeNull();
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.type, reason])).toEqual([["task.setDueDate", "tasks_unavailable"]]);
});

it("recognises that completion as applied after its reply is lost and the app returns in a new session", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine, replica } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  await engine.queueTask(await row(engine, "plan"), true);
  delete d.support.taskSetDueDate;
  d.online(true);
  d.dropNext();
  for (let pass = 0; pass < 3 && !d.writes.length; pass++) await engine.sync();
  expect(d.commands().map(({ type }) => type)).toEqual(["task.check"]);
  expect(f.line("plan").attrs.checked).toBe(true);
  await replica.close();
  await d.signIn();
  const reopened = await d.open();
  d.advance();
  await idle(reopened.engine);
  await idle(reopened.engine);
  // The completion took the line's own date when the date edit stayed behind, so the new session knows it.
  expect((await reopened.engine.readNotSent()).map(({ command, reason }) => [command.type, reason])).toEqual([["task.setDueDate", "tasks_unavailable"]]);
  expect(await row(reopened.engine, "plan")).toMatchObject({ value: { checked: true, date: null } });
});

it("still completes a repeating task after a due date edit of it was dropped", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "water"), setDate("2026-03-10"));
  await engine.queueTask(await row(engine, "water"), true, new Date(2026, 2, 8, 9));
  delete d.support.taskSetDueDate;
  d.online(true);
  await idle(engine);
  await idle(engine);
  expect(d.commands().map(({ type }) => type)).toEqual(["task.check"]);
  expect(d.writes.flatMap(({ result }) => result.outcomes.map(({ outcome }) => outcome))).toEqual(["applied"]);
  expect(f.line("water").attrs.checked).toBe(true);
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.type, reason])).toEqual([["task.setDueDate", "tasks_unavailable"]]);
});

it("still sends a completion after a refused due date edit and a refused assignee edit of the same task", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22", "Not/AZone"));
  await engine.queueTaskEdit(await row(engine, "plan"), assign([f.hiddenId, f.colleagueId]));
  await engine.queueTask(await row(engine, "plan"), true);
  f.app.db.$client.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(f.colleagueId);
  d.online(true);
  await idle(engine);
  await idle(engine);
  expect(d.commands().map(({ type }) => type)).toEqual(["task.setDueDate", "task.setAssignees", "task.check"]);
  const line = f.line("plan");
  expect(line.attrs.checked).toBe(true);
  expect(dateOf(line)).toBeNull();
  expect(peopleOf(line)).toEqual([f.hiddenId]);
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.type, reason])).toEqual([
    ["task.setDueDate", "validation"],
    ["task.setAssignees", "validation"],
  ]);
});

it("sends a due date, assignees and a completion of one task in the order they were made", async () => {
  const f = await setup();
  const d = await f.device();
  const first = await d.open();
  await idle(first.engine);
  d.online(false);
  await first.engine.queueTaskEdit(await row(first.engine, "plan"), setDate("2031-02-22"));
  await first.engine.queueTaskEdit(await row(first.engine, "plan"), assign([f.hiddenId, f.ownerId]));
  await first.engine.queueTask(await row(first.engine, "plan"), true);
  expect(await row(first.engine, "plan")).toMatchObject({ pending: true, value: { checked: true }, edits: { date: "2031-02-22" } });
  await first.replica.close();
  const { engine } = await d.open();
  d.online(true);
  await idle(engine);
  expect(d.commands().map(({ type }) => type)).toEqual(["task.setDueDate", "task.setAssignees", "task.check"]);
  const line = f.line("plan");
  expect(line.attrs.checked).toBe(true);
  expect(dateOf(line)).toBe("2031-02-22");
  expect(peopleOf(line)).toEqual([f.hiddenId, f.ownerId].sort());
  // The completion carries the line's text after the assignee edit added a name to it.
  expect(d.commands()[2].payload.text).toContain("@");
  expect(await engine.readNotSent()).toEqual([]);
});

it("replays the exact edit envelope after a lost reply across relaunch", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine, replica } = await d.open();
  await idle(engine);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  d.dropNext();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  expect(dateOf(f.line("plan"))).toBe("2031-02-22");
  await replica.close();
  const reopened = await d.open();
  d.advance();
  await idle(reopened.engine);
  expect(d.writes).toHaveLength(2);
  expect(d.writes[0].input).toEqual(d.writes[1].input);
  expect(await reopened.engine.readNotSent()).toEqual([]);
});

for (const [label, key, date, today, attrs] of [
  ["a task", "plan", "2031-02-22", undefined, { checked: true }],
  // One rollover, from the date the edit set.
  ["a repeating task", "water", "2026-03-10", new Date(2026, 2, 8, 9), { checked: true, repeat: "1d", repeatAt: "2026-03-11" }],
]) {
  it(`completes ${label} after its due date edit applied and the assignee edit after it was refused`, async () => {
    const f = await setup();
    const d = await f.device();
    const { engine } = await d.open();
    await idle(engine);
    d.online(false);
    await engine.queueTaskEdit(await row(engine, key), setDate(date));
    await engine.queueTaskEdit(await row(engine, key), assign([f.colleagueId]));
    await engine.queueTask(await row(engine, key), true, today);
    f.app.db.$client.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(f.colleagueId);
    d.online(true);
    await idle(engine);
    await idle(engine);
    // The refused assignee edit changed nothing, so the completion expects the line the date edit wrote.
    expect(d.commands().map(({ type }) => type)).toEqual(["task.setDueDate", "task.setAssignees", "task.check"]);
    expect(d.writes.flatMap(({ result }) => result.outcomes.map(({ outcome }) => outcome))).toEqual(["applied", "refused", "applied"]);
    expect(f.line(key).attrs).toEqual({ blockId: key, ...attrs });
    expect(dateOf(f.line(key))).toBe(date);
    expect(f.lines()).toHaveLength(2);
    expect((await engine.readNotSent()).map(({ command, reason }) => [command.type, reason])).toEqual([["task.setAssignees", "validation"]]);
  });
}

it("completes a task after a due date edit and an assignee edit applied and a later due date edit was refused", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  await engine.queueTaskEdit(await row(engine, "plan"), assign([f.hiddenId, f.ownerId]));
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-03-01", "Not/AZone"));
  await engine.queueTask(await row(engine, "plan"), true);
  d.online(true);
  // Each command of the chain waits for the one before it, so this takes several passes.
  for (let pass = 0; pass < 6 && (await engine.sync()).phase !== "idle"; pass++) d.advance();
  await idle(engine);
  expect(d.commands().map(({ type }) => type)).toEqual(["task.setDueDate", "task.setAssignees", "task.setDueDate", "task.check"]);
  expect(d.writes.flatMap(({ result }) => result.outcomes.map(({ outcome }) => outcome))).toEqual(["applied", "applied", "refused", "applied"]);
  const line = f.line("plan");
  expect(line.attrs.checked).toBe(true);
  expect(dateOf(line)).toBe("2031-02-22");
  expect(peopleOf(line)).toEqual([f.hiddenId, f.ownerId].sort());
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.type, reason])).toEqual([["task.setDueDate", "validation"]]);
});

it("waits for a chained edit's lost reply before sending the edit that follows it", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), assign([f.hiddenId, f.ownerId]));
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  d.online(true);
  d.dropNext();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  // The assignee edit applied, but the iPad never heard: the date edit must not go out on the old base.
  expect(peopleOf(f.line("plan"))).toEqual([f.hiddenId, f.ownerId].sort());
  d.advance();
  await idle(engine);
  await idle(engine);
  expect(d.commands().map(({ type }) => type)).toEqual(["task.setAssignees", "task.setAssignees", "task.setDueDate"]);
  expect(d.writes[0].input).toEqual(d.writes[1].input);
  expect(dateOf(f.line("plan"))).toBe("2031-02-22");
  expect(peopleOf(f.line("plan"))).toEqual([f.hiddenId, f.ownerId].sort());
  expect(await engine.readNotSent()).toEqual([]);
});

it("re-checks a refused completion against fresh data at once when an edit of the task follows it", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine, replica } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTask(await row(engine, "plan"), true);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  // The browser renames the line after the iPad's fresh pull, so the server refuses the completion.
  d.beforeNextCommands(async () => {
    const plan = task("plan", "Plan the big launch", { people: [{ id: f.hiddenId, name: "Hidden" }] });
    const water = task("water", "Water plants", { repeat: "1d", date: "2026-03-08" });
    json(await f.reader.put(`/api/pages/${f.pageId}/content`, { content: { type: "doc", content: [{ type: "taskList", content: [plan, water] }] } }));
  });
  d.online(true);
  await idle(engine);
  expect(d.commands().map(({ type }) => type)).toEqual(["task.check"]);
  // The server's refusal is replaced by the current line within the same sync, not on a later one.
  expect(await replica.read("SELECT json_extract(command, '$.type') AS type, reason, receipt FROM sync_outbox ORDER BY sequence")).toEqual([
    { type: "task.check", reason: "conflicted", receipt: null },
    { type: "task.setDueDate", reason: "conflicted", receipt: null },
  ]);
  const held = await engine.readNotSent();
  expect(held.map(({ command, currentTaskText }) => [command.type, currentTaskText])).toEqual([
    ["task.check", expect.stringContaining("Plan the big launch")],
    ["task.setDueDate", expect.stringContaining("Plan the big launch")],
  ]);
});

it("re-checks a refused edit against fresh data at once when a completion of the task follows it", async () => {
  const f = await setup();
  const d = await f.device();
  const { engine, replica } = await d.open();
  await idle(engine);
  d.online(false);
  await engine.queueTaskEdit(await row(engine, "plan"), setDate("2031-02-22"));
  await engine.queueTask(await row(engine, "plan"), true);
  d.beforeNextCommands(async () => {
    const plan = task("plan", "Plan the big launch", { people: [{ id: f.hiddenId, name: "Hidden" }] });
    const water = task("water", "Water plants", { repeat: "1d", date: "2026-03-08" });
    json(await f.reader.put(`/api/pages/${f.pageId}/content`, { content: { type: "doc", content: [{ type: "taskList", content: [plan, water] }] } }));
  });
  d.online(true);
  await idle(engine);
  expect(d.commands().map(({ type }) => type)).toEqual(["task.setDueDate"]);
  expect(await replica.read("SELECT json_extract(command, '$.type') AS type, reason, receipt FROM sync_outbox ORDER BY sequence")).toEqual([
    { type: "task.setDueDate", reason: "conflicted", receipt: null },
    { type: "task.check", reason: "conflicted", receipt: null },
  ]);
});

it("two devices and a browser: the first change of a line wins, the other field is held and then applied on top", async () => {
  const f = await setup();
  const a = await f.device("a");
  const b = await f.device("b");
  const first = await a.open();
  const second = await b.open();
  await idle(first.engine);
  await idle(second.engine);
  b.online(false);
  await second.engine.queueTaskEdit(await row(second.engine, "plan"), assign([f.hiddenId, f.colleagueId]));
  await first.engine.queueTaskEdit(await row(first.engine, "plan"), setDate("2031-02-22"));
  await idle(first.engine);
  // The browser renames the line, assigns the owner as well, and keeps the date the first iPad set.
  json(
    await f.reader.put(`/api/pages/${f.pageId}/content`, {
      content: {
        type: "doc",
        content: [
          {
            type: "taskList",
            content: [
              task("plan", "Plan the big launch", {
                people: [
                  { id: f.hiddenId, name: "Hidden" },
                  { id: f.ownerId, name: "Owner" },
                ],
                date: "2031-02-22",
              }),
              task("water", "Water plants", { repeat: "1d", date: "2026-03-08" }),
            ],
          },
        ],
      },
    }),
  );
  b.online(true);
  await idle(second.engine);
  expect(b.writes).toEqual([]);
  const [held] = await second.engine.readNotSent();
  expect(held).toMatchObject({
    reason: "conflicted",
    currentTaskText: expect.stringContaining("Plan the big launch"),
    values: {
      assignees: { intent: { userIds: [f.colleagueId, f.hiddenId].sort(), groupIds: [] }, current: { userIds: [f.hiddenId, f.ownerId].sort(), groupIds: [] } },
    },
  });
  expect(describeNotSent(held, f.catalog(), t)).toMatchObject({ message: t("mobileTasks.editChanged"), canRetry: true });
  // The retry adds the colleague on top of the browser's change instead of removing the owner again.
  await second.engine.resubmitNotSent(held.command.id, { expectedTaskText: held.currentTaskText, expectedTaskDate: "2031-02-22" });
  await idle(second.engine);
  await idle(first.engine);
  const line = f.line("plan");
  expect(dateOf(line)).toBe("2031-02-22");
  expect(peopleOf(line)).toEqual([f.colleagueId, f.hiddenId, f.ownerId].sort());
  const web = (await f.web()).find(({ key }) => key === "b:plan");
  expect(web).toMatchObject({ date: "2031-02-22" });
  expect(web.text).toContain("Plan the big launch");
  expect(await row(first.engine, "plan")).toMatchObject({
    value: { date: "2031-02-22" },
    assignees: { userIds: [f.colleagueId, f.hiddenId, f.ownerId].sort() },
  });
});

it("replays a queue of completions, a reply and an inbox action from before the edits existed, unchanged", async () => {
  const f = await setup();
  const { thread } = json(await f.owner.post(`/api/pages/${f.pageId}/comments`, { body: `Can you look, <@${f.readerId}>?` }));
  const d = await f.device();
  // A server and app from before the edits: no edit operations.
  for (const key of Object.keys(allFlags)) delete d.support[key];
  Object.assign(d.support, { pages: true, comments: true, commentPages: true, commentWrites: true, reminders: true, notifications: true });
  const first = await d.open();
  first.engine.personal.watchPage(f.pageId);
  await idle(first.engine);
  await first.engine.refreshDiscussion(f.pageId);
  d.online(false);
  await first.engine.queueTask(await row(first.engine, "plan"), true);
  await queueDiscussion(first.engine, f.pageId, thread.id, "Reader", { type: "comment.reply", body: "On it" }, f.readerId);
  const inbox = await first.engine.readReminderInbox();
  expect(inbox.activity).toHaveLength(1);
  await queueInboxAction(first.engine, inbox.activity[0]);
  await first.engine.queueTask(await row(first.engine, "water"), true, new Date(2026, 2, 8, 9));
  const stored = await first.replica.read("SELECT sequence, id, command, effect, base_values, state FROM sync_outbox ORDER BY sequence");
  expect(stored.map(({ command }) => JSON.parse(command).type)).toEqual([
    "task.check",
    "comment.reply",
    expect.stringMatching(/^(inbox|notification|activity)\./),
    "task.check",
  ]);
  await first.replica.close();

  // The app is updated and the server now offers the edits.
  Object.assign(d.support, allFlags);
  const { engine, replica } = await d.open();
  engine.personal.watchPage(f.pageId);
  expect(await replica.read("SELECT sequence, id, command, effect, base_values, state FROM sync_outbox ORDER BY sequence")).toEqual(stored);
  d.online(true);
  await idle(engine);
  const sent = d.commands();
  expect(sent.map(({ id }) => id).sort()).toEqual(stored.map(({ id }) => id).sort());
  for (const { id, command } of stored) expect(sent.find((item) => item.id === id)).toEqual(JSON.parse(command));
  // Each command is sent once, and the two completions keep their relative order.
  expect(sent).toHaveLength(stored.length);
  const checks = sent.filter(({ type }) => type === "task.check").map(({ id }) => id);
  expect(checks).toEqual(stored.filter(({ command }) => JSON.parse(command).type === "task.check").map(({ id }) => id));
  expect(d.writes.flatMap(({ result }) => result.outcomes.map(({ outcome }) => outcome))).toEqual(stored.map(() => "applied"));
  expect(await replica.read("SELECT id FROM sync_outbox WHERE state <> 'applied'")).toEqual([]);
  expect(f.line("plan").attrs.checked).toBe(true);
});
