import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import Database from "better-sqlite3";
import { createHash, createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import path, { join } from "node:path";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  MOBILE_COMMAND_RETENTION_MS,
  mobileCommandResultsSchema,
  tIn,
  type MobilePersonalCommand,
  type MobilePersonalCommentThread,
  type MobilePersonalFrame,
  type MobilePersonalPage,
  type CommentInfo,
  type CommentThread,
} from "@nibloft/shared";
import { CONTENT_FIELD, appendContent, readContent, writeContent, writeInitialContent, type ProseMirrorNode } from "../src/collab.js";
import { openDb } from "../src/db/index.js";
import { automationRuns, comments, commentNotifications, pageMentions, pages, reminders, users, workspaceMembers, workspaces } from "../src/db/schema.js";
import { advanceCommandRetention } from "../src/mobile/commands/store.js";
import * as projection from "../src/mobile/personal/projection.js";
import { createPersonalStream } from "../src/mobile/personal/stream.js";
import * as taskDirectory from "../src/mobile/personal/task-assignees.js";
import { libraryLinkIndexer } from "../src/mobile/library/link-index.js";
import { indexedTaskIdentity } from "../src/mobile/personal/targets.js";
import { noteTaskChecked, refreshPageTasks } from "../src/tasks.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { syncMentions } from "../src/mentions.js";
import { refreshCellsText } from "../src/search-index.js";
import { personalInventory } from "./mobile-personal-inventory.js";
import { bearer, PATH, signInDevice, type TokenPair } from "./mobile-session-helpers.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

import { edit, fingerprint, prefix, uuidAt } from "./mobile-personal-test-helpers.js";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let workspace: string;
let ownerId: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  workspace = await admin.personalWorkspace();
  ownerId = await admin.id();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (!app) return;
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

function json(res: LightMyRequestResponse, status = 200) {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
}

const call = (device: TokenPair, route: string, input: unknown) => anon.post(prefix + route, input, bearer(device.access_token));
const read = (device: TokenPair, route: string) => anon.request("GET", prefix + route, undefined, bearer(device.access_token));
const signIn = (browser: Client) => signInDevice(anon, browser);
const submit = async (device: TokenPair, incarnation: string, commands: MobilePersonalCommand[]) =>
  mobileCommandResultsSchema.parse(json(await call(device, "/commands", { incarnation, commands }))).outcomes;

async function snapshot(device: TokenPair, limit = 100, includeSavedSearches?: true) {
  const frames: MobilePersonalFrame[] = [];
  let page: MobilePersonalPage = json(await call(device, "/snapshot", { limit, includeSavedSearches }));
  for (;;) {
    for (const change of page.changes) {
      expect(change.op).toBe("upsert");
      if (change.op === "upsert") frames.push(change.frame);
    }
    if (!page.more) return { frames, cursor: page.cursor, generation: page.cursor.generation };
    page = json(await call(device, "/snapshot", { cursor: page.cursor, limit }));
  }
}

function frame<K extends MobilePersonalFrame["kind"]>(frames: MobilePersonalFrame[], kind: K, id?: string) {
  const found = frames.find((entry) => entry.kind === kind && (id === undefined || entry.id === id));
  expect(found, kind).toBeDefined();
  return found as Extract<MobilePersonalFrame, { kind: K }>;
}

async function account(name: string) {
  return inviteUser(app, admin, { name, email: `${name}@example.test`, password: "passphrase" });
}

async function share(pageId: string, user: Client, role: "viewer" | "commenter" | "editor" | "full") {
  json(await admin.put(`/api/pages/${pageId}/shares`, { userId: await user.id(), role }));
}

