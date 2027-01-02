import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { Client, usePartialDatabases } from "../../../server/test/helpers.ts";
import { bearer, signInDevice } from "../../../server/test/mobile-session-helpers.ts";
import { ada, anna, app, cleo, database, databasesOf, FEATURE, named as column, ok, prepare, setUp, space, turn } from "../../../server/test/tracker-setup-fixture.ts";
import { apiError, ConnectionError } from "../../src/connection/errors";
import { isOn } from "../../src/features/context";
import { placesIn } from "../../src/features/places";
import { trackerLists } from "../../src/features/trackers/lists";
import { indexCatalog } from "../../src/sidebar/model";
import { SyncEngine } from "../../src/sync";
import { connectionTransport } from "../../src/sync/wire";
import { fixture } from "../downloads/fixtures";

// What an iPad knows of the features of its spaces, from a server as it is: after each sync, offline, and from an older server.

let temp;
const open = [];
beforeEach(async () => {
  temp = makeTestTempDir("nibloft-device-features-");
  await prepare();
});
afterEach(async () => {
  usePartialDatabases(false);
  for (const close of open.splice(0)) await close();
  await app.close();
  removeTestTempDir(temp);
});

async function device(browser, { older = false } = {}) {
  const anon = new Client(app);
  const credentials = await signInDevice(anon, browser);
  const { operations } = ok(await anon.get("/api/mobile/discovery"));
  // As 0.6.0 describes itself, which knows neither the flag nor the frame.
  if (older) {
    delete operations.personal.spaceFeatures;
    delete operations.spaceAdmin.features;
  }
  const identity = { issuer: "https://localhost:3000", instanceId: "0".repeat(32), userId: await browser.id() };
  const asked = [];
  let offline = false;
  const request = async (path, { method = "GET", body, observeServerClock } = {}) => {
    if (offline) throw new ConnectionError("offline");
    asked.push({ path, body });
    const response = await anon.request(method, path, body, bearer(credentials.access_token));
    if (response.statusCode !== 200) throw apiError(response.statusCode, response.json());
    observeServerClock?.(Date.parse(response.headers.date), { elapsedMs: performance.now(), wallMs: Date.now(), bootId: "test" });
    return { data: response.json() };
  };
  const connection = {
    getSnapshot: () => ({ profiles: [{ profile: { ...identity, descriptor: { operations } } }] }),
    checkServerProfile: async () => {},
    pinAccount: async () => ({ request }),
  };
  const storage = await fixture(temp, { accountId: identity.userId, at: Date.now() });
  const engine = SyncEngine.open(storage.replica, {
    transport: connectionTransport(connection, identity),
    digest: async (value) => createHash("sha256").update(value).digest(),
    randomBytes,
  });
  open.push(async () => {
    engine.freeze();
    await storage.close();
  });
  return {
    engine,
    replica: storage.replica,
    asked,
    /** As the app asks for what somebody looks at. */
    request,
    /** The server is replaced by an older one. */
    replaced: () => delete operations.personal.spaceFeatures,
    /** And by a newer one: what this iPad has stored is from before. */
    updated: () => Object.assign(operations.personal, { spaceFeatures: true }),
    sync: async () => expect(await engine.sync()).toEqual({ phase: "idle" }),
    offline: (value) => {
      offline = value;
      storage.network(value ? "offline" : "online");
    },
  };
}
const named = [{ id: "product_management", name: "Product management" }];

it("has the places of a feature after a sync, also offline, and loses them with the sync after it is switched off", async () => {
  const databases = await databasesOf(await setUp());
  const d = await device(ada);
  let told = 0;
  d.engine.featureSpaces.subscribe(() => told++);
  expect(await d.engine.featureSpaces.read()).toEqual([]);
  await d.sync();
  const on = [{ id: space, features: named, trackers: [{ id: expect.any(String), databases }] }];
  expect(await d.engine.featureSpaces.read()).toEqual(on);
  expect(told).toBeGreaterThan(0);

  // Named from the catalog of the iPad: the page above the work items.
  const { pages } = indexCatalog(await d.engine.readPageTree());
  const [tracker] = trackerLists((await d.engine.featureSpaces.read())[0], pages);
  expect(tracker.title).toBe(pages.get(pages.get(databases.items).parentId).title);
  expect(tracker.databases.map(({ page }) => page.id).sort()).toEqual(Object.values(databases).sort());

  d.offline(true);
  expect(await d.engine.featureSpaces.read()).toEqual(on);
  await turn(false);
  d.offline(false);
  await d.sync();
  expect(await d.engine.featureSpaces.read()).toEqual([]);
  await turn(true);
  await d.sync();
  expect(await d.engine.featureSpaces.read()).toEqual(on);
  d.replaced();
  expect(await d.engine.featureSpaces.read()).toEqual([]);
  await d.sync();
  // All of that came with the requests that every sync makes.
  expect(d.asked.filter(({ path }) => path.includes("/features"))).toEqual([]);
});

