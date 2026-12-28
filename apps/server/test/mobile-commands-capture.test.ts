import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import {
  MOBILE_CAPTURE_BATCH_MAX_BYTES,
  MOBILE_CAPTURE_RECEIPTS_PER_ACCOUNT,
  MOBILE_COMMAND_BATCH_MAX_BYTES,
  mobileCommandResultsSchema,
  type MobileCaptureCommand,
  type MobileDeviceCommand,
} from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { timeOrderedId } from "../src/audit.js";
import { readContent } from "../src/collab.js";
import { openDb } from "../src/db/index.js";
import { fileStore } from "../src/files.js";
import { HttpError } from "../src/http.js";
import * as itemKeys from "../src/item-keys.js";
import * as markdown from "../src/markdown-in.js";
import { createCommandStore } from "../src/mobile/commands/store.js";
import { catalogGuest, catalogMember, catalogSpace } from "./fixtures/mobile-catalog.js";
import { pull, snapshot } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, PATH as sessions, signInDevice } from "./mobile-session-helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const path = "/api/mobile/v1/commands";
const inboxUrl = "/api/inbox";
const pageUrl = (id: string) => "/api/pages/" + id;
const dbUrl = (id: string) => "/api/databases/" + id;
const note = { text: "# Offline idea\nKeep **this**.", url: "https://example.test/idea", now: "2027-01-23T09:30" };
let app: FastifyInstance;
let browser: Client;
let anon: Client;
let auth: ReturnType<typeof bearer>;
let userId: string;
let workspaceId: string;
let incarnation: string;

function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}

const scalar = (sql: string, ...args: unknown[]) =>
  app.db.$client
    .prepare(sql)
    .pluck()
    .get(...args);
const receiptCount = (id: string) => scalar("SELECT count(*) FROM mobile_capture_receipts WHERE command_id = ?", id);
const stored = (id: string) =>
  app.db.$client
    .prepare(
      `
    SELECT workspace_id, parent_id, title, kind, page_type, props, icon, content_json, content_text, created_by
    FROM pages WHERE id = ?
  `,
    )
    .get(id);
const submit = (commands: MobileDeviceCommand[], headers: Record<string, string> = auth) => anon.post(path, { incarnation, commands }, headers);
const send = async (commands: MobileDeviceCommand[], headers: Record<string, string> = auth) =>
  mobileCommandResultsSchema.parse(ok(await submit(commands, headers))).outcomes;
const device = async (account = browser) => bearer((await signInDevice(anon, account)).access_token);
const capture = (payload: Partial<MobileCaptureCommand["payload"]> = {}): MobileCaptureCommand => ({
  type: "inbox.capture",
  id: timeOrderedId(),
  payload: { id: randomUUID(), ...note, ...payload },
  base: {},
  dependsOn: [],
});
const database = async () => ok(await browser.post("/api/databases", { workspaceId, title: "Captures" })).database.id as string;
const property = async (id: string, name: string, type: string, config = {}) =>
  ok(await browser.post(dbUrl(id) + "/properties", { name, type, config })).property.id as string;
const setTarget = async (pageId: string, values = {}, account = browser) => ok(await account.put(inboxUrl + "/target", { target: { pageId, values } }));
const addDestination = async (account = browser) => {
  const page = await account.createPage(await account.personalWorkspace(), "Notes");
  await setTarget(page, {}, account);
  return page;
};
const pagesWithTitle = () => scalar("SELECT count(*) FROM pages WHERE title = 'Offline idea'");

