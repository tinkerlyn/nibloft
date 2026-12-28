import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import {
  mobileCommandResultsSchema,
  mobilePersonalPageSchema,
  mobileTaskAssigneeDirectorySchema,
  type MobilePersonalCommand,
  type MobilePersonalFrame,
} from "@nibloft/shared";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { CONTENT_FIELD, editContent, readContent, writeInitialContent, type ProseMirrorNode } from "../src/collab.js";
import { pageSnapshots, pages, users } from "../src/db/schema.js";
import { createRevisions } from "../src/mobile/commands/revisions.js";
import { deviceSessions } from "../src/mobile/sessions/schema.js";
import { canonicalPayloadHash } from "../src/page-creation.js";
import { refreshPageTasks } from "../src/tasks.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { edit, fingerprint, prefix } from "./mobile-personal-test-helpers.js";
import { bearer, signInDevice, type TokenPair } from "./mobile-session-helpers.js";

type Task = Extract<MobilePersonalFrame, { kind: "task" }>;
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

const text = (value: string): ProseMirrorNode => ({ type: "text", text: value });
const person = (id: string, name: string): ProseMirrorNode => ({ type: "userMention", attrs: { id: `mention-${id}`, userId: id, name, by: owner } });
const dateNode = (value: string, attrs: Record<string, unknown> = {}): ProseMirrorNode => ({
  type: "dateMention",
  attrs: { id: "due", date: value, ...attrs },
});
function item(content: ProseMirrorNode[], blockId: string | null = "task", attrs: Record<string, unknown> = {}): ProseMirrorNode {
  return { type: "taskItem", attrs: { blockId, checked: false, ...attrs }, content: [{ type: "paragraph", content }] };
}
const body = (...content: ProseMirrorNode[]): ProseMirrorNode => ({ type: "doc", content: [{ type: "taskList", content }] });
async function seed(content: ProseMirrorNode) {
  const pageId = await admin.createPage(space, "Tasks");
  writeInitialContent(app.db, pageId, content);
  return pageId;
}
async function snapshot(device: TokenPair) {
  const page = mobilePersonalPageSchema.parse(ok(await post(device, "/snapshot", { limit: 100 })));
  const frames = page.changes.flatMap((entry) => (entry.op === "upsert" ? [entry.frame] : []));
  return { frames, generation: page.cursor.generation };
}
async function task(device: TokenPair, pageId: string) {
  const replica = await snapshot(device);
  const frame = replica.frames.find((entry): entry is Task => entry.kind === "task" && entry.pageId === pageId);
  if (!frame) throw new Error("Missing task");
  return { ...replica, frame };
}
const address = (frame: Task) => ({ id: frame.id, pageId: frame.pageId, key: frame.value.key });
const setDate = (frame: Task, date: string | null, timeZone = "Europe/Amsterdam") =>
  edit("task.setDueDate", { ...address(frame), date, timeZone }, { dueDate: frame.target!.fields.dueDate!.revision });
const assign = (frame: Task, userIds: string[], groupIds: string[] = []) =>
  edit("task.setAssignees", { ...address(frame), userIds, groupIds }, { assignees: frame.target!.fields.assignees!.revision });
const stored = (id: string) => readContent(null, app.db, id);
const inline = (id: string) => stored(id).content![0]!.content![0]!.content![0]!.content!;
const mentionIds = (id: string) => inline(id).flatMap((node) => (node.type === "userMention" ? [node.attrs!.userId as string] : []));
const directoryRoute = (pageId: string) => `${prefix}/tasks/assignees?pageId=${encodeURIComponent(pageId)}`;
const readDirectory = (device: TokenPair, pageId: string, etag?: string) =>
  anon.request("GET", directoryRoute(pageId), undefined, { ...bearer(device.access_token), ...(etag && { "if-none-match": etag }) });
const directory = (response: LightMyRequestResponse) => mobileTaskAssigneeDirectorySchema.parse(ok(response));