function taskBody(userId: string, name = "Recurring to-do") {
  return {
    type: "doc",
    content: [
      {
        type: "taskList",
        content: [
          {
            type: "taskItem",
            attrs: { blockId: "task", checked: false, repeat: "1d" },
            content: [
              {
                type: "paragraph",
                content: [
                  { type: "text", text: name },
                  { type: "dateMention", attrs: { id: "due", date: "2026-12-10", remindAt: "2026-12-10T12:00:00Z", remindUser: userId, reminder: 0 } },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

function addTask(pageId: string, userId: string, name?: string) {
  writeInitialContent(app.db, pageId, taskBody(userId, name));
}

async function addThread(pageId: string, body = "Original thread") {
  return json(await admin.post(`/api/pages/${pageId}/comments`, { body })).thread.id as string;
}

it.each([
  ["owner", "full"],
  ["administrator", "full"],
  ["member", "editor"],
  ["viewer", "viewer"],
  ["commenter", "commenter"],
  ["editor", "editor"],
  ["direct guest", "commenter"],
  ["group commenter", "commenter"],
] as const)("matches browser projections and writes for %s", async (label, role) => {
  const browser = label === "owner" ? admin : await account(label.replace(" ", "-"));
  const userId = await browser.id();
  const privatePage = await admin.createPage(workspace, "Private parent");
  const pageId = await admin.createPage(workspace, "Shared child", privatePage);
  if (label === "administrator") app.db.update(users).set({ role: "admin" }).where(eq(users.id, userId)).run();
  if (label.endsWith("guest")) app.db.update(users).set({ role: "guest" }).where(eq(users.id, userId)).run();
  if (label === "member") app.db.insert(workspaceMembers).values({ workspaceId: workspace, userId, role: "editor" }).run();
  else if (label === "group commenter") {
    const group = json(await admin.post("/api/admin/groups", { name: "Group" })).group.id;
    json(await admin.put(`/api/admin/groups/${group}/members`, { userId }));
    json(await admin.put(`/api/pages/${pageId}/group-shares`, { groupId: group, role }));
  } else if (label !== "owner") await share(pageId, browser, role);

  addTask(pageId, userId);
  addTask(privatePage, userId, "Private task");
  const threadId = await addThread(pageId, `Ping <@${userId}>`);
  await addThread(privatePage, "Private thread");
  const device = await signIn(browser);
  const { frames, generation } = await snapshot(device, 2);
  const browserTasks = json(await browser.get("/api/tasks"));
  expect(frames.filter((item) => item.kind === "task").map((item) => item.value)).toEqual(browserTasks.tasks);
  expect(frames.filter((item) => item.kind === "reminder").map((item) => item.value)).toEqual(json(await browser.get("/api/reminders")).reminders);
  expect(frames.filter((item) => item.kind === "notification").map((item) => item.value)).toEqual(
    json(await browser.get("/api/comments/notifications")).notifications,
  );
  const browserThread = json(await browser.get(`/api/pages/${pageId}/comments`)).threads[0];
  const { comments: browserComments, ...thread } = browserThread;
  expect(frame(frames, "thread", threadId).value).toEqual(thread);
  expect(frames.filter((item) => item.kind === "comment" && item.pageId === pageId).map((item) => item.value)).toEqual(
    browserComments.map(({ format, files, reactions, ...comment }: CommentInfo) => (expect([format, files, reactions]).toEqual(["plain", [], []]), { ...comment, threadId })),
  );
  if (label !== "owner" && label !== "member") expect(frames.map((entry) => entry.pageId)).not.toContain(privatePage);

  const mobile = await submit(device, generation, [edit("comment.reply", { id: threadId, body: "Device reply" })]);
  const web = await browser.post(`/api/comments/threads/${threadId}/replies`, { body: "Browser reply" });
  expect(web.statusCode).toBe(role === "viewer" ? 403 : 200);
  expect(mobile[0]).toMatchObject(role === "viewer" ? { outcome: "refused", reason: "no_permission" } : { outcome: "applied" });

  const task = frames.find((item) => item.kind === "task" && item.pageId === pageId);
  if (task?.kind !== "task") throw new Error("Missing task");
  const webTask = { pageId, key: task.value.key, text: task.value.text, checked: true };
  let checkedRevision = task.target?.fields.checked!.revision;
  if (!checkedRevision) {
    await share(pageId, browser, "editor");
    const authorized = (await snapshot(device)).frames.find((item) => item.kind === "task" && item.pageId === pageId);
    if (authorized?.kind !== "task" || !authorized.target) throw new Error("Missing authorized task base");
    checkedRevision = authorized.target.fields.checked!.revision;
    if (label === "group commenter") json(await admin.delete(`/api/pages/${pageId}/shares/${userId}`));
    else await share(pageId, browser, role);
  }
  const taskResult = await submit(device, generation, [edit("task.check", { id: task.id, ...webTask }, { checked: checkedRevision })]);
  expect(taskResult[0]).toMatchObject(task.value.canEdit ? { outcome: "applied" } : { outcome: "refused", reason: "no_permission" });
  expect((await browser.post("/api/tasks/check", webTask)).statusCode).toBe(task.value.canEdit ? 200 : 404);
});

it("checks a device task using its visible text when it mentions a private page", async () => {
  const browser = await account("task-reader");
  const pageId = await admin.createPage(workspace, "Shared tasks");
  const privatePage = await admin.createPage(workspace, "Field notes");
  await share(pageId, browser, "editor");
  const paragraph = (title: string) => ({
    type: "paragraph",
    content: [
      { type: "text", text: "Review " },
      { type: "pageLink", attrs: { pageId: privatePage, title } },
    ],
  });
  const writeTask = (title: string) => {
    const item = { type: "taskItem", attrs: { blockId: "task", checked: false }, content: [paragraph(title)] };
    return writeContent(app.collab, app.db, pageId, { type: "doc", content: [{ type: "taskList", content: [item] }] });
  };
  await writeTask("Field notes");
  const device = await signIn(browser);
  const initial = await snapshot(device);
  const initialTask = frame(initial.frames, "task");
  const initialRevision = initialTask.target!.fields.checked!.revision;
  const lineIdentity = indexedTaskIdentity(app.db, pageId, 0);
  expect(lineIdentity).toEqual(expect.any(String));
  for (const [field, { value, revision }] of Object.entries(initialTask.target!.fields)) {
    const identity = field === "checked" ? [lineIdentity, "Review"] : lineIdentity;
    const hash = createHmac("sha256", app.config.appSecret)
      .update(JSON.stringify(["personal-task-field-v1", initialTask.id, field, [value, identity]]))
      .digest("hex");
    expect(revision.split(".")[2]).toBe(hash);
  }
  await writeTask("Revised notes");
  const { frames, generation } = await snapshot(device);
  const task = frame(frames, "task");
  expect(task.value.text).toBe("Review");
  expect(task.target!.fields.checked!.revision).not.toBe(initialRevision);
  const command = edit("task.check", { id: task.id, pageId, key: task.value.key, text: task.value.text, checked: true }, {
    checked: task.target!.fields.checked!.revision,
  });
  const guess = edit("task.check", { ...command.payload, text: "Review Revised notes" }, command.base);
  expect((await submit(device, generation, [guess]))[0]).toMatchObject({ outcome: "refused", reason: "validation" });
  expect((await submit(device, generation, [command]))[0]).toMatchObject({ outcome: "applied" });
});

it("a reader cannot confirm a guessed hidden title by writing the same text in a task of their own", async () => {
  const reader = await account("guessing-reader");
  const shared = await admin.createPage(workspace, "Shared tasks");
  const hidden = await admin.createPage(workspace, "Layoffs 2027");
  const mine = await reader.createPage(await reader.personalWorkspace(), "Mine");
  await share(shared, reader, "editor");
  const body = taskBody(await reader.id(), "Review ");
  const line: ProseMirrorNode[] = body.content[0]!.content[0]!.content[0]!.content;
  line.splice(1, 0, { type: "pageLink", attrs: { pageId: hidden, title: "Layoffs 2027" } });
  await writeContent(app.collab, app.db, shared, body);
  line[1] = { type: "text", text: "Layoffs 2027" };
  await writeContent(app.collab, app.db, mine, body);

  const device = await signIn(reader);
  const { frames } = await snapshot(device);
  const [target, guess] = [shared, mine].map((pageId) => frames.find((entry) => entry.kind === "task" && entry.pageId === pageId));
  if (target?.kind !== "task" || guess?.kind !== "task") throw new Error("Missing task");
  expect(target.value.text).toBe("Review");
  expect(guess.value.text).toBe("Review Layoffs 2027");
  for (const field of ["checked", "dueDate", "assignees"]) {
    const revision = target.target!.fields[field]!.revision;
    expect(revision.split(".")[2]).not.toBe(guess.target!.fields[field]!.revision.split(".")[2]);
  }

  await share(shared, reader, "viewer");
  const viewer = (await snapshot(device)).frames.find((entry) => entry.kind === "task" && entry.pageId === shared)!;
  expect(viewer).toMatchObject({ target: null });
});

function checkTask(task: Extract<MobilePersonalFrame, { kind: "task" }>) {
  return edit("task.check", { id: task.id, pageId: task.pageId, key: task.value.key, text: task.value.text, checked: true }, {
    checked: task.target!.fields.checked!.revision,
  });
}

it("updates synced task and reminder text when the linked page's ancestor is trashed", async () => {
  const source = await admin.createPage(workspace, "Shared work");
  const folder = await admin.createPage(workspace, "Archive");
  const linked = await admin.createPage(workspace, "Field notes", folder);
  const body = taskBody(ownerId, "Review ");
  const line: ProseMirrorNode[] = body.content[0]!.content[0]!.content[0]!.content;
  line.splice(1, 0, { type: "pageLink", attrs: { pageId: linked, title: "Field notes" } });
  await writeContent(app.collab, app.db, source, body);
  const device = await signIn(admin);
  const initial = await snapshot(device);
  expect(frame(initial.frames, "task").value.text).toBe("Review Field notes");
  expect(frame(initial.frames, "reminder").value.text).toBe("Review Field notes");
  const pending = json(await call(device, "/snapshot", { limit: 1 }));
  expect(pending.more).toBe(true);
  json(await admin.delete(`/api/pages/${folder}`));
  expect(json(await call(device, "/snapshot", { cursor: pending.cursor, limit: 1 }), 409)).toMatchObject({ error: "personal_reset" });
  const updated = await follow(device, initial);
  expect(frame(updated.frames, "task").value.text).toBe("Review");
  expect(frame(updated.frames, "reminder").value.text).toBe("Review");
  const task = frame(updated.frames, "task");
  expect((await submit(device, initial.generation, [checkTask(frame(initial.frames, "task"))]))[0]).toMatchObject({
    outcome: "conflicted",
    current: task.target,
  });
  expect((await submit(device, updated.generation, [checkTask(task)]))[0]).toMatchObject({ outcome: "applied" });
});

it("refreshes linked task and reminder text on rename and revocation, including during a batch", async () => {
  const reader = await account("reader");
  const userId = await reader.id();
  const source = await admin.createPage(workspace, "Shared work");
  const linked = await admin.createPage(workspace, "Field notes");
  await share(source, reader, "editor");
  await share(linked, reader, "viewer");
  const body = taskBody(userId, "Review ");
  const line: ProseMirrorNode[] = body.content[0]!.content[0]!.content[0]!.content;
  line.splice(1, 0, { type: "pageLink", attrs: { pageId: linked, title: "Field notes" } });
  await writeContent(app.collab, app.db, source, body);
  const device = await signIn(reader);
  const initial = await snapshot(device);
  expect(frame(initial.frames, "task").value.text).toBe("Review Field notes");
  expect(frame(initial.frames, "reminder").value.text).toBe("Review Field notes");
  const pending = json(await call(device, "/snapshot", { limit: 1 }));
  expect(pending.more).toBe(true);
  json(await admin.patch(`/api/pages/${linked}`, { title: "Survey notes" }));
  expect(json(await call(device, "/snapshot", { cursor: pending.cursor, limit: 1 }), 409)).toMatchObject({ error: "personal_reset" });
  const renamed = await follow(device, initial);
  expect(frame(renamed.frames, "task").value.text).toBe("Review Survey notes");
  expect(frame(renamed.frames, "reminder").value.text).toBe("Review Survey notes");
  const original = frame(initial.frames, "task");
  const renamedTask = frame(renamed.frames, "task");
  expect((await submit(device, initial.generation, [checkTask(original)]))[0]).toMatchObject({
    outcome: "conflicted",
    current: renamedTask.target,
  });
  const pendingChanges = json(await call(device, "/changes", { cursor: initial.cursor, baseline: fingerprint(initial.frames), limit: 1 }));
  expect(pendingChanges.more).toBe(true);
  json(await admin.delete(`/api/pages/${linked}/shares/${userId}`));
  expect(json(await call(device, "/changes", { cursor: pendingChanges.cursor, limit: 1 }), 409)).toMatchObject({ error: "personal_reset" });
  const revoked = await follow(device, renamed);
  expect(frame(revoked.frames, "task").value.text).toBe("Review");
  expect(frame(revoked.frames, "reminder").value.text).toBe("Review");
  const revokedTask = frame(revoked.frames, "task");
  expect((await submit(device, renamed.generation, [checkTask(renamedTask)]))[0]).toMatchObject({
    outcome: "conflicted",
    current: revokedTask.target,
  });
  expect(revokedTask.target!.fields.dueDate).toEqual(original.target!.fields.dueDate);
  expect(revokedTask.target!.fields.assignees).toEqual(original.target!.fields.assignees);
  await share(linked, reader, "viewer");
  const restored = await follow(device, revoked);
  const task = frame(restored.frames, "task");
  expect(task.value.text).toBe("Review Survey notes");
  expect((await submit(device, restored.generation, [checkTask(task)]))[0]).toMatchObject({ outcome: "applied" });
});

it("keeps the task fast path after unrelated page insertion, move and trash", async () => {
  const linked = await admin.createPage(workspace, "Checklist guide");
  const source = await admin.createPage(workspace, "Checklist");
  const other = await account("other");
  const otherSpace = await other.personalWorkspace();
  const folder = await other.createPage(otherSpace, "Unrelated folder");
  await writeContent(app.collab, app.db, source, {
    type: "doc",
    content: [{
      type: "taskList",
      content: Array.from({ length: 1_500 }, (_, i) => ({
        type: "taskItem",
        attrs: { blockId: `task-${i}`, checked: false },
        content: [{
          type: "paragraph",
          content: [
            { type: "text", text: `Task ${i} ` },
            ...(i % 10 === 0 ? [{ type: "pageLink", attrs: { pageId: linked, title: "Checklist guide" } }] : []),
          ],
        }],
      })),
    }],
  });
  const device = await signIn(admin);
  const initial = await snapshot(device, 200);
  expect(initial.frames.filter(({ kind }) => kind === "task")).toHaveLength(1_500);
  const baseline = fingerprint(initial.frames);
  const project = vi.spyOn(projection, "projectPersonal");
  const poll = async () => {
    const start = performance.now();
    const result = await call(device, "/changes", { cursor: initial.cursor, baseline, limit: 200 });
    const elapsed = performance.now() - start;
    expect(json(result)).toMatchObject({ changes: [], more: false, cursor: initial.cursor });
    expect(project).not.toHaveBeenCalled();
    return Math.round(elapsed * 10) / 10;
  };
  const measure = async () => [await poll(), await poll(), await poll()];
  const quiet = [await poll(), await poll()];
  const secondDevice = await signIn(admin);
  const pending = json(await call(secondDevice, "/snapshot", { limit: 1 }));
  expect(pending.more).toBe(true);
  project.mockClear();
  const unrelated = await other.createPage(otherSpace, "Unrelated");
  const insert = await measure();
  json(await other.post(`/api/pages/${unrelated}/move`, { parentId: folder }));
  const move = await measure();
  json(await other.delete(`/api/pages/${unrelated}`));
  const trash = await measure();
  expect(json(await call(secondDevice, "/snapshot", { cursor: pending.cursor, limit: 1 })).more).toBe(true);
  if (process.env.PERSONAL_REFERENCE_COST) console.log({ quiet, insert, move, trash });
});

it("keeps task cursors independent while a mixed feed follows saved-search writes", async () => {
  const linked = await admin.createPage(workspace, "Guide");
  const source = await admin.createPage(workspace, "Checklist");
  const other = await admin.createPage(workspace, "Second task");
  plainTask(other);
  const body = taskBody(ownerId, "Review ");
  const line: ProseMirrorNode[] = body.content[0]!.content[0]!.content[0]!.content;
  line.splice(1, 0, { type: "pageLink", attrs: { pageId: linked, title: "Guide" } });
  await writeContent(app.collab, app.db, source, body);
  const { id } = json(await admin.post("/api/search/saved", { name: "Original", query: "", filters: {} }), 201) as { id: string };
  const device = await signIn(admin);
  const tasksOnly = await snapshot(device);
  const mixed = await snapshot(device, 100, true);
  expect(mixed.frames.filter(({ kind }) => kind !== "savedSearch")).toEqual(tasksOnly.frames);
  expect(frame(mixed.frames, "savedSearch", id).value.name).toBe("Original");
  expect(mixed.frames.find(({ kind, pageId }) => kind === "task" && pageId === source)?.value).toMatchObject({ text: "Review Guide" });
  const poll = (previous: Replica, includeSavedSearches?: true) =>
    call(device, "/changes", { cursor: previous.cursor, baseline: fingerprint(previous.frames), includeSavedSearches });

  // Any write to the database, also one of the background indexes, has the directory read again. Leave them nothing to do.
  refreshPageTasks(app.db);
  refreshCellsText(app.db);
  libraryLinkIndexer(app.db)(100_000, Infinity);
  // Prime the visibility stamp after the snapshot's task index work.
  expect(json(await poll(mixed, true))).toMatchObject({ changes: [], cursor: mixed.cursor });
  const loadDirectory = vi.spyOn(taskDirectory, "taskMentionDirectory");
  const project = vi.spyOn(projection, "projectPersonal");
  expect(json(await poll(mixed, true))).toMatchObject({ changes: [], cursor: mixed.cursor });
  expect(loadDirectory).not.toHaveBeenCalled();
  await admin.createPage(workspace, "Unrelated");
  expect(json(await poll(mixed, true))).toMatchObject({ changes: [], cursor: mixed.cursor });
  expect(project).not.toHaveBeenCalled();

  const taskBatch = json(await call(device, "/snapshot", { limit: 1 }));
  expect(taskBatch.more).toBe(true);
  const search = frame(mixed.frames, "savedSearch", id);
  const rename = edit("savedSearch.rename", { id, name: "From device" }, { search: search.value.revision });
  expect(await submit(device, mixed.generation, [rename])).toMatchObject([{ outcome: "applied" }]);
  expect(await submit(device, mixed.generation, [rename])).toMatchObject([{ outcome: "applied" }]);
  expect(json(await call(device, "/snapshot", { cursor: taskBatch.cursor, limit: 1 })).changes).toHaveLength(1);
  expect(json(await poll(tasksOnly))).toMatchObject({ changes: [], cursor: tasksOnly.cursor });
  const delta = await follow(device, mixed, true);
  expect(delta.frames.filter(({ kind }) => kind !== "savedSearch")).toEqual(tasksOnly.frames);
  expect(frame(delta.frames, "savedSearch", id).value.name).toBe("From device");

  const mixedBatch = json(await call(device, "/snapshot", { limit: 1, includeSavedSearches: true }));
  expect(mixedBatch.more).toBe(true);
  json(await admin.patch(`/api/search/saved/${id}`, { name: "From browser" }));
  expect(json(await call(device, "/snapshot", { cursor: mixedBatch.cursor, limit: 1 }), 409)).toMatchObject({ error: "personal_reset" });
  expect(frame((await follow(device, delta, true)).frames, "savedSearch", id).value.name).toBe("From browser");
});

it("revalidates cached task mention visibility after external commits and ignores rolled-back directory reads", () => {
  const file = join(app.config.dataDir, "directory-stamp.sqlite");
  const db = openDb(file);
  const writer = new Database(file);
  try {
    const user = db.insert(users)
      .values({ id: "reader", name: "Reader", email: "reader@example.test", passwordHash: "fixture", role: "admin" })
      .returning().get();
    db.insert(users).values({ id: "subject", name: "Private label", email: "subject@example.test", passwordHash: "fixture" }).run();
    db.insert(workspaces).values({ id: "space", name: "Space", kind: "shared" }).run();
    db.insert(workspaceMembers).values({ workspaceId: "space", userId: user.id, role: "owner" }).run();
    db.insert(pages).values({ id: "page", workspaceId: "space" }).run();
    const body = taskBody(user.id, "Review ");
    const line: ProseMirrorNode[] = body.content[0]!.content[0]!.content[0]!.content;
    line.push({ type: "userMention", attrs: { id: "mention", userId: "subject", name: "Private label" } });
    writeInitialContent(db, "page", body);

    const read = createPersonalStream(db, app.config.appSecret, () => undefined, () => []);
    const authorize = () => ({ kind: "mobile" as const, user, sessionId: "session", clientId: "client" });
    const snapshot = read("snapshot", authorize, { limit: 100 });
    const entries = snapshot.changes.flatMap((entry) => (entry.op === "upsert" ? [entry.frame] : []));
    const poll = () => read("changes", authorize, { limit: 100, cursor: snapshot.cursor, baseline: fingerprint(entries) });
    expect(frame(entries, "task").value.text).toBe("Review @Private label");
    expect(poll()).toMatchObject({ changes: [], cursor: snapshot.cursor });

    expect(() => db.transaction((tx) => {
      tx.update(users).set({ disabled: true }).where(eq(users.id, "subject")).run();
      read("snapshot", authorize, { limit: 100 });
      throw new Error("rollback");
    })).toThrow("rollback");
    expect(poll()).toMatchObject({ changes: [], cursor: snapshot.cursor });

    writer.prepare("UPDATE users SET disabled = true WHERE id = 'subject'").run();
    const updated = poll();
    const upserts = updated.changes.flatMap((entry) => (entry.op === "upsert" ? [entry.frame] : []));
    expect(frame(upserts, "task")).toMatchObject({ value: { text: "Review" }, assignees: { userIds: ["subject"] } });
  } finally {
    writer.close();
    db.$client.close();
  }
});

it("deduplicates replies across sessions and uses the browser mention rules", async () => {
  const author = await account("author");
  const mentioned = await account("mentioned");
  const outsider = await account("outsider");
  const pageId = await admin.createPage(workspace, "Shared");
  await share(pageId, author, "commenter");
  await share(pageId, mentioned, "viewer");
  const threadId = await addThread(pageId);
  const device = await signIn(author);
  const { generation } = await snapshot(device);
  const body = `Mention <@${await mentioned.id()}> and <@${await outsider.id()}> and <@${await author.id()}>`;
  const reply = edit("comment.reply", { id: threadId, body });
  const first = await submit(device, generation, [reply, reply]);
  expect(first[0]?.outcome).toBe("applied");
  expect(first[1]).toEqual(first[0]);
  expect(await submit(device, generation, [reply])).toEqual([first[0]]);
  expect((await submit(device, generation, [{ ...reply, payload: { ...reply.payload, body: "Changed" } }]))[0]).toMatchObject({ reason: "id_reused" });
  if (first[0]?.outcome !== "applied") throw new Error("Missing reply receipt");
  const otherSession = await signIn(author);
  const changedSession = await signIn(author);
  expect((await submit(changedSession, generation, [{ ...reply, payload: { ...reply.payload, body: "Changed" } }]))[0]).toMatchObject({
    outcome: "refused",
    reason: "id_reused",
  });
  const crossSession = await submit(otherSession, generation, [reply]);
  expect(crossSession[0]).toMatchObject({ outcome: "applied", target: { fields: { commentId: { value: first[0].target.fields.commentId!.value } } } });
  json(await author.post(`/api/comments/threads/${threadId}/replies`, { body }));
  const posted = app.db
    .select()
    .from(comments)
    .where(and(eq(comments.threadId, threadId), eq(comments.authorId, await author.id())))
    .all();
  expect(posted).toHaveLength(2);
  for (const comment of posted) {
    const recipients = app.db.select().from(commentNotifications).where(eq(commentNotifications.commentId, comment.id)).all();
    expect(recipients.map(({ userId, kind }) => [userId, kind]).sort()).toEqual(
      [
        [await mentioned.id(), "mention"],
        [ownerId, "reply"],
      ].sort(),
    );
  }
  expect((await snapshot(await signIn(mentioned))).frames.filter((item) => item.kind === "event" && item.value.kind === "mention")).toHaveLength(2);
  expect((await snapshot(device)).frames.filter((item) => item.kind === "event" && item.value.kind === "mention")).toHaveLength(0);
});

it("removes all revoked page frames and rejects fresh writes and saved replies after access loss", async () => {
  const guest = await account("guest");
  const userId = await guest.id();
  app.db.update(users).set({ role: "guest" }).where(eq(users.id, userId)).run();
  const parent = await admin.createPage(workspace, "Grant parent");
  const pageId = await admin.createPage(workspace, "Secret child", parent);
  await share(parent, guest, "editor");
  addTask(pageId, userId);
  const threadId = await addThread(pageId, `Private <@${userId}>`);
  const device = await signIn(guest);
  const initial = await snapshot(device);
  const newSession = await signIn(guest);
  const receipt = edit("comment.reply", { id: threadId, body: "Saved before revocation" });
  expect((await submit(device, initial.generation, [receipt]))[0]?.outcome).toBe("applied");
  const pending: MobilePersonalPage = json(await call(device, "/snapshot", { limit: 1 }));
  expect(pending.more).toBe(true);
  json(await admin.delete(`/api/pages/${parent}/shares/${userId}`));

  expect((await submit(newSession, initial.generation, [receipt]))[0]).toMatchObject({ outcome: "refused", reason: "no_permission" });
  const task = frame(initial.frames, "task");
  const reminder = frame(initial.frames, "reminder");
  const edits = [
    edit("task.check", { id: task.id, key: task.value.key, text: task.value.text, pageId, checked: true }, { checked: task.target!.fields.checked!.revision }),
    edit("reminder.dismiss", { id: reminder.id }, { dismissed: reminder.target!.fields.dismissed!.revision }),
    edit("comment.reply", { id: threadId, body: "Forbidden reply" }),
    receipt,
  ];
  expect(await submit(device, initial.generation, edits)).toEqual(
    edits.map(({ id }) => expect.objectContaining({ id, outcome: "refused", reason: "no_permission" })),
  );
  expect(json(await call(device, "/snapshot", { cursor: pending.cursor, limit: 1 }), 409)).toMatchObject({ reason: "access_changed" });
  const delta: MobilePersonalPage = json(await call(device, "/changes", { cursor: initial.cursor, baseline: fingerprint(initial.frames) }));
  expect(delta.changes).toHaveLength(1);
  const removal = delta.changes[0];
  expect(removal?.op).toBe("remove");
  if (removal?.op !== "remove") throw new Error("Expected removals");
  const mask = Buffer.from(removal.mask, "base64url");
  expect(initial.frames.every((_, i) => mask[i >> 3]! & (1 << (i % 8)))).toBe(true);
  expect((await snapshot(device)).frames).toEqual([]);
  expect(json(await admin.get(`/api/pages/${pageId}/comments`)).threads[0].comments).toHaveLength(2);
  expect(app.db.select().from(reminders).where(eq(reminders.id, reminder.id)).get()?.dismissedAt).toBeNull();
});

it("matches browser repeat and reminder state when checking and reopening a task", async () => {
  const pageId = await admin.createPage(workspace, "On device");
  const browserPage = await admin.createPage(workspace, "In browser");
  addTask(pageId, ownerId);
  addTask(browserPage, ownerId);
  const device = await signIn(admin);
  const baseline = await snapshot(device);
  const task = baseline.frames.find((item) => item.kind === "task" && item.pageId === pageId);
  if (task?.kind !== "task") throw new Error("Missing task");
  const payload = { id: task.id, pageId, key: task.value.key, text: task.value.text, today: "2026-12-10" };
  const complete = edit("task.check", { ...payload, checked: true }, { checked: task.target!.fields.checked!.revision });
  const result = await submit(device, baseline.generation, [complete]);
  expect(result[0]?.outcome).toBe("applied");
  const webCheck = (checked: boolean) =>
    admin.post("/api/tasks/check", {
      pageId: browserPage,
      key: payload.key,
      text: payload.text,
      today: payload.today,
      checked,
    });
  json(await webCheck(true));
  const content = (id: string) => readContent(null, app.db, id);
  expect(content(pageId)).toEqual(content(browserPage));
  expect(content(pageId).content?.[0]?.content?.[0]?.attrs).toMatchObject({ checked: true, repeatAt: "2026-12-11" });
  expect(json(await admin.get("/api/reminders")).reminders.filter(({ pageId: id }: { pageId: string }) => [pageId, browserPage].includes(id))).toHaveLength(2);

  const reopen = { ...edit("task.check", { ...payload, checked: false }, { checked: { commandId: complete.id } }), dependsOn: [complete.id] };
  expect((await submit(device, baseline.generation, [reopen]))[0]?.outcome).toBe("applied");
  json(await webCheck(false));
  expect(content(pageId)).toEqual(content(browserPage));
  expect(content(pageId).content?.[0]?.content?.[0]?.attrs).not.toHaveProperty("repeatAt");
});

it("checks revisions, task identity, locks, deleted tasks, and concurrent browser resolution", async () => {
  const pageId = await admin.createPage(workspace, "Concurrent thread");
  addTask(pageId, ownerId);
  const threadId = await addThread(pageId);
  const device = await signIn(admin);
  const initial = await snapshot(device);
  const task = frame(initial.frames, "task");
  const target = frame(initial.frames, "thread").target!;
  const queued = edit("comment.resolve", { id: threadId, resolved: false }, { resolved: target.fields.resolved!.revision }, uuidAt(Date.now() - 200));
  json(await admin.post(`/api/comments/threads/${threadId}/resolve`, { resolved: true }));
  const outcome = (await submit(device, initial.generation, [queued]))[0];
  expect(outcome).toMatchObject({ outcome: "conflicted", current: { fields: { resolved: { value: true } } } });
  if (outcome?.outcome !== "conflicted") throw new Error("Expected conflict");
  const reopen = edit("comment.resolve", { id: threadId, resolved: false }, { resolved: outcome.current.fields.resolved!.revision });
  expect((await submit(device, initial.generation, [reopen]))[0]?.outcome).toBe("applied");
  const events = (await snapshot(device)).frames.filter((item) => item.kind === "event").map((item) => item.value.kind);
  expect(events).toEqual(["new_comment", "resolve", "reopen"]);

  const make = (extra: object = {}, base = { checked: task.target!.fields.checked!.revision }) =>
    edit("task.check", { id: task.id, key: task.value.key, text: task.value.text, pageId, checked: true, ...extra }, base);
  const invalid = await submit(device, initial.generation, [
    make({ id: "another-task" }),
    make({ text: "Wrong task text" }),
    make({}, { checked: target.fields.resolved!.revision }),
  ]);
  expect(invalid.map((result) => result.outcome === "refused" && result.reason)).toEqual(["validation", "validation", "validation"]);
  app.db.update(pages).set({ locked: true }).where(eq(pages.id, pageId)).run();
  expect((await submit(device, initial.generation, [make()]))[0]).toMatchObject({ reason: "locked" });
  app.db.update(pages).set({ locked: false }).where(eq(pages.id, pageId)).run();
  writeInitialContent(app.db, pageId, { type: "doc", content: [] });
  expect((await submit(device, initial.generation, [make()]))[0]).toMatchObject({ reason: "target_deleted" });
});

it("reads and dismisses only owned notifications and reminders and refuses obsolete reminder revisions", async () => {
  const recipient = await account("recipient");
  const userId = await recipient.id();
  const pageId = await admin.createPage(workspace, "Notification");
  await share(pageId, recipient, "viewer");
  addTask(pageId, userId);
  await addThread(pageId, `Ping <@${userId}>`);
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "userMention", attrs: { id: "test-mention", userId, by: ownerId } }] }] };
  await syncMentions(app, pageId, doc);
  const device = await signIn(recipient);
  const baseline = await snapshot(device);
  const reminder = frame(baseline.frames, "reminder");
  const notification = baseline.frames.find((item) => item.kind === "notification" && item.value.kind === "mention");
  if (notification?.kind !== "notification") throw new Error("Missing comment mention");
  const pageMention = baseline.frames.find((item) => item.kind === "notification" && item.value.kind === "page_mention");
  if (pageMention?.kind !== "notification") throw new Error("Missing page mention");
  const base = (item: typeof reminder | typeof notification, field: string) => ({ [field]: item.target!.fields[field]!.revision });

  const other = await signIn(admin);
  const unauthorized = await submit(other, baseline.generation, [
    edit("reminder.dismiss", { id: reminder.id }, base(reminder, "dismissed")),
    edit("notification.read", { id: notification.id }, base(notification, "read")),
  ]);
  expect(unauthorized).toEqual([
    expect.objectContaining({ outcome: "refused", reason: "target_deleted" }),
    expect.objectContaining({ outcome: "refused", reason: "target_deleted" }),
  ]);

  const stale = edit("reminder.dismiss", { id: reminder.id }, base(reminder, "dismissed"), uuidAt(Date.now() - 200));
  app.db
    .update(reminders)
    .set({ remindAt: new Date("2026-12-12T12:00Z") })
    .where(eq(reminders.id, reminder.id))
    .run();
  const conflicted = (await submit(device, baseline.generation, [stale]))[0];
  expect(conflicted?.outcome).toBe("conflicted");
  if (conflicted?.outcome !== "conflicted") throw new Error("Expected conflict");
  const dismiss = edit("reminder.dismiss", { id: reminder.id }, { dismissed: conflicted.current.fields.dismissed!.revision });
  const outcomes = await submit(device, baseline.generation, [
    dismiss,
    edit("notification.read", { id: notification.id }, base(notification, "read")),
    edit("notification.read", { id: pageMention.id }, base(pageMention, "read")),
    edit("notification.dismiss", { id: notification.id }, base(notification, "dismissed")),
  ]);
  expect(outcomes.map((item) => item.outcome)).toEqual(["applied", "applied", "applied", "applied"]);
  expect(await submit(device, baseline.generation, [dismiss])).toEqual([outcomes[0]]);
  expect(json(await recipient.get("/api/reminders")).reminders).toEqual([]);
  const browserNotifications = json(await recipient.get("/api/comments/notifications")).notifications;
  expect(browserNotifications.map(({ read }: { read: boolean }) => read)).toEqual([true, true]);
  expect((await snapshot(device)).frames.filter((item) => item.kind === "notification").map((item) => item.id)).toEqual([pageMention.id]);
});

it("fixes the snapshot and delta watermark and binds cursors to their device and generation", async () => {
  const pageId = await admin.createPage(workspace, "Snapshot");
  const firstThread = await addThread(pageId, "Before the cut");
  const device = await signIn(admin);
  const secondDevice = await signIn(admin);
  const first: MobilePersonalPage = json(await call(device, "/snapshot", { limit: 1 }));
  expect(first.more).toBe(true);
  await addThread(pageId, "After the cut");
  expect(json(await call(secondDevice, "/snapshot", { cursor: first.cursor }), 400).error).toBe("invalid_input");
  const fixed: MobilePersonalPage = json(await call(device, "/snapshot", { cursor: first.cursor }));
  expect(fixed.more).toBe(false);
  const fixedFrames = [...first.changes, ...fixed.changes].flatMap((op) => (op.op === "upsert" ? [op.frame] : []));
  expect(fixedFrames.every((item) => !("threadId" in item.value) || item.value.threadId === firstThread)).toBe(true);
  expect(fixedFrames).toHaveLength(3);

  expect(json(await call(device, "/changes", { cursor: fixed.cursor, baseline: "" }), 400).error).toBe("invalid_input");
  const delta: MobilePersonalPage = json(await call(device, "/changes", { cursor: fixed.cursor, baseline: fingerprint(fixedFrames), limit: 1 }));
  expect(delta.more).toBe(true);
  await addThread(pageId, "After the delta");
  const more: MobilePersonalPage = json(await call(device, "/changes", { cursor: delta.cursor }));
  expect(more.changes).toHaveLength(2);
  expect(JSON.stringify([...delta.changes, ...more.changes])).toContain("After the cut");
  expect(JSON.stringify([...delta.changes, ...more.changes])).not.toContain("After the delta");

  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ?").run("7".repeat(32));
  expect(json(await call(device, "/changes", { cursor: more.cursor, baseline: "" }), 409)).toMatchObject({ reason: "generation_changed" });
  const reply = edit("comment.reply", { id: firstThread, body: "Old generation" });
  expect(json(await call(device, "/commands", { incarnation: more.cursor.generation, commands: [reply] }), 409)).toMatchObject({ error: "commands_reset" });
});

it("keeps every personal endpoint device-only and refuses every operation after device revocation", async () => {
  const device = await signIn(admin);
  const deviceId = json(await anon.request("GET", PATH + "/current", undefined, bearer(device.access_token))).session.id;
  const legacyToken = json(await admin.post("/api/tokens", { name: "Reader", workspaceIds: [workspace], readOnly: true, expiresInDays: null })).token;
  expect(json(await anon.request("GET", "/api/tasks", undefined, bearer(legacyToken)), 403).error).toBe("token_not_allowed");
  expect(json(await anon.request("GET", "/api/tasks", undefined, bearer(device.access_token)), 403).error).toBe("mobile_route_not_allowed");
  expect(json(await anon.request("GET", "/api/plugins/timer/state", undefined, bearer(device.access_token)), 403).error).toBe("mobile_route_not_allowed");
  expect((await admin.delete(PATH + "/" + deviceId)).statusCode).toBe(204);
  for (const { method, url } of personalInventory) {
    const body = method === "POST" ? {} : undefined;
    expect((await admin.request(method!, url, body)).statusCode, url).toBe(401);
    expect(json(await anon.request(method!, url, body, bearer(device.access_token)), 401).error, url).toBe("session_revoked");
  }
});

it("enforces page size, body size, and a per-session snapshot budget", async () => {
  const device = await signIn(admin);
  expect(json(await call(device, "/snapshot", { limit: 201 }), 400).error).toBe("invalid_input");
  expect(json(await call(device, "/snapshot", { extra: "x".repeat(1100) }), 413).error).toBe("payload_too_large");
  for (let i = 0; i < 12; i++) json(await call(device, "/snapshot", {}));
  const limited = await call(device, "/snapshot", {});
  expect(json(limited, 429).error).toBe("too_many_requests");
  expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
  expect((await call(await signIn(admin), "/snapshot", {})).statusCode).toBe(200);
});

it("normalizes timer start, stop and log, and stores each client log ID once across devices", async () => {
  const device = await signIn(admin);
  const { generation } = await snapshot(device);
  const database = json(await admin.post("/api/databases", { workspaceId: workspace, title: "Logs" })).database.id;
  const when = json(
    await admin.post(`/api/databases/${database}/properties`, {
      name: "When",
      type: "date",
      config: { includeTime: true },
    }),
  ).property.id;
  json(await admin.put("/api/plugins/timer/trackers/work", { name: "Work", databaseId: database, whenProperty: when }));
  const initial = json(await read(device, "/timer/state")).state;
  const at = Date.now();
  function timer<T extends "timer.start" | "timer.stop" | "timer.log">(type: T, input: Extract<MobilePersonalCommand, { type: T }>["payload"]["input"]) {
    const id = uuidAt();
    return { type, payload: { id, input }, base: {}, dependsOn: [], id };
  }
  async function send(command: ReturnType<typeof timer>, token = device, route = command.type.split(".")[1]) {
    return mobileCommandResultsSchema.parse(json(await call(token, "/timer/" + route, { incarnation: generation, command }))).outcomes[0];
  }

  const start = timer("timer.start", { baseRev: initial.rev, state: { ...initial, status: "running", sessionStart: at, runningSince: at, updatedAt: at } });
  const started = await send(start);
  expect(started).toMatchObject({
    outcome: "applied",
    target: { fields: { state: { value: { status: "running", rev: initial.rev + 1, writeId: start.id } } } },
  });
  expect(await send(start)).toEqual(started);
  expect(await send(timer("timer.start", start.payload.input))).toMatchObject({ outcome: "conflicted" });
  const stop = timer("timer.stop", { baseRev: initial.rev + 1, state: { ...initial, status: "idle", updatedAt: at + 1000 } });
  const stopped = await send(stop);
  expect(stopped).toMatchObject({ outcome: "applied", target: { fields: { state: { value: { status: "idle", rev: initial.rev + 2 } } } } });
  expect(await send(stop)).toEqual(stopped);
  expect(json(await read(device, "/timer/state"))).toEqual(json(await admin.get("/api/plugins/timer/state")));

  const input = {
    trackerId: "work",
    mode: "stopwatch",
    start: "2026-12-08T09:00",
    end: "2026-12-08T09:25",
    focusMs: 25 * 60_000,
    comment: "An entry",
  };
  const log = timer("timer.log", input);
  const [first, duplicate] = await Promise.all([send(log), send(log)]);
  expect(first).toMatchObject({ outcome: "applied", target: { fields: { rowId: { value: expect.any(String) } } } });
  expect(duplicate).toEqual(first);
  const other = await signIn(admin);
  const replay = await send(log, other);
  expect(replay).toMatchObject({
    outcome: "applied",
    target: { fields: { rowId: { value: first?.outcome === "applied" && first.target.fields.rowId!.value } } },
  });
  expect(await send({ ...log, payload: { ...log.payload, input: { ...input, comment: "Changed input" } } }, other)).toMatchObject({ outcome: "refused" });
  expect(json(await admin.get(`/api/databases/${database}`)).database.rows.map(({ title }: { title: string }) => title)).toEqual(["An entry"]);
  expect(json(await call(device, "/timer/start", { incarnation: generation, command: log }), 400).error).toBe("invalid_input");
});

it("rechecks the device inside the command transaction after admission", async () => {
  const pageId = await admin.createPage(workspace, "Transaction recheck");
  const threadId = await addThread(pageId);
  const device = await signIn(admin);
  const { generation } = await snapshot(device);
  const deviceId = json(await anon.request("GET", PATH + "/current", undefined, bearer(device.access_token))).session.id;
  const transaction = app.db.transaction.bind(app.db);
  const revoke = vi.spyOn(app.db, "transaction").mockImplementationOnce((operation, config) => {
    app.db.update(deviceSessions).set({ revokedAt: Date.now() }).where(eq(deviceSessions.id, deviceId)).run();
    return transaction(operation, config);
  });
  try {
    const response = await call(device, "/commands", {
      incarnation: generation,
      commands: [edit("comment.reply", { id: threadId, body: "Lost device access" })],
    });
    expect(json(response, 401).error).toBe("session_revoked");
  } finally {
    revoke.mockRestore();
  }
  expect(app.db.select().from(comments).where(eq(comments.threadId, threadId)).all()).toHaveLength(1);
});

it("invalidates staged pages after a role downgrade and keeps a viewer from using cached write bases", async () => {
  const editor = await account("downgraded-editor");
  const pageId = await admin.createPage(workspace, "Editor data");
  await share(pageId, editor, "editor");
  addTask(pageId, await editor.id());
  const threadId = await addThread(pageId, `Ping <@${await editor.id()}>`);
  const device = await signIn(editor);
  const baseline = await snapshot(device);
  const pending: MobilePersonalPage = json(await call(device, "/snapshot", { limit: 1 }));
  await share(pageId, editor, "viewer");
  expect(json(await call(device, "/snapshot", { cursor: pending.cursor }), 409)).toMatchObject({ reason: "access_changed" });
  const thread = frame(baseline.frames, "thread", threadId);
  expect(
    (
      await submit(device, baseline.generation, [
        edit("comment.resolve", { id: threadId, resolved: true }, { resolved: thread.target!.fields.resolved!.revision }),
      ])
    )[0],
  ).toMatchObject({ reason: "no_permission" });
  const task = frame(baseline.frames, "task");
  const checked = { id: task.id, pageId, key: task.value.key, text: task.value.text, checked: true };
  expect((await submit(device, baseline.generation, [edit("task.check", checked, { checked: task.target!.fields.checked!.revision })]))[0]).toMatchObject({
    outcome: "refused",
    reason: "no_permission",
  });
  const after = await snapshot(device);
  expect(frame(after.frames, "task").target).toBeNull();
  expect(frame(after.frames, "thread").target).toBeNull();
});

it("withdraws Timer discovery and access when the built-in plugin is disabled", async () => {
  const device = await signIn(admin);
  expect(json(await anon.get("/api/mobile/discovery")).operations.personal).toMatchObject({
    timer: true, timerLogRenewal: true, timerLogReuseNotice: true,
  });
  json(await admin.patch("/api/admin/plugins/timer", { enabled: false }));
  expect(json(await anon.get("/api/mobile/discovery")).operations.personal).toMatchObject({
    timer: false, timerLogRenewal: false, timerLogReuseNotice: false,
  });
  expect(json(await read(device, "/timer/state"), 404).error).toBe("not_found");
  expect(json(await admin.get("/api/plugins/timer/state"), 404).error).toBe("not_found");
});

it("orders queued edits by their accepted field clocks after a mobile write", async () => {
  const pageId = await admin.createPage(workspace, "Offline changes");
  const threadId = await addThread(pageId);
  const device = await signIn(admin);
  const initial = await snapshot(device);
  const thread = frame(initial.frames, "thread", threadId);
  const base = { resolved: thread.target!.fields.resolved!.revision };
  const time = Date.now() - 3000;
  const results = await submit(device, initial.generation, [
    edit("comment.resolve", { id: threadId, resolved: true }, base, uuidAt(time)),
    edit("comment.resolve", { id: threadId, resolved: false }, base, uuidAt(time + 1)),
    edit("comment.resolve", { id: threadId, resolved: true }, base, uuidAt(time - 1)),
  ]);
  expect(results.map(({ outcome }) => outcome)).toEqual(["applied", "applied", "conflicted"]);
  expect(json(await admin.get(`/api/pages/${pageId}/comments`)).threads[0].resolvedAt).toBeNull();
});

it("commits the task with live editor content and applies the saved update to the open document", async () => {
  const pageId = await admin.createPage(workspace, "Open document");
  addTask(pageId, ownerId);
  const device = await signIn(admin);
  const replica = await snapshot(device);
  const task = frame(replica.frames, "task");
  const connection = await app.collab.openDirectConnection(pageId, { userId: ownerId });
  try {
    await connection.transact((doc) => {
      const paragraph = new Y.XmlElement("paragraph");
      const text = new Y.XmlText();
      text.insert(0, "Text from another editor");
      paragraph.insert(0, [text]);
      doc.getXmlFragment(CONTENT_FIELD).push([paragraph]);
    });

    const command = edit(
      "task.check",
      { id: task.id, pageId, key: task.value.key, text: task.value.text, checked: true },
      { checked: task.target!.fields.checked!.revision },
    );
    expect((await submit(device, replica.generation, [command]))[0]?.outcome).toBe("applied");
    const persisted = readContent(null, app.db, pageId);
    expect(readContent(app.collab, app.db, pageId)).toEqual(persisted);
    expect(persisted.content?.[0]?.content?.[0]?.attrs).toMatchObject({ checked: true });
    expect(persisted.content?.[1]?.content?.[0]?.text).toBe("Text from another editor");
  } finally {
    await connection.disconnect();
  }
});

it("checks Timer log grants on fresh attempts and replays after the database grant is withdrawn", async () => {
  const browser = await account("timer-editor");
  const userId = await browser.id();
  const database = json(await admin.post("/api/databases", { workspaceId: workspace, title: "Shared logs" })).database.id;
  const when = json(
    await admin.post(`/api/databases/${database}/properties`, {
      name: "When",
      type: "date",
      config: { includeTime: true },
    }),
  ).property.id;
  await share(database, browser, "editor");
  json(await browser.put("/api/plugins/timer/trackers/work", { name: "Work", databaseId: database, whenProperty: when }));
  const device = await signIn(browser);
  const { generation } = await snapshot(device);
  const make = () => {
    const id = uuidAt();
    return edit(
      "timer.log",
      { id, input: { trackerId: "work", mode: "stopwatch", start: "2026-12-08T09:00", end: "2026-12-08T09:25", focusMs: 25 * 60_000 } },
      {},
      id,
    );
  };
  const submitLog = async (command: ReturnType<typeof make>) =>
    mobileCommandResultsSchema.parse(json(await call(device, "/timer/log", { incarnation: generation, command }))).outcomes[0];
  const command = make();
  expect(await submitLog(command)).toMatchObject({ outcome: "applied" });
  json(await admin.delete(`/api/pages/${database}/shares/${userId}`));
  expect(await submitLog(command)).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(await submitLog(make())).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(json(await admin.get(`/api/databases/${database}`)).database.rows).toHaveLength(1);
});

it.each(["page", "parent"])("removes activity and per-page comment access when the %s is trashed", async (removed) => {
  const guest = await account("reader");
  const parent = await admin.createPage(workspace, "Parent");
  const pageId = await admin.createPage(workspace, "Child", parent);
  await share(parent, guest, "viewer");
  addTask(pageId, await guest.id());
  await addThread(pageId, `Ping <@${await guest.id()}>`);
  const device = await signIn(guest);
  const initial = await snapshot(device);
  expect(initial.frames.map(({ kind }) => kind)).toEqual(expect.arrayContaining(["task", "reminder", "thread", "comment", "event", "notification"]));
  json(await admin.delete(`/api/pages/${removed === "parent" ? parent : pageId}`));
  const result = json(await call(device, "/changes", { cursor: initial.cursor, baseline: fingerprint(initial.frames) }));
  expect(result.changes).toEqual([{ op: "remove", mask: Buffer.from([(1 << initial.frames.length) - 1]).toString("base64url") }]);
  expect((await snapshot(device)).frames).toEqual([]);
  expect(json(await call(device, "/comments/pages", { incarnation: initial.generation, pages: [{ id: pageId }] }))).toEqual({
    incarnation: initial.generation,
    changed: [],
    unavailable: [pageId],
  });
  const denied = await read(device, `/comments/page?id=${pageId}&incarnation=${initial.generation}`);
  expect(denied.statusCode).toBe(404);
});

it("limits the replica to personal comment activity and pages other threads under their own heads", async () => {
  const viewer = await account("comment-reader");
  const userId = await viewer.id();
  const pageId = await admin.createPage(workspace, "Discussion");
  const hidden = await admin.createPage(workspace, "Private");
  const mentioned = await addThread(pageId, `Mention before sharing <@${userId}>`);
  const unrelated = await addThread(pageId, "General discussion");
  await addThread(hidden, `In private <@${userId}>`);
  await share(pageId, viewer, "commenter");
  const device = await signIn(viewer);
  const initial = await snapshot(device);
  expect(initial.frames.filter(({ kind }) => kind === "thread").map(({ id }) => id)).toEqual([mentioned]);
  expect(initial.frames.filter(({ kind }) => kind === "notification")).toEqual([]);

  const probe = (pages: { id: string; sequence?: string }[]) => call(device, "/comments/pages", { incarnation: initial.generation, pages });
  const first = json(await probe([{ id: pageId }, { id: hidden }]));
  expect(first).toMatchObject({ changed: [{ id: pageId }], unavailable: [hidden] });
  const sequence = first.changed[0].sequence;
  expect(json(await probe([{ id: pageId, sequence }]))).toMatchObject({ changed: [], unavailable: [] });
  const pageRoute = `/comments/page?id=${pageId}&incarnation=${initial.generation}&limit=1`;
  const page = json(await read(device, pageRoute));
  expect(page.sequence).toBe(sequence);
  const second = json(await read(device, pageRoute + "&cursor=" + encodeURIComponent(page.cursor)));
  expect(second.cursor).toBeNull();
  const paged = ([...page.threads, ...second.threads] as MobilePersonalCommentThread[]).map(({ target: _target, comments, ...value }) => ({
    ...value,
    comments: comments.map(({ target: _target, ...comment }) => comment),
  }));
  expect(new Set(paged.map(({ id }) => id))).toEqual(new Set([mentioned, unrelated]));
  // Only a comment with formatting or files says so to a device. Reactions aren't sent.
  expect(paged).toEqual(
    (json(await viewer.get(`/api/pages/${pageId}/comments`)).threads as CommentThread[]).map((thread) => ({
      ...thread,
      comments: thread.comments.map(({ format: _format, files: _files, reactions: _reactions, ...comment }) => comment),
    })),
  );

  json(await viewer.post(`/api/comments/threads/${unrelated}/replies`, { body: "Now participating" }));
  expect(json(await probe([{ id: pageId, sequence }])).changed[0].sequence).not.toBe(sequence);
  expect(json(await read(device, pageRoute + "&cursor=" + encodeURIComponent(page.cursor)), 409).error).toBe("personal_comments_changed");
  expect((await snapshot(device)).frames.filter(({ kind }) => kind === "thread").map(({ id }) => id)).toEqual(expect.arrayContaining([mentioned, unrelated]));
});

it("uses the browser row template and queues the same automation once for a duplicate Timer log", async () => {
  const device = await signIn(admin);
  const { generation } = await snapshot(device);
  const database = json(await admin.post("/api/databases", { workspaceId: workspace, title: "Logs" })).database.id;
  const property = async (input: object) => json(await admin.post(`/api/databases/${database}/properties`, input)).property.id;
  const when = await property({ name: "When", type: "date", config: { includeTime: true } });
  const note = await property({ name: "Note", type: "text" });
  const flagged = await property({ name: "Automation marker", type: "text" });
  const template = json(await admin.post(`/api/databases/${database}/templates`, {})).template.id;
  json(await admin.patch(`/api/databases/${database}/rows/${template}`, { values: { [note]: "From template" } }));
  plainTask(template, "Log review");
  const task = readContent(null, app.db, template);
  writeInitialContent(app.db, template, {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Template body" }] }, ...task.content!],
  });
  json(await admin.put(`/api/databases/${database}/default-template`, { templateId: template }));
  json(await admin.put("/api/plugins/timer/trackers/work", { name: "Work", databaseId: database, whenProperty: when }));
  const automation = json(
    await admin.post(`/api/databases/${database}/automations`, {
      name: "On log",
      trigger: { type: "row_added" },
      steps: [{ type: "update_row", values: { [flagged]: "Automated" } }],
    }),
  ).automation.id;
  app.db.$client.exec(`
    CREATE TEMP TABLE timer_row_queues (row_id TEXT NOT NULL);
    CREATE TEMP TRIGGER timer_row_queued AFTER INSERT ON row_creation_events
    BEGIN INSERT INTO timer_row_queues VALUES (NEW.row_id); END;
  `);

  const input = {
    trackerId: "work",
    mode: "stopwatch",
    start: "2026-12-08T09:00",
    end: "2026-12-08T09:25",
    focusMs: 25 * 60_000,
    comment: "Equal entries",
  };
  const beforeLogs = await snapshot(device);
  const webId = json(await admin.post("/api/plugins/timer/log", { ...input, entryId: "web-entry" })).rowId;
  const id = uuidAt();
  const command = edit("timer.log", { id, input }, {}, id);
  const send = async (token: TokenPair) =>
    mobileCommandResultsSchema.parse(json(await call(token, "/timer/log", { incarnation: generation, command }))).outcomes[0];
  const mobile = await send(device);
  expect(mobile?.outcome).toBe("applied");
  if (mobile?.outcome !== "applied" || typeof mobile.target.fields.rowId?.value !== "string") throw new Error("Missing Timer row");
  const mobileId = mobile.target.fields.rowId.value;
  const afterLogs = await follow(device, beforeLogs);
  for (const pageId of [webId, mobileId]) expect(afterLogs.frames).toContainEqual(expect.objectContaining({ kind: "task", pageId }));
  await expectWebTasks(afterLogs);
  expect(await send(device)).toEqual(mobile);
  expect(await send(await signIn(admin))).toMatchObject({ outcome: "applied", target: { fields: { rowId: { value: mobileId } } } });
  await app.automations.idle();
  const row = (id: string) => app.db.select().from(pages).where(eq(pages.id, id)).get()!;
  expect(row(mobileId).title).toBe(row(webId).title);
  expect(row(mobileId).props).toEqual(row(webId).props);
  expect(row(mobileId).props).toMatchObject({ [note]: "From template", [flagged]: "Automated" });
  expect(readContent(null, app.db, mobileId)).toEqual(readContent(null, app.db, webId));
  expect(readContent(null, app.db, mobileId).content?.[0]?.content?.[0]?.text).toBe("Template body");
  expect(app.db.$client.prepare("SELECT row_id FROM timer_row_queues").pluck().all()).toEqual([webId, mobileId]);
  expect(
    app.db
      .select({ rowId: automationRuns.rowId })
      .from(automationRuns)
      .where(eq(automationRuns.automationId, automation))
      .all()
      .map(({ rowId }) => rowId)
      .sort(),
  ).toEqual([webId, mobileId].sort());
});

type Replica = Awaited<ReturnType<typeof snapshot>>;

async function follow(device: TokenPair, previous: Replica, includeSavedSearches?: true): Promise<Replica> {
  const frames = [...previous.frames];
  let page: MobilePersonalPage = json(await call(device, "/changes", { cursor: previous.cursor, baseline: fingerprint(previous.frames), includeSavedSearches }));
  for (;;) {
    for (const change of page.changes) {
      if (change.op === "upsert") frames.push(change.frame);
      else {
        const mask = Buffer.from(change.mask, "base64url");
        for (let index = previous.frames.length - 1; index >= 0; index--) {
          if (mask[index >> 3]! & (1 << (index % 8))) frames.splice(index, 1);
        }
      }
    }
    if (!page.more) return { frames, cursor: page.cursor, generation: page.cursor.generation };
    page = json(await call(device, "/changes", { cursor: page.cursor }));
  }
}

function plainTask(pageId: string, text = "Plain task") {
  writeInitialContent(app.db, pageId, {
    type: "doc",
    content: [
      {
        type: "taskList",
        content: [{ type: "taskItem", attrs: { blockId: "plain", checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text }] }] }],
      },
    ],
  });
}

async function expectWebTasks(replica: Replica, browser = admin) {
  const web = json(await browser.get("/api/tasks"));
  const projected = replica.frames.flatMap((item) => (item.kind === "task" ? [item.value] : []));
  expect(projected).toHaveLength(web.tasks.length + web.done.length);
  expect(projected).toEqual(expect.arrayContaining([...web.tasks, ...web.done]));
}

it.each(["untitled page duplicate", "untitled row from default template", "row duplicate"] as const)(
  "indexes new tasks in an existing delta for %s",
  async (operation) => {
    let create: () => Promise<string>;
    if (operation === "untitled page duplicate") {
      const original = await admin.createPage(workspace, "");
      plainTask(original);
      create = async () => json(await admin.post(`/api/pages/${original}/duplicate`, {})).page.id;
    } else {
      const database = json(await admin.post("/api/databases", { workspaceId: workspace, title: "Tasks" })).database.id;
      const rows = `/api/databases/${database}/rows`;
      if (operation === "untitled row from default template") {
        const template = json(await admin.post(`/api/databases/${database}/templates`, {})).template.id;
        plainTask(template);
        json(await admin.put(`/api/databases/${database}/default-template`, { templateId: template }));
        create = async () => json(await admin.post(rows, {})).row.id;
      } else {
        const original = json(await admin.post(rows, { title: "Original" })).row.id;
        plainTask(original);
        create = async () => json(await admin.post(`${rows}/${original}/duplicate`, {})).row.id;
      }
    }
    const device = await signIn(admin);
    const initial = await snapshot(device);
    const id = await create();
    const updated = await follow(device, initial);
    expect(updated.frames).toContainEqual(expect.objectContaining({ kind: "task", pageId: id }));
    await expectWebTasks(updated);
  },
);

it.each(["empty workspace", "direct storage deletion"] as const)("retracts permanently deleted tasks after %s", async (operation) => {
  const space = json(await admin.post("/api/workspaces", { name: "Team tasks" })).workspace.id;
  const pageId = await admin.createPage(space, "Page with only a task");
  plainTask(pageId);
  const device = await signIn(admin);
  const initial = await snapshot(device);
  expect(initial.frames).toContainEqual(expect.objectContaining({ kind: "task", pageId }));
  if (operation === "empty workspace") {
    expect(json(await admin.delete(`/api/workspaces/${space}/content`)).deleted).toBe(1);
  } else {
    // The feed follows the SQLite triggers, whatever code path deletes the row.
    app.db.delete(pages).where(eq(pages.id, pageId)).run();
  }
  expect(app.db.select().from(pages).where(eq(pages.id, pageId)).get()).toBeUndefined();
  const updated = await follow(device, initial);
  expect(updated.frames).toEqual([]);
  await expectWebTasks(updated);
});

// Older databases can hold a page deleted for good without its children, or a trashed parent added after its child
// (both by the retired desktop sync). Writing the rows directly reproduces that through the same triggers.
it("rechecks a surviving child when its trashed parent is deleted for good", async () => {
  const space = json(await admin.post("/api/workspaces", { name: "Synced tasks" })).workspace.id;
  const parent = await admin.createPage(space, "Parent");
  const child = await admin.createPage(space, "Child", parent);
  plainTask(child);
  json(await admin.delete(`/api/pages/${parent}`));
  const device = await signIn(admin);
  const initial = await snapshot(device);
  expect(initial.frames).toEqual([]);
  expect(app.db.$client.prepare("DELETE FROM pages WHERE id = ?").run(parent).changes).toBe(1);
  expect(app.db.$client.prepare("SELECT parent_id FROM pages WHERE id = ?").pluck().get(child)).toBe(parent);
  const updated = await follow(device, initial);
  expect(updated.frames).toContainEqual(expect.objectContaining({ kind: "task", pageId: child }));
  await expectWebTasks(updated);
});

it("keeps the delta shortcut after unrelated content and unrelated identity changes", async () => {
  const other = await account("other-author");
  const secretPage = await other.createPage(await other.personalWorkspace(), "Other account's private page");
  expect((await admin.get(`/api/pages/${secretPage}`)).statusCode).toBe(404);
  const sharedPage = await admin.createPage(workspace, "Own activity");
  plainTask(sharedPage);
  await addThread(sharedPage);
  const device = await signIn(admin);
  const first = await snapshot(device);
  const project = vi.spyOn(projection, "projectPersonal");
  const request = async () => {
    const result = json(await call(device, "/changes", { cursor: first.cursor, baseline: fingerprint(first.frames) }));
    expect(result).toMatchObject({ changes: [], more: false, cursor: first.cursor });
    expect(project).not.toHaveBeenCalled();
  };

  writeInitialContent(app.db, secretPage, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Unrelated save" }] }] });
  await request();
  json(await other.patch("/api/auth/me", { name: "New name" }));
  await request();
  // A new paragraph also leaves the indexed task on a task-bearing page unchanged.
  await appendContent(app.collab, app.db, sharedPage, [{ type: "paragraph", content: [{ type: "text", text: "Footnote" }] }]);
  await request();
});

it("reprojects a matching personal clock when only the account grant revision changes", async () => {
  const member = await account("new-editor");
  const pageId = await admin.createPage(workspace, "Shared task");
  plainTask(pageId);
  await share(pageId, member, "viewer");
  const device = await signIn(member);
  const first = await snapshot(device);
  expect(frame(first.frames, "task").value.canEdit).toBe(false);
  await share(pageId, member, "editor");
  const updated = await follow(device, first);
  expect(frame(updated.frames, "task").value.canEdit).toBe(true);
  await expectWebTasks(updated, member);
});

it("sends a reminder's due transition with no intervening write", async () => {
  const pageId = await admin.createPage(workspace, "Upcoming reminder");
  const now = Date.now();
  app.db
    .insert(reminders)
    .values({
      id: "soon",
      pageId,
      userId: ownerId,
      mentionId: "scheduled",
      date: new Date(now + 60000).toISOString(),
      remindAt: new Date(now + 60000),
      text: "Starts soon",
    })
    .run();
  const device = await signIn(admin);
  const first = await snapshot(device);
  expect(frame(first.frames, "reminder").value.due).toBe(false);
  vi.spyOn(Date, "now").mockReturnValue(now + 60001);
  const updated = await follow(device, first);
  expect(frame(updated.frames, "reminder").value.due).toBe(true);
});

it("reconciles an altered baseline even when the cursor count and clocks match", async () => {
  const pageId = await admin.createPage(workspace, "Cached article");
  plainTask(pageId);
  const device = await signIn(admin);
  const first = await snapshot(device);
  expect(first.frames).toHaveLength(1);
  const baseline = Buffer.alloc(32, 42).toString("base64url");
  const result = json(await call(device, "/changes", { cursor: first.cursor, baseline }));
  expect(result.changes).toEqual([
    { op: "remove", mask: "AQ" },
    { op: "upsert", frame: first.frames[0] },
  ]);
});

it("updates the anonymous mention actor when the account changes locale", async () => {
  const pageId = await admin.createPage(workspace, "Older mention");
  app.db.update(users).set({ locale: "en" }).where(eq(users.id, ownerId)).run();
  app.db.insert(pageMentions).values({ id: "mention", pageId, mentionId: "mention", userId: ownerId, actorId: null }).run();
  const device = await signIn(admin);
  const first = await snapshot(device);
  expect(frame(first.frames, "notification").value.actorName).toBe(tIn("en", "mentions.someone"));
  app.db.update(users).set({ locale: "fr" }).where(eq(users.id, ownerId)).run();
  const updated = await follow(device, first);
  expect(frame(updated.frames, "notification").value.actorName).toBe(tIn("fr", "mentions.someone"));
});

it("reads restored offline comments again after discarding an unavailable page head", async () => {
  const pageId = await admin.createPage(workspace, "Restored discussion");
  const threadId = await addThread(pageId);
  const device = await signIn(admin);
  const { generation: incarnation } = await snapshot(device);
  const heads = async (sequence?: string) => json(await call(device, "/comments/pages", { incarnation, pages: [{ id: pageId, sequence }] }));
  let sequence = (await heads()).changed[0].sequence as string | undefined;
  const path = `/comments/page?id=${pageId}&incarnation=${incarnation}`;
  expect(json(await read(device, path)).threads[0].id).toBe(threadId);

  json(await admin.delete(`/api/pages/${pageId}`));
  const hidden = await heads(sequence);
  expect(hidden).toMatchObject({ changed: [], unavailable: [pageId] });
  if (hidden.unavailable.includes(pageId)) sequence = undefined;
  json(await admin.post(`/api/pages/${pageId}/restore`, {}));
  expect(await heads(sequence)).toMatchObject({ changed: [{ id: pageId }], unavailable: [] });
  expect(json(await read(device, path)).threads[0].id).toBe(threadId);
});

it.each(["comment body", "author name"] as const)("invalidates the per-page comment head after a change to the %s", async (operation) => {
  const pageId = await admin.createPage(workspace, "Offline comments");
  await addThread(pageId, "Before");
  const device = await signIn(admin);
  const { generation: incarnation } = await snapshot(device);
  const heads = async (sequence?: string) => json(await call(device, "/comments/pages", { incarnation, pages: [{ id: pageId, sequence }] }));
  const prior = (await heads()).changed[0].sequence;
  const path = `/comments/page?id=${pageId}&incarnation=${incarnation}`;
  const comment = json(await read(device, path)).threads[0].comments[0];
  const changed = operation === "comment body" ? { body: "After edit" } : { authorName: "Renamed author" };
  if (operation === "comment body") json(await admin.patch(`/api/comments/${comment.id}`, changed));
  else json(await admin.patch("/api/auth/me", { name: changed.authorName }));

  const sequence = (await heads(prior)).changed[0]?.sequence;
  expect(sequence).toBeDefined();
  expect(sequence).not.toBe(prior);
  expect(json(await read(device, path))).toMatchObject({ sequence, threads: [{ comments: [changed] }] });
});

const startDiscussion = (pageId: string, body = "An offline discussion") => edit("comment.create", { id: randomUUID(), commentId: randomUUID(), pageId, body });

it.each(["one batch", "separate batches"])("creates, replies to, and resolves a locked row discussion offline in %s", async (mode) => {
  const database = json(await admin.post("/api/databases", { workspaceId: workspace, title: "Discussions" })).database.id;
  const row = json(await admin.post(`/api/databases/${database}/rows`, { title: "Discuss this row" })).row.id as string;
  json(await admin.patch(`/api/pages/${row}`, { locked: true }));
  const device = await signIn(admin);
  const { generation } = await snapshot(device);
  const create = startDiscussion(row);
  const threadId = create.payload.id;
  const reply = { ...edit("comment.reply", { id: threadId, body: "Offline reply" }), dependsOn: [create.id] };
  const resolve = {
    ...edit("comment.resolve", { id: threadId, resolved: true }, { resolved: { commandId: reply.id } }),
    dependsOn: [reply.id],
  };
  const outcomes =
    mode === "one batch"
      ? await submit(device, generation, [resolve, reply, create])
      : [...(await submit(device, generation, [create])), ...(await submit(device, generation, [reply])), ...(await submit(device, generation, [resolve]))];
  expect(outcomes.map(({ outcome }) => outcome)).toEqual(["applied", "applied", "applied"]);
  expect(json(await admin.get(`/api/pages/${row}/comments`))).toMatchObject({
    threads: [
      { id: threadId, anchor: null, quote: "", resolvedAt: expect.any(String), comments: [{ id: create.payload.commentId }, { body: "Offline reply" }] },
    ],
  });
  const browser = json(await admin.post(`/api/pages/${row}/comments`, { body: "Browser can comment on the locked row too" }));
  expect(browser.thread.comments[0].body).toContain("locked row");
});

it.each(["queue order", "prerequisite first visited by the reply"])("replays a surviving create after deleting its first comment in %s", async (order) => {
  const pageId = await admin.createPage(workspace, "Discussion with a replaced first comment");
  const device = await signIn(admin);
  const other = await signIn(admin);
  const { generation } = await snapshot(device);
  const create = startDiscussion(pageId);
  const reply = edit("comment.reply", { id: create.payload.id, body: "Kept reply" }, {}, uuidAt(), [create.id]);
  const remove = edit("comment.delete", { id: create.payload.commentId }, {}, uuidAt(), [create.id]);
  const batch = order === "queue order" ? [create, reply, remove] : [reply, remove, create];
  const original = await submit(device, generation, batch);
  expect(original.map(({ outcome }) => outcome)).toEqual(["applied", "applied", "applied"]);
  expect(await submit(device, generation, batch)).toEqual(original);
  expect(await submit(other, generation, batch)).toMatchObject(original.map(({ id }) => ({ id, outcome: "applied" })));
  const { threads } = json(await admin.get(`/api/pages/${pageId}/comments`));
  expect(threads).toMatchObject([{ id: create.payload.id, comments: [{ body: "Kept reply" }] }]);
  expect(threads[0].comments).toHaveLength(1);
});

it("keeps a prerequisite outcome for the batch even after its thread is deleted", async () => {
  const pageId = await admin.createPage(workspace, "Short-lived discussion");
  json(await admin.patch("/api/auth/me", { locale: "en" }));
  const device = await signIn(admin);
  const { generation } = await snapshot(device);
  const create = startDiscussion(pageId);
  const remove = edit("comment.delete", { id: create.payload.commentId }, {}, uuidAt(), [create.id]);
  const changed = { ...create, payload: { ...create.payload, body: "Another payload" } };
  const [removed, created, duplicate, refused] = await submit(device, generation, [remove, create, create, changed]);
  expect(removed).toMatchObject({ outcome: "applied" });
  expect(created).toMatchObject({ outcome: "applied" });
  expect(duplicate).toEqual(created);
  expect(refused).toMatchObject({ reason: "id_reused", message: "This command ID was already used with a different payload." });
  expect(await submit(device, generation, [create])).toMatchObject([{ reason: "target_deleted" }]);
});

it("requires a comment revision for editing and accepts a delete dependent on an unsent create", async () => {
  const pageId = await admin.createPage(workspace, "Offline edit bases");
  const device = await signIn(admin);
  const { generation } = await snapshot(device);
  const create = startDiscussion(pageId);
  const { id: threadId, commentId } = create.payload;
  const patch = edit("comment.edit", { id: commentId, body: "Changed" }, { body: { commandId: create.id } }, uuidAt(), [create.id]);
  const reply = edit("comment.reply", { id: threadId, body: "A reply" }, {}, uuidAt(), [create.id]);
  const remove = edit("comment.delete", { id: commentId }, {}, uuidAt(), [create.id]);
  const [created, invalid, replied, deleted] = await submit(device, generation, [create, patch, reply, remove]);
  expect([created, invalid, replied, deleted]).toMatchObject([
    { outcome: "applied" },
    { reason: "validation" },
    { outcome: "applied" },
    { outcome: "applied" },
  ]);
  if (replied?.outcome !== "applied") throw new Error("Missing reply receipt");
  const id = String(replied.target.fields.commentId!.value);
  const fromReply = edit("comment.edit", { id, body: "Changed reply" }, { body: { commandId: reply.id } }, uuidAt(), [reply.id]);
  expect(await submit(device, generation, [fromReply])).toMatchObject([{ reason: "validation" }]);
  const comment = frame((await snapshot(device)).frames, "comment", id);
  const current = edit("comment.edit", { id, body: "Changed reply" }, { body: comment.target!.fields.body!.revision });
  expect(await submit(device, generation, [current])).toMatchObject([{ outcome: "applied" }]);
});

it("accepts page-level threads on a synced-block page through browser and device", async () => {
  const pageId = await admin.createPage(workspace, "Page with synced content");
  const { id: block } = json(await admin.post(`/api/pages/${pageId}/synced-blocks`, {}));
  json(await admin.post(`/api/pages/${block}/comments`, { body: "Browser comment" }));
  const device = await signIn(admin);
  const { generation } = await snapshot(device);
  expect(await submit(device, generation, [startDiscussion(block, "Device comment")])).toMatchObject([{ outcome: "applied" }]);
  expect(json(await admin.get(`/api/pages/${block}/comments`)).threads).toMatchObject([
    { pageId: block, anchor: null, comments: [{ body: "Browser comment" }] },
    { pageId: block, anchor: null, comments: [{ body: "Device comment" }] },
  ]);
});

it("keeps edit bodies out of both receipt stores and removes account edit keys on browser deletion", async () => {
  const pageId = await admin.createPage(workspace, "Receipt privacy");
  const device = await signIn(admin);
  const other = await signIn(admin);
  const { generation } = await snapshot(device);
  const create = startDiscussion(pageId);
  await submit(device, generation, [create]);
  const { commentId: id } = create.payload;
  const revision = frame((await snapshot(device)).frames, "comment", id).target!.fields.body!.revision;
  const a = edit("comment.edit", { id, body: "first body to forget" }, { body: revision });
  const b = edit("comment.edit", { id, body: "second body to forget" }, { body: { commandId: a.id } }, uuidAt(), [a.id]);
  const [first, second] = await submit(device, generation, [a, b]);
  expect([first, second]).toMatchObject([a, b].map(({ payload }) => ({ outcome: "applied", target: { fields: { body: { value: payload.body } } } })));
  const stale = edit("comment.edit", { id, body: "stale draft" }, { body: revision });
  expect(await submit(device, generation, [stale])).toMatchObject([{ outcome: "conflicted", current: { fields: { body: { value: b.payload.body } } } }]);
  json(await admin.patch(`/api/comments/${id}`, { body: "latest browser value" }));
  expect(await submit(device, generation, [stale])).toMatchObject([
    { outcome: "conflicted", current: { fields: { body: { value: "latest browser value" } } } },
  ]);
  expect(await submit(device, generation, [a])).toEqual([first]);
  expect(await submit(other, generation, [a])).toMatchObject([{ outcome: "applied", target: { fields: { body: { value: a.payload.body } } } }]);
  const sqlite = app.db.$client;
  const account = sqlite.prepare<[string]>("SELECT receipt FROM mobile_personal_replies WHERE comment_id = ?").pluck();
  const session = sqlite.prepare("SELECT outcome FROM mobile_command_receipts").pluck();
  const checkBodies = () => {
    const stored = JSON.stringify([account.all(id), session.all()]);
    for (const body of [a.payload.body, b.payload.body, "latest browser value"]) expect(stored).not.toContain(body);
  };
  expect(account.all(id)).toHaveLength(3);
  checkBodies();
  json(await admin.delete(`/api/comments/${id}`));
  expect(account.all(id)).toHaveLength(1);
  checkBodies();
  const newSession = await signIn(admin);
  for (const token of [device, newSession]) {
    expect(await submit(token, generation, [a, stale])).toMatchObject([{ reason: "target_deleted" }, { reason: "target_deleted" }]);
  }
});

it("stamps a successful edit with the command's ordering clock", async () => {
  const pageId = await admin.createPage(workspace, "Edit ordering");
  const device = await signIn(admin);
  const { generation } = await snapshot(device);
  const create = startDiscussion(pageId);
  await submit(device, generation, [create]);
  const { commentId: id } = create.payload;
  const body = frame((await snapshot(device)).frames, "comment", id).target!.fields.body!.revision;
  const clock = Date.now() + 60_000;
  const [changed] = await submit(device, generation, [edit("comment.edit", { id, body: "New body" }, { body }, uuidAt(clock))]);
  if (changed?.outcome !== "applied") throw new Error("Missing edit receipt");
  expect(changed.target.fields.body!.revision.split(".")[0]).toBe(String(clock));
  expect(frame((await snapshot(device)).frames, "comment", id).target).toEqual(changed.target);
});

it("updates unchanged comments from a pre-upgrade personal cursor", async () => {
  const pageId = await admin.createPage(workspace, "A cached personal discussion");
  const threadId = await addThread(pageId);
  const device = await signIn(admin);
  const current = await snapshot(device);
  const editor = frame(current.frames, "comment");
  const { session } = json(await anon.request("GET", PATH + "/current", undefined, bearer(device.access_token)));
  const secret = app.config.appSecret;
  const sqlite = app.db.$client;
  const clock = sqlite.prepare("SELECT CAST(replica_seq AS TEXT) FROM mobile_personal_clock WHERE id = 1").pluck().get();
  const grant = sqlite
    .prepare(
      `SELECT CAST(coalesce(max(seq), 0) AS TEXT) FROM mobile_catalog_changes
    WHERE entity IN ('user_grants', 'user_page_grant_delete') AND entity_id = ?`,
    )
    .pluck()
    .get(ownerId);
  const locale = sqlite.prepare("SELECT locale FROM users WHERE id = ?").pluck().get(ownerId);
  const oldStamp = createHmac("sha256", secret)
    .update(JSON.stringify([clock, grant, locale]))
    .digest("base64url")
    .slice(0, 22);
  const { fingerprint: _fingerprint, target: _target, ...oldItem } = editor;
  const oldFingerprint = createHash("sha256").update(JSON.stringify(oldItem)).digest("base64url");
  const oldFrames = current.frames.map((item) => (item.id === editor.id && item.kind === "comment" ? { ...item, fingerprint: oldFingerprint } : item));
  const digest = createHash("sha256")
    .update(
      oldFrames
        .map((item) => item.fingerprint)
        .sort()
        .join(""),
    )
    .digest("base64url")
    .slice(0, 22);
  const position = `c.${oldFrames.length}.${oldStamp}.0.0.${digest}`;
  const proof = createHmac("sha256", secret)
    .update(JSON.stringify(["nibloft:changes:v2", "personal", ownerId, session.id, current.generation, position]))
    .digest("base64url");
  const cursor = { ...current.cursor, position: `${position}.${proof}` };
  const delta: MobilePersonalPage = json(await call(device, "/changes", { cursor, baseline: fingerprint(oldFrames) }));
  expect(delta.changes[0]).toMatchObject({ op: "remove" });
  expect(delta.changes).toContainEqual({ op: "upsert", frame: editor });
  expect(editor.value.threadId).toBe(threadId);
  expect(editor.target!.fields.body!.value).toBe(editor.value.body);
});

it("refreshes unchanged offline comments from a pre-upgrade page head", async () => {
  const pageId = await admin.createPage(workspace, "A cached offline discussion");
  await addThread(pageId);
  const device = await signIn(admin);
  const { generation: incarnation } = await snapshot(device);
  const { session } = json(await anon.request("GET", PATH + "/current", undefined, bearer(device.access_token)));
  const state = app.db.$client
    .prepare(
      `SELECT CAST((SELECT seq FROM mobile_personal_comment_heads WHERE page_id = ?) AS TEXT) AS seq,
    CAST(seq AS TEXT) AS identity FROM mobile_personal_comment_identity WHERE id = 1`,
    )
    .get(pageId);
  const oldSequence = createHmac("sha256", app.config.appSecret)
    .update(JSON.stringify(["personal-comment-head", ownerId, session.id, incarnation, pageId, "full", state]))
    .digest("base64url")
    .slice(0, 22);
  const result = json(await call(device, "/comments/pages", { incarnation, pages: [{ id: pageId, sequence: oldSequence }] }));
  expect(result.changed).toMatchObject([{ id: pageId, sequence: expect.any(String) }]);
  const { sequence } = result.changed[0];
  expect(sequence).not.toBe(oldSequence);
  expect(json(await read(device, `/comments/page?id=${pageId}&incarnation=${incarnation}`))).toMatchObject({
    sequence,
    threads: [{ comments: [{ target: { fields: { body: { revision: expect.any(String) } } } }] }],
  });
});

it("leaves an existing mention silent after its recipient gains access and the author edits other text", async () => {
  const reader = await account("newly-shared-reader");
  const pageId = await admin.createPage(workspace, "Mention before sharing");
  const mention = `<@${await reader.id()}>`;
  const { thread } = json(await admin.post(`/api/pages/${pageId}/comments`, { body: `Hi ${mention}` }));
  await share(pageId, reader, "viewer");
  const device = await signIn(admin);
  const replica = await snapshot(device);
  const id = thread.comments[0].id;
  const body = frame(replica.frames, "comment", id).target!.fields.body!.revision;
  expect(await submit(device, replica.generation, [edit("comment.edit", { id, body: `Welcome ${mention}` }, { body })])).toMatchObject([
    { outcome: "applied" },
  ]);
  expect(app.db.select().from(commentNotifications).where(eq(commentNotifications.commentId, id)).all()).toEqual([]);
});

it("replays each comment write across sessions and changes the replica and offline page head once", async () => {
  const firstMention = await account("first-mention");
  const secondMention = await account("second-mention");
  const firstId = await firstMention.id();
  const secondId = await secondMention.id();
  const pageId = await admin.createPage(workspace, "Device discussion");
  await share(pageId, firstMention, "viewer");
  await share(pageId, secondMention, "viewer");
  const device = await signIn(admin);
  const other = await signIn(admin);
  const third = await signIn(admin);
  const initial = await snapshot(device);
  const { generation } = initial;
  const offline = async () => json(await read(device, `/comments/page?id=${pageId}&incarnation=${generation}`));
  const push = vi.spyOn(app.notifier, "push").mockResolvedValue(undefined);
  const sqlite = app.db.$client;
  const start = startDiscussion(pageId, `Hello <@${firstId}>`);
  const { id: threadId, commentId } = start.payload;
  const headCount = sqlite.prepare<[string]>("SELECT count(*) FROM sync_changes WHERE entity = 'comment' AND entity_id = ?").pluck();

  const before = await offline();
  const [created] = await submit(device, generation, [start]);
  expect(created).toMatchObject({ outcome: "applied", target: { id: threadId, fields: { commentId: { value: commentId } } } });
  expect(await submit(device, generation, [start])).toEqual([created]);
  expect((await submit(other, generation, [start]))[0]).toMatchObject({ outcome: "applied", target: { id: threadId } });
  const changedCreate = { ...start, payload: { ...start.payload, body: start.payload.body + " " } };
  expect((await submit(third, generation, [changedCreate]))[0]).toMatchObject({ outcome: "refused", reason: "id_reused" });
  expect(await offline()).toMatchObject({
    sequence: expect.any(String),
    threads: [{ id: threadId, comments: [{ id: commentId, target: expect.any(Object) }] }],
  });
  const createdView = await offline();
  expect(createdView.sequence).not.toBe(before.sequence);
  const discussion = await follow(device, initial);
  expect(frame(discussion.frames, "thread", threadId).value.pageId).toBe(pageId);
  expect(frame(discussion.frames, "event", commentId).value.kind).toBe("new_comment");
  const base = frame(discussion.frames, "comment", commentId).target!.fields.body!.revision;
  expect(createdView.threads[0].comments[0].target.fields.body.revision).toBe(base);
  expect(headCount.get(commentId)).toBe(1);

  const body = `Hello again <@${firstId}> and <@${secondId}>`;
  const change = edit("comment.edit", { id: commentId, body }, { body: base });
  const [changed] = await submit(device, generation, [change]);
  expect(changed).toMatchObject({ outcome: "applied", target: { fields: { body: { value: body } } } });
  expect(await submit(device, generation, [change])).toEqual([changed]);
  const [replayed] = await submit(other, generation, [change]);
  const otherComment = frame((await snapshot(other)).frames, "comment", commentId);
  expect(replayed).toMatchObject({ outcome: "applied", target: otherComment.target });
  expect(await submit(third, generation, [{ ...change, payload: { ...change.payload, body: "Changed edit" } }])).toMatchObject([{ reason: "id_reused" }]);
  expect(headCount.get(commentId)).toBe(2);
  const editedView = await offline();
  expect(editedView.sequence).not.toBe(createdView.sequence);
  expect(editedView.threads[0].comments[0].body).toBe(body);
  const edited = await follow(device, discussion);
  expect(frame(edited.frames, "comment", commentId).value.body).toBe(body);
  expect(push.mock.calls.map(([id]) => id)).toEqual([firstId, secondId]);
  expect(sqlite.prepare("SELECT user_id FROM comment_notifications ORDER BY rowid").pluck().all()).toEqual([firstId, secondId]);

  const remove = edit("comment.delete", { id: commentId });
  const [removed] = await submit(device, generation, [remove]);
  expect(removed).toMatchObject({ outcome: "applied", target: { id: commentId, fields: {} } });
  expect(await submit(device, generation, [remove])).toEqual([removed]);
  const deletedView = await offline();
  expect(deletedView.threads).toEqual([]);
  expect(deletedView.sequence).not.toBe(editedView.sequence);
  expect(json(await call(device, "/comments/pages", { incarnation: generation, pages: [{ id: pageId, sequence: editedView.sequence }] }))).toMatchObject({
    changed: [{ id: pageId, sequence: deletedView.sequence }],
  });
  expect((await follow(device, edited)).frames.filter((item) => item.pageId === pageId)).toEqual([]);
  const deviceId = json(await anon.request("GET", PATH + "/current", undefined, bearer(device.access_token))).session.id;
  sqlite.prepare("DELETE FROM mobile_device_sessions WHERE id = ?").run(deviceId);
  expect(await submit(other, generation, [remove])).toMatchObject([{ outcome: "applied", target: { id: commentId, fields: {} } }]);
  expect(await submit(third, generation, [{ ...remove, payload: { id: randomUUID() } }])).toMatchObject([{ reason: "id_reused" }]);
  expect(headCount.get(commentId)).toBe(3);
  expect(push).toHaveBeenCalledTimes(2);
  expect(sqlite.prepare("SELECT count(*) FROM mobile_personal_field_orders WHERE target = ?").pluck().get(`comment:${commentId}`)).toBe(0);
  expect(sqlite.prepare("SELECT count(*) FROM mobile_personal_thread_events WHERE thread_id = ?").pluck().get(threadId)).toBe(0);
});

it("keeps comment writes and stored bodies behind live grants and author rights", async () => {
  const author = await account("discussion-author");
  const pageId = await admin.createPage(workspace, "Shared discussion");
  await share(pageId, author, "viewer");
  const device = await signIn(author);
  const ownerDevice = await signIn(admin);
  const { generation } = await snapshot(device);
  expect(await submit(device, generation, [startDiscussion(pageId)])).toMatchObject([{ reason: "no_permission" }]);
  await share(pageId, author, "commenter");
  const own = startDiscussion(pageId, `Author's first body <@${ownerId}>`);
  const gone = startDiscussion(pageId);
  expect(await submit(device, generation, [own, gone])).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
  const other = startDiscussion(pageId, "Private edit by another author");
  expect(await submit(ownerDevice, generation, [other])).toMatchObject([{ outcome: "applied" }]);
  const authorReplica = await snapshot(device);
  const ownerReplica = await snapshot(ownerDevice);
  const ownId = own.payload.commentId;
  const otherId = other.payload.commentId;
  expect(frame(ownerReplica.frames, "comment", ownId).target).toBeNull();
  const forbiddenEdits = [
    [device, author, otherId, frame(ownerReplica.frames, "comment", otherId).target!.fields.body!.revision],
    [ownerDevice, admin, ownId, frame(authorReplica.frames, "comment", ownId).target!.fields.body!.revision],
  ] as const;
  for (const [token, browser, id, revision] of forbiddenEdits) {
    expect(
      await submit(token, generation, [edit("comment.edit", { id, body: "Forbidden" }, { body: revision }), edit("comment.delete", { id })]),
    ).toMatchObject([
      { outcome: "refused", reason: "no_permission" },
      { outcome: "refused", reason: "no_permission" },
    ]);
    expect((await browser.patch(`/api/comments/${id}`, { body: "Forbidden" })).statusCode).toBe(403);
    // The owner of the page may delete it in the browser, where that is offered.
    if (browser === author) expect((await browser.delete(`/api/comments/${id}`)).statusCode).toBe(403);
  }
  const onPage = json(await read(ownerDevice, `/comments/page?id=${pageId}&incarnation=${generation}`));
  expect(onPage.threads.find((thread: MobilePersonalCommentThread) => thread.id === own.payload.id).comments[0].target).toBeNull();

  const revision = frame(authorReplica.frames, "comment", ownId).target!.fields.body!.revision;
  const saved = edit("comment.edit", { id: ownId, body: "Stored edit" }, { body: revision });
  expect(await submit(device, generation, [saved])).toMatchObject([{ outcome: "applied" }]);
  json(await author.patch(`/api/comments/${ownId}`, { body: "Current browser body" }));
  const conflict = edit("comment.edit", { id: ownId, body: "Stale but newer command time" }, { body: revision }, uuidAt(Date.now() + 2000));
  expect(await submit(device, generation, [conflict])).toMatchObject([
    { outcome: "conflicted", current: { fields: { body: { value: "Current browser body" } } } },
  ]);
  const otherDevice = await signIn(author);
  expect(await submit(otherDevice, generation, [saved])).toMatchObject([{ outcome: "applied", target: { fields: { body: { value: "Stored edit" } } } }]);

  const removed = edit("comment.delete", { id: gone.payload.commentId });
  expect(await submit(device, generation, [removed])).toMatchObject([{ outcome: "applied" }]);
  const fresh = startDiscussion(pageId);
  await share(pageId, author, "viewer");
  expect(await submit(device, generation, [saved, removed])).toMatchObject([{ reason: "no_permission" }, { reason: "no_permission" }]);
  json(await admin.delete(`/api/pages/${pageId}/shares/${await author.id()}`));
  const denied = [fresh, own, saved, conflict, removed, edit("comment.delete", { id: ownId })];
  const result = await submit(device, generation, denied);
  expect(result).toEqual(denied.map(({ id }) => ({ id, message: expect.any(String), outcome: "refused", reason: "no_permission" })));
  const newDevice = await signIn(author);
  expect(await submit(newDevice, generation, [own, saved, removed])).toMatchObject(Array.from({ length: 3 }, () => ({ reason: "no_permission" })));
});

it("refuses malformed payloads, stale targets and reused thread or comment IDs", async () => {
  const pageId = await admin.createPage(workspace, "Check discussion targets");
  const { database } = json(await admin.post("/api/databases", { workspaceId: workspace, title: "A container" }));
  const device = await signIn(admin);
  const { generation } = await snapshot(device);
  const create = startDiscussion(pageId);
  for (const extra of [{ anchor: null }, { quote: "" }, { id: "non-uuid" }, { commentId: "non-uuid" }]) {
    expect(
      json(await call(device, "/commands", { incarnation: generation, commands: [{ ...create, payload: { ...create.payload, ...extra } }] }), 400).error,
    ).toBe("invalid_input");
  }
  expect(await submit(device, generation, [startDiscussion(database.id)])).toMatchObject([{ reason: "validation" }]);
  expect(await submit(device, generation, [{ ...create, id: uuidAt(), base: { body: { commandId: create.id } } }])).toMatchObject([{ reason: "validation" }]);
  expect(await submit(device, generation, [create])).toMatchObject([{ outcome: "applied" }]);
  const { commentId, id: threadId } = create.payload;
  const replica = await snapshot(device);
  const revision = frame(replica.frames, "comment", commentId).target!.fields.body!.revision;
  const id = { id: commentId };
  const patch = { ...id, body: "Edited" };
  const conflicts = () => [
    edit("comment.create", { ...startDiscussion(pageId).payload, id: threadId }),
    edit("comment.create", { ...startDiscussion(pageId).payload, commentId }),
  ];
  expect(await submit(device, generation, conflicts())).toMatchObject([{ reason: "validation" }, { reason: "validation" }]);
  expect(
    await submit(device, generation, [
      edit("comment.delete", id, { body: revision }),
      edit("comment.edit", patch),
      edit("comment.edit", patch, { body: revision.slice(0, -1) + (revision.endsWith("0") ? "1" : "0") }),
    ]),
  ).toMatchObject([{ reason: "validation" }, { reason: "validation" }, { reason: "validation" }]);
  json(await admin.delete(`/api/comments/${commentId}`));
  expect(await submit(device, generation, conflicts())).toMatchObject([{ reason: "validation" }, { reason: "validation" }]);
  expect(await submit(device, generation, [edit("comment.edit", patch, { body: revision }), edit("comment.delete", id)])).toMatchObject([
    { reason: "target_deleted" },
    { reason: "target_deleted" },
  ]);

  const gone = startDiscussion(pageId);
  const removed = edit("comment.delete", { id: gone.payload.commentId });
  expect(await submit(device, generation, [gone, removed])).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
  const survivor = startDiscussion(pageId);
  expect(await submit(device, generation, [survivor])).toMatchObject([{ outcome: "applied" }]);
  const survivorId = survivor.payload.commentId;
  const survivorBody = frame((await snapshot(device)).frames, "comment", survivorId).target!.fields.body!.revision;
  json(await admin.delete(`/api/pages/${pageId}`));
  expect(
    await submit(device, generation, [
      startDiscussion(pageId),
      removed,
      edit("comment.edit", { id: survivorId, body: "Trashed edit" }, { body: survivorBody }),
      edit("comment.delete", { id: survivorId }),
    ]),
  ).toMatchObject(Array.from({ length: 4 }, () => ({ reason: "target_deleted" })));
  json(await admin.delete(`/api/pages/${pageId}/permanent`));
  expect(await submit(device, generation, [startDiscussion(pageId), removed])).toMatchObject([{ reason: "no_permission" }, { reason: "target_deleted" }]);
});

it("keeps saved comment outcomes tied to their original thread and page", async () => {
  const firstPage = await admin.createPage(workspace, "Original page");
  const secondPage = await admin.createPage(workspace, "Restored discussion elsewhere");
  const device = await signIn(admin);
  const other = await signIn(admin);
  const { generation } = await snapshot(device);
  const create = startDiscussion(firstPage);
  const { id: threadId, commentId } = create.payload;
  expect(await submit(device, generation, [create])).toMatchObject([{ outcome: "applied" }]);
  const initial = frame((await snapshot(device)).frames, "comment", commentId);
  const change = edit("comment.edit", { id: commentId, body: "Saved body" }, { body: initial.target!.fields.body!.revision });
  expect(await submit(device, generation, [change])).toMatchObject([{ outcome: "applied" }]);
  const sqlite = app.db.$client;
  // A comment or thread whose stored row no longer sits where the command saw it counts as deleted.
  const differentThread = await addThread(firstPage);
  sqlite.prepare("UPDATE comments SET thread_id = ? WHERE id = ?").run(differentThread, commentId);
  expect(await submit(device, generation, [change])).toMatchObject([{ reason: "target_deleted" }]);
  sqlite.prepare("UPDATE comments SET thread_id = ? WHERE id = ?").run(threadId, commentId);
  sqlite.prepare("UPDATE comment_threads SET page_id = ? WHERE id = ?").run(secondPage, threadId);
  expect(await submit(other, generation, [create, change])).toMatchObject([{ reason: "target_deleted" }, { reason: "target_deleted" }]);
});

it("keeps browser and device comment rows, mentions and notifications in step", async () => {
  const author = await account("second-author");
  const reader = await account("mentioned-reader");
  const authorId = await author.id();
  const readerId = await reader.id();
  const webPage = await admin.createPage(workspace, "Browser parity");
  const devicePage = await admin.createPage(workspace, "Device parity");
  for (const id of [webPage, devicePage]) {
    await share(id, author, "commenter");
    await share(id, reader, "viewer");
  }
  const device = await signIn(admin);
  const authorDevice = await signIn(author);
  const { generation } = await snapshot(device);
  const sqlite = app.db.$client;
  const rows = (pageId: string) => {
    const select = (query: string) => sqlite.prepare<[string]>(query).all(pageId);
    const comments = select(`SELECT c.author_id, c.body, c.edited_at IS NOT NULL AS edited FROM comments c
      JOIN comment_threads t ON t.id = c.thread_id WHERE t.page_id = ? ORDER BY c.rowid`);
    const threads = select(`SELECT anchor_start, anchor_end, quote, resolved_at IS NOT NULL AS resolved, resolved_by
      FROM comment_threads WHERE page_id = ? ORDER BY rowid`);
    const mentions = select(`SELECT c.body, m.user_id FROM mobile_personal_comment_mentions m JOIN comments c ON c.id = m.comment_id
      JOIN comment_threads t ON t.id = c.thread_id WHERE t.page_id = ? ORDER BY c.rowid, m.user_id`);
    const notifications = select(`SELECT c.body, n.user_id, n.kind, n.read_at FROM comment_notifications n JOIN comments c ON c.id = n.comment_id
      JOIN comment_threads t ON t.id = c.thread_id WHERE t.page_id = ? ORDER BY c.rowid, n.user_id, n.kind`);
    return { comments, threads, mentions, notifications };
  };
  const parity = () => expect(rows(devicePage)).toEqual(rows(webPage));

  const body = `Hello <@${authorId}>`;
  const web = json(await admin.post(`/api/pages/${webPage}/comments`, { body })).thread;
  const create = startDiscussion(devicePage, body);
  const { id: threadId, commentId } = create.payload;
  expect(await submit(device, generation, [create])).toMatchObject([{ outcome: "applied" }]);
  parity();

  const offline = await snapshot(device);
  json(await admin.post(`/api/comments/threads/${web.id}/resolve`, { resolved: true }));
  const resolved = frame(offline.frames, "thread", threadId).target!.fields.resolved!.revision;
  expect(await submit(device, generation, [edit("comment.resolve", { id: threadId, resolved: true }, { resolved })])).toMatchObject([{ outcome: "applied" }]);
  parity();

  const replyBody = "This reply reopens the discussion";
  const replied = json(await author.post(`/api/comments/threads/${web.id}/replies`, { body: replyBody })).thread;
  const [reply] = await submit(authorDevice, generation, [edit("comment.reply", { id: threadId, body: replyBody })]);
  if (reply?.outcome !== "applied") throw new Error("Missing reply receipt");
  const replyId = String(reply.target.fields.commentId!.value);
  parity();
  expect(rows(devicePage).threads).toMatchObject([{ resolved: 0 }]);

  const changedBody = `${body} and <@${readerId}>`;
  json(await admin.patch(`/api/comments/${web.comments[0].id}`, { body: changedBody }));
  const base = frame(offline.frames, "comment", commentId).target!.fields.body!.revision;
  expect(await submit(device, generation, [edit("comment.edit", { id: commentId, body: changedBody }, { body: base })])).toMatchObject([
    { outcome: "applied" },
  ]);
  parity();
  expect(rows(devicePage).notifications).toHaveLength(3);

  const remaining = json(await admin.delete(`/api/comments/${web.comments[0].id}`)).thread;
  expect(remaining.comments.map(({ body }: { body: string }) => body)).toEqual([replyBody]);
  expect(await submit(device, generation, [edit("comment.delete", { id: commentId })])).toMatchObject([{ outcome: "applied" }]);
  parity();
  expect(rows(devicePage).comments).toHaveLength(1);
  expect(rows(devicePage).threads).toHaveLength(1);
  expect(rows(devicePage).mentions).toHaveLength(0);

  expect(json(await author.delete(`/api/comments/${replied.comments[1].id}`)).thread).toBeNull();
  expect(await submit(authorDevice, generation, [edit("comment.delete", { id: replyId })])).toMatchObject([{ outcome: "applied" }]);
  parity();
  expect(rows(devicePage)).toEqual({ comments: [], threads: [], mentions: [], notifications: [] });
});

it("tells a device of a comment that somebody with full access deleted as of one that its author deleted", async () => {
  const pageId = await admin.createPage(workspace, "Moderated");
  const author = await account("Author");
  await share(pageId, author, "commenter");
  const device = await signIn(author);
  const learned: string[] = [];
  for (const by of [author, admin]) {
    const { thread } = json(await admin.post(`/api/pages/${pageId}/comments`, { body: "Question" }));
    const { id } = json(await author.post(`/api/comments/threads/${thread.id}/replies`, { body: "Answer" })).thread.comments[1];
    const before = await snapshot(device);
    expect(frame(before.frames, "comment", id)).toBeDefined();
    json(await by.delete(`/api/comments/${id}`));
    const after = await follow(device, before);
    expect(after.frames.some((one) => one.id === id)).toBe(false);
    // As if the device had asked for everything anew.
    const names = (frames: MobilePersonalFrame[]) => frames.map((one) => `${one.kind} ${one.id}`).sort();
    expect(names(after.frames)).toEqual(names((await snapshot(device)).frames));
    learned.push(`${before.frames.map(({ kind }) => kind).join()} → ${after.frames.map(({ kind }) => kind).join()}`);
    json(await admin.delete(`/api/comments/${thread.comments[0].id}`));
  }
  expect(learned[1]).toBe(learned[0]);
});

it("expires account reply and timer keys with S06 and preserves the replay cutoff", async () => {
  const pageId = await admin.createPage(workspace, "Retention");
  const threadId = await addThread(pageId);
  const device = await signIn(admin);
  const { generation } = await snapshot(device);
  const now = Date.now();
  const expiredAt = now - 1000;
  const old = edit("comment.reply", { id: threadId, body: "Retained response" }, {}, uuidAt(expiredAt));
  const current = edit("comment.reply", { id: threadId, body: "Recent response" }, {}, uuidAt(now));
  expect((await submit(device, generation, [old, current])).map(({ outcome }) => outcome)).toEqual(["applied", "applied"]);
  const db = app.db.$client;
  const timer = db.prepare("INSERT INTO mobile_personal_timer_logs (user_id, id, row_id, database_id, input_hash, issued_at) VALUES (?, ?, ?, ?, ?, ?)");
  timer.run(ownerId, old.id, pageId, pageId, "expired", expiredAt);
  timer.run(ownerId, current.id, pageId, pageId, "current", now);
  const other = await signIn(admin);
  expect((await submit(other, generation, [old, current])).map(({ outcome }) => outcome)).toEqual(["applied", "applied"]);
  db.prepare("DELETE FROM mobile_command_receipts WHERE command_id = ?").run(old.id);

  app.db.transaction((tx) => advanceCommandRetention(tx, expiredAt + MOBILE_COMMAND_RETENTION_MS));
  expect(db.prepare("SELECT command_id FROM mobile_personal_replies").pluck().all()).toEqual([current.id]);
  expect(db.prepare("SELECT id FROM mobile_personal_timer_logs").pluck().all()).toEqual([current.id]);
  expect((await submit(other, generation, [old]))[0]).toMatchObject({ outcome: "refused", reason: "expired" });
  expect(json(await admin.get(`/api/pages/${pageId}/comments`)).threads[0].comments).toHaveLength(3);
});

it.each([
  ["title", { title: "Renamed task page" }, { pageTitle: "Renamed task page" }],
  ["icon", { icon: "📌" }, { pageIcon: "📌" }],
  ["lock", { locked: true }, { canEdit: false }],
] as const)("replicates task page metadata when the %s changes", async (_field, patch, expected) => {
  const pageId = await admin.createPage(workspace, "Original task page");
  plainTask(pageId);
  const device = await signIn(admin);
  const initial = await snapshot(device);
  expect(frame(initial.frames, "task").value).not.toMatchObject(expected);

  json(await admin.patch(`/api/pages/${pageId}`, patch));
  const updated = await follow(device, initial);
  expect(frame(updated.frames, "task").value).toMatchObject(expected);
  await expectWebTasks(updated);
});

it("keeps the delta shortcut after renaming a page with no personal sources", async () => {
  const taskPage = await admin.createPage(workspace, "Task page");
  plainTask(taskPage);
  const blank = await admin.createPage(workspace, "Blank");
  const device = await signIn(admin);
  const initial = await snapshot(device);
  const project = vi.spyOn(projection, "projectPersonal");

  json(await admin.patch(`/api/pages/${blank}`, { title: "Renamed blank page" }));
  const result = json(await call(device, "/changes", { cursor: initial.cursor, baseline: fingerprint(initial.frames) }));
  expect(result).toMatchObject({ changes: [], more: false, cursor: initial.cursor });
  expect(project).not.toHaveBeenCalled();
});

it("replicates the immediate task-index update before the editor saves", async () => {
  const pageId = await admin.createPage(workspace, "Task to check");
  plainTask(pageId);
  const device = await signIn(admin);
  const initial = await snapshot(device);
  expect(frame(initial.frames, "task").value.checked).toBe(false);

  noteTaskChecked(app.db, pageId, 0, true);
  const updated = await follow(device, initial);
  expect(frame(updated.frames, "task").value.checked).toBe(true);
  await expectWebTasks(updated);
});

it("retracts a task when its missing trashed parent is inserted", async () => {
  const space = json(await admin.post("/api/workspaces", { name: "Desktop space" })).workspace.id;
  const parent = randomUUID();
  const child = await admin.createPage(space, "Child with task");
  app.db.update(pages).set({ parentId: parent }).where(eq(pages.id, child)).run();
  plainTask(child);

  const device = await signIn(admin);
  const initial = await snapshot(device);
  expect(frame(initial.frames, "task").pageId).toBe(child);

  const insert = app.db.$client.prepare("INSERT INTO pages (id, workspace_id, parent_id, title, deleted_at) VALUES (?, ?, NULL, 'Trashed parent', ?)");
  expect(insert.run(parent, space, Date.now()).changes).toBe(1);
  const updated = await follow(device, initial);
  expect(updated.frames).toEqual([]);
  await expectWebTasks(updated);
});

it("replicates the browser's newest 2,000 tasks after a content-only save", { timeout: 60_000 }, async () => {
  const older = await admin.createPage(workspace, "Older task");
  const newer = await admin.createPage(workspace, "Other tasks");
  plainTask(older);
  app.db
    .update(pages)
    .set({ updatedAt: new Date(1) })
    .where(eq(pages.id, older))
    .run();
  app.db.$client
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1999)
    INSERT INTO page_tasks (page_id, position, block_id, text)
    SELECT ?, i, 'bulk-' || i, 'Task ' || i FROM n
  `,
    )
    .run(newer);

  const device = await signIn(admin);
  const initial = await snapshot(device, 200);
  expect(initial.frames).toHaveLength(2000);
  expect(initial.frames.every(({ pageId }) => pageId === newer)).toBe(true);

  json(await admin.post(`/api/pages/${older}/content`, { markdown: "An update outside the task." }));
  const updated = await follow(device, initial);
  const visible = (await admin.get("/api/tasks")).json().tasks as { pageId: string; key: string }[];
  expect(updated.frames).toHaveLength(2000);
  expect(updated.frames.filter(({ pageId }) => pageId === older)).toHaveLength(1);
  expect(updated.frames.flatMap((item) => (item.kind === "task" ? [`${item.pageId}:${item.value.key}`] : [])).sort()).toEqual(
    visible.map(({ pageId, key }) => `${pageId}:${key}`).sort(),
  );
});

function taskDocument(lines: { text: string; checked?: boolean }[]) {
  return {
    type: "doc",
    content: [
      {
        type: "taskList",
        content: lines.map(({ text, checked = false }, i) => ({
          type: "taskItem",
          attrs: { blockId: `line-${i}`, checked },
          content: [{ type: "paragraph", content: [{ type: "text", text }] }],
        })),
      },
    ],
  };
}

/** The browser's order: page by page, the most recently changed page first, then each page's own order. */
function deviceTaskOrder(frames: MobilePersonalFrame[]) {
  return frames
    .flatMap((item) => (item.kind === "task" && item.order ? [{ id: `${item.pageId}:${item.value.key}`, pageId: item.pageId, ...item.order }] : []))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.pageId.localeCompare(b.pageId) || a.position - b.position)
    .map(({ id }) => id);
}

async function personalPages(device: TokenPair, route: "/snapshot" | "/changes", input: Record<string, unknown>) {
  const pages: MobilePersonalPage[] = [json(await call(device, route, input))];
  while (pages.at(-1)!.more) pages.push(json(await call(device, route, { cursor: pages.at(-1)!.cursor, limit: input.limit })));
  return pages;
}

it("sends each open task's place in the browser's order, and keeps it current after a content-only save", async () => {
  const older = await admin.createPage(workspace, "Older page");
  const newer = await admin.createPage(workspace, "Newer page");
  await writeContent(app.collab, app.db, older, taskDocument([{ text: "Old first" }, { text: "Old done", checked: true }, { text: "Old second" }]));
  await writeContent(app.collab, app.db, newer, taskDocument([{ text: "New first" }, { text: "New second" }]));
  json(await admin.get("/api/tasks"));
  noteTaskChecked(app.db, older, 1, true);
  app.db.update(pages).set({ updatedAt: new Date(1_000) }).where(eq(pages.id, older)).run();
  app.db.update(pages).set({ updatedAt: new Date(2_000) }).where(eq(pages.id, newer)).run();

  const device = await signIn(admin);
  const [first] = await personalPages(device, "/snapshot", { limit: 100 });
  expect(first!.tasksTruncated).toBe(false);
  const initial = await snapshot(device);
  const web = () => admin.get("/api/tasks").then((res) => (json(res).tasks as { pageId: string; key: string }[]).map(({ pageId, key }) => `${pageId}:${key}`));
  expect(deviceTaskOrder(initial.frames)).toEqual(await web());
  expect(deviceTaskOrder(initial.frames)).toEqual([`${newer}:b:line-0`, `${newer}:b:line-1`, `${older}:b:line-0`, `${older}:b:line-2`]);
  const done = initial.frames.find((item) => item.kind === "task" && item.value.checked);
  expect(done).toBeDefined();
  expect(done).not.toHaveProperty("order");
  expect(frame(initial.frames, "task", initial.frames.find((item) => item.kind === "task" && item.pageId === older && !item.value.checked)!.id)).toMatchObject({
    order: { updatedAt: 1_000, position: 0 },
  });

  // Saving text outside any task moves the older page to the top for the browser.
  json(await admin.post(`/api/pages/${older}/content`, { markdown: "A paragraph outside the tasks." }));
  const updated = await follow(device, initial);
  expect(deviceTaskOrder(updated.frames)).toEqual(await web());
  expect(deviceTaskOrder(updated.frames)).toEqual([`${older}:b:line-0`, `${older}:b:line-2`, `${newer}:b:line-0`, `${newer}:b:line-1`]);
  await expectWebTasks(updated);
});

it("says on every page, including an unchanged reply, whether the browser capped the open task list", { timeout: 60_000 }, async () => {
  const pageId = await admin.createPage(workspace, "Many tasks");
  app.db.$client
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO page_tasks (page_id, position, block_id, text)
    SELECT ?, i, 'bulk-' || i, 'Task ' || i FROM n
  `,
    )
    .run(pageId);
  expect(json(await admin.get("/api/tasks")).truncated).toBe(true);

  const device = await signIn(admin);
  const pages = await personalPages(device, "/snapshot", { limit: 200 });
  expect(pages.length).toBeGreaterThan(1);
  expect(pages.map(({ tasksTruncated }) => tasksTruncated)).toEqual(pages.map(() => true));
  const frames = pages.flatMap(({ changes }) => changes.flatMap((change) => (change.op === "upsert" ? [change.frame] : [])));
  expect(frames.filter((item) => item.kind === "task")).toHaveLength(2000);
  const cursor = pages.at(-1)!.cursor;

  const project = vi.spyOn(projection, "projectPersonal");
  const unchanged = json(await call(device, "/changes", { cursor, baseline: fingerprint(frames), limit: 200 }));
  expect(project).not.toHaveBeenCalled();
  expect(unchanged).toMatchObject({ changes: [], more: false, cursor, tasksTruncated: true });

  // Below the cap, the same account hears that the list is complete again.
  app.db.$client.prepare("DELETE FROM page_tasks WHERE page_id = ? AND position >= 1990").run(pageId);
  const shorter = await personalPages(device, "/changes", { cursor, baseline: fingerprint(frames), limit: 200 });
  expect(shorter.map(({ tasksTruncated }) => tasksTruncated)).toEqual(shorter.map(() => false));
});

