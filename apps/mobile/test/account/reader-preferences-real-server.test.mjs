import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ok } from "../../../server/test/fixtures/mobile-catalog.ts";
import { Client, makeApp, setupAdmin } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { readerEdits } from "../../src/account/preferences/model";
import { SqlitePreferences } from "../../src/account/preferences/queue";
import { preferenceApi, preferenceCommandId, PreferenceSync } from "../../src/account/preferences/sync";
import { mobileApiPrefix } from "../../src/connection/client";
import { apiError } from "../../src/connection/errors";
import { ReplicaManager } from "../../src/storage/manager";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const stop = [];
afterEach(async () => {
  for (const close of stop.splice(0).reverse()) await close();
});
const nextId = () => preferenceCommandId(Date.now(), randomBytes(16));

async function fixture() {
  const app = await makeApp();
  stop.push(async () => {
    await app.close();
    app.db.$client.close();
  });
  const owner = await setupAdmin(app);
  const anon = new Client(app);
  const root = await mkdtemp(join(tmpdir(), "nibloft-reader-preferences-"));
  stop.push(() => removeTestTempDir(root));
  let devices = 0;
  /** An iPad of the owner: its own device session and its own replica. */
  async function ipad() {
    const headers = bearer((await signInDevice(anon, owner)).access_token);
    const storage = await new ReplicaManager(nodeSql, nodeFiles(join(root, String(devices++)))).open({
      canonicalOrigin: "https://localhost:3000",
      instanceId: "0".repeat(32),
      accountId: await owner.id(),
    });
    stop.push(() => storage.close());
    const api = preferenceApi(async (path, options) => {
      const result = await anon.request(options?.method ?? "GET", "/api/mobile/v1" + path.slice(mobileApiPrefix.length), options?.body, headers);
      if (result.statusCode !== 200) throw apiError(result.statusCode, result.json());
      return { data: result.json(), status: 200, notModified: false };
    });
    const store = new SqlitePreferences(storage, nextId);
    return { storage, store, api, sync: new PreferenceSync(store, api) };
  }
  return { owner, ipad, ...(await ipad()) };
}

it("carries the reader settings kept on this iPad to the account once, keeping what the account already chose", async () => {
  const { owner, storage, store, sync } = await fixture();
  ok(await owner.put("/api/me/reader-settings", { quoteTarget: "side-pane", futureOption: { kept: true } }));
  await store.setReader({ defaultZoom: 1.25, quoteTarget: "ask", colorLabels: { purple: "Theorem" } });
  expect(await store.snapshot()).toMatchObject({ readerSynced: false, reader: { defaultZoom: 1.25 } });

  await sync.run();
  expect(ok(await owner.get("/api/me/reader-settings")).settings).toMatchObject({
    defaultZoom: 1.25,
    quoteTarget: "side-pane",
    colorLabels: { purple: "Theorem" },
    futureOption: { kept: true },
  });
  expect(await store.snapshot()).toMatchObject({
    readerSynced: true,
    pending: 0,
    reader: { defaultZoom: 1.25, quoteTarget: "side-pane", colorLabels: { purple: "Theorem" } },
  });
  expect(await storage.read("SELECT reader FROM account_preferences")).toEqual([{ reader: "{}" }]);
}, 30_000);

it("sends reader changes as queued preference edits and keeps a later browser change of the same setting", async () => {
  const { owner, store, sync } = await fixture();
  await sync.run();
  for (const edit of readerEdits({ defaultColor: "blue", showOthersAnnotations: false })) await store.enqueue(nextId(), edit);
  // The browser changes one of the two settings before the iPad's queued edits reach the server.
  ok(await owner.put("/api/me/reader-settings", { defaultColor: "red" }));
  await sync.run();
  expect(ok(await owner.get("/api/me/reader-settings")).settings).toMatchObject({ defaultColor: "red", showOthersAnnotations: false });
  const view = await store.snapshot();
  expect(view).toMatchObject({ pending: 0, reader: { defaultColor: "red", showOthersAnnotations: false } });
  expect(view.notices).toEqual({ "reader.defaultColor": "conflict" });
}, 30_000);