it("P1 keeps an existing assignee outside the device user's directory when adding another", async () => {
  const writer = await account("writer");
  const hidden = await account("hidden");
  const [writerId, hiddenId] = await Promise.all([writer.id(), hidden.id()]);
  const pageId = await seed(body(item([text("Ship it "), person(hiddenId, "Hidden Person")])));
  await share(pageId, writerId);
  expect(ok(await writer.get("/api/users")).users.map(({ id }: { id: string }) => id)).not.toContain(hiddenId);
  const device = await signIn(writer);
  const { frame, generation } = await task(device, pageId);
  expect(frame.assignees).toEqual({ userIds: [hiddenId], groupIds: [] });
  const original = JSON.stringify(inline(pageId)[1]);
  const [keep] = await submit(device, generation, assign(frame, [hiddenId, owner]));
  expect(keep, "adding an assignee while keeping an existing one should be possible").toMatchObject({ outcome: "applied" });
  expect(mentionIds(pageId)).toEqual([hiddenId, owner]);
  expect(JSON.stringify(inline(pageId)[1])).toBe(original);
});

it("P1b removes a hidden assignee only when a fresh replacement omits that ID", async () => {
  const writer = await account("writer");
  const hidden = await account("hidden");
  const [writerId, hiddenId] = await Promise.all([writer.id(), hidden.id()]);
  const pageId = await seed(body(item([text("Ship it "), person(hiddenId, "Hidden Person")])));
  await share(pageId, writerId);
  const device = await signIn(writer);
  const { frame, generation } = await task(device, pageId);
  const [keep] = await submit(device, generation, assign(frame, [hiddenId, owner]));
  expect(await submit(device, generation, assign(frame, [owner]))).toMatchObject([{ outcome: "conflicted" }]);
  const current = await task(device, pageId);
  const [drop] = await submit(device, generation, assign(current.frame, [owner]));
  expect({ keep: keep!.outcome, drop: drop!.outcome, after: mentionIds(pageId) }).toEqual({ keep: "applied", drop: "applied", after: [owner] });
});

// P2: a disabled assignee cannot be kept either.
it("P2 keeps a disabled assignee when the device adds another person", async () => {
  const gone = await account("gone");
  const goneId = await gone.id();
  const pageId = await seed(body(item([text("Ship it "), person(goneId, "Gone")])));
  app.db.update(users).set({ disabled: true }).where(eq(users.id, goneId)).run();
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  const [result] = await submit(device, generation, assign(frame, [goneId, owner]));
  expect(result, "keeping a disabled assignee").toMatchObject({ outcome: "applied" });
});

it("P3 replays an applied assignment as applied after the assignee left the directory", async () => {
  const other = await account("other");
  const otherId = await other.id();
  const pageId = await seed(body(item([text("Ship it")])));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  const write = assign(frame, [otherId]);
  const [first] = await submit(device, generation, write);
  expect(first!.outcome).toBe("applied");
  app.db.update(users).set({ disabled: true }).where(eq(users.id, otherId)).run();
  const [replay] = await submit(device, generation, write);
  expect(mentionIds(pageId)).toEqual([otherId]);
  expect(replay).toEqual(first);
});

it.each(["due date", "check"])("P4 records a %s version authored by the device user when no room is open", async (change) => {
  const pageId = await seed(body(item([text("Ship it")])));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  const before = app.db.select().from(pageSnapshots).where(eq(pageSnapshots.pageId, pageId)).all();
  const command =
    change === "due date"
      ? setDate(frame, "2031-02-22")
      : edit("task.check", { ...address(frame), text: frame.value.text, checked: true }, { checked: frame.target!.fields.checked!.revision });
  expect(await submit(device, generation, command)).toMatchObject([{ outcome: "applied" }]);
  const after = app.db.select().from(pageSnapshots).where(eq(pageSnapshots.pageId, pageId)).all();
  const page = app.db.select({ updatedBy: pages.updatedBy }).from(pages).where(eq(pages.id, pageId)).get();
  expect(page?.updatedBy).toBe(owner);
  const authored = after.filter((s) => !before.some((b) => b.id === s.id) && (s.authors as string[]).includes(owner));
  expect(authored).toHaveLength(1);
  expect(authored[0]!.content).toEqual(stored(pageId));
});

