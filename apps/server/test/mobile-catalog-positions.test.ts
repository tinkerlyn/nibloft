import { setTimeout as delay } from "node:timers/promises";
import { rmSync } from "node:fs";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import {
  mobileCatalogChangesInput,
  mobileCatalogChangesSchema,
  mobileCatalogSnapshotSchema,
  type MobileCatalogChanges,
  type MobileCatalogEntry,
} from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { catalogBindings, materializeCatalog } from "../src/mobile/catalog/projection.js";
import { deviceCredential } from "../src/mobile/sessions/store.js";
import { CATALOG_DIGEST_INTERVAL_MS, createCatalogChangesStore, type DeferredRead } from "../src/mobile/changes/store.js";
import { catalogCommandWrites } from "../src/mobile/changes/writes.js";
import { catalogCursors } from "../src/mobile/changes/cursor.js";
import { libraryLinkIndexer } from "../src/mobile/library/link-index.js";
import { timeOrderedId } from "../src/audit.js";
import { catalogWatermarks } from "../src/mobile/changes/watermark.js";
import type { MobilePrincipal } from "../src/mobile/sessions/store.js";
import { catalogMember, catalogSpace, ok } from "./fixtures/mobile-catalog.js";
import { applyChanges, baselineOf, changesPath, ordered, snapshotPath } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

vi.mock("node:timers/promises", { spy: true });

let app: FastifyInstance;
let admin: Client;
let anon: Client;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
  rmSync(app.config.dataDir, { recursive: true, force: true });
  vi.useRealTimers();
});

const signIn = async (browser: Client) => bearer((await signInDevice(anon, browser)).access_token);
type Headers = Awaited<ReturnType<typeof signIn>>;
const post = (body: object, auth: Headers) => anon.post(changesPath, { fingerprintVersion: 1, ...body }, auth);
const projections = [
  { name: "plain", query: "", input: {} },
  { name: "metadata", query: "&libraryMetadata=1", input: { libraryMetadata: 1 } },
  { name: "extended revisions", query: "&sidebarVersion=1&extendedRevisions=1", input: { sidebarVersion: 1, extendedRevisions: true } },
  {
    name: "sidebar, metadata and extended revisions",
    query: "&sidebarVersion=2&libraryMetadata=1&extendedRevisions=1",
    input: { sidebarVersion: 2, libraryMetadata: 1, extendedRevisions: true },
  },
];

function wire(response: LightMyRequestResponse) {
  // Node's Date header describes the request's wall time, independently of the app.
  const { date: _date, ...headers } = response.headers;
  return { status: response.statusCode, headers, body: response.body };
}

async function snapshot(auth: Headers, query = "", limit = 500) {
  const entries: MobileCatalogEntry[] = [];
  const responses: ReturnType<typeof wire>[] = [];
  let cursor: string | null = null;
  let watermark;
  do {
    const reply = await anon.request("GET", `${snapshotPath}?limit=${limit}${query}${cursor ? `&cursor=${cursor}` : ""}`, undefined, auth);
    responses.push(wire(reply));
    const page = mobileCatalogSnapshotSchema.parse(ok(reply));
    watermark ??= page.watermark;
    expect(page.watermark).toEqual(watermark);
    entries.push(...page.entries);
    cursor = page.nextCursor;
  } while (cursor);
  return { entries, watermark: watermark!, responses };
}