it.each(["dismisses", "reschedules"] as const)("replicates a reminder when the browser %s it", async (action) => {
  const pageId = await admin.createPage(workspace, "Browser reminder");
  const document = (date: string) => ({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [{ type: "dateMention", attrs: { id: "due", date, reminder: 0, remindAt: date + "T12:00:00.000Z", remindUser: ownerId } }],
      },
    ],
  });
  // An editor keeps the date mention ID while moving its reminder.
  const editContent = (date: string) => writeContent(app.collab, app.db, pageId, document(date));
  await editContent("2030-01-01");
  const device = await signIn(admin);
  const initial = await snapshot(device);
  const reminder = frame(initial.frames, "reminder");
  expect(reminder.value.date).toBe("2030-01-01");

  if (action === "dismisses") json(await admin.post(`/api/reminders/${reminder.id}/dismiss`));
  else await editContent("2030-01-02");
  const updated = await follow(device, initial);
  if (action === "dismisses") expect(updated.frames).toEqual([]);
  else expect(frame(updated.frames, "reminder", reminder.id).value.date).toBe("2030-01-02");
  expect(updated.frames.map(({ value }) => value)).toEqual(json(await admin.get("/api/reminders")).reminders);
});

it("refuses a cross-session replay after the saved reply is deleted", async () => {
  const pageId = await admin.createPage(workspace, "Deleted reply");
  const threadId = await addThread(pageId);
  const firstDevice = await signIn(admin);
  const { generation } = await snapshot(firstDevice);
  const reply = edit("comment.reply", { id: threadId, body: "A reply to delete" });
  const [outcome] = await submit(firstDevice, generation, [reply]);
  if (outcome?.outcome !== "applied") throw new Error("Reply was not saved");
  const id = outcome.target.fields.commentId?.value;
  expect(typeof id).toBe("string");
  json(await admin.delete(`/api/comments/${id}`));

  const newDevice = await signIn(admin);
  expect((await submit(newDevice, generation, [reply]))[0]).toMatchObject({ outcome: "refused", reason: "target_deleted" });
  expect(json(await admin.get(`/api/pages/${pageId}/comments`)).threads[0].comments).toHaveLength(1);
});

