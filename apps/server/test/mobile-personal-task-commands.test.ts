import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import {
  dayString,
  mobileCommandResultsSchema,
  mobilePersonalPageSchema,
  shiftDate,
  type MobilePersonalCommand,
  type MobilePersonalFrame,
} from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import { z } from "zod";
import { LINK_DEFAULTS, CONTENT_FIELD, editContent, readContent, writeInitialContent, type ProseMirrorNode } from "../src/collab.js";
import { pageMentions, pages, pageTasks, reminders, users } from "../src/db/schema.js";
import { recordSnapshot } from "../src/history.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { edit, fingerprint, prefix, uuidAt } from "./mobile-personal-test-helpers.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

type Task = Extract<MobilePersonalFrame, { kind: "task" }>;
type TaskWrite = "task.setDueDate" | "task.setAssignees";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let owner: string;
let space: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  owner = await admin.id();
  space = await admin.personalWorkspace();
});

afterEach(async () => {
  if (!app) return;
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

const account = (name: string) => inviteUser(app, admin, { name, email: name + "@example.test", password: "passphrase" });
const share = async (id: string, userId: string, role = "editor") => ok(await admin.put(`/api/pages/${id}/shares`, { userId, role }));
const signIn = (client = admin) => signInDevice(anon, client);
const post = (device: TokenPair, route: string, body: unknown) => anon.post(prefix + route, body, bearer(device.access_token));
const submit = async (device: TokenPair, incarnation: string, ...commands: MobilePersonalCommand[]) =>
  mobileCommandResultsSchema.parse(ok(await post(device, "/commands", { incarnation, commands }))).outcomes;

function item(content: ProseMirrorNode[], blockId: string | null = "task", attrs: Record<string, unknown> = {}): ProseMirrorNode {
  return { type: "taskItem", attrs: { blockId, checked: false, ...attrs }, content: [{ type: "paragraph", content }] };
}

const text = (value: string): ProseMirrorNode => ({ type: "text", text: value });
const date = (value: string, attrs: Record<string, unknown> = {}): ProseMirrorNode => ({ type: "dateMention", attrs: { id: "due", date: value, ...attrs } });
const person = (id: string, name: string): ProseMirrorNode => ({ type: "userMention", attrs: { id: `mention-${id}`, userId: id, name, by: owner } });
const group = (id: string, name: string): ProseMirrorNode => ({ type: "userMention", attrs: { id: `mention-${id}`, groupId: id, name, by: owner } });
const body = (...content: ProseMirrorNode[]): ProseMirrorNode => ({ type: "doc", content: [{ type: "taskList", content }] });

async function seed(content = body(item([text("Do the work")]))) {
  const pageId = await admin.createPage(space, "Tasks");
  writeInitialContent(app.db, pageId, content);
  return pageId;
}

async function snapshot(device: TokenPair, limit = 100) {
  const page = mobilePersonalPageSchema.parse(ok(await post(device, "/snapshot", { limit })));
  const frames = page.changes.flatMap((entry) => (entry.op === "upsert" ? [entry.frame] : []));
  return { ...page, frames, generation: page.cursor.generation };
}

async function task(device: TokenPair, pageId: string, key?: string) {
  const replica = await snapshot(device);
  const frame = replica.frames.find((entry): entry is Task => entry.kind === "task" && entry.pageId === pageId && (!key || entry.value.key === key));
  if (!frame) throw new Error("Missing task");
  return { ...replica, frame };
}

const address = (frame: Task) => ({ id: frame.id, pageId: frame.pageId, key: frame.value.key });

function setDate(
  frame: Task,
  value: string | null,
  base: MobilePersonalCommand["base"] = { dueDate: frame.target!.fields.dueDate!.revision },
  deps: string[] = [],
) {
  return edit("task.setDueDate", { ...address(frame), date: value, timeZone: "Europe/Amsterdam" }, base, undefined, deps);
}

function assign(frame: Task, userIds: string[], groupIds: string[]) {
  return edit("task.setAssignees", { ...address(frame), userIds, groupIds }, { assignees: frame.target!.fields.assignees!.revision });
}

function command(type: TaskWrite, frame: Task) {
  return type === "task.setDueDate" ? setDate(frame, "2031-02-22") : assign(frame, [owner], []);
}

const stored = (id: string) => readContent(null, app.db, id);
const inline = (id: string) => stored(id).content![0]!.content![0]!.content![0]!.content!;
const taskItem = (doc: Y.Doc, index = 0) => (doc.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlElement).get(index) as Y.XmlElement;
const taskLine = (doc: Y.Doc) => taskItem(doc).get(0) as Y.XmlElement;

it.each(["owner", "editor", "commenter", "viewer", "guest", "removed grant"])("matches browser document edit access for %s", async (role) => {
  const pageId = await seed();
  const client = role === "owner" ? admin : await account("writer");
  const userId = await client.id();
  if (role === "guest") app.db.update(users).set({ role: "guest" }).where(eq(users.id, userId)).run();
  if (client !== admin) await share(pageId, userId);
  const device = await signIn(client);
  const source = await task(device, pageId);
  if (role === "commenter" || role === "viewer") await share(pageId, userId, role);
  if (role === "removed grant") ok(await admin.delete(`/api/pages/${pageId}/shares/${userId}`));

  const mayEdit = role === "owner" || role === "editor" || role === "guest";
  for (const type of ["task.setDueDate", "task.setAssignees"] as const) {
    const current = mayEdit ? await task(device, pageId) : source;
    const [result] = await submit(device, current.generation, command(type, current.frame));
    expect(result).toMatchObject(mayEdit ? { outcome: "applied" } : { outcome: "refused", reason: "no_permission" });
    const updated = type === "task.setDueDate" ? date("2031-02-22") : person(owner, "Boris");
    const web = await client.put(`/api/pages/${pageId}/content`, { content: body(item([text("Browser edit "), updated])) });
    expect(web.statusCode, web.body).toBe(mayEdit ? 200 : 404);
  }
  if (!mayEdit) expect(inline(pageId)).toEqual([text("Do the work")]);
});

it.each(["task.setDueDate", "task.setAssignees"] as const)("replays %s once and rechecks edit, lock and trash rights", async (type) => {
  const pageId = await seed();
  const editor = await account("writer");
  const userId = await editor.id();
  await share(pageId, userId);
  const device = await signIn(editor);
  const { frame, generation } = await task(device, pageId);
  const original = command(type, frame);
  const applied = await submit(device, generation, original);
  expect(applied[0]?.outcome).toBe("applied");
  const previous = stored(pageId);
  expect(await submit(device, generation, original)).toEqual(applied);
  expect(stored(pageId)).toEqual(previous);
  const duplicate = type === "task.setDueDate" ? setDate(frame, null) : assign(frame, [], []);
  expect((await submit(device, generation, { ...duplicate, id: original.id }))[0]).toMatchObject({ outcome: "refused", reason: "id_reused" });
  const fresh = command(type, (await task(device, pageId)).frame);
  app.db.update(pages).set({ locked: true }).where(eq(pages.id, pageId)).run();
  expect(await submit(device, generation, original, fresh)).toMatchObject([{ reason: "locked" }, { reason: "locked" }]);
  expect((await editor.put(`/api/pages/${pageId}/content`, { content: previous })).json().error).toBe("locked");
  app.db.update(pages).set({ locked: false, deletedAt: new Date() }).where(eq(pages.id, pageId)).run();
  expect(await submit(device, generation, original, { ...fresh, id: command(type, frame).id })).toMatchObject([
    { reason: "target_trashed" },
    { reason: "target_trashed" },
  ]);
  expect((await editor.put(`/api/pages/${pageId}/content`, { content: previous })).statusCode).toBe(404);
  app.db.update(pages).set({ deletedAt: null }).where(eq(pages.id, pageId)).run();
  ok(await admin.delete(`/api/pages/${pageId}/shares/${userId}`));
  expect(await submit(device, generation, original)).toMatchObject([{ reason: "no_permission" }]);
  expect(stored(pageId)).toEqual(previous);
});

it("requires a base for the exact task, field and device session", async () => {
  const id = await seed(body(item([text("First")]), item([text("Second")], "other")));
  const firstDevice = await signIn();
  const secondDevice = await signIn();
  const { generation, frame } = await task(firstDevice, id, "b:task");
  const other = (await task(firstDevice, id, "b:other")).frame;
  const signed = setDate(frame, "2031-02-22");
  const malformed = [
    setDate(frame, "2031-02-22", {}),
    setDate(frame, "2031-02-22", { dueDate: other.target!.fields.dueDate!.revision }),
    setDate(frame, "2031-02-22", { dueDate: frame.target!.fields.assignees!.revision }),
    setDate(frame, "2031-02-22", { dueDate: frame.target!.fields.dueDate!.revision, checked: frame.target!.fields.checked!.revision }),
    { ...signed, payload: { ...signed.payload, key: "b:other" } },
  ];
  expect(await submit(firstDevice, generation, ...malformed)).toMatchObject(malformed.map(() => ({ outcome: "refused", reason: "validation" })));
  expect(await submit(secondDevice, generation, signed)).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  const invalidDates = [
    { ...signed.payload, date: "2031-02-29" },
    { ...signed.payload, date: "2031-02-22T25:99" },
    { ...signed.payload, timeZone: undefined },
  ];
  for (const payload of invalidDates) {
    const response = await post(firstDevice, "/commands", { incarnation: generation, commands: [{ ...signed, payload }] });
    expect(response.statusCode, JSON.stringify(payload)).toBe(400);
  }
  const wrongZone = { ...signed, id: uuidAt(), payload: { ...signed.payload, timeZone: "Fr/Paris" } };
  expect(await submit(firstDevice, generation, wrongZone)).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  expect(inline(id)).toEqual([text("First")]);
});

it("withholds a stored outcome when the page ID belongs to a different incarnation of the page", async () => {
  const pageId = await seed();
  const device = await signIn();
  const source = await task(device, pageId);
  const write = setDate(source.frame, "2031-02-22");
  expect(await submit(device, source.generation, write)).toMatchObject([{ outcome: "applied" }]);
  // Model the restored metadata of a different page under the same ID.
  app.db
    .update(pages)
    .set({ createdAt: new Date(1) })
    .where(eq(pages.id, pageId))
    .run();
  expect(await submit(device, source.generation, write)).toMatchObject([{ outcome: "refused", reason: "target_deleted" }]);
});

it.each(["database", "template"] as const)("refuses a previously editable task in a %s", async (destination) => {
  const pageId = await seed();
  const device = await signIn();
  const source = await task(device, pageId);
  app.db
    .update(pages)
    .set(destination === "database" ? { kind: "database", pageType: null } : { template: true })
    .where(eq(pages.id, pageId))
    .run();
  expect(await submit(device, source.generation, setDate(source.frame, "2031-02-22"), assign(source.frame, [owner], []))).toMatchObject([
    { outcome: "refused", reason: "target_deleted" },
    { outcome: "refused", reason: "target_deleted" },
  ]);
  expect(inline(pageId)).toEqual([text("Do the work")]);
});

it("conflicts across two devices and sends the winning date and assignees in the other device's delta", async () => {
  const id = await seed();
  const first = await signIn();
  const second = await signIn();
  const a = await task(first, id);
  const b = await task(second, id);
  expect(await submit(first, a.generation, setDate(a.frame, "2031-02-22"))).toMatchObject([{ outcome: "applied" }]);
  expect(await submit(second, b.generation, setDate(b.frame, "2031-02-23"), assign(b.frame, [owner], []))).toMatchObject([
    { outcome: "conflicted", current: { fields: { dueDate: { value: "2031-02-22" }, assignees: { value: { userIds: [] } } } } },
    { outcome: "conflicted" },
  ]);
  const updated = await task(first, id);
  expect(await submit(first, a.generation, assign(updated.frame, [owner], []))).toMatchObject([{ outcome: "applied" }]);
  const delta = mobilePersonalPageSchema.parse(ok(await post(second, "/changes", { cursor: b.cursor, baseline: fingerprint(b.frames) })));
  expect(delta.changes).toMatchObject([
    { op: "remove" },
    { op: "upsert", frame: { id: b.frame.id, value: { date: "2031-02-22" }, assignees: { userIds: [owner] } } },
  ]);
});

it("refuses to edit through an obsolete rank when the task has a canonical block key", async () => {
  const id = await seed(body(item([text("First")]), item([text("Second")])));
  const device = await signIn();
  const old = await task(device, id, "i:0");
  await editContent(app.collab, app.db, id, (doc) => (doc.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlElement).delete(1, 1));
  expect(await submit(device, old.generation, setDate(old.frame, "2031-02-22"))).toMatchObject([{ outcome: "conflicted", current: { fields: {} } }]);
  expect(inline(id)).toEqual([text("First")]);
});

it.each(["marked line", "live edit", "rank reuse", "moved line", "split", "merged", "deleted", "history restore"])(
  "conflicts on a %s without replacing any content",
  async (change) => {
    const rank = change === "rank reuse";
    const first = item([text("Same task")], rank ? null : "task");
    const second = rank ? item([text("Same task")], null) : item([text("Another task")], "other");
    const original = body(first, second);
    const id = await seed(original);
    const device = await signIn();
    const before = await task(device, id, rank ? "i:0" : "b:task");
    const writes = [setDate(before.frame, "2031-02-22"), assign(before.frame, [owner], [])];
    if (change === "history restore") {
      recordSnapshot(app.db, id, { content: original, force: true });
      const { versions } = ok(await admin.get(`/api/pages/${id}/history`));
      ok(await admin.post(`/api/pages/${id}/history/${versions[0].id}/restore`));
    } else if (change === "live edit") {
      const connection = await app.collab.openDirectConnection(id, { userId: owner });
      try {
        app.collab.documents.get(id)!.transact(() => (taskLine(app.collab.documents.get(id)!).get(0) as Y.XmlText).insert(9, " from a browser"));
        expect(await submit(device, before.generation, ...writes)).toMatchObject([{ outcome: "conflicted" }, { outcome: "conflicted" }]);
        expect(readContent(app.collab, app.db, id).content?.[0]?.content?.[0]?.content?.[0]?.content?.[0]?.text).toBe("Same task from a browser");
      } finally {
        await connection.disconnect();
      }
      return;
    } else {
      await editContent(app.collab, app.db, id, (doc) => {
        const list = doc.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlElement;
        if (change === "moved line") {
          const moved = taskItem(doc).clone();
          list.delete(0, 1);
          list.push([moved]);
          return;
        }
        if (change === "rank reuse" || change === "deleted") {
          // With rank reuse the remaining item has the same rank, text and values as the removed one.
          list.delete(0, 1);
          return;
        }
        const run = taskLine(doc).get(0) as Y.XmlText;
        if (change === "split") {
          run.delete(4, 5);
          const tail = new Y.XmlElement("taskItem");
          const line = new Y.XmlElement("paragraph");
          const tailText = new Y.XmlText();
          tailText.insert(0, "task");
          line.insert(0, [tailText]);
          tail.insert(0, [line]);
          list.push([tail]);
        } else if (change === "merged") {
          const otherText = (taskItem(doc, 1).get(0) as Y.XmlElement).get(0) as Y.XmlText;
          run.insert(run.length, " " + otherText.toString());
          list.delete(1, 1);
        } else run.format(0, 4, { bold: {} });
      });
    }
    const current = stored(id);
    const outcomes = await submit(device, before.generation, ...writes);
    expect(outcomes).toMatchObject(
      writes.map(() => ({
        outcome: "conflicted",
        current: { fields: change === "deleted" ? {} : { dueDate: { value: null }, assignees: { value: { userIds: [], groupIds: [] } } } },
      })),
    );
    if (change === "deleted") {
      for (const outcome of outcomes) if (outcome.outcome === "conflicted") expect(outcome.current.fields).toEqual({});
    }
    expect(stored(id)).toEqual(current);
  },
);

it("validates the browser's user and group directories, including guest restrictions and replay", async () => {
  const pageId = await seed();
  const writer = await account("writer");
  const guest = await account("guest");
  const hidden = await account("hidden");
  const [writerId, guestId, hiddenId] = await Promise.all([writer.id(), guest.id(), hidden.id()]);
  app.db.update(users).set({ role: "guest" }).where(eq(users.id, guestId)).run();
  await share(pageId, writerId);
  await share(pageId, guestId);
  const groupId = ok(await admin.post("/api/admin/groups", { name: "Team" })).group.id as string;
  const device = await signIn(writer);
  const source = await task(device, pageId);
  expect(ok(await writer.get("/api/users")).users.map(({ id }: { id: string }) => id)).not.toContain(hiddenId);
  expect(ok(await writer.get("/api/groups")).groups).toContainEqual(expect.objectContaining({ id: groupId }));
  const invalid = [
    assign(source.frame, ["unknown"], []),
    assign(source.frame, [hiddenId], []),
    assign(source.frame, [], ["unknown"]),
    assign(source.frame, [owner, hiddenId], [groupId]),
  ];
  expect(await submit(device, source.generation, ...invalid)).toMatchObject(invalid.map(() => ({ outcome: "refused", reason: "validation" })));
  expect(inline(pageId)).toEqual([text("Do the work")]);
  const guestDevice = await signIn(guest);
  const guestSource = await task(guestDevice, pageId);
  expect((await guest.get("/api/groups")).statusCode).toBe(403);
  expect(await submit(guestDevice, guestSource.generation, assign(guestSource.frame, [], [groupId]), assign(guestSource.frame, [hiddenId], []))).toMatchObject([
    { outcome: "refused", reason: "validation" },
    { outcome: "refused", reason: "validation" },
  ]);
  const valid = assign(source.frame, [owner], [groupId]);
  const applied = await submit(device, source.generation, valid);
  expect(applied).toMatchObject([{ outcome: "applied" }]);
  ok(await admin.delete(`/api/admin/groups/${groupId}`));
  expect(await submit(device, source.generation, valid)).toEqual(applied);
  const current = await task(device, pageId);
  app.db.update(users).set({ disabled: true }).where(eq(users.id, guestId)).run();
  expect(await submit(device, source.generation, assign(current.frame, [guestId], []))).toMatchObject([{ outcome: "refused", reason: "validation" }]);
});

it("includes explicit IDs for readable tasks and redacts names when directory visibility changes", async () => {
  const guest = await account("guest");
  const hidden = await account("hidden");
  const guestId = await guest.id();
  const hiddenId = await hidden.id();
  const groupId = ok(await admin.post("/api/admin/groups", { name: "Private group label" })).group.id as string;
  app.db.update(users).set({ role: "guest" }).where(eq(users.id, guestId)).run();
  const pageId = await seed(body(item([text("Work "), person(hiddenId, "Private person label"), group(groupId, "Private group label")])));
  await share(pageId, guestId);
  await share(pageId, hiddenId, "viewer");
  const device = await signIn(guest);
  const before = await task(device, pageId);
  expect(before.frame.value.text).toBe("Work @Private person label");
  expect(before.frame.assignees).toEqual({ userIds: [hiddenId], groupIds: [groupId] });
  ok(await admin.delete(`/api/pages/${pageId}/shares/${hiddenId}`));
  const delta = mobilePersonalPageSchema.parse(ok(await post(device, "/changes", { cursor: before.cursor, baseline: fingerprint(before.frames) })));
  expect(delta.changes).toContainEqual(
    expect.objectContaining({ op: "upsert", frame: expect.objectContaining({ value: expect.objectContaining({ text: "Work" }) }) }),
  );
  expect(JSON.stringify(delta)).not.toContain("Private person label");
  expect(JSON.stringify(delta)).not.toContain("Private group label");
  const current = await task(device, pageId);
  const check = edit(
    "task.check",
    { ...address(current.frame), text: current.frame.value.text, checked: true },
    { checked: current.frame.target!.fields.checked!.revision },
  );
  expect(await submit(device, current.generation, check)).toMatchObject([{ outcome: "applied" }]);
});

it("invalidates a staged page if a hidden name was visible at its cutoff", async () => {
  const guest = await account("guest");
  const subject = await account("subject");
  const guestId = await guest.id();
  const subjectId = await subject.id();
  app.db.update(users).set({ role: "guest" }).where(eq(users.id, guestId)).run();
  const pageId = await seed(body(item([text("First")]), item([text("Second "), person(subjectId, "Private label")], "other")));
  await share(pageId, guestId);
  await share(pageId, subjectId, "viewer");
  const device = await signIn(guest);
  const first = await snapshot(device, 1);
  expect(first.more).toBe(true);
  ok(await admin.delete(`/api/pages/${pageId}/shares/${subjectId}`));
  const response = await post(device, "/snapshot", { cursor: first.cursor, limit: 1 });
  expect(response.statusCode).toBe(409);
  expect(response.json()).toMatchObject({ error: "personal_reset", reason: "access_changed" });
  expect(response.body).not.toContain("Private label");
});

it("keeps unchanged mentions and unrelated inline bytes and notifies only newly mentioned readers", async () => {
  const kept = await account("kept");
  const added = await account("added");
  const removed = await account("removed");
  const outsider = await account("outsider");
  const [keptId, addedId, removedId, outsiderId] = await Promise.all([kept.id(), added.id(), removed.id(), outsider.id()]);
  const mark = { type: "text", text: "Styled", marks: [{ type: "bold" }, { type: "link", attrs: { ...LINK_DEFAULTS, href: "https://example.test/a" } }] };
  const unknown = { type: "futureInline", attrs: { version: 3, data: ["x", 2] } };
  const link = { type: "pageMention", attrs: { pageId: "elsewhere", title: "Keep me" } };
  const keptNode = person(keptId, "kept");
  const dateNode = date("2031-02-01");
  const original = [mark, unknown, keptNode, person(removedId, "removed"), link, dateNode];
  const pageId = await seed(body(item(original)));
  for (const id of [keptId, addedId, removedId]) await share(pageId, id, "viewer");
  const team = ok(await admin.post("/api/admin/groups", { name: "New team" })).group.id as string;
  ok(await admin.put(`/api/admin/groups/${team}/members`, { userId: addedId }));
  ok(await admin.put(`/api/admin/groups/${team}/members`, { userId: outsiderId }));
  await app.collab.storeHooks.onStored?.(pageId, stored(pageId));
  const notes = async (client: Client) => ok(await client.get("/api/comments/notifications")).notifications;
  await vi.waitFor(async () => expect(await notes(kept)).toHaveLength(1));

  const device = await signIn();
  const source = await task(device, pageId);
  const write = assign(source.frame, [keptId, outsiderId, owner, outsiderId], [team]);
  const [result] = await submit(device, source.generation, write);
  expect(result).toMatchObject({
    outcome: "applied",
    target: { fields: { assignees: { value: { userIds: [keptId, outsiderId, owner].sort(), groupIds: [team] } } } },
  });
  expect(
    inline(pageId)
      .slice(0, 5)
      .map((node) => JSON.stringify(node)),
  ).toEqual([mark, unknown, keptNode, link, dateNode].map((node) => JSON.stringify(node)));
  const mine = async (client: Client) => ok(await client.get("/api/tasks?mine=1")).tasks;
  expect(await mine(kept)).toHaveLength(1);
  expect(await mine(added)).toHaveLength(1);
  expect(await mine(removed)).toHaveLength(0);
  expect(await mine(outsider)).toHaveLength(0);
  await vi.waitFor(async () => expect(await notes(added)).toHaveLength(1));
  expect(await notes(kept)).toHaveLength(1);
  expect(await notes(removed)).toHaveLength(1);
  expect(await notes(outsider)).toHaveLength(0);
  expect(await notes(admin)).toHaveLength(0);
  const recipients = app.db.select({ userId: pageMentions.userId }).from(pageMentions).where(eq(pageMentions.pageId, pageId)).all();
  expect(recipients.map(({ userId }) => userId).sort()).toEqual([addedId, keptId, removedId].sort());
  expect(await submit(device, source.generation, write)).toEqual([result]);
  expect(await notes(added)).toHaveLength(1);
  const current = await task(device, pageId);
  expect(await submit(device, source.generation, assign(current.frame, [], []))).toMatchObject([
    { outcome: "applied", target: { fields: { assignees: { value: { groupIds: [], userIds: [] } } } } },
  ]);
  expect(await mine(added)).toHaveLength(0);
  expect(await notes(added)).toHaveLength(1);
});

it("reschedules and clears a reminder in the editing device's zone across DST", async () => {
  vi.stubEnv("TZ", "UTC");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const recipient = await account("reminder-owner");
  const recipientId = await recipient.id();
  const pageId = await seed(
    body(
      item([
        text("Remember "),
        date("2031-04-05", { remindAt: "2031-04-03T20:00:00.000Z", remindUser: recipientId, reminder: 1440, unknown: "keep" }),
        { type: "mathInline", attrs: { latex: "x+y" } },
      ]),
    ),
  );
  await share(pageId, recipientId, "viewer");
  const device = await signIn();
  const reminder = () => app.db.select().from(reminders).where(eq(reminders.pageId, pageId)).get();
  const original = reminder()!;
  app.db.update(reminders).set({ dismissedAt: new Date(), notifiedAt: new Date() }).where(eq(reminders.id, original.id)).run();
  const cases = [
    ["2031-04-06", "2031-04-04T21:00:00.000Z", 1440],
    ["2031-04-06T02:30", "2031-04-05T13:30:00.000Z", 0],
    ["2031-09-28T02:30", "2031-09-27T14:30:00.000Z", 0],
    ["2031-09-28", "2031-09-27T20:00:00.000Z", 0],
  ] as const;
  const setAucklandDate = (frame: Task, value: string) =>
    edit("task.setDueDate", { ...address(frame), date: value, timeZone: "Pacific/Auckland" }, { dueDate: frame.target!.fields.dueDate!.revision });
  // Exercise an unsupported timed offset on switching from day-only.
  const source = await task(device, pageId);
  expect(await submit(device, source.generation, setAucklandDate(source.frame, cases[0][0]))).toMatchObject([{ outcome: "applied" }]);
  expect(reminder()).toMatchObject({ id: original.id, remindAt: new Date(cases[0][1]), notifiedAt: null, dismissedAt: null, userId: recipientId });
  await editContent(app.collab, app.db, pageId, (doc) => {
    (taskLine(doc).get(1) as Y.XmlElement).setAttribute("reminder", 2880 as unknown as string);
  });
  for (const [value, instant, offset] of cases.slice(1)) {
    const current = await task(device, pageId);
    expect(await submit(device, current.generation, setAucklandDate(current.frame, value))).toMatchObject([{ outcome: "applied" }]);
    expect(reminder()).toMatchObject({ id: original.id, date: value, remindAt: new Date(instant), userId: recipientId });
    expect(inline(pageId)[1]?.attrs).toMatchObject({ id: "due", remindUser: recipientId, reminder: offset, remindAt: instant, unknown: "keep" });
    expect(inline(pageId)[2]).toEqual({ type: "mathInline", attrs: { latex: "x+y" } });
  }
  const current = await task(device, pageId);
  expect(await submit(device, current.generation, setDate(current.frame, null))).toMatchObject([
    { outcome: "applied", target: { fields: { dueDate: { value: null } } } },
  ]);
  expect(reminder()).toBeUndefined();
  expect(inline(pageId)).toEqual([text("Remember "), { type: "mathInline", attrs: { latex: "x+y" } }]);
});

it("drops orphaned reminder attributes when setting a date", async () => {
  const pageId = await seed(body(item([date("2031-02-01", { reminder: 30, remindAt: "2031-02-01T10:00:00.000Z", remindUser: "", unknown: "keep" })])));
  const device = await signIn();
  const { generation, frame } = await task(device, pageId);
  expect(await submit(device, generation, setDate(frame, "2031-02-22T15:00"))).toMatchObject([{ outcome: "applied" }]);
  expect(inline(pageId)).toEqual([date("2031-02-22T15:00", { unknown: "keep" })]);
  expect(app.db.select().from(reminders).where(eq(reminders.pageId, pageId)).all()).toEqual([]);
});

it.each(["userId", "groupId"] as const)("keeps the other ID and the existing node when a combined mention drops its %s", async (removed) => {
  const groupId = ok(await admin.post("/api/admin/groups", { name: "Team" })).group.id as string;
  const attrs = { id: "combined", userId: owner, groupId, name: "Team", by: owner, unknown: "keep" };
  const pageId = await seed(body(item([text("Work "), { type: "userMention", attrs }])));
  const device = await signIn();
  const { generation, frame } = await task(device, pageId);
  const next = assign(frame, removed === "userId" ? [] : [owner], removed === "groupId" ? [] : [groupId]);
  expect(await submit(device, generation, next)).toMatchObject([{ outcome: "applied" }]);
  const { [removed]: _removed, ...kept } = attrs;
  expect(inline(pageId)).toEqual([text("Work "), { type: "userMention", attrs: kept }]);
});

it("writes one mention for each distinct requested user or group", async () => {
  const groupId = ok(await admin.post("/api/admin/groups", { name: "Team" })).group.id as string;
  const pageId = await seed();
  const device = await signIn();
  const { generation, frame } = await task(device, pageId);
  expect(await submit(device, generation, assign(frame, [owner, owner], [groupId, groupId]))).toMatchObject([{ outcome: "applied" }]);
  const mentions = inline(pageId).filter(({ type }) => type === "userMention");
  expect(mentions).toHaveLength(2);
  expect(mentions.map(({ attrs }) => [attrs?.userId, attrs?.groupId])).toEqual([[owner, undefined], [undefined, groupId]]);
});

it("refreshes the completion timestamp when a device explicitly checks a completed task", async () => {
  const pageId = await seed();
  const device = await signIn();
  const check = ({ frame }: Awaited<ReturnType<typeof task>>) =>
    edit("task.check", { ...address(frame), text: frame.value.text, checked: true }, { checked: frame.target!.fields.checked!.revision });
  const first = await task(device, pageId);
  expect(await submit(device, first.generation, check(first))).toMatchObject([{ outcome: "applied" }]);
  const previous = new Date(Date.now() - 86_400_000);
  app.db.update(pageTasks).set({ checkedAt: previous }).where(eq(pageTasks.pageId, pageId)).run();

  const completed = await task(device, pageId);
  expect(completed.frame.value.checkedAt).toBe(previous.toISOString());
  expect(await submit(device, completed.generation, check(completed))).toMatchObject([{ outcome: "applied" }]);
  expect(Date.parse((await task(device, pageId)).frame.value.checkedAt!)).toBeGreaterThan(previous.getTime());
});

it("keeps the first-date browser rule when a task line contains several dates", async () => {
  const first = date("2031-01-01");
  const second = date("2032-01-01", { id: "another" });
  const pageId = await seed(body(item([text("Two dates "), first, text(" or "), second])));
  const device = await signIn();
  const source = await task(device, pageId);
  expect(await submit(device, source.generation, setDate(source.frame, null))).toMatchObject([
    { outcome: "applied", target: { fields: { dueDate: { value: "2032-01-01" } } } },
  ]);
  expect(inline(pageId)).toEqual([text("Two dates "), text(" or "), second]);
});

it.each(["check then date", "date then check"])("orders repeating tasks for %s and conflicts without the dependent base", async (order) => {
  const pageId = await seed(body(item([text("Repeat "), date("2031-03-01")], "task", { repeat: "1d" })));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  const check = (base: MobilePersonalCommand["base"], dependsOn: string[] = []) =>
    edit("task.check", { ...address(frame), text: frame.value.text, checked: true, today: "2031-03-01" }, base, undefined, dependsOn);
  const sourceCheck = check({ checked: frame.target!.fields.checked!.revision });
  const sourceDate = setDate(frame, "2031-03-12");
  if (order === "check then date") {
    const after = setDate(frame, "2031-03-12", { dueDate: { commandId: sourceCheck.id } }, [sourceCheck.id]);
    expect(await submit(device, generation, after, sourceDate, sourceCheck)).toMatchObject([
      { outcome: "applied" },
      { outcome: "conflicted" },
      { outcome: "applied" },
    ]);
  } else {
    const after = check({ checked: { commandId: sourceDate.id } }, [sourceDate.id]);
    expect(await submit(device, generation, sourceDate, sourceCheck, after)).toMatchObject([
      { outcome: "applied" },
      { outcome: "conflicted" },
      { outcome: "applied" },
    ]);
  }
  const attrs = stored(pageId).content![0]!.content![0]!.attrs!;
  expect(attrs).toMatchObject({ repeat: "1d", checked: true, repeatAt: order === "check then date" ? "2031-03-02" : "2031-03-13" });
  expect(inline(pageId).find((node) => node.type === "dateMention")?.attrs?.date).toBe("2031-03-12");
  const rejected = setDate(frame, "2032-01-01");
  const blocked = check({ checked: { commandId: rejected.id } }, [rejected.id]);
  expect(await submit(device, generation, rejected, blocked)).toMatchObject([{ outcome: "conflicted" }, { outcome: "blocked", reason: "dependency_failed" }]);
});

it("updates the live Yjs room and leaves other lines and their identities untouched", async () => {
  const id = await seed(body(item([text("First")]), item([text("Second")], "other")));
  const device = await signIn();
  const first = await task(device, id, "b:task");
  const second = first.frames.find((entry): entry is Task => entry.kind === "task" && entry.value.key === "b:other")!;
  const live = await app.collab.openDirectConnection(id, { userId: owner });
  try {
    expect(await submit(device, first.generation, setDate(first.frame, "2031-02-22"), assign(second, [owner], []))).toMatchObject([
      { outcome: "applied" },
      { outcome: "applied" },
    ]);
    const active = readContent(app.collab, app.db, id);
    expect(active).toEqual(stored(id));
    expect(active.content?.[0]?.content?.[0]?.content?.[0]?.content).toContainEqual(
      expect.objectContaining({ type: "dateMention", attrs: expect.objectContaining({ date: "2031-02-22" }) }),
    );
    expect(active.content?.[0]?.content?.[1]?.content?.[0]?.content).toContainEqual(
      expect.objectContaining({ type: "userMention", attrs: expect.objectContaining({ userId: owner }) }),
    );
  } finally {
    await live.disconnect();
  }
});

it("keeps the task stream consumable by the pre-edit iPad parser", async () => {
  const pageId = await seed();
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  expect(await submit(device, generation, assign(frame, [owner], []))).toMatchObject([{ outcome: "applied" }]);
  // Both main and A01a parse the task as a stripping object with an open field map.
  const legacyTaskFrame = z.object({
    kind: z.literal("task"),
    id: z.string(),
    pageId: z.string(),
    fingerprint: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    value: z.object({
      pageId: z.string(),
      pageTitle: z.string(),
      pageIcon: z.string().nullable(),
      workspaceId: z.string(),
      key: z.string(),
      text: z.string(),
      checked: z.boolean(),
      date: z.string().nullable(),
      mentionsMe: z.boolean(),
      repeat: z.string().nullable(),
      checkedAt: z.string().nullable(),
      canEdit: z.boolean(),
    }),
    target: z
      .strictObject({
        id: z.string(),
        revision: z.string(),
        fields: z.record(z.string(), z.strictObject({ revision: z.string(), value: z.json() })),
      })
      .nullable(),
  });
  const updated = (await task(device, pageId)).frame;
  const legacy = legacyTaskFrame.parse(updated);
  expect(legacy).toEqual({ kind: updated.kind, id: updated.id, pageId, value: updated.value, fingerprint: updated.fingerprint, target: updated.target });
  const check = edit("task.check", { ...address(updated), text: legacy.value.text, checked: true }, { checked: legacy.target!.fields.checked!.revision });
  expect(await submit(device, generation, check)).toMatchObject([{ outcome: "applied" }]);
});

it("takes a tick from a device whose clock is far ahead as one of the server's day, with the rest of its batch", async () => {
  const pageId = await seed(body(item([text("Water")], "water", { repeat: "1d" }), item([text("Do the work")])));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId, "b:water");
  const { frame: other } = await task(device, pageId, "b:task");
  const ahead = edit(
    "task.check",
    { ...address(frame), text: frame.value.text, checked: true, today: "2036-01-01" },
    { checked: frame.target!.fields.checked!.revision },
  );
  const days = [dayString(new Date())];
  expect(await submit(device, generation, ahead, setDate(other, "2031-02-22"))).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
  days.push(dayString(new Date()));
  const attrs = stored(pageId).content![0]!.content![0]!.attrs!;
  expect(attrs).toMatchObject({ repeat: "1d", checked: true });
  // The day after today's, whichever side of midnight the tick was on.
  expect(days.map((day) => shiftDate(day, 1))).toContain(attrs.repeatAt);
});