const cases = ["no access", "one shared page", "member of a different space"].flatMap((readerKind) =>
  projections.map((projection) => ({ readerKind, ...projection })),
);
it.each(cases)("keeps every $name response byte-identical across private actions for a reader with $readerKind", async ({ readerKind, query, input }) => {
  const owner = await catalogMember(app, admin, "Owner");
  const reader = await catalogMember(app, admin, "Reader");
  const privateSpace = await owner.personalWorkspace();
  const visibleSpace = await reader.personalWorkspace();
  const privateRoot = await owner.createPage(privateSpace, "Private root");
  const privatePage = await owner.createPage(privateSpace, "Private target");
  await reader.createPage(visibleSpace, "Visible page in personal space");
  if (readerKind === "one shared page") {
    const shared = await owner.createPage(privateSpace, "The shared page", privateRoot);
    ok(await owner.put(`/api/pages/${shared}/shares`, { userId: await reader.id(), role: "viewer" }));
  }
  if (readerKind === "member of a different space") {
    const team = await catalogSpace(admin, "Different space");
    ok(await admin.put(`/api/workspaces/${team}/members`, { userId: await reader.id(), role: "editor" }));
    await admin.createPage(team, "Visible team page");
  }
  const auth = await signIn(reader);
  const base = await snapshot(auth, query, 1);
  expect(base.responses.length).toBeGreaterThan(1);
  const request = { ...input, watermark: base.watermark, limit: 1 };
  const initial = await post(request, auth);
  const last = mobileCatalogChangesSchema.parse(ok(initial));
  expect(last).toMatchObject({ more: false, changes: [], watermark: base.watermark });
  const cursorRequest = { ...input, cursor: last.cursor, limit: 1 };
  const baselineRequest = { ...request, baseline: baselineOf(base.entries) };
  const observe = async () => ({
    fromWatermark: wire(await post(request, auth)),
    fromCursor: wire(await post(cursorRequest, auth)),
    withBaseline: wire(await post(baselineRequest, auth)),
    snapshot: (await snapshot(auth, query, 1)).responses,
  });
  const before = await observe();
  const operations: [string, () => Promise<unknown>][] = [
    ["create page", () => owner.createPage(privateSpace, "New unreadable page", privateRoot)],
    ["rename page", async () => ok(await owner.patch(`/api/pages/${privatePage}`, { title: "Renamed private page" }))],
    ["move page", async () => ok(await owner.post(`/api/pages/${privatePage}/move`, { parentId: privateRoot }))],
    ["trash page", async () => ok(await owner.delete(`/api/pages/${privatePage}`))],
    ["create space", () => catalogSpace(admin, "New private space")],
    ["disable user", async () => ok(await admin.patch(`/api/admin/users/${await owner.id()}`, { disabled: true }))],
  ];
  for (const [label, change] of operations) {
    await change();
    expect(await observe(), label).toEqual(before);
  }
});

it.each(projections)("reconciles at least 24 alternating visible and invisible writes for $name with replay at every position", async ({ query, input }) => {
  const reader = await catalogMember(app, admin, "Reader");
  const visibleSpace = await reader.personalWorkspace();
  const privateSpace = await admin.personalWorkspace();
  const parent = await reader.createPage(visibleSpace, "Visible parent");
  const hidden = await admin.createPage(privateSpace, "Unreadable page");
  const auth = await signIn(reader);
  let { entries, watermark } = await snapshot(auth, query);
  let cursor: MobileCatalogChanges["cursor"] | undefined;
  const now = Date.now();
  const time = vi.spyOn(Date, "now");
  for (let batch = 0; batch < 4; batch++) {
    time.mockReturnValue(now + batch * CATALOG_DIGEST_INTERVAL_MS);
    const visible = await reader.createPage(visibleSpace, `Visible child ${batch}`);
    ok(await admin.patch(`/api/pages/${hidden}`, { title: `Private title ${batch}` }));
    ok(await reader.post(`/api/pages/${visible}/move`, { parentId: parent }));
    await admin.createPage(privateSpace, `Private new page ${batch}`);
    ok(await reader.patch(`/api/pages/${parent}`, { title: `Parent ${batch}` }));
    if (batch % 2 === 1) ok(await reader.delete(`/api/pages/${visible}`));
    ok(await admin.post(`/api/pages/${hidden}/move`, { parentId: null, index: batch }));

    const base = cursor ? { cursor } : { watermark };
    expect((await post({ ...input, ...base }, auth)).json()).toMatchObject({ reason: "baseline_required" });
    let next: object = { ...input, ...base, baseline: baselineOf(entries), limit: 1 };
    const changes: MobileCatalogChanges["changes"] = [];
    let page: MobileCatalogChanges;
    do {
      const first = await post(next, auth);
      page = mobileCatalogChangesSchema.parse(ok(first));
      await admin.createPage(privateSpace, "Private write between retries");
      expect(wire(await post(next, auth))).toEqual(wire(first));
      changes.push(...page.changes);
      next = { ...input, cursor: page.cursor, limit: 1 };
    } while (page.more);
    entries = applyChanges(entries, changes);
    expect(BigInt(page.watermark!.seq)).toBe(BigInt(watermark.seq) + 1n);
    watermark = page.watermark!;
    cursor = page.cursor;
    expect(mobileCatalogChangesSchema.parse(ok(await post({ ...input, cursor }, auth))).changes).toEqual([]);
  }
  const fresh = await snapshot(auth, query);
  expect(watermark).toEqual(fresh.watermark);
  expect(ordered(entries)).toEqual(ordered(fresh.entries));
});

