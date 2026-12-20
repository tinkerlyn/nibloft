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
  const headers = bearer((await signInDevice(anon, owner)).access_token);
  const storage = await new ReplicaManager(nodeSql, nodeFiles(root)).open({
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
  return { owner, storage, store, sync: new PreferenceSync(store, api) };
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
