import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { mobileCatalogChangesSchema, mobileCatalogEntrySchema, mobileCatalogRevisionsSchema, mobileCatalogSnapshotSchema } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { catalogGuest, catalogMember, ok } from "./fixtures/mobile-catalog.js";
import { advanceCatalogDigestWindow, applyChanges, baselineOf, changesPath, snapshotPath } from "./fixtures/mobile-changes.js";
import { catalogRevisionQuery } from "../src/mobile/catalog/revisions.js";
import { catalogChangesPageBytes } from "../src/mobile/changes/reconcile.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const revisionsPath = "/api/mobile/v1/catalog/revisions";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let workspace: string;
const device = async (browser = admin) => bearer((await signInDevice(anon, browser)).access_token);
const snapshot = async (headers: Record<string, string>, query = "sidebarVersion=1") =>
  mobileCatalogSnapshotSchema.parse(ok(await anon.request("GET", `${snapshotPath}?${query}`, undefined, headers)));
async function pull(headers: Record<string, string>, base: Awaited<ReturnType<typeof snapshot>>, limit = 500) {
  return mobileCatalogChangesSchema.parse(
    ok(
      await anon.post(
        changesPath,
        {
          watermark: base.watermark,
          baseline: baselineOf(base.entries),
          fingerprintVersion: 1,
          sidebarVersion: 1,
          limit,
        },
        headers,
      ),
    ),
  );
}
const revisions = async (headers: Record<string, string>, ids: string[]) =>
  mobileCatalogRevisionsSchema.parse(ok(await anon.post(revisionsPath, { ids }, headers)));