it("resets signed old watermarks and cursors once, and rejects an old cursor from another session", async () => {
  const auth = await signIn(admin);
  const otherSession = await signIn(admin);
  const initial = await snapshot(auth);
  const userId = await admin.id();
  const sessionId = app.db.$client.prepare("SELECT id FROM mobile_device_sessions ORDER BY rowid LIMIT 1").pluck().get() as string;
  const principal = { user: { id: userId }, sessionId } as MobilePrincipal;
  const old = { incarnation: initial.watermark.incarnation, seq: "1", frameCount: initial.watermark.frameCount };
  const watermark = catalogWatermarks(app.config.appSecret).issue(userId, old, old.frameCount);
  const cursor = catalogCursors(app.config.appSecret).issue(principal, old.incarnation, old);
  for (const base of [{ watermark }, { cursor }]) {
    const response = await post(base, auth);
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: "catalog_changes_reset", reason: "cursor_pruned", generation: old.incarnation });
  }
  expect((await post({ cursor }, otherSession)).statusCode).toBe(400);
  const fresh = await snapshot(auth);
  const result = mobileCatalogChangesSchema.parse(ok(await post({ watermark: fresh.watermark }, auth)));
  expect(result).toMatchObject({ watermark: fresh.watermark, changes: [], more: false });
  expect(mobileCatalogChangesSchema.parse(ok(await post({ cursor: result.cursor }, auth)))).toEqual(result);
});

it("keeps bulk revisions, the personal feed and a live link stream unchanged by a private page edit", async () => {
  const reader = await catalogMember(app, admin, "Reader");
  const ownSpace = await reader.personalWorkspace();
  const hidden = await admin.createPage(await admin.personalWorkspace(), "Private task source");
  const visible = await reader.createPage(ownSpace, "Visible root");
  await reader.createPage(ownSpace, "Visible child", visible);
  libraryLinkIndexer(app.db)(100, Infinity);
  app.db.$client.prepare("INSERT INTO page_tasks (page_id, position, block_id, text) VALUES (?, 0, 'test', 'Private task')").run(hidden);
  const auth = await signIn(reader);
  const personal = await anon.post("/api/mobile/v1/personal/snapshot", {}, auth);
  const saved = ok(personal);
  const links = "/api/mobile/v1/library/links";
  const { cursor } = ok(await anon.post(links, {}, auth));
  const pullLinks = () => anon.post(links, { cursor }, auth);
  const changes = () => anon.post("/api/mobile/v1/personal/changes", { cursor: saved.cursor, baseline: "" }, auth);
  const revisions = () => anon.post("/api/mobile/v1/catalog/revisions", { ids: [visible, hidden], extendedRevisions: true }, auth);
  const before = await Promise.all([pullLinks(), changes(), revisions()]);
  for (const response of before) expect(response.statusCode).toBe(200);
  expect(saved.changes).toEqual([]);
  expect(before[2]!.json().pages.map(({ id }: { id: string }) => id)).toEqual([visible]);
  const clock = () => app.db.$client.prepare<[], number>("SELECT replica_seq FROM mobile_personal_clock").pluck().get()!;
  const seq = clock();
  ok(await admin.patch(`/api/pages/${hidden}`, { title: "Renamed private task source" }));
  expect(clock()).toBeGreaterThan(seq);
  const rateIndependent = (response: LightMyRequestResponse) => {
    const observed = wire(response);
    // These routes still report the calling account's own request count.
    const { "x-ratelimit-remaining": _remaining, "x-ratelimit-reset": _reset, ...headers } = observed.headers;
    return { ...observed, headers };
  };
  expect((await Promise.all([pullLinks(), changes(), revisions()])).map(rateIndependent)).toEqual(before.map(rateIndependent));
  expect(rateIndependent(await anon.post("/api/mobile/v1/personal/snapshot", {}, auth))).toEqual(rateIndependent(personal));
});

