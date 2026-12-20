// A queue saved by the app from before due dates and assignees could be set on the iPad (fixtures/old-queue, made by
// make.sh from the commit in its COMMIT file) opens unchanged in this app and is sent in order, each command once.
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { buildApp } from "../../../server/src/app.ts";
import { readContent } from "../../../server/src/collab.ts";
import { loadConfig } from "../../../server/src/config.ts";
import { openDb } from "../../../server/src/db/index.ts";
import { bearer } from "../../../server/test/mobile-session-helpers.ts";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { pendingSyncWork } from "../../src/sync/outbox";
import { personalTransport } from "../../src/sync/personal/wire";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const fixtureDir = new URL("./fixtures/old-queue/", import.meta.url);
const disposers = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of disposers.splice(0).reverse()) await close();
});

const unpack = async (file) => {
  await writeFile(file.slice(0, -3), gunzipSync(await readFile(file)));
  await rm(file);
};

it("opens and replays a queue saved before the edits existed: completions, a reply and an inbox action, in order, once each", async () => {
  const fixture = JSON.parse(await readFile(new URL("fixture.json", fixtureDir), "utf8"));
  // Run at the time the fixture was made, so its sign-in is still valid.
  vi.useFakeTimers({ now: fixture.madeAt + 60_000, toFake: ["Date"], shouldAdvanceTime: true });
  const root = await mkdtemp(join(tmpdir(), "nibloft-old-queue-"));
  disposers.push(() => removeTestTempDir(root));
  await cp(new URL("server.sqlite.gz", fixtureDir), join(root, "server", "nibloft.sqlite.gz"), { recursive: true });
  await unpack(join(root, "server", "nibloft.sqlite.gz"));
  await cp(new URL("replica/", fixtureDir), join(root, "replica"), { recursive: true });
  for (const file of fixture.files.filter((name) => name.endsWith(".gz"))) await unpack(join(root, "replica", file));

  // The secret the fixture's server was made with (the server test helpers' default): it signs the revisions.
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: join(root, "data"),
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  const app = await buildApp({ db: openDb(join(root, "server", "nibloft.sqlite")), config });
  disposers.push(async () => {
    await app.close();
    app.db.$client.close();
  });

  // This app and server: the edits are offered.
  const support = {
    stream: true,
    pages: true,
    comments: true,
    commentPages: true,
    commentWrites: true,
    reminders: true,
    notifications: true,
    tasks: true,
    taskSetDueDate: true,
    taskSetAssignees: true,
    taskAssigneeDirectory: true,
  };
  const writes = [];
  let offline = true;
  async function request(_session, route, options = {}) {
    if (offline) throw new ConnectionError("offline");
    const result = await app.inject({ method: options.method ?? "GET", url: "/api/mobile/v1" + route, headers: bearer(fixture.token), payload: options.body });
    if (result.statusCode >= 400) throw apiError(result.statusCode, result.json());
    expect(result.statusCode, result.body).toBe(200);
    const body = result.json();
    if (route === "/personal/commands") writes.push({ input: options.body, result: body });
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
  const manager = new ReplicaManager(nodeSql, nodeFiles(join(root, "replica")));
  manager.registerUnsentWork(pendingSyncWork);
  const replica = await manager.open(fixture.identity);
  disposers.push(() => replica.close());
  const engine = SyncEngine.open(replica, {
    transport,
    digest: async (bytes) => createHash("sha256").update(bytes).digest(),
    now: () => Date.now(),
    randomBytes,
  });
  engine.personal.watchPage(fixture.pageId);

  const stored = await replica.read("SELECT sequence, id, command, effect, base_values, state FROM sync_outbox ORDER BY sequence");
  expect(stored).toEqual(fixture.queued);
  expect(stored.map(({ command }) => JSON.parse(command).type)).toEqual(["task.check", "comment.reply", "notification.read", "task.check"]);

  offline = false;
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const sent = writes.flatMap(({ input }) => input.commands);
  // Each command once, exactly as the older app wrote it, and in the order it was queued.
  expect(sent.map(({ id }) => id)).toEqual(stored.map(({ id }) => id));
  for (const { id, command } of stored) expect(sent.find((item) => item.id === id)).toEqual(JSON.parse(command));
  expect(writes.flatMap(({ result }) => result.outcomes.map(({ outcome }) => outcome))).toEqual(["applied", "applied", "applied", "applied"]);
  expect(await replica.read("SELECT id FROM sync_outbox WHERE state <> 'applied'")).toEqual([]);
  expect(await engine.readNotSent()).toEqual([]);

  const lines = readContent(null, app.db, fixture.pageId).content[0].content;
  expect(lines.find(({ attrs }) => attrs.blockId === "plan").attrs.checked).toBe(true);
  const water = lines.filter(({ attrs }) => attrs.blockId === "water" || attrs.repeat === "1d");
  expect(water.some(({ attrs }) => attrs.checked)).toBe(true);
  const replies = app.db.$client.prepare("SELECT body FROM comments WHERE thread_id = ? ORDER BY created_at").all(fixture.threadId);
  expect(replies.map(({ body }) => body)).toContain("On it");
});
