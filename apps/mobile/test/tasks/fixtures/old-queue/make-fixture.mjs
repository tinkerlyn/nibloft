// Writes the old-queue fixture: an iPad replica and its server, saved by the app from before due dates and
// assignees could be set on the iPad. Not a test of its own: make.sh copies it into a checkout of that older
// commit as a test file and runs it there. See README.md.
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { writeInitialContent } from "../../../server/src/collab.ts";
import { Client, inviteUser, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { queueDiscussion } from "../../src/discussion/model";
import { queueInboxAction } from "../../src/reminders/replica";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine } from "../../src/sync";
import { pendingSyncWork } from "../../src/sync/outbox";
import { personalTransport } from "../../src/sync/personal/wire";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const out = process.env.OLD_QUEUE_OUT;
// The time the fixture was made at; the test that opens it runs at the same time, so its sign-in is still valid.
const madeAt = Date.UTC(2026, 2, 8, 8, 0, 0);

const disposers = [];
afterEach(async () => {
  vi.useRealTimers();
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

it.skipIf(!out)("writes the old-queue fixture", async () => {
  vi.useFakeTimers({ now: madeAt, toFake: ["Date"], shouldAdvanceTime: true });
  const app = await makeApp();
  disposers.push(async () => {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  });
  const owner = await setupAdmin(app);
  const reader = await inviteUser(app, owner, { name: "Reader", email: "edits@example.test", password: "passphrase-edits" });
  const readerId = await reader.id();
  const hidden = await inviteUser(app, owner, { name: "Hidden", email: "hidden@example.test", password: "passphrase-hidden" });
  const hiddenId = await hidden.id();
  const spaceId = await owner.personalWorkspace();
  const pageId = await owner.createPage(spaceId, "Project notes");
  json(await owner.put(`/api/pages/${pageId}/shares`, { userId: readerId, role: "editor" }));
  writeInitialContent(app.db, pageId, {
    type: "doc",
    content: [
      {
        type: "taskList",
        content: [
          task("plan", "Plan the launch", { people: [{ id: hiddenId, name: "Hidden" }] }),
          task("water", "Water plants", { repeat: "1d", date: "2026-03-08" }),
        ],
      },
    ],
  });
  const { thread } = json(await owner.post(`/api/pages/${pageId}/comments`, { body: `Can you look, <@${readerId}>?` }));

  const token = await signInDevice(new Client(app), reader);
  const support = { stream: true, pages: true, comments: true, commentPages: true, commentWrites: true, reminders: true, notifications: true, tasks: true };
  let offline = false;
  async function request(_session, route, options = {}) {
    if (offline) throw new ConnectionError("offline");
    const result = await app.inject({
      method: options.method ?? "GET",
      url: "/api/mobile/v1" + route,
      headers: bearer(token.access_token),
      payload: options.body,
    });
    if (result.statusCode >= 400) throw apiError(result.statusCode, result.json());
    return json(result);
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
  const path = await mkdtemp(join(tmpdir(), "nibloft-old-queue-"));
  disposers.push(() => removeTestTempDir(path));
  const identity = { canonicalOrigin: "https://tasks.test", instanceId: "1".repeat(32), accountId: readerId };
  const manager = new ReplicaManager(nodeSql, nodeFiles(path));
  manager.registerUnsentWork(pendingSyncWork);
  const replica = await manager.open(identity);
  const engine = SyncEngine.open(replica, {
    transport,
    digest: async (bytes) => createHash("sha256").update(bytes).digest(),
    now: () => Date.now(),
    randomBytes,
  });
  engine.personal.watchPage(pageId);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await engine.refreshDiscussion(pageId);
  const row = async (key) => (await engine.readTasks()).rows.find((item) => item.value.key === "b:" + key);

  // Offline: a completion, a comment reply, an inbox action and a completion of a repeating task.
  offline = true;
  await engine.queueTask(await row("plan"), true);
  await queueDiscussion(engine, pageId, thread.id, "Reader", { type: "comment.reply", body: "On it" }, readerId);
  const inbox = await engine.readReminderInbox();
  expect(inbox.activity).toHaveLength(1);
  await queueInboxAction(engine, inbox.activity[0]);
  await engine.queueTask(await row("water"), true, new Date(2026, 2, 8, 9));
  const queued = await replica.read("SELECT sequence, id, command, effect, base_values, state FROM sync_outbox ORDER BY sequence");
  expect(queued.map(({ command }) => JSON.parse(command).type)).toEqual([
    "task.check",
    "comment.reply",
    expect.stringMatching(/^(inbox|notification|activity)\./),
    "task.check",
  ]);
  await replica.close();

  // Saved gzipped: the test unpacks each *.gz next to where it was.
  await mkdir(out, { recursive: true });
  const gzip = async (file) => {
    await writeFile(file + ".gz", gzipSync(await readFile(file), { level: 9 }));
    await rm(file);
  };
  app.db.$client.exec(`VACUUM INTO '${join(out, "server.sqlite").replaceAll("'", "''")}'`);
  await gzip(join(out, "server.sqlite"));
  await cp(path, join(out, "replica"), { recursive: true });
  const entries = await readdir(join(out, "replica"), { recursive: true, withFileTypes: true });
  const sqlite = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".sqlite"));
  for (const entry of sqlite) await gzip(join(entry.parentPath, entry.name));
  const files = (await readdir(join(out, "replica"), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(join(out, "replica").length + 1));
  await writeFile(
    join(out, "fixture.json"),
    JSON.stringify({ madeAt, token: token.access_token, identity, pageId, threadId: thread.id, readerId, queued, files: files.sort() }, null, 2) + "\n",
  );
});