it("does not ask for a baseline after an unreadable ancestor moves between unreadable parents", async () => {
  const reader = await catalogMember(app, admin, "Reader");
  const space = await admin.personalWorkspace();
  const first = await admin.createPage(space, "Unreadable first branch");
  const second = await admin.createPage(space, "Unreadable second branch");
  const hidden = await admin.createPage(space, "Unreadable ancestor", first);
  const shared = await admin.createPage(space, "Shared page", hidden);
  ok(await admin.put(`/api/pages/${shared}/shares`, { userId: await reader.id(), role: "viewer" }));
  const auth = await signIn(reader);
  const before = await snapshot(auth, "&libraryMetadata=1", 1);
  const request = { watermark: before.watermark, libraryMetadata: 1 };
  const probe = await post(request, auth);
  expect(probe.statusCode).toBe(200);
  ok(await admin.post(`/api/pages/${hidden}/move`, { parentId: second }));
  expect(wire(await post(request, auth))).toEqual(wire(probe));
  expect((await snapshot(auth, "&libraryMetadata=1", 1)).responses).toEqual(before.responses);
});

it("replays a pending start past the comparison limit, and rechecks authorization after a revoke and regrant", async () => {
  const reader = await catalogMember(app, admin, "Reader");
  const space = await admin.personalWorkspace();
  const shared = await admin.createPage(space, "Shared root");
  const userId = await reader.id();
  const share = () => admin.put(`/api/pages/${shared}/shares`, { userId, role: "viewer" });
  ok(await share());
  const auth = await signIn(reader);
  const base = await snapshot(auth);
  ok(await admin.patch(`/api/pages/${shared}`, { title: "Renamed root" }));
  await admin.createPage(space, "New shared child", shared);
  const request = { watermark: base.watermark, baseline: baselineOf(base.entries), limit: 1 };
  const started = await post(request, auth);
  const first = mobileCatalogChangesSchema.parse(ok(started));
  expect(first.more).toBe(true);
  for (let i = 0; i < 12; i++) expect(wire(await post(request, auth))).toEqual(wire(started));
  ok(await admin.delete(`/api/pages/${shared}/shares/${userId}`));
  ok(await share());
  const next = await post({ cursor: first.cursor }, auth);
  expect(next.statusCode).toBe(409);
  expect(next.json()).toMatchObject({ reason: "batch_changed" });
});

it("waits two seconds between digest evaluations and makes a deferred poll byte-identical to a quiet poll", async () => {
  const reader = await catalogMember(app, admin, "Reader");
  const space = await admin.personalWorkspace();
  const branchA = await admin.createPage(space, "Private branch A");
  const branchB = await admin.createPage(space, "Private branch B");
  const parent = await admin.createPage(space, "Private parent", branchA);
  const shared = await admin.createPage(space, "Shared", parent);
  ok(await admin.put(`/api/pages/${shared}/shares`, { userId: await reader.id(), role: "viewer" }));
  const auth = await signIn(reader);
  const second = await signIn(reader);
  const base = await snapshot(auth);
  const request = { watermark: base.watermark };
  const quiet = await post(request, auth);
  const quietSecond = await post(request, second);
  const now = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(now);
  let visits = 0;
  app.db.$client.function("mobile_changes_candidate_step", (_id: string) => {
    visits++;
    return 1;
  });
  const write = (target: string) => app.db.$client.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(target, parent);
  write(branchB);
  expect(wire(await post(request, auth))).toEqual(wire(quiet));
  const initialVisits = visits;
  expect(initialVisits).toBeGreaterThan(0);
  for (let i = 0; i < 12; i++) {
    write(i % 2 ? branchB : branchA);
    expect(wire(await post(request, auth))).toEqual(wire(quiet));
    expect(wire(await post({ ...request, baseline: baselineOf(base.entries) }, second))).toEqual(wire(quietSecond));
  }
  expect(visits).toBe(initialVisits);
  ok(await admin.patch(`/api/pages/${shared}`, { title: "Changed while deferred" }));
  time.mockReturnValue(now + CATALOG_DIGEST_INTERVAL_MS - 1);
  expect(wire(await post(request, auth))).toEqual(wire(quiet));
  expect(visits).toBe(initialVisits);
  time.mockReturnValue(now + CATALOG_DIGEST_INTERVAL_MS);
  expect((await post(request, auth)).json()).toMatchObject({ reason: "baseline_required" });
  const afterProbe = visits;
  expect(afterProbe).toBeGreaterThan(initialVisits);
  const delta = mobileCatalogChangesSchema.parse(ok(await post({ ...request, baseline: baselineOf(base.entries) }, auth)));
  expect(visits).toBe(afterProbe);
  expect(delta.changes).toContainEqual({ type: "upsert", entry: expect.objectContaining({ title: "Changed while deferred" }) });
});