function commandId(time = Date.now()) {
  const clock = time.toString(16).padStart(12, "0");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7000-8000-${randomBytes(6).toString("hex")}`;
}
const command = (type: string, payload: object, base: object, at?: number) => ({ id: commandId(at), type, payload, base, dependsOn: [] });
async function submit(headers: Record<string, string>, incarnation: string, ...commands: ReturnType<typeof command>[]) {
  return ok(await anon.post("/api/mobile/v1/commands", { incarnation, commands }, headers)).outcomes;
}

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
  workspace = await admin.personalWorkspace();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

it("uses bulk bases to rename and move a never-opened page and binds each proof to the actor and field", async () => {
  const id = await admin.createPage(workspace, "Never opened");
  const destination = await admin.createPage(workspace, "Destination");
  const collaborator = await catalogMember(app, admin, "Collaborator");
  ok(await admin.put(`/api/pages/${id}/shares`, { userId: await collaborator.id(), role: "full" }));
  const first = await device();
  const second = await device();
  const otherAccount = await device(collaborator);
  const catalog = await snapshot(first);
  const allIds = catalog.entries.flatMap((entry) => (entry.type === "page" ? [entry.id] : []));
  const { incarnation, pages } = await revisions(first, allIds);
  expect(pages.map((page) => page.id)).toEqual(allIds);
  const { fields } = pages.find((page) => page.id === id)!;
  expect(fields).toMatchObject({ title: { value: "Never opened" }, icon: { value: null }, location: { value: { parentId: null, workspaceId: workspace } } });
  const rename = command("page.rename", { id, title: "Offline rename" }, { title: fields.title!.revision });
  for (const unauthorized of [second, otherAccount]) {
    expect(await submit(unauthorized, incarnation, rename)).toMatchObject([{ outcome: "refused", reason: "validation" }]);
  }
  expect(await submit(first, incarnation, command("page.rename", { id, title: "Wrong field" }, { title: fields.icon!.revision }))).toMatchObject([
    { outcome: "refused", reason: "validation" },
  ]);
  expect(await submit(first, incarnation, rename, command("page.move", { id, parentId: destination }, { location: fields.location!.revision }))).toMatchObject([
    { outcome: "applied" },
    { outcome: "applied" },
  ]);
  expect(ok(await admin.get(`/api/pages/${id}`)).page).toMatchObject({ title: "Offline rename", parentId: destination });
});

it("sends a new base after a browser rename and conflicts an older queued rename", async () => {
  const headers = await device();
  const id = await admin.createPage(workspace, "Initial title");
  const initial = await snapshot(headers);
  const {
    incarnation,
    pages: [{ fields }],
  } = await revisions(headers, [id]);
  const stale = command("page.rename", { id, title: "Offered offline" }, { title: fields.title!.revision });
  await delay(8);
  ok(await admin.patch(`/api/pages/${id}`, { title: "Browser wins" }));
  expect(await submit(headers, incarnation, stale)).toMatchObject([{ outcome: "conflicted", current: { fields: { title: { value: "Browser wins" } } } }]);
  const changes = (await pull(headers, initial)).changes;
  const edit = changes.find((change) => change.type === "upsert" && change.entry.type === "page" && change.entry.id === id);
  expect(edit).toMatchObject({
    type: "upsert",
    entry: { title: "Browser wins" },
    revisions: { icon: fields.icon!.revision, location: fields.location!.revision },
  });
  if (edit?.type !== "upsert" || !edit.revisions) throw new Error("Missing rename proof");
  expect(edit.revisions.title).not.toBe(fields.title!.revision);
  expect(await submit(headers, incarnation, command("page.rename", { id, title: "Reconciled" }, { title: edit.revisions.title }))).toMatchObject([
    { outcome: "applied" },
  ]);
});

it("refreshes a base after a clock-only change and rolls back lock events with the write", async () => {
  const headers = await device();
  const id = await admin.createPage(workspace, "Unchanged value");
  const initial = await snapshot(headers);
  const before = (await revisions(headers, [id])).pages[0]!.fields.title!.revision;
  const sqlite = app.db.$client;
  expect(() =>
    sqlite.transaction(() => {
      sqlite.prepare("UPDATE pages SET locked = 1 WHERE id = ?").run(id);
      throw new Error("rollback");
    })(),
  ).toThrow("rollback");
  expect((await pull(headers, initial)).changes).toEqual([]);
  sqlite.prepare("UPDATE pages SET field_clock = json_set(field_clock, '$.title', (field_clock ->> 'title') + 1) WHERE id = ?").run(id);
  const { changes } = await pull(headers, initial);
  const refreshed = changes.find((change) => change.type === "upsert" && change.entry.type === "page" && change.entry.id === id);
  expect(refreshed).toMatchObject({ type: "upsert", entry: { title: "Unchanged value" }, revisions: { title: expect.any(String) } });
  if (refreshed?.type === "upsert") expect(refreshed.revisions!.title).not.toBe(before);
});

it("hides missing, private, internal and trashed targets, and masks a private parent in the proof", async () => {
  const parent = await admin.createPage(workspace, "Private parent");
  const page = await admin.createPage(workspace, "Guest page", parent);
  const privatePage = await admin.createPage(workspace, "Secret sibling", parent);
  const trashed = await admin.createPage(workspace, "Trashed", page);
  const member = await catalogMember(app, admin, "PrivateParentReader");
  ok(await admin.put(`/api/pages/${page}/shares`, { userId: await member.id(), role: "full" }));
  const headers = await device(member);
  const block = randomUUID();
  app.db.$client.prepare("INSERT INTO pages(id, workspace_id, parent_id, title, kind) VALUES (?, ?, ?, 'Internal', 'block')").run(block, workspace, page);
  ok(await admin.delete(`/api/pages/${trashed}`));
  const initial = await snapshot(headers);
  const absent = randomUUID();
  const { pages } = await revisions(headers, [privatePage, trashed, parent, absent, block, page, page]);
  expect(pages.map(({ id }) => id)).toEqual([page]);
  expect(pages[0]!.fields.location!.value.parentId).toBeNull();
  expect(JSON.stringify(pages)).not.toContain(parent);
  const locationHash = pages[0]!.fields.location!.revision.split(".")[2];
  // Even a device holding a valid proof cannot try a known candidate parent ID against a public value hash.
  const { canonicalPayloadHash } = await import("../src/page-creation.js");
  expect(locationHash).not.toBe(canonicalPayloadHash({ ...pages[0]!.fields.location!.value, parentId: parent }));
  expect((await anon.post(revisionsPath, { ids: Array(501).fill(page) }, headers)).statusCode).toBe(400);
  expect((await admin.post(revisionsPath, { ids: [page] })).statusCode).toBe(401);
  ok(await admin.delete(`/api/pages/${page}/shares/${await member.id()}`));
  expect((await revisions(headers, [page])).pages).toEqual([]);
  const { changes } = await pull(headers, initial);
  expect(changes.some((edit) => edit.type === "remove")).toBe(true);
  expect(JSON.stringify(changes)).not.toContain(page);
});

it("replicates lock and unlock to a second device using the browser's write role", async () => {
  const ownerDevice = await device();
  const viewer = await catalogMember(app, admin, "Viewer");
  const id = await admin.createPage(workspace, "Lockable");
  ok(await admin.put(`/api/pages/${id}/shares`, { userId: await viewer.id(), role: "viewer" }));
  const headers = await device(viewer);
  const initial = await snapshot(headers);
  expect(initial.entries).toContainEqual(expect.objectContaining({ type: "page", id, role: "viewer", locked: false }));
  expect((await viewer.patch(`/api/pages/${id}`, { locked: true })).statusCode).toBe(404);
  expect((await pull(headers, initial)).changes).toEqual([]);
  ok(await admin.patch(`/api/pages/${id}`, { locked: true }));
  const lock = await pull(headers, initial);
  expect(lock.changes).toContainEqual(expect.objectContaining({ type: "upsert", entry: expect.objectContaining({ id, locked: true }) }));
  expect((await snapshot(ownerDevice)).entries).toContainEqual(expect.objectContaining({ type: "page", id, locked: true }));
  ok(await admin.patch(`/api/pages/${id}`, { locked: false }));
  advanceCatalogDigestWindow();
  const unlock = await pull(headers, { ...initial, watermark: lock.watermark!, entries: applyChanges(initial.entries, lock.changes) });
  expect(unlock.changes).toContainEqual(expect.objectContaining({ type: "upsert", entry: expect.objectContaining({ id, locked: false }) }));
});

it("preserves strict legacy frames and checkpoints and restarts when switching projections", async () => {
  const headers = await device();
  const id = await admin.createPage(workspace, "Legacy");
  const legacy = await snapshot(headers, "");
  const oldPage = mobileCatalogEntrySchema.options[1].omit({ locked: true, editVersion: true });
  expect(oldPage.safeParse(legacy.entries.find((entry) => entry.type === "page" && entry.id === id)).success).toBe(true);
  const first = await snapshot(headers, "limit=1");
  expect(first.nextCursor).toBeTruthy();
  expect((await anon.request("GET", `${snapshotPath}?sidebarVersion=1&cursor=${first.nextCursor}`, undefined, headers)).statusCode).toBe(409);
  expect((await snapshot(headers, `cursor=${first.nextCursor}`)).watermark).toEqual(first.watermark);
  const initial = { watermark: legacy.watermark, fingerprintVersion: 1 };
  const { cursor } = mobileCatalogChangesSchema.parse(ok(await anon.post(changesPath, initial, headers)));
  for (const input of [initial, { cursor, fingerprintVersion: 1 }]) {
    expect((await anon.post(changesPath, { ...input, sidebarVersion: 1 }, headers)).statusCode).toBe(400);
  }
  ok(await admin.patch(`/api/pages/${id}`, { title: "Legacy rename", locked: true }));
  const change = mobileCatalogChangesSchema.parse(
    ok(await anon.post(changesPath, { cursor, baseline: baselineOf(legacy.entries), fingerprintVersion: 1 }, headers)),
  );
  const upsert = change.changes.find((item) => item.type === "upsert")!;
  expect(upsert).not.toHaveProperty("revisions");
  expect(upsert.type === "upsert" && oldPage.safeParse(upsert.entry).success).toBe(true);
});

it("rejects catalog bases from an older generation in the current generation", async () => {
  const headers = await device();
  const id = await admin.createPage(workspace, "Before restore");
  const old = await revisions(headers, [id]);
  const generation = randomBytes(16).toString("hex");
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ? WHERE id = 1").run(generation);
  expect(
    await submit(headers, generation, command("page.rename", { id, title: "Wrong generation" }, { title: old.pages[0]!.fields.title!.revision })),
  ).toMatchObject([{ outcome: "refused", reason: "validation" }]);
});

it("restarts an enhanced snapshot when an unread continuation page enters Trash", async () => {
  const headers = await device();
  const parent = await admin.createPage(workspace, "Parent");
  await admin.createPage(workspace, "Child", parent);
  const first = await snapshot(headers, "sidebarVersion=1&limit=1");
  expect(first.nextCursor).toBeTruthy();
  ok(await admin.delete(`/api/pages/${parent}`));
  const page = await anon.request("GET", `${snapshotPath}?sidebarVersion=1&cursor=${first.nextCursor}`, undefined, headers);
  expect(page.statusCode).toBe(409);
  expect(page.json()).toMatchObject({ error: "catalog_reset", reason: "grants_changed" });
});

it("keeps legacy polls byte-identical across sidebar events without sharing their scan checkpoint", async () => {
  const headers = await device();
  const id = await admin.createPage(workspace, "Legacy probe");
  const legacy = await snapshot(headers, "");
  const enhanced = await snapshot(headers);
  expect(enhanced.watermark.seq).toBe(legacy.watermark.seq);
  const input = { watermark: legacy.watermark, fingerprintVersion: 1 };
  const legacyPoll = () => anon.post(changesPath, input, headers);
  const before = await legacyPoll();
  expect(before.statusCode).toBe(200);
  ok(await admin.patch(`/api/pages/${id}`, { locked: true }));
  const locked = await legacyPoll();
  expect([locked.statusCode, locked.body]).toEqual([200, before.body]);
  expect((await pull(headers, enhanced)).changes).toContainEqual(expect.objectContaining({ entry: expect.objectContaining({ id, locked: true }) }));
  ok(await admin.patch(`/api/pages/${id}`, { locked: false }));
  const unlocked = await legacyPoll();
  expect([unlocked.statusCode, unlocked.body]).toEqual([200, before.body]);
  app.db.$client.prepare("UPDATE pages SET field_clock = json_set(field_clock, '$.title', (field_clock ->> 'title') + 1) WHERE id = ?").run(id);
  const clockOnly = await legacyPoll();
  expect([clockOnly.statusCode, clockOnly.body]).toEqual([200, before.body]);
});

it("looks up requested ids and masks unauthorized fields on the bulk route and in deltas", async () => {
  const id = await admin.createPage(workspace, "Shared", null);
  const privatePage = await admin.createPage(workspace, "Private");
  const guest = await catalogGuest(app, admin, id);
  const viewer = await catalogMember(app, admin, "ReadOnly");
  const commenter = await catalogMember(app, admin, "CommentOnly");
  const editor = await catalogMember(app, admin, "EditOnly");
  for (const [member, role] of [
    [viewer, "viewer"],
    [commenter, "commenter"],
    [editor, "editor"],
  ] as const) {
    ok(await admin.put(`/api/pages/${id}/shares`, { userId: await member.id(), role }));
  }
  const guestId = await guest.id();
  // Historical data may contain a workspace edge for a guest. It cannot grant bulk access.
  app.db.$client.prepare("INSERT INTO workspace_members(workspace_id, user_id, role) VALUES (?, ?, 'owner')").run(workspace, guestId);
  const guestHeaders = await device(guest);
  expect((await revisions(guestHeaders, [id, privatePage])).pages).toEqual([]);
  const plan = app.db.$client.prepare(`EXPLAIN QUERY PLAN ${catalogRevisionQuery}`).all({
    userId: guestId,
    guest: 1,
    extended: 1,
    ids: JSON.stringify([id, privatePage]),
  }) as { detail: string }[];
  expect(plan.some(({ detail }) => /SEARCH p USING INDEX sqlite_autoindex_pages/.test(detail))).toBe(true);
  expect(plan.some(({ detail }) => /\bSCAN (?:p|pages)\b/.test(detail))).toBe(false);

  const roles = await Promise.all(
    [viewer, commenter, editor].map(async (member) => {
      const headers = await device(member);
      return { headers, before: await snapshot(headers) };
    }),
  );
  ok(await admin.patch(`/api/pages/${id}`, { title: "Now changed" }));
  for (const [index, { headers, before }] of roles.entries()) {
    const bases = (await revisions(headers, [id])).pages;
    const update = (await pull(headers, before)).changes.find((change) => change.type === "upsert" && change.entry.type === "page" && change.entry.id === id);
    if (index < 2) {
      expect(bases).toEqual([]);
      expect(update).not.toHaveProperty("revisions");
    } else {
      expect(Object.keys(bases[0]!.fields).sort()).toEqual(["icon", "title"]);
      expect(update).toMatchObject({ revisions: { title: bases[0]!.fields.title!.revision, icon: bases[0]!.fields.icon!.revision } });
      expect(update).not.toHaveProperty("revisions.location");
    }
  }
  const ownerHeaders = await device();
  ok(await admin.patch(`/api/pages/${id}`, { locked: true }));
  expect((await revisions(ownerHeaders, [id])).pages).toEqual([]);
});

it("rechecks the bulk reader's credentials inside the transaction", async () => {
  const id = await admin.createPage(workspace, "Protected base");
  const headers = await device();
  const sessionId = ok(await anon.request("GET", "/api/mobile/v1/sessions/current", undefined, headers)).session.id;
  const transaction = app.db.transaction.bind(app.db);
  const revoke = vi.spyOn(app.db, "transaction").mockImplementationOnce((operation, config) => {
    app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ? WHERE id = ?").run(Date.now(), sessionId);
    return transaction(operation, config);
  });
  try {
    const response = await anon.post(revisionsPath, { ids: [id] }, headers);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: "session_revoked" });
  } finally {
    revoke.mockRestore();
  }
});

it("limits revision reads per account across devices and returns a retry delay", async () => {
  const id = await admin.createPage(workspace, "Rate-limited base");
  const [first, second] = [await device(), await device()];
  for (let i = 0; i < 120; i++) expect((await anon.post(revisionsPath, { ids: [id] }, i % 2 ? first : second)).statusCode).toBe(200);
  const refused = await anon.post(revisionsPath, { ids: [id] }, second);
  expect(refused.statusCode).toBe(429);
  expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
});

it("advances the edit marker on an icon change at an unchanged desktop clock", async () => {
  const id = await admin.createPage(workspace, "Icon clock");
  const headers = await device();
  const entry = async () => (await snapshot(headers)).entries.find((page) => page.type === "page" && page.id === id);
  const before = await entry();
  app.db.$client.transaction(() => {
    app.db.$client.exec("INSERT INTO sync_state (key, value) VALUES ('applying', 'peer') ON CONFLICT(key) DO UPDATE SET value = 'peer'");
    app.db.$client.prepare("UPDATE pages SET icon = '☀' WHERE id = ?").run(id);
    app.db.$client.exec("UPDATE sync_state SET value = NULL WHERE key = 'applying'");
  })();
  expect(await entry()).toMatchObject({ icon: "☀", editVersion: (before?.type === "page" ? before.editVersion! : 0) + 1 });
});

it("rejects one page that fits the delta limit only before its proofs are attached", async () => {
  const id = await admin.createPage(workspace, "Large title");
  const headers = await device();
  const initial = await snapshot(headers);
  const frame = initial.entries.find((entry) => entry.type === "page" && entry.id === id)!;
  const overhead = Buffer.byteLength(JSON.stringify({ type: "upsert", entry: { ...frame, title: "" } }));
  app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = ?").run("q".repeat(catalogChangesPageBytes - overhead - 160), id);
  const response = await anon.post(
    changesPath,
    {
      watermark: initial.watermark,
      fingerprintVersion: 1,
      sidebarVersion: 1,
      baseline: baselineOf(initial.entries),
    },
    headers,
  );
  expect(response.statusCode).toBe(409);
  expect(response.json()).toMatchObject({ reason: "change_too_large" });
});

it("packs delta pages using the size of their serialized proofs", async () => {
  const ids = [await admin.createPage(workspace, "Large A"), await admin.createPage(workspace, "Large B")];
  const headers = await device();
  const initial = await snapshot(headers);
  const update = app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = ?");
  for (const id of ids) {
    const frame = initial.entries.find((entry) => entry.type === "page" && entry.id === id)!;
    const overhead = Buffer.byteLength(JSON.stringify({ type: "upsert", entry: { ...frame, title: "" } }));
    update.run("q".repeat(catalogChangesPageBytes / 2 - overhead - 160), id);
  }
  const first = await pull(headers, initial);
  expect(first.more).toBe(true);
  expect(first.changes.filter((change) => change.type === "upsert")).toHaveLength(1);
  const next = mobileCatalogChangesSchema.parse(ok(await anon.post(changesPath, { cursor: first.cursor, fingerprintVersion: 1, sidebarVersion: 1 }, headers)));
  expect(next.more).toBe(false);
  expect(next.changes).toHaveLength(1);
});
