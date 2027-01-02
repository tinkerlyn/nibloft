import type { MobileFeatureSpace, MobilePersonalFrame } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pages } from "../src/db/schema.js";
import { Client } from "./helpers.js";
import { fingerprint, prefix } from "./mobile-personal-test-helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { ada, anna, app, cleo, databasesOf, FEATURE, newSpace, notFound, ok, prepare, progressOf, setUp, space, turn } from "./tracker-setup-fixture.js";

// Which features are on in each space, for a device: with the personal stream, and the routes it may use.

beforeEach(prepare);
afterEach(() => app.close());
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

type Headers = ReturnType<typeof bearer>;
const device = async (browser: Client) => bearer((await signInDevice(new Client(app), browser)).access_token);
const call = (headers: Headers, path: string, body: object): Promise<LightMyRequestResponse> => new Client(app).post(prefix + path, body, headers);
type Copy = { frames: MobilePersonalFrame[]; cursor: unknown };
const framesOf = (page: { changes: { op: string; frame: MobilePersonalFrame }[] }) => page.changes.flatMap((change) => (change.op === "upsert" ? [change.frame] : []));

async function copy(headers: Headers, flags: object = { includeSpaceFeatures: true }): Promise<Copy> {
  const page = ok(await call(headers, "/snapshot", { limit: 200, ...flags }));
  expect(page.more).toBe(false);
  return { frames: framesOf(page), cursor: page.cursor };
}
const changes = async (headers: Headers, { frames, cursor }: Copy, flags: object = { includeSpaceFeatures: true }) =>
  ok(await call(headers, "/changes", { limit: 200, cursor, baseline: fingerprint(frames), ...flags }));
const told = ({ frames }: Pick<Copy, "frames">): MobileFeatureSpace[] => frames.flatMap((frame) => (frame.kind === "spaceFeatures" ? frame.value.spaces : []));
const on = async (client: Client) => told(await copy(await device(client)));

it("tells the members of a space which features are on, with the trackers there, and nobody else", async () => {
  const databases = await databasesOf(await setUp());
  const expected = [{ id: space, features: [{ id: "product_management", name: "Product management" }], trackers: [{ id: expect.any(String), databases }] }];
  expect(await on(anna)).toEqual(expected);
  expect(await on(ada)).toEqual(expected);
  expect(Object.keys(databases)).toEqual(expect.arrayContaining(["items", "projects", "sprints"]));
  // Somebody with a page of the space, or with nothing of it.
  expect(await on(cleo)).toEqual([]);
  ok(await anna.put(`/api/pages/${databases.items}/shares`, { userId: await cleo.id(), role: "viewer" }));
  const shared = await copy(await device(cleo));
  expect(shared.frames.filter(({ kind }) => kind === "spaceFeatures")).toEqual([]);
  expect(JSON.stringify(shared.frames)).not.toContain("product_management");
});

it("says the same of a feature that is off, not allowed, not available or was never there", async () => {
  await setUp();
  const headers = await device(ada);
  const kinds = async () => (await copy(headers)).frames.map(({ kind }) => kind);
  const empty = async () => expect(await kinds()).not.toContain("spaceFeatures");
  expect(told(await copy(headers))).toHaveLength(1);
  await turn(false);
  await empty();
  await turn(true);
  ok(await anna.patch("/api/admin/plugins/product_management", { enabled: false }));
  await empty();
  ok(await anna.patch("/api/admin/plugins/product_management", { enabled: true }));
  expect(told(await copy(headers))).toHaveLength(1);
});

it("sends a change with the next changes, and only then", async () => {
  const headers = await device(ada);
  const before = await copy(headers);
  expect(told(before)).toEqual([{ id: space, features: [{ id: "product_management", name: "Product management" }], trackers: [] }]);
  expect(await changes(headers, before)).toMatchObject({ changes: [], cursor: before.cursor });
  await setUp();
  const page = await changes(headers, before);
  expect(told({ frames: framesOf(page) })[0]!.trackers).toHaveLength(1);
  const after = await copy(headers);
  await turn(false);
  expect(told(after)).toHaveLength(1);
  const gone = await changes(headers, after);
  expect(gone.changes).toEqual([{ op: "remove", mask: expect.any(String) }]);
  // No longer a member: the same.
  await turn(true);
  const again = await copy(headers);
  ok(await anna.delete(`/api/workspaces/${space}/members/${await ada.id()}`));
  expect(framesOf(await changes(headers, again))).toEqual([]);
  expect(await on(ada)).toEqual([]);
});