it("uses one extra evaluation for the account's own writes and defers further command readback to the boundary", async () => {
  const space = await admin.personalWorkspace();
  const id = await admin.createPage(space, "Original");
  const auth = await signIn(admin);
  const base = await snapshot(auth);
  const credential = deviceCredential(app.db, auth.authorization!.slice("Bearer ".length));
  if (credential.error) throw new Error(credential.error);
  const store = createCatalogChangesStore(app.db, app.config.appSecret);
  let replica = { watermark: base.watermark, entries: base.entries };
  const poll = (deferred?: DeferredRead) =>
    store.read(
      () => credential.principal,
      mobileCatalogChangesInput.parse({ fingerprintVersion: 1, watermark: replica.watermark, baseline: baselineOf(replica.entries) }),
      deferred,
    );
  const apply = (reply: ReturnType<typeof poll>) => {
    const delta = mobileCatalogChangesSchema.parse(reply);
    replica = { watermark: delta.watermark!, entries: applyChanges(replica.entries, delta.changes) };
    return delta.changes;
  };
  const command = (type: "favorite.add" | "favorite.remove") => ({ id: timeOrderedId(), type, payload: { id }, base: {}, dependsOn: [] });
  const send = async (edit: ReturnType<typeof command>) =>
    expect(
      ok(
        await anon.post(
          "/api/mobile/v1/commands",
          {
            incarnation: base.watermark.incarnation,
            commands: [edit],
          },
          auth,
        ),
      ).outcomes[0]?.outcome,
    ).toBe("applied");

  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  ok(await admin.patch(`/api/pages/${id}`, { title: "Browser edit" }));
  expect(apply(poll())).toContainEqual({ type: "upsert", entry: expect.objectContaining({ title: "Browser edit" }) });
  await send(command("favorite.add"));
  expect(apply(poll())).toContainEqual({ type: "upsert", entry: expect.objectContaining({ type: "favorite", pageId: id }) });
  const removal = command("favorite.remove");
  await send(removal);
  const deferred = poll();
  if (!("waitFor" in deferred)) throw new Error("Expected a deferred readback");
  expect(deferred).toMatchObject({ waitFor: CATALOG_DIGEST_INTERVAL_MS, resumeAt: now + CATALOG_DIGEST_INTERVAL_MS });
  expect(apply(poll(deferred))).toEqual([expect.objectContaining({ type: "remove" })]);
  expect(replica.entries.some((entry) => entry.type === "favorite")).toBe(false);
  clock.mockReturnValue(now + CATALOG_DIGEST_INTERVAL_MS);
  ok(await admin.patch(`/api/pages/${id}`, { title: "Another browser edit" }));
  await send(removal);
  expect(apply(poll())).toEqual([]);
});

it("shares the digest allowance across an account's projection variants", async () => {
  const id = await admin.createPage(await admin.personalWorkspace(), "Original");
  const auth = await signIn(admin);
  const plain = await snapshot(auth);
  const sidebar = await snapshot(auth, "&sidebarVersion=1");
  const input = { watermark: sidebar.watermark, sidebarVersion: 1 };
  const quiet = await post(input, auth);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);

  ok(await admin.patch(`/api/pages/${id}`, { title: "Visible edit" }));
  expect((await post({ watermark: plain.watermark }, auth)).json()).toMatchObject({ reason: "baseline_required" });
  expect(wire(await post(input, auth))).toEqual(wire(quiet));
  clock.mockReturnValue(now + CATALOG_DIGEST_INTERVAL_MS);
  expect((await post(input, auth)).json()).toMatchObject({ reason: "baseline_required" });
});