it("P4b attributes the device write to the device user when a browser room is open", async () => {
  const pageId = await seed(body(item([text("Ship it")]), item([text("Other")], "other")));
  const browserUser = await account("browser");
  const browserId = await browserUser.id();
  await share(pageId, browserId);
  const device = await signIn();
  const connection = await app.collab.openDirectConnection(pageId, { userId: browserId });
  const origins: unknown[] = [];
  app.collab.documents.get(pageId)!.on("update", (_update: Uint8Array, origin: unknown) => origins.push(origin));
  try {
    // The browser user edits a different line first.
    await connection.transact((doc) => {
      const list = doc.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlElement;
      const line = (list.get(1) as Y.XmlElement).get(0) as Y.XmlElement;
      (line.get(0) as Y.XmlText).insert(0, "Browser ");
    });
    const current = await task(device, pageId);
    expect(await submit(device, current.generation, setDate(current.frame, "2031-02-22"))).toMatchObject([{ outcome: "applied" }]);
    expect(origins).toContainEqual({ source: "local", skipStoreHooks: true });
    expect(readContent(app.collab, app.db, pageId)).toEqual(stored(pageId));
    await app.collab.debouncer.executeNow(`onStoreDocument-${pageId}`);
  } finally {
    await connection.disconnect();
  }
  const page = app.db.select({ updatedBy: pages.updatedBy }).from(pages).where(eq(pages.id, pageId)).get();
  const snaps = app.db.select().from(pageSnapshots).where(eq(pageSnapshots.pageId, pageId)).all();
  const authored = snaps.filter(({ authors }) => authors.includes(owner));
  expect(authored).toHaveLength(1);
  expect(authored[0]!.authors).toEqual(expect.arrayContaining([owner, browserId]));
  expect(authored[0]!.content).toEqual(stored(pageId));
  expect(page?.updatedBy).toBe(owner);
});