it("sends a comment with formatting as its text, says that it has some, and keeps it when a device changes the text", async () => {
  const pageId = await admin.createPage(workspace, "Formatted");
  const target = await admin.createPage(workspace, "Linked");
  const link = `[@](/page/${target})`;
  const body = `<@${ownerId}> **see** ${link}\n\`\`\`\nError: x\n\`\`\``;
  json(await admin.post(`/api/pages/${pageId}/comments`, { body, format: "markdown" }));
  const device = await signIn(admin);
  const { frames, generation } = await snapshot(device);
  const { value, target: found } = frame(frames, "comment");
  expect(value).toMatchObject({ body, format: "markdown" });
  const change = edit("comment.edit", { id: value.id, body: `*see* ${link}` }, { body: found!.fields.body!.revision });
  const reply = edit("comment.reply", { id: value.threadId, body: "**as typed**" });
  expect(await submit(device, generation, [change, reply])).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
  const [{ comments: said }] = json(await admin.get(`/api/pages/${pageId}/comments`)).threads as CommentThread[];
  expect(said.map(({ body, format }) => [body, format])).toEqual([
    [`*see* ${link}`, "markdown"],
    ["**as typed**", "plain"],
  ]);
  expect(json(await admin.get(`/api/pages/${target}/backlinks`)).pages).toMatchObject([{ id: pageId, excerpt: "see Linked" }]);
  expect(frame((await snapshot(device)).frames.filter(({ id }) => id !== value.id), "comment").value).not.toHaveProperty("format");
});