it("does not open a reader's digest window for another account's command and group grant", async () => {
  const reader = await catalogMember(app, admin, "Reader");
  const other = await catalogMember(app, admin, "Other");
  const id = await reader.createPage(await reader.personalWorkspace(), "Visible original");
  const hidden = await admin.createPage(await admin.personalWorkspace(), "Hidden page");
  const group = ok(await admin.post("/api/admin/groups", { name: "Private group" })).group.id;
  ok(await admin.put(`/api/admin/groups/${group}/members`, { userId: await other.id() }));
  const auth = await signIn(reader);
  const ownerAuth = await signIn(admin);
  const { watermark } = await snapshot(auth);
  const quiet = await post({ watermark }, auth);
  vi.spyOn(Date, "now").mockReturnValue(Date.now());

  ok(await admin.put(`/api/pages/${hidden}/group-shares`, { groupId: group, role: "viewer" }));
  ok(await admin.patch(`/api/pages/${hidden}`, { title: "Private rename" }));
  ok(await admin.put(`/api/pages/${hidden}/shares`, { userId: await other.id(), role: "editor" }));
  expect(
    ok(
      await anon.post(
        "/api/mobile/v1/commands",
        {
          incarnation: watermark.incarnation,
          commands: [{ id: timeOrderedId(), type: "favorite.add", payload: { id: hidden }, base: {}, dependsOn: [] }],
        },
        ownerAuth,
      ),
    ).outcomes[0]?.outcome,
  ).toBe("applied");
  expect(wire(await post({ watermark }, auth))).toEqual(wire(quiet));
  ok(await reader.patch(`/api/pages/${id}`, { title: "Visible edit" }));
  expect((await post({ watermark }, auth)).json()).toMatchObject({ reason: "baseline_required" });
});

it("keeps paged snapshot bytes identical when a reader's group gains an already trashed page", async () => {
  const reader = await catalogMember(app, admin, "Reader");
  const userId = await reader.id();
  const { group } = ok(await admin.post("/api/admin/groups", { name: "Readers" }));
  ok(await admin.put(`/api/admin/groups/${group.id}/members`, { userId }));
  await reader.createPage(await reader.personalWorkspace(), "Visible page");
  const hidden = await admin.createPage(await admin.personalWorkspace(), "Trashed private page");
  ok(await admin.delete(`/api/pages/${hidden}`));
  const auth = await signIn(reader);
  const before = await snapshot(auth, "&sidebarVersion=2&libraryMetadata=1&extendedRevisions=1", 1);
  app.db.$client.prepare("INSERT INTO page_group_permissions (group_id, page_id, role) VALUES (?, ?, 'viewer')").run(group.id, hidden);
  const after = await snapshot(auth, "&sidebarVersion=2&libraryMetadata=1&extendedRevisions=1", 1);
  expect(after.responses).toEqual(before.responses);
});

it("materializes snapshots in a deterministic frame order", async () => {
  const space = await admin.personalWorkspace();
  const sqlite = app.db.$client;
  for (const id of ["zzz", "aaa", "mmm"]) sqlite.prepare("INSERT INTO pages (id, workspace_id, title) VALUES (?, ?, ?)").run(id, space, id);
  const auth = await signIn(admin);
  const before = await snapshot(auth, "", 1);
  sqlite.exec("PRAGMA reverse_unordered_selects = ON");
  const after = await snapshot(auth, "", 1);
  expect(after.responses).toEqual(before.responses);
  expect(before.entries.flatMap((entry) => (entry.type === "page" ? [entry.id] : []))).toEqual(["aaa", "mmm", "zzz"]);

  // Use a rowid-backed staging fixture to exercise a plan that supplies pages
  // in insertion order. The production staging primary key often sorts by ID anyway.
  const schema = sqlite.prepare<[], string>("SELECT sql FROM sqlite_temp_schema WHERE name = 'mobile_catalog_projection'").pluck().get()!;
  sqlite.exec(`PRAGMA reverse_unordered_selects = OFF; PRAGMA automatic_index = OFF;
    DROP TABLE temp.mobile_catalog_projection;
    ${schema.replace("CREATE TABLE", "CREATE TEMP TABLE").replace("PRIMARY KEY ", "").replace("WITHOUT ROWID", "")}`);
  const credential = deviceCredential(app.db, auth.authorization!.slice("Bearer ".length));
  if (credential.error) throw new Error(credential.error);
  const { user, sessionId } = credential.principal;
  sqlite
    .prepare(
      `INSERT INTO temp.mobile_catalog_snapshots(id, user_id, session_id, expires_at, incarnation, seq, checked_through)
    VALUES ('physical-order-fixture', ?, ?, ?, ?, '1', '1')`,
    )
    .run(user.id, sessionId, Date.now() + 100_000, before.watermark.incarnation);
  const stage = sqlite.prepare(`INSERT INTO temp.mobile_catalog_projection
    (id, source_order, workspace_id, kind, title, position, created_at, page_type, role_rank, section, directly_shared)
    SELECT id, rowid, workspace_id, kind, title, position, created_at, page_type, 4, 'space', 0 FROM pages WHERE id = ?`);
  for (const id of ["zzz", "aaa", "mmm"]) stage.run(id);
  sqlite.prepare(materializeCatalog()).run({ ...catalogBindings(app.db, user), snapshotId: "physical-order-fixture" });
  const ids = sqlite
    .prepare(
      `SELECT page_id FROM temp.mobile_catalog_entries
    WHERE snapshot_id = 'physical-order-fixture' AND page_id IS NOT NULL ORDER BY ordinal`,
    )
    .pluck()
    .all();
  expect(ids).toEqual(["aaa", "mmm", "zzz"]);
});