// P5: a browser edit to the same line made before the device write, delivered after it, survives.
it("P5 merges a concurrent in-flight browser edit to the same line", async () => {
  const pageId = await seed(body(item([text("Ship it")])));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  // A browser replica made from the stored state, edited offline.
  const browser = new Y.Doc();
  const state = app.db.select({ state: pages.contentState }).from(pages).where(eq(pages.id, pageId)).get()!.state!;
  Y.applyUpdate(browser, state);
  const vector = Y.encodeStateVector(browser);
  const run = (((browser.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText;
  run.insert(7, " today");
  const browserUpdate = Y.encodeStateAsUpdate(browser, vector);
  expect(await submit(device, generation, setDate(frame, "2031-02-22"), assign(frame, [owner]))).toMatchObject([
    { outcome: "applied" },
    { outcome: "conflicted" },
  ]);
  // The browser's update arrives now, through a room.
  const connection = await app.collab.openDirectConnection(pageId, { userId: owner });
  try {
    await connection.transact((doc) => Y.applyUpdate(doc, browserUpdate));
  } finally {
    await connection.disconnect();
  }
  const line = inline(pageId);
  expect(line.map((n) => (n.type === "text" ? n.text : n.type))).toEqual(["Ship it today", " ", "dateMention", " "]);
  expect(line.some((n) => n.type === "dateMention" && n.attrs?.date === "2031-02-22")).toBe(true);
  expect(JSON.stringify(line)).toContain("Ship it today");
});

// P6: clearing a date that is not there writes nothing.
it("P6 clears a missing date without a write", async () => {
  const pageId = await seed(body(item([text("Ship it")])));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  const save = vi.spyOn(app.collab, "storeDocument");
  const before = app.db.select({ state: pages.contentState, updatedAt: pages.updatedAt }).from(pages).where(eq(pages.id, pageId)).get()!;
  expect(await submit(device, generation, setDate(frame, null))).toMatchObject([{ outcome: "applied", target: { fields: { dueDate: { value: null } } } }]);
  const after = app.db.select({ state: pages.contentState, updatedAt: pages.updatedAt }).from(pages).where(eq(pages.id, pageId)).get()!;
  expect(Buffer.from(after.state!).equals(Buffer.from(before.state!))).toBe(true);
  expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
  expect(save).not.toHaveBeenCalled();
});

// P7: a completed repeating task keeps its scheduled reopening day after a date change.
it("P7 keeps repeatAt on a completed repeat when the date changes", async () => {
  const pageId = await seed(body(item([text("Water plants "), dateNode("2031-02-01")], "task", { repeat: "1d" })));
  const device = await signIn();
  const open = await task(device, pageId);
  const check = edit(
    "task.check",
    { ...address(open.frame), text: open.frame.value.text, checked: true, today: "2031-01-15" },
    { checked: open.frame.target!.fields.checked!.revision },
  );
  expect(await submit(device, open.generation, check)).toMatchObject([{ outcome: "applied" }]);
  const done = await task(device, pageId);
  expect(await submit(device, done.generation, setDate(done.frame, "2031-03-01"))).toMatchObject([{ outcome: "applied" }]);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, app.db.select({ state: pages.contentState }).from(pages).where(eq(pages.id, pageId)).get()!.state!);
  const element = (doc.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlElement;
  expect(element.getAttributes()).toMatchObject({ checked: true, repeat: "1d", repeatAt: "2031-02-02" });
});

it("P8 conflicts with a signed legacy task base and omits bases without a line index", async () => {
  const pageId = await seed(body(item([text("Ship it")])));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  const sessionId = app.db.select({ id: deviceSessions.id }).from(deviceSessions).get()!.id;
  const revisions = createRevisions({ userId: owner, sessionId, incarnation: generation }, app.config.appSecret);
  const target = frame.target!;
  const [clock, created] = target.fields.checked!.revision.split(".");
  const oldHash = canonicalPayloadHash([false, ["task", frame.value.text, 0, null, null]]);
  const old = revisions.reissue({ ...target, fields: { checked: { value: false, revision: `${clock}.${created}.${oldHash}.00` } } });
  app.db.run(sql`DELETE FROM mobile_personal_task_lines WHERE page_id = ${pageId}`);
  expect((await task(device, pageId)).frame).toMatchObject({ target: null, value: { text: "Ship it", canEdit: false } });
  app.db.run(sql`INSERT OR IGNORE INTO page_tasks_stale (page_id) VALUES (${pageId})`);
  expect((await task(device, pageId)).frame.target).toEqual(target);
  const check = edit("task.check", { ...address(frame), text: frame.value.text, checked: true }, { checked: old.fields.checked!.revision });
  const [result] = await submit(device, generation, check);
  expect(result).toMatchObject({ outcome: "conflicted", current: target });
});

it("keeps all edit bases stale after a browser checks and reopens the same task", async () => {
  const pageId = await seed(body(item([text("Ship it")], "task", { repeat: "1d" })));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  const before = stored(pageId);
  const browser = { pageId, key: frame.value.key, text: frame.value.text };
  ok(await admin.post("/api/tasks/check", { ...browser, checked: true }));
  ok(await admin.post("/api/tasks/check", { ...browser, checked: false }));
  expect(stored(pageId)).toEqual(before);
  const check = edit("task.check", { ...address(frame), text: frame.value.text, checked: true }, { checked: frame.target!.fields.checked!.revision });
  const { frame: refreshed } = await task(device, pageId);
  const results = await submit(device, generation, check, setDate(frame, "2031-02-22"), assign(frame, [owner]));
  expect(results).toMatchObject(Array.from({ length: 3 }, () => ({ outcome: "conflicted", current: refreshed.target })));
  expect(stored(pageId)).toEqual(before);
});

it("refreshes the cursor when a browser re-creates an identical task line", async () => {
  const pageId = await seed(body(item([text("Ship it"), dateNode("2031-02-01")])));
  const device = await signIn();
  const first = mobilePersonalPageSchema.parse(ok(await post(device, "/snapshot", { limit: 100 })));
  const frames = first.changes.flatMap((entry) => (entry.op === "upsert" ? [entry.frame] : []));
  const before = frames.find((entry): entry is Task => entry.kind === "task" && entry.pageId === pageId)!;
  const baseline = fingerprint(frames);
  const poll = async () => mobilePersonalPageSchema.parse(ok(await post(device, "/changes", { cursor: first.cursor, baseline, limit: 100 })));
  expect(await poll()).toMatchObject({ changes: [], cursor: first.cursor });

  const json = stored(pageId);
  await editContent(app.collab, app.db, pageId, (doc) => {
    const list = doc.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlElement;
    const item = list.get(0) as Y.XmlElement;
    const line = item.get(0) as Y.XmlElement;
    const copy = line.clone();
    item.delete(0, 1);
    item.insert(0, [copy]);
  });
  expect(stored(pageId)).toEqual(json);
  const delta = await poll();
  const [refreshed] = delta.changes.flatMap((entry) => (entry.op === "upsert" && entry.frame.kind === "task" ? [entry.frame] : []));
  expect(refreshed).toMatchObject({ id: before.id, value: before.value });
  expect(refreshed!.target!.fields.dueDate!.revision).not.toBe(before.target!.fields.dueDate!.revision);
  expect(await submit(device, delta.cursor.generation, setDate(refreshed!, "2031-05-05"))).toMatchObject([{ outcome: "applied" }]);
});

// P9: unknown IDs and hidden IDs are refused alike, so a device cannot test whether an account exists.
it("P9 refuses unknown and hidden assignees with the same message", async () => {
  const writer = await account("writer");
  const hidden = await account("hidden");
  const [writerId, hiddenId] = await Promise.all([writer.id(), hidden.id()]);
  const pageId = await seed(body(item([text("Ship it")])));
  await share(pageId, writerId);
  const device = await signIn(writer);
  const { frame, generation } = await task(device, pageId);
  const [unknown, secret] = await submit(device, generation, assign(frame, ["00000000-0000-4000-8000-000000000000"]), assign(frame, [hiddenId]));
  expect(unknown).toMatchObject({ outcome: "refused", reason: "validation" });
  expect({ ...secret, id: unknown!.id }).toEqual(unknown);
});

// P10: a stale device after a browser date change gets a conflict carrying the browser's value, and nothing is written.
it("P10 conflicts on a browser date change already stored and keeps the browser's value", async () => {
  const pageId = await seed(body(item([text("Ship it "), dateNode("2031-02-01")])));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  const connection = await app.collab.openDirectConnection(pageId, { userId: owner });
  try {
    await connection.transact((doc) => {
      const line = ((doc.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlElement;
      const mention = line.toArray().find((n) => n instanceof Y.XmlElement && n.nodeName === "dateMention") as Y.XmlElement;
      mention.setAttribute("date", "2031-05-05");
    });
    const [result] = await submit(device, generation, setDate(frame, "2031-03-03"));
    expect(result).toMatchObject({ outcome: "conflicted", current: { fields: { dueDate: { value: "2031-05-05" } } } });
  } finally {
    await connection.disconnect();
  }
  expect(inline(pageId).find((n) => n.type === "dateMention")?.attrs?.date).toBe("2031-05-05");
});

// P11: a receipt for an account that lost access reveals nothing.
it("P11 hides a stored conflict's values after access is lost", async () => {
  const writer = await account("writer");
  const writerId = await writer.id();
  const pageId = await seed(body(item([text("Ship it "), dateNode("2031-02-01")])));
  await share(pageId, writerId);
  const device = await signIn(writer);
  const { frame, generation } = await task(device, pageId);
  ok(await admin.put(`/api/pages/${pageId}/content`, { content: body(item([text("Ship it "), dateNode("2031-09-09")])) }));
  const write = setDate(frame, "2031-03-03");
  const [conflict] = await submit(device, generation, write);
  expect(conflict!.outcome).toBe("conflicted");
  ok(await admin.delete(`/api/pages/${pageId}/shares/${writerId}`));
  const [replay] = await submit(device, generation, write);
  expect(replay).toMatchObject({ outcome: "refused", reason: "no_permission" });
  expect(JSON.stringify(replay)).not.toContain("2031-09-09");
});

// P12: what the device can read to build an assignee picker (candidates and labels).
it("P12 lets a device session read the @ directory used to validate assignees", async () => {
  const writer = await account("writer");
  const hidden = await account("hidden");
  const pageId = await seed(body(item([text("Ship it")])));
  await share(pageId, await writer.id());
  const device = await signIn(writer);
  const usersResponse = await anon.request("GET", "/api/users", undefined, bearer(device.access_token));
  const groupsResponse = await anon.request("GET", "/api/groups", undefined, bearer(device.access_token));
  expect({ users: usersResponse.statusCode, groups: groupsResponse.statusCode }).toEqual({ users: 403, groups: 200 });
  const entry = ({ id, name }: { id: string; name: string }) => ({ id, name });
  const candidates = directory(await readDirectory(device, pageId));
  expect(candidates.users).toEqual(expect.arrayContaining(ok(await writer.get("/api/users")).users.map(entry)));
  expect(candidates.users).toHaveLength(2);
  expect(candidates.users).not.toContainEqual(expect.objectContaining({ id: await hidden.id() }));
  expect(candidates.groups).toEqual(ok(await writer.get("/api/groups")).groups.map(entry));
});

it("keeps a guest's existing group mention without allowing the guest to add a different group", async () => {
  const guest = await account("guest");
  const guestId = await guest.id();
  app.db.update(users).set({ role: "guest" }).where(eq(users.id, guestId)).run();
  const originalGroup = ok(await admin.post("/api/admin/groups", { name: "Original Team" })).group.id as string;
  const newGroup = ok(await admin.post("/api/admin/groups", { name: "New Team" })).group.id as string;
  const groupNode = { type: "userMention", attrs: { id: "original-chip", groupId: originalGroup, name: "Original Team", by: owner } };
  const pageId = await seed(body(item([text("Ship it "), groupNode])));
  await share(pageId, guestId);
  const device = await signIn(guest);
  const { frame, generation } = await task(device, pageId);
  expect(frame.assignees?.groupIds).toEqual([originalGroup]);
  expect(frame.value.text).not.toContain("Original Team");
  expect(await submit(device, generation, assign(frame, [owner], [originalGroup, newGroup]))).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  expect(await submit(device, generation, assign(frame, [owner], [originalGroup]))).toMatchObject([{ outcome: "applied" }]);
  expect(inline(pageId)[1]).toEqual(groupNode);
});

it.each(["checked", "repeat"] as const)("conflicts on a stale due date when the browser only changes the task's %s attribute", async (attr) => {
  const pageId = await seed(body(item([text("Ship it "), dateNode("2031-02-01")], "task", { repeat: "1d" })));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  await editContent(app.collab, app.db, pageId, (doc) => {
    const node = (doc.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlElement;
    if (attr === "checked") node.setAttribute("checked", true as unknown as string);
    else node.setAttribute("repeat", "2d");
  });
  const before = stored(pageId);
  expect(await submit(device, generation, setDate(frame, "2031-02-22"))).toMatchObject([
    { outcome: "conflicted", current: { fields: { dueDate: { value: "2031-02-01" } } } },
  ]);
  expect(stored(pageId)).toEqual(before);
});

it("waits for a loading browser room before storing a task command", async () => {
  const pageId = await seed(body(item([text("Ship it")])));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  const room = await app.collab.openDirectConnection(pageId, { userId: owner });
  const live = app.collab.documents.get(pageId)!;
  // Delay the observed room load after the task already has a signed base.
  let loaded!: (document: typeof live) => void;
  const gate = new Promise<typeof live>((resolve) => (loaded = resolve));
  const lookup = vi.spyOn(app.collab.loadingDocuments, "get").mockImplementation((id) => (id === pageId ? gate : undefined));
  const save = vi.spyOn(app.collab, "storeDocument");
  const pendingWrite = submit(device, generation, setDate(frame, "2031-02-22"));
  try {
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith(pageId));
    expect(save).not.toHaveBeenCalled();
  } finally {
    lookup.mockRestore();
    loaded(live);
    try {
      expect(await pendingWrite).toMatchObject([{ outcome: "applied" }]);
      expect(readContent(app.collab, app.db, pageId)).toEqual(stored(pageId));
    } finally {
      await room.disconnect();
    }
  }
});

it("does not project an edit target from a task index on a page without a document body", async () => {
  const pageId = await seed(body(item([text("Ship it")])));
  const device = await signIn();
  expect((await task(device, pageId)).frame.target?.fields.dueDate).toBeDefined();
  app.db.update(pages).set({ kind: "database", pageType: null }).where(eq(pages.id, pageId)).run();
  const frame = (await task(device, pageId)).frame;
  expect(frame.value.canEdit).toBe(false);
  expect(frame.target).toBeNull();
});

it("deletes old line identities when the task index shrinks", async () => {
  const pageId = await seed(body(item([text("Ship it")]), item([text("Remove me")], "second")));
  const indexed = app.db.$client.prepare("SELECT position FROM mobile_personal_task_lines WHERE page_id = ? ORDER BY position").pluck();
  refreshPageTasks(app.db);
  expect(indexed.all(pageId)).toEqual([0, 1]);
  writeInitialContent(app.db, pageId, body(item([text("Ship it")])));
  refreshPageTasks(app.db);
  expect(indexed.all(pageId)).toEqual([0]);
});

it("updates the first valid date mention and retains malformed and subsequent mentions byte for byte", async () => {
  const malformed = dateNode("someday", { id: "malformed" });
  const first = dateNode("2031-02-01");
  const later = dateNode("2031-07-12T10:00", { id: "later" });
  const pageId = await seed(body(item([text("Ship it "), malformed, first, later])));
  const device = await signIn();
  const { frame, generation } = await task(device, pageId);
  expect(frame.value.date).toBe("2031-02-01");
  expect(await submit(device, generation, setDate(frame, "2031-02-22"))).toMatchObject([{ outcome: "applied" }]);
  expect(inline(pageId)).toEqual([text("Ship it "), malformed, dateNode("2031-02-22"), later]);
});

it("revalidates cached directory candidates on membership, name and disabled changes", async () => {
  const writer = await account("writer");
  const recruit = await account("recruit");
  const recruitId = await recruit.id();
  const pageId = await seed(body(item([text("Ship it")])));
  await share(pageId, await writer.id());
  // A member of the space sees its people; somebody with only this page would not.
  app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'viewer')").run(space, await writer.id());
  const device = await signIn(writer);
  const initial = await readDirectory(device, pageId);
  const before = directory(initial);
  const tag = initial.headers.etag as string;
  expect(tag).toBe(`"${before.revision}"`);
  expect(initial.headers["cache-control"]).toBe("private, no-cache");
  expect(initial.headers.vary?.toLowerCase()).toContain("authorization");
  expect(before.users).not.toContainEqual(expect.objectContaining({ id: recruitId }));
  expect((await readDirectory(device, pageId, tag)).statusCode).toBe(304);
  const anotherSession = await signIn(writer);
  expect((await readDirectory(anotherSession, pageId, tag)).statusCode).toBe(200);

  app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'viewer')").run(space, recruitId);
  const shared = await readDirectory(device, pageId, tag);
  expect(directory(shared).users).toContainEqual({ id: recruitId, name: "recruit" });
  app.db.update(users).set({ name: "Renamed" }).where(eq(users.id, recruitId)).run();
  const renamed = await readDirectory(device, pageId, shared.headers.etag as string);
  expect(directory(renamed).users).toContainEqual({ id: recruitId, name: "Renamed" });
  app.db.update(users).set({ disabled: true }).where(eq(users.id, recruitId)).run();
  const disabled = directory(await readDirectory(device, pageId, renamed.headers.etag as string));
  expect(disabled.users).not.toContainEqual(expect.objectContaining({ id: recruitId }));
});

it("matches the guest picker and invalidates the member directory after guest conversion", async () => {
  const writer = await account("writer");
  const member = await account("workspace-editor");
  const memberId = await member.id();
  const writerId = await writer.id();
  const pageId = await seed(body(item([text("Ship it")])));
  await share(pageId, writerId);
  app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')").run(space, memberId);
  // A member of the space sees its people; somebody with only this page would not.
  app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'viewer')").run(space, writerId);
  const groupId = ok(await admin.post("/api/admin/groups", { name: "Team" })).group.id as string;
  const device = await signIn(writer);
  const response = await readDirectory(device, pageId);
  expect(directory(response).users).toContainEqual(expect.objectContaining({ id: memberId }));
  expect(directory(response).groups).toEqual([{ id: groupId, name: "Team" }]);
  app.db.update(users).set({ role: "guest" }).where(eq(users.id, writerId)).run();
  const after = directory(await readDirectory(device, pageId, response.headers.etag as string));
  const browserUsers = ok(await writer.get("/api/users")).users.map(({ id, name }: { id: string; name: string }) => ({ id, name }));
  expect(after.users).toHaveLength(browserUsers.length);
  expect(after.users).toEqual(expect.arrayContaining(browserUsers));
  expect(after.users).not.toContainEqual(expect.objectContaining({ id: memberId }));
  expect((await writer.get("/api/groups")).statusCode).toBe(403);
  expect(after.groups).toEqual([]);
});

it("keeps a cache revision scoped to the page and the current account role", async () => {
  const writer = await account("writer");
  const writerId = await writer.id();
  const first = await seed(body(item([text("First")])));
  const second = await seed(body(item([text("Second")])));
  const createdAt = new Date();
  app.db.update(pages).set({ createdAt }).where(eq(pages.id, first)).run();
  app.db.update(pages).set({ createdAt }).where(eq(pages.id, second)).run();
  await share(first, writerId);
  await share(second, writerId);
  const device = await signIn(writer);
  const result = await readDirectory(device, first);
  const before = directory(result);
  const etag = result.headers.etag as string;
  const other = directory(await readDirectory(device, second, etag));
  expect(other.users).toEqual(before.users);
  expect(other.revision).not.toBe(before.revision);
  app.db.update(users).set({ role: "guest" }).where(eq(users.id, writerId)).run();
  const after = directory(await readDirectory(device, first, etag));
  expect(after.users).toEqual(before.users);
  expect(after.groups).toEqual(before.groups);
  expect(after.revision).not.toBe(before.revision);
});

it.each(["viewer", "revoked", "locked", "trashed", "database", "template"] as const)(
  "withholds a cached assignee directory when the document becomes %s",
  async (change) => {
    const writer = await account("writer");
    const writerId = await writer.id();
    const pageId = await seed(body(item([text("Ship it")])));
    await share(pageId, writerId);
    const device = await signIn(writer);
    const before = await readDirectory(device, pageId);
    directory(before);
    if (change === "viewer") await share(pageId, writerId, "viewer");
    if (change === "revoked") ok(await admin.delete(`/api/pages/${pageId}/shares/${writerId}`));
    if (change === "locked") app.db.update(pages).set({ locked: true }).where(eq(pages.id, pageId)).run();
    if (change === "trashed") app.db.update(pages).set({ deletedAt: new Date() }).where(eq(pages.id, pageId)).run();
    if (change === "database") app.db.update(pages).set({ kind: "database", pageType: null }).where(eq(pages.id, pageId)).run();
    if (change === "template") app.db.update(pages).set({ template: true }).where(eq(pages.id, pageId)).run();
    const after = await readDirectory(device, pageId, before.headers.etag as string);
    expect(after.statusCode).toBe(change === "locked" ? 423 : 404);
    expect(after.headers.etag).toBeUndefined();
    expect(after.json()).not.toHaveProperty("users");
    expect(after.json()).not.toHaveProperty("groups");
  },
);

it("requires a device bearer for the assignee directory even with a browser cookie", async () => {
  const pageId = await seed(body(item([text("Ship it")])));
  expect((await admin.get(directoryRoute(pageId))).statusCode).toBe(401);
  expect((await anon.get(directoryRoute(pageId))).statusCode).toBe(401);
});