it("sends the files of a comment, keeps them when a device changes the text, and deletes them with the comment", async () => {
  const pageId = await admin.createPage(workspace, "With files");
  const mark = "----files";
  const upload = `--${mark}\r\nContent-Disposition: form-data; name="file"; filename="list.csv"\r\nContent-Type: text/csv\r\n\r\na,b\r\n--${mark}--\r\n`;
  const { file } = json(await admin.post(`/api/pages/${pageId}/comments/files`, upload, { "content-type": `multipart/form-data; boundary=${mark}` }));
  const sign = `![@](${file.url})`;
  const [body, without] = [`<@${ownerId}> ${sign}`, `<@${ownerId}>`];
  json(await admin.post(`/api/pages/${pageId}/comments`, { body, format: "markdown", files: [file.id] }));
  json(await admin.post(`/api/pages/${pageId}/comments`, { body: without }));
  const [{ comments: [first] }] = json(await admin.get(`/api/pages/${pageId}/comments`)).threads as [CommentThread];
  expect(json(await admin.put(`/api/comments/${first!.id}/reactions/heart`, {})).thread.comments[0].reactions).toHaveLength(1);
  const device = await signIn(admin);
  const { frames, generation } = await snapshot(device);
  const said = frames.filter((found) => found.kind === "comment").map(({ value }) => value);
  expect(said.map(({ id, reactions }) => [id, reactions?.map(({ sign }) => sign)])).toEqual(expect.arrayContaining([[first!.id, ["heart"]]]));
  const value = said.find((comment) => comment.body === body)!;
  expect(value).toMatchObject({ files: [file] });
  expect(said.find((comment) => comment.body === without)).not.toHaveProperty("files");
  const { threads } = json(await read(device, `/comments/page?id=${pageId}&incarnation=${generation}&limit=10`)) as { threads: MobilePersonalCommentThread[] };
  expect(threads.flatMap(({ comments }) => comments.map(({ files }) => files))).toEqual(expect.arrayContaining([[file], undefined]));

  const stored = async () =>
    (json(await admin.get(`/api/pages/${pageId}/comments`)).threads as CommentThread[]).flatMap(({ comments }) => comments).find(({ id }) => id === value.id);
  const { revision } = frame(frames, "comment", value.id).target!.fields.body!;
  expect(await submit(device, generation, [edit("comment.edit", { id: value.id, body: "Only words" }, { body: revision })])).toMatchObject([{ outcome: "applied" }]);
  expect(await stored()).toMatchObject({ body: "Only words", files: [file] });
  const uploads = path.join(app.config.dataDir, "uploads");
  expect(fs.readdirSync(uploads)).toContain(file.id);
  expect(await submit(device, generation, [edit("comment.delete", { id: value.id })])).toMatchObject([{ outcome: "applied" }]);
  expect(await stored()).toBeUndefined();
  await vi.waitFor(() => expect(fs.readdirSync(uploads)).not.toContain(file.id));
});