it("changes a personal cursor when an account enters the reader's browser directory", async () => {
  const reader = await catalogMember(app, admin, "Reader");
  const third = await catalogMember(app, admin, "Third");
  const space = await admin.personalWorkspace();
  const shared = await admin.createPage(space, "Visible share");
  const hidden = await admin.createPage(space, "Unreadable page");
  const thirdId = await third.id();
  ok(await admin.put(`/api/pages/${shared}/shares`, { userId: await reader.id(), role: "viewer" }));
  const auth = await signIn(reader);
  const directory = async () => ok(await reader.get("/api/users")).users.map(({ id }: { id: string }) => id);
  const personal = () => anon.post("/api/mobile/v1/personal/snapshot", {}, auth);
  const firstCatalog = await snapshot(auth, "", 1);
  const before = ok(await personal());
  expect(await directory()).not.toContain(thirdId);
  // Not with a page the reader can't open: that is none of their business.
  ok(await admin.put(`/api/pages/${hidden}/shares`, { userId: thirdId, role: "viewer" }));
  expect(await directory()).not.toContain(thirdId);
  ok(await admin.put(`/api/pages/${shared}/shares`, { userId: thirdId, role: "viewer" }));
  expect(await directory()).toContain(thirdId);
  expect(ok(await personal())).toMatchObject({ changes: before.changes, cursor: { position: expect.not.stringMatching(before.cursor.position) } });
  expect((await snapshot(auth, "", 1)).responses).toEqual(firstCatalog.responses);
});

function localPoll(auth: Headers, store: ReturnType<typeof createCatalogChangesStore>) {
  const credential = deviceCredential(app.db, auth.authorization!.slice("Bearer ".length));
  if (credential.error) throw new Error(credential.error);
  return (base: Awaited<ReturnType<typeof snapshot>>, sidebarVersion?: number, resume?: DeferredRead) =>
    store.read(
      () => credential.principal,
      mobileCatalogChangesInput.parse({ fingerprintVersion: 1, watermark: base.watermark, baseline: baselineOf(base.entries), sidebarVersion }),
      resume,
    );
}