beforeEach(async () => {
  app = await makeApp();
  browser = await setupAdmin(app);
  anon = new Client(app);
  userId = await browser.id();
  workspaceId = await browser.personalWorkspace();
  await addDestination();
  auth = await device();
  incarnation = scalar("SELECT incarnation FROM sync_instance") as string;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

it("keeps the legacy command refusal shape when no destination is set", async () => {
  ok(await browser.put("/api/capture/target", { target: null }));
  const command = capture();
  expect(await send([command])).toMatchObject([{ id: command.id, outcome: "refused", reason: "validation", message: expect.any(String) }]);
  expect(stored(command.payload.id)).toBeUndefined();
});

it("replays the lost reply once, delivers a live destination link, and journals the page for the capturing device", async () => {
  const parentId = ok(await browser.get(inboxUrl + "/target")).page.id;
  const baseline = await snapshot(anon, auth);
  const connection = await app.collab.openDirectConnection(parentId);
  try {
    const room = app.collab.documents.get(parentId)!;
    const updated = vi.fn();
    room.on("update", updated);
    const command = capture();
    const first = await submit([command]);
    const [outcome] = mobileCommandResultsSchema.parse(ok(first)).outcomes;
    expect(outcome).toMatchObject({ outcome: "applied", target: { id: command.payload.id } });
    expect(outcome?.outcome === "applied" && outcome.capture).toEqual({ destination: "page", parentId });
    expect((await submit([command])).body).toBe(first.body);
    expect(receiptCount(command.id)).toBe(1);
    expect(pagesWithTitle()).toBe(1);
    expect(updated).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(readContent(app.collab, app.db, parentId))).toContain(command.payload.id);
    const delta = await pull(anon, auth, baseline, () => 50);
    expect(delta.entries).toContainEqual(expect.objectContaining({ type: "page", id: command.payload.id, parentId, title: "Offline idea" }));
    const firstBrowser = ok(await browser.post(inboxUrl, note)).page;
    expect(updated).toHaveBeenCalledTimes(2);
    expect(stored(command.payload.id)).toEqual(stored(firstBrowser.id));
    expect((await send([{ ...command, payload: { ...command.payload, title: "Changed" } }]))[0]).toMatchObject({ outcome: "refused", reason: "id_reused" });
    expect(pagesWithTitle()).toBe(2);
  } finally {
    await connection.disconnect();
  }
});

it.each(["界", "\u0001"])("accepts a browser-sized capture with 100,000 repetitions of %j", async (character) => {
  const input = {
    text: character.repeat(100_000),
    title: character.repeat(500),
    url: character.repeat(4_000),
    now: note.now,
  };
  const command = capture(input);
  expect(Buffer.byteLength(JSON.stringify({ incarnation, commands: [command] }))).toBeGreaterThan(MOBILE_COMMAND_BATCH_MAX_BYTES);
  expect(await send([command])).toMatchObject([{ outcome: "applied", target: { id: command.payload.id } }]);
  const web = ok(await browser.post(inboxUrl, input)).page;
  expect(stored(command.payload.id)).toEqual(stored(web.id));
});

it("refuses an oversized capture batch before applying anything and accepts split retries", async () => {
  const commands = Array.from({ length: 3 }, (_, i) => capture({ title: "Large note " + i, text: "a".repeat(100_000), url: undefined }));
  const json = JSON.stringify({ incarnation, commands });
  const post = (payload: string) => anon.post(path, payload, { ...auth, "content-type": "application/json" });
  const boundary = json.padEnd(MOBILE_CAPTURE_BATCH_MAX_BYTES);
  expect(ok(await post(boundary + " "), 413)).toMatchObject({ error: "payload_too_large" });
  for (const command of commands) {
    expect(stored(command.payload.id)).toBeUndefined();
    expect(receiptCount(command.id)).toBe(0);
  }
  expect(await send(commands.slice(0, 1))).toMatchObject([{ outcome: "applied" }]);
  expect(await send(commands.slice(1))).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
  expect(ok(await post(boundary)).outcomes).toMatchObject(commands.map(() => ({ outcome: "applied" })));
});

it("keeps the existing 256 KiB wire budget for a batch without captures", async () => {
  const id = randomUUID();
  const command = { id: timeOrderedId(), type: "page.create", base: {}, dependsOn: [], payload: { id, workspaceId, title: "Ordinary command" } };
  const json = JSON.stringify({ incarnation, commands: [command] }).padEnd(MOBILE_COMMAND_BATCH_MAX_BYTES);
  const post = (payload: string) => anon.post(path, payload, { ...auth, "content-type": "application/json" });
  expect(ok(await post(json + " "), 413)).toMatchObject({ error: "payload_too_large" });
  expect(stored(id)).toBeUndefined();
  expect(ok(await post(json)).outcomes).toMatchObject([{ outcome: "applied" }]);
});

it("runs the same mention delivery hook once for mobile and browser capture bodies", async () => {
  const recipient = await catalogMember(app, browser, "Mentioned");
  const recipientId = await recipient.id();
  const parentId = await browser.createPage(workspaceId, "Shared notes");
  ok(await browser.put(pageUrl(parentId) + "/shares", { userId: recipientId, role: "viewer" }));
  await setTarget(parentId);
  // Capture takes plain Markdown. Supply a structured body at the parser boundary to exercise the real delivery hook.
  vi.spyOn(markdown, "parseMarkdown").mockReturnValue({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "userMention", attrs: { id: "capture-mention", userId: recipientId, name: "Mentioned", by: userId } }] }],
  });
  const command = capture();
  expect(await send([command])).toMatchObject([{ outcome: "applied" }]);
  expect(await send([command])).toMatchObject([{ outcome: "applied" }]);
  const web = ok(await browser.post(inboxUrl, note)).page;
  const notifications = ok(await recipient.get("/api/comments/notifications")).notifications;
  expect(notifications).toHaveLength(2);
  for (const pageId of [command.payload.id, web.id]) {
    expect(notifications).toContainEqual(expect.objectContaining({ kind: "page_mention", pageId, actorName: "Boris", excerpt: "@Mentioned" }));
  }
});

it("uses the destination changed in the browser after queueing, with browser parity for a page", async () => {
  const previous = await browser.createPage(workspaceId, "Previous");
  const current = await browser.createPage(workspaceId, "Current");
  await setTarget(previous);
  const command = capture();
  await setTarget(current);
  const connection = await app.collab.openDirectConnection(current);
  try {
    const updated = vi.fn();
    app.collab.documents.get(current)!.on("update", updated);
    expect(await send([command])).toMatchObject([{ outcome: "applied", capture: { destination: "page", parentId: current } }]);
    expect(updated).toHaveBeenCalledTimes(1);
    const web = ok(await browser.post(inboxUrl, note)).page;
    expect(updated).toHaveBeenCalledTimes(2);
    expect(stored(command.payload.id)).toEqual(stored(web.id));
    await setTarget(previous);
    expect(await send([command])).toMatchObject([{ outcome: "applied", capture: { destination: "page", parentId: current } }]);
    expect(scalar("SELECT count(*) FROM pages WHERE parent_id = ?", previous)).toBe(0);
  } finally {
    await connection.disconnect();
  }
});