it("keeps a browser choice made after the iPad read the account, even though the carried value is newer", async () => {
  const { owner, store, api } = await fixture();
  await store.setReader({ quoteTarget: "ask", defaultZoom: 1.25 });
  // The iPad reads "never chosen"; the browser chooses; only then does the iPad create its carry-over edits from that
  // read, so they are newer than the browser's change.
  await store.refresh(() => api.read());
  ok(await owner.put("/api/me/reader-settings", { quoteTarget: "side-pane" }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  await store.adoptDeviceReader();
  await new PreferenceSync(store, api).run();
  expect(ok(await owner.get("/api/me/reader-settings")).settings).toMatchObject({ quoteTarget: "side-pane", defaultZoom: 1.25 });
  expect(await store.snapshot()).toMatchObject({ pending: 0, notices: {}, reader: { quoteTarget: "side-pane", defaultZoom: 1.25 } });
}, 30_000);

it("lets the first of two iPads fill a never-chosen setting and the second give way without a notice", async () => {
  const { owner, ipad, store: first, sync: firstSync } = await fixture();
  const second = await ipad();
  await first.setReader({ defaultZoom: 1.25 });
  await second.store.setReader({ defaultZoom: 1.5, defaultColor: "green" });
  // The second reads "never chosen", the first fills the setting, then the second carries its value over from that read.
  await second.store.refresh(() => second.api.read());
  await firstSync.run();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await second.store.adoptDeviceReader();
  await second.sync.run();
  expect(ok(await owner.get("/api/me/reader-settings")).settings).toMatchObject({ defaultZoom: 1.25, defaultColor: "green" });
  for (const store of [first, second.store]) {
    expect(await store.snapshot()).toMatchObject({ pending: 0, notices: {}, reader: { defaultZoom: 1.25 } });
  }
}, 30_000);

it("sends which e-mails somebody gets and what they watch by themselves, also after a time without a connection, and keeps a later change of the browser", async () => {
  const { owner, ipad, storage, store, sync } = await fixture();
  const other = await ipad();
  // Chosen before the first answer: shown at once, and sent when it is known what it changes.
  await store.enqueue(nextId(), { field: "watch.commented", value: false });
  expect(await store.snapshot()).toMatchObject({ served: [], values: { "watch.commented": false, "watch.created": true, "email.watched": false, "email.assigned": true } });
  await sync.run();
  await other.sync.run();
  expect((await store.snapshot()).served).toEqual(expect.arrayContaining(["watch.created", "watch.assigned", "watch.commented", "watch.mentioned", "email.assigned", "email.watched"]));
  const watching = async () => ok(await owner.get("/api/account/watching")).prefs;
  const mail = async () => ok(await owner.get("/api/account/email")).prefs;
  expect(await watching()).toEqual({ created: true, assigned: true, commented: false, mentioned: true });

  // Both are changed here without a connection; one of them in the browser afterwards.
  await store.enqueue(nextId(), { field: "email.watched", value: true });
  await store.enqueue(nextId(), { field: "email.assigned", value: false });
  await store.enqueue(nextId(), { field: "watch.assigned", value: false });
  await store.enqueue(nextId(), { field: "watch.mentioned", value: false });
  await new Promise((resolve) => setTimeout(resolve, 5));
  ok(await owner.put("/api/account/watching", { mentioned: false }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  ok(await owner.put("/api/account/watching", { mentioned: true }));
  await sync.run();
  expect(await watching()).toEqual({ created: true, assigned: false, commented: false, mentioned: true });
  expect(await mail()).toMatchObject({ assigned: false, watched: true, mentions: true, replies: true, reminders: true });
  expect(await store.snapshot()).toMatchObject({ pending: 0, notices: { "watch.mentioned": "conflict" }, values: { "watch.mentioned": true, "watch.assigned": false, "email.watched": true } });
  expect(await storage.read("SELECT id FROM preference_commands")).toEqual([]);
  await other.sync.run();
  expect(await other.store.snapshot()).toMatchObject({ values: { "watch.assigned": false, "watch.mentioned": true, "email.assigned": false, "email.watched": true } });
}, 30_000);