it("retains a deferred own write after expiry when another projection wins the boundary", async () => {
  const id = await admin.createPage(await admin.personalWorkspace(), "Original");
  const auth = await signIn(admin);
  const base = await snapshot(auth);
  const sidebar = await snapshot(auth, "&sidebarVersion=1");
  const store = createCatalogChangesStore(app.db, app.config.appSecret);
  const poll = localPoll(auth, store);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const user = await admin.id();
  const edit = (name: string) =>
    catalogCommandWrites(app.db).record(user, () => app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = ?").run(name, id));

  // Two evaluations for other projections use this account's allowance.
  const second = await snapshot(auth, "&sidebarVersion=2");
  edit("Readback");
  clock.mockReturnValue(now + 2100);
  expect(poll(sidebar, 1)).toHaveProperty("changes");
  expect(poll(second, 2)).toHaveProperty("changes");
  const deferred = poll(base);
  if (!("waitFor" in deferred)) throw new Error("Expected a deferred readback");
  clock.mockReturnValue(now + 4100);
  store.expire();
  ok(await admin.patch(`/api/pages/${id}`, { title: "Current" }));
  expect(poll(sidebar, 1)).toHaveProperty("changes");
  expect(poll(base, undefined, deferred)).toMatchObject({
    changes: expect.arrayContaining([expect.objectContaining({ type: "upsert", entry: expect.objectContaining({ title: "Current" }) })]),
  });
});

it("retains one account's baseline frames when a second account evaluates", async () => {
  const other = await catalogMember(app, admin, "Other");
  const store = createCatalogChangesStore(app.db, app.config.appSecret);
  const auth = await signIn(admin);
  const theirs = await signIn(other);
  const base = await snapshot(auth);
  const second = await snapshot(theirs);
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  await admin.createPage(await admin.personalWorkspace(), "Mine");
  await other.createPage(await other.personalWorkspace(), "Theirs");
  const mine = localPoll(auth, store);
  expect(mine(base)).toHaveProperty("changes");
  expect(localPoll(theirs, store)(second)).toHaveProperty("changes");
  expect(mine(base)).toMatchObject({ changes: [expect.objectContaining({ entry: expect.objectContaining({ title: "Mine" }) })] });
});

it("waits for grant revocation inside the window before a reminder can read the replica", async () => {
  const reader = await catalogMember(app, admin, "Reader");
  const user = await reader.id();
  const id = await admin.createPage(await admin.personalWorkspace(), "Shared");
  ok(await admin.put(`/api/pages/${id}/shares`, { userId: user, role: "viewer" }));
  const auth = await signIn(reader);
  const base = await snapshot(auth);
  const poll = localPoll(auth, createCatalogChangesStore(app.db, app.config.appSecret));
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  ok(await admin.patch(`/api/pages/${id}`, { title: "New" }));
  expect(poll(base)).toHaveProperty("changes");
  const updated = await snapshot(auth);
  ok(await admin.delete(`/api/pages/${id}/shares/${user}`));
  const pending = poll(updated);
  if (!("waitFor" in pending)) throw new Error("Revocation returned a quiet response");
  expect(poll(updated, undefined, pending)).toMatchObject({ changes: expect.arrayContaining([expect.objectContaining({ type: "remove" })]) });
});

it("caps waits per account and cancels them on disconnect and shutdown", async () => {
  const id = await admin.createPage(await admin.personalWorkspace(), "Original");
  const user = await admin.id();
  const auth = await signIn(admin);
  const base = await snapshot(auth);
  const body = { fingerprintVersion: 1, watermark: base.watermark, baseline: baselineOf(base.entries) };
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const edit = (name: string) =>
    catalogCommandWrites(app.db).record(user, () => app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = ?").run(name, id));
  edit("First");
  ok(await post(body, auth));
  edit("Second");
  ok(await post(body, auth));
  edit("Third");
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  const timer = vi.mocked(delay);
  timer.mockClear();
  const controller = new AbortController();
  const aborted = fetch(url + changesPath, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: controller.signal,
  }).catch(() => undefined);
  await vi.waitFor(() => expect(timer).toHaveBeenCalled());
  controller.abort();
  await aborted;
  await vi.waitFor(() => expect(timer.mock.calls[0]?.[2]?.signal?.aborted).toBe(true));
  timer.mockClear();
  const waiting = Array.from({ length: 4 }, () => post(body, auth));
  await vi.waitFor(() => expect(timer).toHaveBeenCalledTimes(4));
  const fifth = await post(body, auth);
  expect(fifth.statusCode).toBe(429);
  expect(fifth.headers["retry-after"]).toBe("2");
  await app.close();
  const results = await Promise.all(waiting);
  expect(results.map((reply) => reply.statusCode)).toEqual([503, 503, 503, 503]);
  expect(timer.mock.calls.every((call) => call[2]?.signal?.aborted)).toBe(true);
});

it("does not hide the next visible edit after a redundant group grant", async () => {
  const reader = await catalogMember(app, admin, "Reader");
  const user = await reader.id();
  const id = await admin.createPage(await admin.personalWorkspace(), "Original");
  const group = ok(await admin.post("/api/admin/groups", { name: "Readers" })).group.id;
  ok(await admin.put(`/api/admin/groups/${group}/members`, { userId: user }));
  ok(await admin.put(`/api/pages/${id}/shares`, { userId: user, role: "editor" }));
  const auth = await signIn(reader);
  const base = await snapshot(auth);
  const poll = localPoll(auth, createCatalogChangesStore(app.db, app.config.appSecret));
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  ok(await admin.put(`/api/pages/${id}/group-shares`, { groupId: group, role: "viewer" }));
  expect(poll(base)).toMatchObject({ changes: [] });
  ok(await admin.patch(`/api/pages/${id}`, { title: "Visible" }));
  const next = poll(base);
  if (!("waitFor" in next)) throw new Error("Redundant grant hid the visible edit");
  expect(poll(base, undefined, next)).toMatchObject({
    changes: expect.arrayContaining([expect.objectContaining({ entry: expect.objectContaining({ title: "Visible" }) })]),
  });
});