it("says nothing from a copy that no longer counts", async () => {
  await setUp();
  const d = await device(ada);
  await d.sync();
  const { featureSpaces } = d.engine;
  const read = () => featureSpaces.read();
  const write = (table, query) =>
    d.replica.write(function* (tx) {
      yield* tx.run({ table }, query);
    });
  expect(await read()).toHaveLength(1);
  for (const [table, doubt, settled] of [
    ["sync_catalog", "UPDATE sync_catalog SET reset = 'access_changed'", "UPDATE sync_catalog SET reset = NULL"],
    ["sync_recovery", "INSERT INTO sync_recovery(singleton, reason, phase) VALUES (1, 'access_changed', 'choice')", "DELETE FROM sync_recovery"],
    ["personal_sync", "UPDATE personal_sync SET session = 'x' || session", "UPDATE personal_sync SET session = substr(session, 2)"],
    [
      "personal_sync",
      "UPDATE personal_sync SET cursor = json_set(cursor, '$.generation', 'x' || (cursor ->> '$.generation'))",
      "UPDATE personal_sync SET cursor = json_set(cursor, '$.generation', substr(cursor ->> '$.generation', 2))",
    ],
  ]) {
    await write(table, doubt);
    expect(await read(), doubt).toEqual([]);
    await write(table, settled);
    expect(await read(), settled).toHaveLength(1);
  }
  // Signed out while it is being read, and after.
  const reading = read();
  d.engine.freeze();
  expect(await reading).toEqual([]);
  expect(await read()).toEqual([]);
});

it("knows nothing of the features of a space whose single page somebody has", async () => {
  const databases = await databasesOf(await setUp());
  ok(await anna.put(`/api/pages/${databases.items}/shares`, { userId: await cleo.id(), role: "viewer" }));
  const d = await device(cleo);
  await d.sync();
  expect(d.engine.featureSpaces.supported()).toBe(true);
  expect(await d.engine.featureSpaces.read()).toEqual([]);
  expect((await d.engine.readPageTree()).shared.map(({ page }) => page.id)).toEqual([databases.items]);
});

it("shows somebody with one project no place and no switch, and the progress of what they may read", async () => {
  usePartialDatabases();
  const setup = await setUp();
  const { projects, releases } = await databasesOf(setup);
  const items = await database(setup.opens);
  const projectsData = await database(projects);
  const [project] = projectsData.rows;
  const [release] = (await database(releases)).rows;
  const { row: other } = ok(await anna.post(`/api/databases/${projects}/rows`, { title: "Other", values: { [column(projectsData, "Key").id]: "OTH" } }));
  const [status, ofProject, ofRelease] = ["Status", "Project", "Release"].map((name) => column(items, name));
  const done = status.config.options.find(({ name }) => name === "Done").id;
  const add = async (projectId, values = {}) =>
    ok(await anna.post(`/api/databases/${setup.opens}/rows`, { title: "Item", values: { [ofProject.id]: [projectId], [ofRelease.id]: [release.id], ...values } }));
  await add(project.id, { [status.id]: done });
  await add(other.id, { [status.id]: done });
  for (const { id } of [project, release]) ok(await anna.put(`/api/pages/${id}/shares`, { userId: await cleo.id(), role: "editor" }));

  const d = await device(cleo);
  await d.sync();
  const { spaces, shared } = await d.engine.readPageTree();
  // They have the project, and aren't in its space: `member` is false for its page, and the switches are for owners of a space.
  expect(shared.map(({ page }) => page.id)).toEqual(expect.arrayContaining([project.id]));
  expect(spaces.map((one) => one.space.id)).not.toContain(space);
  const features = { supported: true, members: new Set(spaces.map((one) => one.space.id)), spaces: new Map((await d.engine.featureSpaces.read()).map((one) => [one.id, one])) };
  expect(placesIn(features, space)).toEqual([]);
  expect(JSON.stringify(await d.replica.read("SELECT * FROM personal_frames"))).not.toContain("product_management");
  const refused = { status: 404 };
  await expect(d.request(`/api/workspaces/${space}/features`)).rejects.toMatchObject({ details: refused });
  await expect(d.request(`/api/workspaces/${space}/features/product_management`, { method: "PATCH", body: { enabled: false } })).rejects.toMatchObject({ details: refused });
  // The numbers are of the items that they may read: those of the other project, in the same release, aren't counted.
  const progress = async (id) => (await d.request(`${FEATURE}/progress/${id}`)).data.progress;
  expect(await progress(project.id)).toEqual({ databaseId: setup.opens, done: 1, started: 0, total: 2, cancelled: 0 });
  const whole = ok(await anna.get(`${FEATURE}/progress/${release.id}`)).progress;
  const theirs = await progress(release.id);
  expect([whole.done - theirs.done, whole.total - theirs.total]).toEqual([1, 1]);
  await expect(progress(other.id)).rejects.toMatchObject({ details: refused });
  await turn(false);
  await expect(progress(project.id)).rejects.toMatchObject({ details: refused });
});

it("asks an older server for nothing of this, and shows nothing of it", async () => {
  await setUp();
  const d = await device(anna, { older: true });
  await d.sync();
  await d.sync();
  expect(d.engine.featureSpaces.supported()).toBe(false);
  expect(await d.engine.featureSpaces.read()).toEqual([]);
  expect(JSON.stringify(d.asked)).not.toContain("includeSpaceFeatures");
  expect(d.asked.filter(({ path }) => path.includes("/features"))).toEqual([]);
  expect(isOn({ supported: false, members: new Set([space]) }, "product_management", space)).toBe(false);
  // The server is updated, with nothing else changed there.
  d.updated();
  await d.sync();
  expect(await d.engine.featureSpaces.read()).toMatchObject([{ id: space, features: named }]);
  d.asked.length = 0;
  await d.sync();
  expect(d.asked.filter(({ path }) => path.endsWith("/personal/snapshot"))).toEqual([]);
});