it("applies after an earlier prerequisite in the batch and blocks on a failed prerequisite", async () => {
  const prerequisite: Extract<MobileDeviceCommand, { type: "page.create" }> = {
    id: timeOrderedId(),
    type: "page.create",
    base: {},
    dependsOn: [],
    payload: { id: randomUUID(), title: "Prerequisite", workspaceId, parentId: null, linkInParent: false },
  };
  const command = { ...capture(), dependsOn: [prerequisite.id] };
  expect(await send([command, prerequisite])).toMatchObject([{ outcome: "applied" }, { outcome: "applied" }]);
  const failed: MobileDeviceCommand = {
    ...prerequisite,
    id: timeOrderedId(),
    payload: { ...prerequisite.payload, id: randomUUID(), workspaceId: "unavailable" },
  };
  const blocked = { ...capture(), dependsOn: [failed.id] };
  expect(await send([failed, blocked])).toMatchObject([
    { outcome: "refused", reason: "no_permission" },
    { outcome: "blocked", reason: "dependency_failed", dependencyId: failed.id },
  ]);
  expect(stored(blocked.payload.id)).toBeUndefined();
});

it("returns the same receipt after restart and device revocation, keyed by account", async () => {
  const command = capture();
  const first = await submit([command]);
  const [original] = mobileCommandResultsSchema.parse(ok(first)).outcomes;
  if (original?.outcome !== "applied") throw new Error("Missing first capture outcome");
  const old = ok(await anon.request("GET", sessions + "/current", undefined, auth)).session.id;
  expect((await browser.delete(sessions + "/" + old)).statusCode).toBe(204);
  expect(ok(await submit([command]), 401)).toMatchObject({ error: "session_revoked" });

  const filename = join(app.config.dataDir, "restart.db");
  await app.db.$client.backup(filename);
  const reopened = await buildApp({ db: openDb(filename), config: app.config });
  try {
    const signedIn = new Client(reopened);
    signedIn.cookie = browser.cookie;
    const input = new Client(reopened);
    const otherAuth = bearer((await signInDevice(input, signedIn)).access_token);
    const replay = await input.post(path, { incarnation, commands: [command] }, otherAuth);
    const [replayed] = mobileCommandResultsSchema.parse(ok(replay)).outcomes;
    if (replayed?.outcome !== "applied") throw new Error("Missing replayed capture outcome");
    expect(replayed.capture).toEqual(original.capture);
    expect(replayed.target.id).toBe(original.target.id);
    expect(replayed.target.revision).not.toBe(original.target.revision);
    expect(replayed.target.fields.title?.value).toBe(original.target.fields.title?.value);
    expect((await input.post(path, { incarnation, commands: [command] }, otherAuth)).body).toBe(replay.body);
    const changed = { ...command, payload: { ...command.payload, id: randomUUID() } };
    expect(ok(await input.post(path, { incarnation, commands: [changed] }, otherAuth)).outcomes).toMatchObject([{ outcome: "refused", reason: "id_reused" }]);
    // The dependency can use the receipt with a revision signed for this new device.
    const rename = {
      id: timeOrderedId(),
      type: "page.rename",
      payload: { id: command.payload.id, title: "Reconciled" },
      base: { title: { commandId: command.id } },
      dependsOn: [command.id],
    };
    expect(ok(await input.post(path, { incarnation, commands: [rename] }, otherAuth)).outcomes).toMatchObject([{ outcome: "applied" }]);
    const unrelated = await catalogMember(reopened, signedIn, "Independent");
    await addDestination(unrelated);
    const independentAuth = bearer((await signInDevice(input, unrelated)).access_token);
    expect(ok(await input.post(path, { incarnation, commands: [changed] }, independentAuth)).outcomes).toMatchObject([{ outcome: "applied" }]);
    expect(reopened.db.$client.prepare("SELECT count(*) FROM mobile_capture_receipts WHERE command_id = ?").pluck().get(command.id)).toBe(2);
    expect(reopened.db.$client.prepare("SELECT count(*) FROM pages WHERE id IN (?, ?)").pluck().get(command.payload.id, changed.payload.id)).toBe(2);
  } finally {
    await reopened.close();
    reopened.db.$client.close();
  }
});

it("lets a second device use the replayed field revision in a direct edit", async () => {
  const command = capture();
  expect(await send([command])).toMatchObject([{ outcome: "applied" }]);
  const other = await device();
  const [applied] = await send([command], other);
  if (applied?.outcome !== "applied") throw new Error("Missing replayed capture outcome");
  const rename: MobileDeviceCommand = {
    id: timeOrderedId(),
    type: "page.rename",
    payload: { id: command.payload.id, title: "Edited on the second device" },
    base: { title: applied.target.fields.title!.revision },
    dependsOn: [],
  };
  expect(await send([rename], other)).toMatchObject([{ outcome: "applied" }]);
  expect(stored(command.payload.id)).toMatchObject({ title: rename.payload.title });
});