it("stores what a device changes in a comment with formatting as from the web: no words of a link, within the limit, nobody told twice", async () => {
  const pageId = await admin.createPage(workspace, "Formatted");
  const target = await admin.createPage(workspace, "Linked");
  const bob = await account("bob");
  await share(pageId, bob, "commenter");
  const told = async () => json(await bob.get("/api/comments/notifications")).notifications.length;
  const body = `<@${await bob.id()}> **see**`;
  json(await admin.post(`/api/pages/${pageId}/comments`, { body, format: "markdown" }));
  expect(await told()).toBe(1);
  const device = await signIn(admin);
  const change = async (body: string) => {
    const { frames, generation } = await snapshot(device);
    const { value, target: found } = frame(frames, "comment");
    return call(device, "/commands", { incarnation: generation, commands: [edit("comment.edit", { id: value.id, body }, { body: found!.fields.body!.revision })] });
  };
  const stored = async () => (json(await admin.get(`/api/pages/${pageId}/comments`)).threads as CommentThread[])[0]!.comments[0]!;
  expect(mobileCommandResultsSchema.parse(json(await change(`${body} [Linked](/page/${target})`))).outcomes).toMatchObject([{ outcome: "applied" }]);
  expect(await stored()).toMatchObject({ body: `${body} [@](/page/${target})`, format: "markdown" });
  expect(await told()).toBe(1);
  // Each link is stored one character longer than this.
  const refused = await change(`[](/page/${target}) `.repeat(212));
  expect(refused.statusCode === 200 ? refused.json().outcomes[0].outcome : "refused").toBe("refused");
  expect(await stored()).toMatchObject({ body: `${body} [@](/page/${target})` });
});