it("leaves out databases in the trash or in another space", async () => {
  const databases = await databasesOf(await setUp());
  const mine = async () => (await on(ada))[0]!.trackers;
  const other = await newSpace();
  app.db.update(pages).set({ workspaceId: other, parentId: null }).where(eq(pages.id, databases.sprints!)).run();
  ok(await anna.delete(`/api/pages/${databases.releases ?? databases.projects}`));
  const { sprints: _moved, [databases.releases ? "releases" : "projects"]: _trashed, ...left } = databases;
  expect(await mine()).toEqual([{ id: expect.any(String), databases: left }]);
});

it("names no tracker of another space", async () => {
  const { trackerId } = await setUp();
  const other = await newSpace();
  await setUp(undefined, { into: other });
  expect((await on(ada)).map(({ id, trackers }) => [id, trackers!.map((tracker) => tracker.id)])).toEqual([[space, [trackerId]]]);
});

it("isn't sent to an app that doesn't ask, whose cursors stay as they were", async () => {
  await setUp();
  const headers = await device(ada);
  const old = await copy(headers, {});
  expect(old.frames.map(({ kind }) => kind)).not.toContain("spaceFeatures");
  await turn(false);
  expect(await changes(headers, old, {})).toMatchObject({ changes: [], cursor: old.cursor });
  expect((await new Client(app).get("/api/mobile/discovery")).json().operations).toMatchObject({ personal: { spaceFeatures: true }, spaceAdmin: { features: true } });
});

it("starts a batch again when a feature is switched off in the middle of it", async () => {
  const pageId = await anna.createPage(space, "Talk");
  for (const body of ["One", "Two"]) ok(await anna.post(`/api/pages/${pageId}/comments`, { body }));
  const headers = await device(anna);
  const first = ok(await call(headers, "/snapshot", { limit: 1, includeSpaceFeatures: true }));
  expect(first.more).toBe(true);
  // What goes on carries no kinds.
  expect((await call(headers, "/snapshot", { limit: 1, cursor: first.cursor, includeSpaceFeatures: true })).statusCode).toBe(400);
  await turn(false);
  const next = await call(headers, "/snapshot", { limit: 1, cursor: first.cursor });
  expect([next.statusCode, next.json().error]).toEqual([409, "personal_reset"]);
});

it("lets a device switch a feature as the browser does: owners only", async () => {
  const features = `/api/workspaces/${space}/features`;
  const [owner, editor, stranger] = [await device(anna), await device(ada), await device(cleo)];
  const anon = new Client(app);
  const list = ok(await anon.request("GET", features, undefined, owner)).features;
  expect(list).toEqual(ok(await anna.get(features)).features);
  for (const headers of [editor, stranger]) {
    notFound(await anon.request("GET", features, undefined, headers));
    notFound(await anon.request("PATCH", `${features}/product_management`, { enabled: false }, headers));
  }
  const off = ok(await anon.request("PATCH", `${features}/product_management`, { enabled: false }, owner)).features;
  expect(off).toMatchObject([{ id: "product_management", enabled: false }]);
  // Sent again after a lost answer.
  expect(ok(await anon.request("PATCH", `${features}/product_management`, { enabled: false }, owner)).features).toEqual(off);
  expect(await on(ada)).toEqual([]);
});

it("lets a device ask for the progress of a project, with the browser's answers", async () => {
  const { projects } = await databasesOf(await setUp());
  const project = ok(await anna.get(`/api/databases/${projects}`)).database.rows[0].id as string;
  const ask = async (headers: Headers, id = project) => new Client(app).request("GET", `${FEATURE}/progress/${id}`, undefined, headers);
  const headers = await device(ada);
  expect(ok(await ask(headers)).progress).toEqual(await progressOf(project));
  notFound(await ask(await device(cleo)));
  await turn(false);
  notFound(await ask(headers));
  // The other routes of the feature stay with the browser.
  const other = await new Client(app).request("GET", `${FEATURE}/spaces/${space}/trackers`, undefined, headers);
  expect([other.statusCode, other.json().error]).toEqual([403, "mobile_route_not_allowed"]);
});