it("refuses an ID already used by another command on a different device for the account", async () => {
  const command = capture();
  const other = await device();
  expect(
    await send(
      [
        {
          id: command.id,
          type: "page.create",
          base: {},
          dependsOn: [],
          payload: { id: randomUUID(), workspaceId, title: "Earlier command", parentId: null, linkInParent: false },
        },
      ],
      other,
    ),
  ).toMatchObject([{ outcome: "applied" }]);
  expect(await send([command])).toMatchObject([{ outcome: "refused", reason: "id_reused" }]);
  expect(stored(command.payload.id)).toBeUndefined();
});

it("expires account receipts with the command replay window", async () => {
  const command = capture();
  expect(await send([command])).toMatchObject([{ outcome: "applied" }]);
  const store = createCommandStore(app.db, app.config.appSecret);
  store.expire(Date.now() + 31 * 24 * 60 * 60_000);
  expect(receiptCount(command.id)).toBe(0);
  expect(await send([command])).toMatchObject([{ outcome: "refused", reason: "expired" }]);
  expect(pagesWithTitle()).toBe(1);
});

it("uses the current incarnation when the same capture is resent after a restore reset", async () => {
  const command = capture();
  expect(await send([command])).toMatchObject([{ outcome: "applied" }]);
  const restored = randomUUID().replaceAll("-", "");
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ?").run(restored);
  expect(ok(await submit([command]), 409)).toMatchObject({ error: "commands_reset", reason: "incarnation_changed" });
  expect(receiptCount(command.id)).toBe(1);
  incarnation = restored;
  // The restored page still holds the target ID, so the fresh check refuses it.
  expect(await send([command])).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  expect(receiptCount(command.id)).toBe(2);
  expect(pagesWithTitle()).toBe(1);
});

it("counts refused captures toward the account receipt cap and serves existing receipts to a second device", async () => {
  const command = capture();
  const [applied] = await send([command]);
  expect(applied).toMatchObject({ outcome: "applied" });
  app.db.$client
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
    INSERT INTO mobile_capture_receipts (user_id, incarnation, command_id, payload_hash, issued_at, outcome)
    SELECT ?, ?, printf('fixture-%d', i), 'fixture', ?, '{"outcome":"refused","reason":"validation"}' FROM n
  `,
    )
    .run(MOBILE_CAPTURE_RECEIPTS_PER_ACCOUNT - 2, userId, randomUUID().replaceAll("-", ""), Date.now());
  const bad = capture();
  bad.base = { title: { commandId: timeOrderedId() } };
  expect(await send([bad])).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  const other = await device();
  const fresh = capture();
  expect(await send([fresh, command, bad], other)).toMatchObject([
    { outcome: "refused", reason: "receipt_limit" },
    { outcome: "applied", target: { id: command.payload.id } },
    { outcome: "refused", reason: "validation" },
  ]);
  expect(receiptCount(fresh.id)).toBe(0);
  expect(stored(fresh.payload.id)).toBeUndefined();
  expect(scalar("SELECT count(*) FROM mobile_capture_receipts WHERE user_id = ?", userId)).toBe(MOBILE_CAPTURE_RECEIPTS_PER_ACCOUNT);
  const unrelated = await catalogMember(app, browser, "OtherQuota");
  await addDestination(unrelated);
  expect(await send([fresh], await device(unrelated))).toMatchObject([{ outcome: "applied" }]);
});

it.each(["gone", "trashed", "viewer"] as const)("refuses capture when the database destination is %s and accepts a fresh retry after choosing", async (change) => {
  const id = await database();
  const preset = await property(id, "Flag", "text");
  const member = await catalogMember(app, browser, "CaptureMember");
  const memberId = await member.id();
  const headers = await device(member);
  await browser.put(pageUrl(id) + "/shares", { userId: memberId, role: "editor" });
  await setTarget(id, { [preset]: "yes" }, member);
  const command = capture();
  if (change === "viewer") ok(await browser.put(pageUrl(id) + "/shares", { userId: memberId, role: "viewer" }));
  else {
    ok(await browser.delete(pageUrl(id)));
    if (change === "gone") ok(await browser.delete(pageUrl(id) + "/permanent"));
  }
  const first = await submit([command], headers);
  expect(ok(first).outcomes).toMatchObject([{ outcome: "refused", reason: "validation", message: expect.any(String) }]);
  expect(stored(command.payload.id)).toBeUndefined();
  expect(ok(await member.post(inboxUrl, note), 409).error).toBe("capture_destination_unavailable");
  const parentId = await addDestination(member);
  expect((await submit([command], headers)).body).toBe(first.body);
  expect(await send([{ ...command, id: timeOrderedId() }], headers)).toMatchObject([{ outcome: "applied", capture: { destination: "page", parentId } }]);
});

it("keeps a locked destination page writable for children and leaves its body alone", async () => {
  const parentId = await browser.createPage(workspaceId, "Locked");
  await setTarget(parentId);
  ok(await browser.patch(pageUrl(parentId), { locked: true }));
  const command = capture();
  expect(await send([command])).toMatchObject([{ outcome: "applied", capture: { destination: "page", parentId } }]);
  const web = ok(await browser.post(inboxUrl, note)).page;
  expect(stored(command.payload.id)).toEqual(stored(web.id));
  expect(JSON.stringify(readContent(null, app.db, parentId))).not.toContain("pageLink");
});

it("uses surviving presets in a locked database and delivers the row in database deltas", async () => {
  const id = await database();
  const date = await property(id, "Date", "date");
  const removed = await property(id, "Removed", "text");
  await setTarget(id, { [date]: "{{today}}", [removed]: "removed" });
  const command = capture();
  ok(await browser.delete(dbUrl(id) + "/properties/" + removed));
  ok(await browser.patch(pageUrl(id), { locked: true }));
  const read = deviceDatabase(app, auth);
  const { page: before } = await collect(read, { databaseId: id });
  const frames: unknown[] = [];
  app.liveEvents.connect(userId, { write: (chunk: string) => void frames.push(JSON.parse(chunk.slice(6))), end() {} } as unknown as ServerResponse);
  app.liveEvents.flush();
  frames.length = 0;
  expect(await send([command])).toMatchObject([{ outcome: "applied", capture: { destination: "database", parentId: id } }]);
  app.liveEvents.flush();
  expect(frames).toContainEqual({ type: "page", pageId: id });
  const rows = responsePage(await read("changes", { databaseId: id }, before.cursor));
  expect(rows.changes).toContainEqual(
    expect.objectContaining({
      op: "upsert",
      frame: expect.objectContaining({
        type: "row",
        row: expect.objectContaining({
          id: command.payload.id,
          values: expect.objectContaining({
            [date]: { start: "2027-01-23", end: null },
          }),
        }),
      }),
    }),
  );
  const web = ok(await browser.post(inboxUrl, note)).page;
  expect(stored(command.payload.id)).toEqual(stored(web.id));
  expect(JSON.parse(scalar("SELECT props FROM pages WHERE id = ?", web.id) as string)).not.toHaveProperty(removed);
});

it.each([false, true])("retries rejected presets once with none (default template %s)", async (templated) => {
  const id = await database();
  const status = await property(id, "Status", "select", { options: [{ id: "idea", name: "Idea", color: "green" }] });
  const author = await property(id, "Author", "text");
  await setTarget(id, { [status]: "Idea", [author]: "{{user}}" });
  if (templated) {
    const template = ok(await browser.post(dbUrl(id) + "/templates")).template.id;
    ok(await browser.put(dbUrl(id) + "/default-template", { templateId: template }));
  }
  ok(await browser.patch(dbUrl(id) + "/properties/" + status, { config: { options: [] } }));
  const command = capture();
  expect(await send([command])).toMatchObject([{ outcome: "applied", capture: { destination: "database", parentId: id, presetsDiscarded: true } }]);
  const web = ok(await browser.post(inboxUrl, note)).page;
  expect(stored(command.payload.id)).toEqual(stored(web.id));
  expect(JSON.parse(scalar("SELECT props FROM pages WHERE id = ?", web.id) as string)).not.toHaveProperty(author);
  expect(pagesWithTitle()).toBe(2);
});

it("rolls back a partially written blank row before retrying with empty presets", async () => {
  const id = await database();
  const label = await property(id, "Label", "text");
  await setTarget(id, { [label]: "discarded" });
  const command = capture();
  // Current capture inputs do not supply NewRow.after, the remaining row-finalization validation path.
  // Inject a 400 during finalization so the test observes the first INSERT and exercises its rollback.
  const finish = vi.spyOn(itemKeys, "settleKeys").mockImplementationOnce(() => {
    expect(stored(command.payload.id)).toMatchObject({ kind: "row", parent_id: id, props: JSON.stringify({ [label]: "discarded" }) });
    throw new HttpError(400, "validation", "Rejected after insert");
  });
  expect(await send([command])).toMatchObject([{ outcome: "applied", capture: { destination: "database", parentId: id, presetsDiscarded: true } }]);
  expect(finish).toHaveBeenCalledTimes(2);
  expect(stored(command.payload.id)).toMatchObject({ kind: "row", parent_id: id, props: "{}" });
  expect(pagesWithTitle()).toBe(1);
});

it("preserves a preset relation's permission refusal instead of discarding it", async () => {
  const id = await database();
  const linked = await database();
  const targetRow = ok(await browser.post(dbUrl(linked) + "/rows", { title: "Private row" })).row.id;
  const relation = await property(id, "Related", "relation", { databaseId: linked });
  const member = await catalogMember(app, browser, "RelationMember");
  const memberId = await member.id();
  ok(await browser.put(pageUrl(id) + "/shares", { userId: memberId, role: "editor" }));
  ok(await browser.put(pageUrl(linked) + "/shares", { userId: memberId, role: "viewer" }));
  await setTarget(id, { [relation]: targetRow }, member);
  ok(await browser.delete(pageUrl(linked) + "/shares/" + memberId));
  const command = capture();
  const headers = await device(member);
  const response = await submit([command], headers);
  expect(ok(response).outcomes).toMatchObject([{ outcome: "refused", reason: "no_permission" }]);
  ok(await member.post(inboxUrl, note), 404);
  expect((await submit([command], headers)).body).toBe(response.body);
  expect(stored(command.payload.id)).toBeUndefined();
});

async function templateWithAttachment(databaseId: string) {
  const template = ok(await browser.post(dbUrl(databaseId) + "/templates")).template.id as string;
  const child = await browser.createPage(workspaceId, "Template child", template);
  const file = randomUUID();
  await fileStore(app.config.dataDir).putBuffer(file, Buffer.from("Template file"), "text/plain");
  app.db.$client
    .prepare("INSERT INTO attachments (id, page_id, filename, mime_type, size, created_by) VALUES (?, ?, 'notes.txt', 'text/plain', 13, ?)")
    .run(file, child, userId);
  ok(await browser.put(dbUrl(databaseId) + "/default-template", { templateId: template }));
  return { template, file };
}

it("publishes the live hint for a typed row nested in a copied default template", async () => {
  const id = await database();
  const { template } = await templateWithAttachment(id);
  ok(await browser.put("/api/admin/settings", { pageTypes: { notebook: true } }));
  const child = ok(await browser.post("/api/databases", { workspaceId, title: "Nested database", parentId: template })).database.id;
  const original = ok(await browser.post(dbUrl(child) + "/rows", { title: "Nested notebook", pageType: "notebook" })).row.id;
  await setTarget(id);
  app.liveEvents.flush();
  const events: unknown[] = [];
  app.liveEvents.connect(userId, { write: (chunk: string) => void events.push(JSON.parse(chunk.slice(6))), end() {} } as unknown as ServerResponse);
  const live = vi.spyOn(app.liveEvents, "rowCreated");
  const command = capture();
  expect(await send([command])).toMatchObject([{ outcome: "applied" }]);
  const copy = app.db.$client
    .prepare(
      `
    SELECT row.id, row.parent_id FROM pages AS row JOIN pages AS db ON db.id = row.parent_id
    WHERE db.parent_id = ? AND row.page_type = 'notebook' AND row.title = 'Nested notebook'
  `,
    )
    .get(command.payload.id) as { id: string; parent_id: string };
  expect(copy.id).not.toBe(original);
  expect(live.mock.calls).toEqual([[command.payload.id], [copy.id]]);
  app.liveEvents.flush();
  expect(events).toContainEqual({ type: "page", pageId: copy.parent_id });
});

it("races two identical template captures and commits one copy, live row hint, and automation", async () => {
  const id = await database();
  await templateWithAttachment(id);
  const preset = await property(id, "Label", "text");
  await setTarget(id, { [preset]: "captured" });
  const automationDestination = await database();
  const automation = ok(
    await browser.post(dbUrl(id) + "/automations", {
      trigger: { type: "row_added" },
      steps: [{ type: "add_row", databaseId: automationDestination, values: {} }],
    }),
  ).automation.id;
  const automationRuns = () => scalar("SELECT count(*) FROM automation_runs WHERE automation_id = ? AND error IS NULL", automation);
  const addedRows = () => scalar("SELECT count(*) FROM pages WHERE parent_id = ? AND kind = 'row'", automationDestination);
  const live = vi.spyOn(app.liveEvents, "rowCreated");
  const store = fileStore(app.config.dataDir);
  const copy = store.copy.bind(store);
  const staged: string[] = [];
  let release!: () => void;
  const bothStaged = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(store, "copy").mockImplementation(async (from, to) => {
    const copied = await copy(from, to);
    staged.push(to);
    if (staged.length === 2) release();
    await bothStaged;
    return copied;
  });
  const command = capture();
  const [first, second] = await Promise.all([submit([command]), submit([command])]);
  expect(ok(first).outcomes).toMatchObject([{ outcome: "applied", target: { id: command.payload.id }, capture: { destination: "database" } }]);
  expect(second.body).toBe(first.body);
  expect(receiptCount(command.id)).toBe(1);
  expect(pagesWithTitle()).toBe(1);
  expect(scalar("SELECT count(*) FROM pages WHERE parent_id = ? AND title = 'Template child'", command.payload.id)).toBe(1);
  const fileSizes = await Promise.all(staged.map((file) => store.size(file)));
  expect(fileSizes.filter((size) => size === 13)).toHaveLength(1);
  expect(fileSizes.filter((size) => size === null)).toHaveLength(1);
  expect(live).toHaveBeenCalledExactlyOnceWith(command.payload.id);
  await vi.waitFor(() => expect(automationRuns()).toBe(1), { timeout: 10_000 });
  expect(addedRows()).toBe(1);
  const web = ok(await browser.post(inboxUrl, note)).page;
  expect(stored(command.payload.id)).toEqual(stored(web.id));
  await vi.waitFor(() => expect(automationRuns()).toBe(2), { timeout: 10_000 });
  expect(addedRows()).toBe(2);
});

it("replans inside the transaction after the capture destination changes during template I/O", async () => {
  const id = await database();
  await templateWithAttachment(id);
  await setTarget(id);
  const next = await browser.createPage(workspaceId, "New destination");
  const store = fileStore(app.config.dataDir);
  const copy = store.copy.bind(store);
  let stagedId: string | undefined;
  vi.spyOn(store, "copy").mockImplementationOnce(async (from, to) => {
    const copied = await copy(from, to);
    stagedId = to;
    await setTarget(next);
    return copied;
  });
  const command = capture();
  expect(await send([command])).toMatchObject([{ outcome: "applied", capture: { destination: "page", parentId: next } }]);
  expect(stagedId).toBeDefined();
  expect(await store.size(stagedId!)).toBeNull();
  expect(scalar("SELECT count(*) FROM pages WHERE parent_id = ?", command.payload.id)).toBe(0);
  expect(stored(command.payload.id)).toMatchObject({ kind: "page", parent_id: next });
});

it("discards the first staged template when the destination switches to another templated database", async () => {
  const first = await database();
  const second = await database();
  const firstTemplate = await templateWithAttachment(first);
  const secondTemplate = await templateWithAttachment(second);
  await setTarget(first);
  const store = fileStore(app.config.dataDir);
  const copy = store.copy.bind(store);
  const staged = new Map<string, string>();
  vi.spyOn(store, "copy").mockImplementation(async (from, to) => {
    const copied = await copy(from, to);
    staged.set(from, to);
    if (from === firstTemplate.file) await setTarget(second);
    return copied;
  });
  const command = capture();
  expect(await send([command])).toMatchObject([{ outcome: "applied", capture: { destination: "database", parentId: second } }]);
  expect(stored(command.payload.id)).toMatchObject({ kind: "row", parent_id: second });
  expect([...staged.keys()]).toEqual([firstTemplate.file, secondTemplate.file]);
  expect(await store.size(staged.get(firstTemplate.file)!)).toBeNull();
  expect(await store.size(staged.get(secondTemplate.file)!)).toBe(13);
  expect(pagesWithTitle()).toBe(1);
});

it.each(["revoked device", "occupied ID"] as const)("rechecks a %s after template I/O and discards the staged files", async (change) => {
  const id = await database();
  await templateWithAttachment(id);
  await setTarget(id);
  const command = capture();
  const sessionId = ok(await anon.request("GET", sessions + "/current", undefined, auth)).session.id;
  const store = fileStore(app.config.dataDir);
  const copy = store.copy.bind(store);
  let stagedId: string | undefined;
  vi.spyOn(store, "copy").mockImplementationOnce(async (from, to) => {
    const copied = await copy(from, to);
    stagedId = to;
    if (change === "revoked device") expect((await browser.delete(sessions + "/" + sessionId)).statusCode).toBe(204);
    else app.db.$client.prepare("INSERT INTO pages (id, workspace_id, title) VALUES (?, ?, 'Already taken')").run(command.payload.id, workspaceId);
    return copied;
  });
  const response = await submit([command]);
  if (change === "revoked device") {
    expect(ok(response, 401)).toMatchObject({ error: "session_revoked" });
    expect(receiptCount(command.id)).toBe(0);
    expect(stored(command.payload.id)).toBeUndefined();
  } else {
    expect(ok(response).outcomes).toMatchObject([{ outcome: "refused", reason: "validation" }]);
    expect(stored(command.payload.id)).toMatchObject({ title: "Already taken" });
  }
  expect(stagedId).toBeDefined();
  expect(await store.size(stagedId!)).toBeNull();
  expect(pagesWithTitle()).toBe(0);
});

it("cleans up a template storage outage and lets the same command retry", async () => {
  const id = await database();
  await templateWithAttachment(id);
  await setTarget(id);
  const store = fileStore(app.config.dataDir);
  const copy = store.copy.bind(store);
  let stagedId: string | undefined;
  vi.spyOn(store, "copy").mockImplementationOnce(async (from, to) => {
    await copy(from, to);
    stagedId = to;
    throw new HttpError(503, "storage_unavailable", "Fixture storage outage");
  });
  const command = capture();
  expect(ok(await submit([command]), 503)).toMatchObject({ error: "storage_unavailable" });
  expect(receiptCount(command.id)).toBe(0);
  expect(stored(command.payload.id)).toBeUndefined();
  expect(stagedId).toBeDefined();
  expect(await store.size(stagedId!)).toBeNull();
  expect(await send([command])).toMatchObject([{ outcome: "applied", capture: { destination: "database", parentId: id } }]);
  expect(pagesWithTitle()).toBe(1);
});

it("keeps a template validation refusal terminal when there were no presets to retry", async () => {
  const id = await database();
  await templateWithAttachment(id);
  await setTarget(id);
  const copy = vi.spyOn(fileStore(app.config.dataDir), "copy").mockRejectedValueOnce(new HttpError(400, "validation", "Invalid template data"));
  const command = capture();
  const first = await submit([command]);
  expect(ok(first).outcomes).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  expect((await submit([command])).body).toBe(first.body);
  expect(copy).toHaveBeenCalledTimes(1);
  expect(receiptCount(command.id)).toBe(1);
  expect(stored(command.payload.id)).toBeUndefined();
});

it("refuses occupied and reserved IDs without distinguishing their ownership, lifecycle, or kind", async () => {
  const mine = await browser.createPage(workspaceId, "My page");
  const trashed = await browser.createPage(workspaceId, "My trash");
  ok(await browser.delete(pageUrl(trashed)));
  const other = await catalogMember(app, browser, "OtherAccount");
  const foreignSpace = await other.personalWorkspace();
  const foreign = await other.createPage(foreignSpace, "Secret page");
  const foreignTrash = await other.createPage(foreignSpace, "Secret trash");
  ok(await other.delete(pageUrl(foreignTrash)));
  const id = await database();
  const row = ok(await browser.post(dbUrl(id) + "/rows")).row.id;
  const reserved = randomUUID();
  app.db.$client.prepare("INSERT INTO surface_retired_pages (id) VALUES (?)").run(reserved);
  const outcomes = await send([mine, trashed, foreign, foreignTrash, row, reserved].map((id) => capture({ id })));
  const failures = outcomes.map(({ id: _id, ...outcome }) => outcome);
  expect(failures[0]).toEqual({ outcome: "refused", reason: "validation", message: expect.any(String) });
  expect(failures).toEqual(outcomes.map(() => failures[0]));
  expect(pagesWithTitle()).toBe(0);
});

it("rejects malformed or uppercase IDs, empty captures and a base on creation", async () => {
  for (const invalid of [
    capture({ id: "not-an-id" }),
    capture({ id: "ABCDEF00-0000-4000-8000-000000000001" }),
    { ...capture(), payload: { id: randomUUID(), text: " " } },
  ]) {
    expect(ok(await submit([invalid]), 400)).toMatchObject({ error: "invalid_input" });
    expect(receiptCount(invalid.id)).toBe(0);
  }
  const command = capture();
  expect(await send([{ ...command, base: { title: { commandId: timeOrderedId() } } }])).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  expect(pagesWithTitle()).toBe(0);
});

it("rejects unrecognized fields on a capture payload", async () => {
  const command = capture();
  const withUnknown = { ...command, payload: { ...command.payload, destinationId: randomUUID() } };
  expect(ok(await submit([withUnknown]), 400)).toMatchObject({ error: "invalid_input" });
  expect(receiptCount(command.id)).toBe(0);
  expect(stored(command.payload.id)).toBeUndefined();
});

it("requires a fresh page ID to capture again after permanent deletion", async () => {
  const id = await browser.createPage(workspaceId, "Temporary");
  ok(await browser.delete(pageUrl(id)));
  ok(await browser.delete(pageUrl(id) + "/permanent"));
  const command = capture({ id });
  expect(await send([command])).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  expect(stored(id)).toBeUndefined();
  const fresh = capture();
  expect(await send([fresh])).toMatchObject([{ outcome: "applied", target: { id: fresh.payload.id } }]);
  expect(stored(fresh.payload.id)).toMatchObject({ title: "Offline idea" });
});

it("refuses a guest even with edit access to the configured destination", async () => {
  const parent = await browser.createPage(workspaceId, "Guest destination");
  const guest = await catalogGuest(app, browser, parent);
  const guestId = await guest.id();
  ok(await browser.put(pageUrl(parent) + "/shares", { userId: guestId, role: "editor" }));
  app.db.$client.prepare("UPDATE users SET capture_target = ? WHERE id = ?").run(JSON.stringify({ pageId: parent, values: {} }), guestId);
  const command = capture();
  expect(await send([command], await device(guest))).toMatchObject([{ outcome: "refused", reason: "no_permission" }]);
  expect(stored(command.payload.id)).toBeUndefined();
});

it("refuses capture when the caller can only read the saved destination", async () => {
  const member = await catalogMember(app, browser, "Viewer");
  const space = await catalogSpace(browser, "Shared");
  const parent = await browser.createPage(space, "Viewer destination");
  const viewerId = await member.id();
  ok(await browser.put(pageUrl(parent) + "/shares", { userId: viewerId, role: "viewer" }));
  app.db.$client.prepare("UPDATE users SET capture_target = ? WHERE id = ?").run(JSON.stringify({ pageId: parent, values: {} }), viewerId);
  const command = capture();
  expect(await send([command], await device(member))).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  ok(await member.post(inboxUrl, note), 409);
  expect(stored(command.payload.id)).toBeUndefined();
});

it("refuses signed-out, browser and scoped API tokens; a device cannot use the browser inbox route", async () => {
  const command = capture();
  expect(ok(await submit([command], {}), 401)).toMatchObject({ error: "unauthorized" });
  expect(ok(await browser.post(path, { incarnation, commands: [command] }), 401)).toMatchObject({ error: "unauthorized" });
  const token = ok(await browser.post("/api/tokens", { name: "Read-only", workspaceIds: [workspaceId], readOnly: true, expiresInDays: null })).token;
  expect(ok(await submit([command], bearer(token)), 401)).toMatchObject({ error: "unauthorized" });
  expect(ok(await anon.post(inboxUrl, note, auth), 403)).toMatchObject({ error: "mobile_route_not_allowed" });
  expect(stored(command.payload.id)).toBeUndefined();
});

it("refuses expired access and sessions without writing the capture", async () => {
  const id = ok(await anon.request("GET", sessions + "/current", undefined, auth)).session.id;
  const command = capture();
  app.db.$client.prepare("UPDATE mobile_device_sessions SET access_expires_at = ? WHERE id = ?").run(Date.now() - 1, id);
  expect(ok(await submit([command]), 401)).toMatchObject({ error: "access_token_expired" });
  app.db.$client.prepare("UPDATE mobile_device_sessions SET expires_at = ? WHERE id = ?").run(Date.now() - 1, id);
  expect(ok(await submit([command]), 401)).toMatchObject({ error: "session_expired" });
  expect(stored(command.payload.id)).toBeUndefined();
  expect(receiptCount(command.id)).toBe(0);
});
