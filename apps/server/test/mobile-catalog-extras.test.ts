import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  mobileCatalogChangesSchema,
  mobileCatalogSnapshotSchema,
  mobileCatalogTrashPage,
  type MobileCatalogEntry,
  type MobileCatalogSnapshot,
  type MobilePersonalPage,
} from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { catalogTrash } from "../src/mobile/catalog/trash.js";
import { deviceCredential } from "../src/mobile/sessions/store.js";
import { buildApp } from "../src/app.js";
import { pageMentions, reminders } from "../src/db/schema.js";
import { catalogGuest, catalogMember, catalogSpace, ok } from "./fixtures/mobile-catalog.js";
import { advanceCatalogDigestWindow, applyChanges, baselineOf, changesPath, snapshotPath } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const pathToTrash = "/api/mobile/v1/catalog/trash";
let app: FastifyInstance;
let admin: Client;
let anon: Client;
let workspace: string;
let latestRelease: string;
const device = async (browser = admin) => bearer((await signInDevice(anon, browser)).access_token);
const snapshot = async (headers: Record<string, string>, version = 2) =>
  mobileCatalogSnapshotSchema.parse(ok(await anon.request("GET", version ? `${snapshotPath}?sidebarVersion=${version}` : snapshotPath, undefined, headers)));
const sidebar = (snapshot: MobileCatalogSnapshot) =>
  snapshot.entries.find((entry): entry is Extract<MobileCatalogEntry, { type: "sidebar" }> => entry.type === "sidebar")!;
const trash = (headers: Record<string, string>, options: { limit?: number; cursor?: unknown } = {}) => {
  const query = new URLSearchParams();
  if (options.limit) query.set("limit", String(options.limit));
  if (options.cursor) query.set("cursor", JSON.stringify(options.cursor));
  return anon.request("GET", `${pathToTrash}?${query}`, undefined, headers);
};
async function advance(headers: Record<string, string>, base: MobileCatalogSnapshot) {
  advanceCatalogDigestWindow();
  const delta = mobileCatalogChangesSchema.parse(
    ok(
      await anon.post(
        changesPath,
        {
          watermark: base.watermark,
          baseline: baselineOf(base.entries),
          fingerprintVersion: 1,
          sidebarVersion: 2,
        },
        headers,
      ),
    ),
  );
  return { entries: applyChanges(base.entries, delta.changes), watermark: delta.watermark!, nextCursor: null };
}

beforeEach(async () => {
  vi.stubEnv("NIBLOFT_VERSION", "3.1.0");
  latestRelease = "v3.1.0";
  vi.spyOn(globalThis, "fetch").mockImplementation(
    async () => new Response(JSON.stringify({ tag_name: latestRelease, html_url: "https://example.test/release" })),
  );
  app = await makeApp(
    (dataDir) => {
      const dir = path.join(dataDir, "plugins", "example_nav");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, "manifest.json"),
        JSON.stringify({
          id: "example_nav",
          name: "Example",
          version: "1",
          client: "client.js",
          sidebarItem: { title: "A third-party item", icon: "☀" },
        }),
      );
      writeFileSync(path.join(dir, "client.js"), "export const example = true;");
    },
    { UPDATE_CHECK: "true", UPDATE_CHECK_URL: "https://example.test/releases/latest" },
  );
  admin = await setupAdmin(app);
  anon = new Client(app);
  workspace = await admin.personalWorkspace();
});
afterEach(async () => {
  app.updates.stop();
  await app.close();
  app.db.$client.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("uses the browser Trash view's workspace list and full access rule, including inherited shares and guests", async () => {
  const team = await catalogSpace(admin, "Team");
  const owner = await catalogMember(app, admin, "Coowner");
  const full = await catalogMember(app, admin, "Full");
  const editor = await catalogMember(app, admin, "Editor");
  const commenter = await catalogMember(app, admin, "Commenter");
  const viewer = await catalogMember(app, admin, "Viewer");
  for (const [member, role] of [
    [owner, "owner"],
    [full, "viewer"],
    [editor, "editor"],
    [commenter, "commenter"],
    [viewer, "viewer"],
  ] as const) {
    ok(await admin.put(`/api/workspaces/${team}/members`, { userId: await member.id(), role }));
  }
  const shared = await admin.createPage(team, "Shared parent");
  const visible = await admin.createPage(team, "Trashed with full grant", shared);
  const hidden = await admin.createPage(team, "Owner only trash");
  const descendant = await admin.createPage(team, "Implicitly trashed", hidden);
  const guest = await catalogGuest(app, admin, shared);
  ok(await admin.put(`/api/pages/${shared}/shares`, { userId: await full.id(), role: "full" }));
  app.db.$client.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run('{"type":"doc","secret":"TRASH_BODY_SENTINEL"}', visible);
  ok(await admin.delete(`/api/pages/${visible}`));
  ok(await admin.delete(`/api/pages/${hidden}`));

  for (const [browser, ids] of [
    [admin, [visible, hidden]],
    [owner, [visible, hidden]],
    [full, [visible]],
    [editor, [visible, hidden]],
    [commenter, []],
    [viewer, []],
    [guest, []],
  ] as const) {
    const headers = await device(browser);
    const mobile = mobileCatalogTrashPage.parse(ok(await trash(headers)));
    const web = ok(await browser.get(`/api/workspaces/${team}/trash`)).pages;
    expect(new Set(mobile.pages.map((item) => item.id))).toEqual(new Set(ids));
    expect(mobile.pages.map(({ workspaceId: _workspaceId, ...page }) => page).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      web.sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)),
    );
    expect(sidebar(await snapshot(headers)).trash).toEqual({ pages: mobile.pages, more: false });
    expect(JSON.stringify(mobile)).not.toContain("TRASH_BODY_SENTINEL");
    expect(JSON.stringify(mobile)).not.toContain(descendant);
  }
});

it("adds, restores, deletes and retracts Trash entries through journal deltas", async () => {
  const team = await catalogSpace(admin, "Lifecycle");
  const second = await catalogMember(app, admin, "Second");
  ok(await admin.put(`/api/workspaces/${team}/members`, { userId: await second.id(), role: "owner" }));
  const id = await admin.createPage(team, "Trash lifecycle");
  const headers = await device(second);
  let replica = await snapshot(headers);
  expect(sidebar(replica).trash?.pages).toEqual([]);
  ok(await admin.delete(`/api/pages/${id}`));
  replica = await advance(headers, replica);
  expect(sidebar(replica).trash?.pages).toMatchObject([{ id, title: "Trash lifecycle" }]);
  expect(replica.entries.some((page) => page.type === "page" && page.id === id)).toBe(false);
  ok(await admin.post(`/api/pages/${id}/restore`));
  replica = await advance(headers, replica);
  expect(sidebar(replica).trash?.pages).toEqual([]);
  expect(replica.entries).toContainEqual(expect.objectContaining({ type: "page", id }));
  ok(await admin.delete(`/api/pages/${id}`));
  replica = await advance(headers, replica);
  ok(await admin.delete(`/api/pages/${id}/permanent`));
  replica = await advance(headers, replica);
  expect(sidebar(replica).trash?.pages).toEqual([]);

  const remaining = await admin.createPage(team, "Then revoked");
  ok(await admin.delete(`/api/pages/${remaining}`));
  replica = await advance(headers, replica);
  expect(sidebar(replica).trash?.pages).toMatchObject([{ id: remaining }]);
  ok(await admin.delete(`/api/workspaces/${team}/members/${await second.id()}`));
  replica = await advance(headers, replica);
  expect(sidebar(replica).trash?.pages).toEqual([]);
  expect(JSON.stringify(replica.entries)).not.toContain(remaining);
});

it("keeps shared Trash in spaces the account belongs to", async () => {
  const member = await catalogMember(app, admin, "TrashSpaceMember");
  const userId = await member.id();
  const team = await catalogSpace(admin, "Member space");
  const outside = await catalogSpace(admin, "Nonmember space");
  ok(await admin.put(`/api/workspaces/${team}/members`, { userId, role: "viewer" }));
  const inside = await admin.createPage(team, "Shared inside the membership");
  const excluded = await admin.createPage(outside, "Shared outside the membership");
  for (const id of [inside, excluded]) {
    ok(await admin.put(`/api/pages/${id}/shares`, { userId, role: "full" }));
    ok(await admin.delete(`/api/pages/${id}`));
  }

  const headers = await device(member);
  expect(sidebar(await snapshot(headers)).trash!.pages.map(({ id }) => id)).toEqual([inside]);
});

it("replicates at most fifty trash rows and pages with a stable cutoff and session-bound cursor", async () => {
  const headers = await device();
  const secondDevice = await device();
  const different = await catalogMember(app, admin, "Different");
  const differentSpace = await catalogSpace(different, "Another account's Trash");
  ok(await different.put(`/api/workspaces/${differentSpace}/members`, { userId: await admin.id(), role: "viewer" }));
  const sameTimestamp = Date.now() - 10_000;
  const sqlite = app.db.$client;
  sqlite.transaction(() => {
    const insert = sqlite.prepare("INSERT INTO pages (id, workspace_id, title, deleted_at) VALUES (?, ?, ?, ?)");
    for (let i = 0; i < 53; ++i) insert.run(`trash-${String(i).padStart(2, "0")}`, workspace, `Page ${i}`, sameTimestamp);
  })();
  const firstReplica = sidebar(await snapshot(headers)).trash!;
  expect(firstReplica.pages).toHaveLength(50);
  expect(firstReplica.more).toBe(true);
  const first = mobileCatalogTrashPage.parse(ok(await trash(headers)));
  expect(first.pages).toEqual(firstReplica.pages);
  expect(first.cursor).not.toBeNull();
  expect((await trash(secondDevice, { cursor: first.cursor })).statusCode).toBe(400);
  const position = first.cursor!.position;
  const forged = { ...first.cursor, position: position.slice(0, -1) + (position.endsWith("a") ? "b" : "a") };
  expect((await trash(headers, { cursor: forged })).statusCode).toBe(400);
  const other = await different.createPage(differentSpace, "Other account page");
  ok(await different.delete(`/api/pages/${other}`));
  const tail = mobileCatalogTrashPage.parse(ok(await trash(headers, { cursor: first.cursor, limit: 3 })));
  expect(tail.pages.map((page) => page.id)).toEqual(["trash-02", "trash-01", "trash-00"]);
  expect(tail.cursor).toBeNull();
  const newest = await admin.createPage(workspace, "Concurrent visible change");
  ok(await admin.delete(`/api/pages/${newest}`));
  const stale = await trash(headers, { cursor: first.cursor });
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toMatchObject({ error: "catalog_trash_changed" });
  expect(mobileCatalogTrashPage.parse(ok(await trash(headers))).pages[0]!.id).toBe(newest);
  expect((await trash(headers, { limit: 51 })).statusCode).toBe(400);
});

it("uses the browser's plugin enablement and sends the update warning only to administrators", async () => {
  const participant = await catalogMember(app, admin, "Participant");
  const headers = await device();
  const memberHeaders = await device(participant);
  const initial = await snapshot(headers);
  const member = await snapshot(memberHeaders);
  expect(sidebar(await snapshot(headers, 1))).not.toHaveProperty("plugins");
  expect(sidebar(initial).plugins).toEqual(
    expect.arrayContaining([
      { id: "timer", title: "Minuteur", icon: "⏱️", enabled: true },
      { id: "rating", title: "Notes (étoiles)", icon: "⭐", enabled: false },
      { id: "example_nav", title: "A third-party item", icon: "☀", enabled: false },
    ]),
  );
  latestRelease = "v3.2.0";
  expect(ok(await admin.post("/api/admin/update/check"))).toMatchObject({ available: true, dismissed: false });
  const updated = await advance(headers, initial);
  expect(sidebar(updated).updateWarning).toBe("3.2.0");
  expect((await participant.get("/api/admin/update")).statusCode).toBe(403);
  const probe = mobileCatalogChangesSchema.parse(
    ok(
      await anon.post(
        changesPath,
        {
          watermark: member.watermark,
          fingerprintVersion: 1,
          sidebarVersion: 2,
        },
        memberHeaders,
      ),
    ),
  );
  expect(probe.changes).toEqual([]);
  expect(sidebar(await snapshot(memberHeaders))).not.toHaveProperty("updateWarning");
  ok(await admin.post("/api/admin/update/dismiss", { version: "3.2.0" }));
  ok(await admin.patch("/api/admin/plugins/timer", { enabled: false }));
  ok(await admin.patch("/api/admin/plugins/example_nav", { enabled: true }));
  const latest = sidebar(await advance(headers, updated));
  expect(latest).not.toHaveProperty("updateWarning");
  const browser = ok(await participant.get("/api/plugins")).plugins as Array<{ id: string; enabled: boolean }>;
  expect(latest.plugins!.map(({ id, enabled }) => ({ id, enabled }))).toEqual(
    browser.filter(({ id }) => ["timer", "rating", "example_nav"].includes(id)).map(({ id, enabled }) => ({ id, enabled })),
  );
  expect(latest.plugins).toContainEqual({ id: "example_nav", title: "A third-party item", icon: "☀", enabled: true });
  expect(latest.plugins).toContainEqual({ id: "timer", title: "Minuteur", icon: "⏱️", enabled: false });
  const role = app.db.$client.prepare("UPDATE users SET role = ? WHERE id = ?");
  const participantId = await participant.id();
  role.run("admin", participantId);
  const elevated = await advance(memberHeaders, member);
  expect(sidebar(elevated).updateWarning).toBe("3.2.0");
  role.run("member", participantId);
  expect(sidebar(await advance(memberHeaders, elevated))).not.toHaveProperty("updateWarning");
});

it("asks only the account whose locale changed for its catalog baseline", async () => {
  const member = await catalogMember(app, admin, "SidebarLocale");
  const ownerHeaders = await device();
  const memberHeaders = await device(member);
  const ownerBefore = await snapshot(ownerHeaders);
  const memberBefore = await snapshot(memberHeaders);
  const probe = (headers: Record<string, string>, { watermark }: MobileCatalogSnapshot) =>
    anon.post(changesPath, { watermark, fingerprintVersion: 1, sidebarVersion: 2 }, headers);
  const before = await probe(ownerHeaders, ownerBefore);
  expect(before.statusCode).toBe(200);

  ok(await member.patch("/api/auth/me", { locale: "en" }));

  const ownerAfter = await probe(ownerHeaders, ownerBefore);
  expect([ownerAfter.statusCode, ownerAfter.body]).toEqual([200, before.body]);
  const memberAfter = await probe(memberHeaders, memberBefore);
  expect(memberAfter.statusCode).toBe(409);
  expect(memberAfter.json()).toMatchObject({ error: "catalog_changes_retry", reason: "baseline_required" });
});

it("replicates the browser reminder and mention badge at the same cutoff and removes it when access is lost", async () => {
  const member = await catalogMember(app, admin, "Badge");
  const userId = await member.id();
  const ownerId = await admin.id();
  const page = await admin.createPage(workspace, "Shared reminder");
  const privatePage = await admin.createPage(workspace, "Hidden reminder");
  ok(await admin.put(`/api/pages/${page}/shares`, { userId, role: "viewer" }));
  const headers = await device(member);
  const now = Date.now();
  vi.setSystemTime(now);
  const due = new Date(now - 20000);
  const insert = (pageId: string, userId: string, remindAt: Date) => ({
    id: randomUUID(),
    mentionId: randomUUID(),
    pageId,
    userId,
    date: "2026-12-10",
    remindAt,
  });
  app.db
    .insert(reminders)
    .values([insert(page, userId, due), insert(privatePage, userId, due), insert(page, ownerId, due), insert(page, userId, new Date(now + 60_000))])
    .run();
  const mention = randomUUID();
  app.db.insert(pageMentions).values({ id: mention, mentionId: randomUUID(), pageId: page, userId, actorId: ownerId }).run();
  const browserCount = async () => {
    const { reminders } = ok(await member.get("/api/reminders"));
    const { notifications } = ok(await member.get("/api/comments/notifications"));
    return reminders.filter(({ due }: { due: boolean }) => due).length + notifications.filter(({ read }: { read: boolean }) => !read).length;
  };
  const route = "/api/mobile/v1/personal";
  const initial: MobilePersonalPage = ok(await anon.post(`${route}/snapshot`, { reminderBadge: true }, headers));
  expect(initial.reminderBadge).toBe(2);
  expect(initial.reminderBadge).toBe(await browserCount());
  const baseline = Buffer.concat(
    initial.changes.flatMap((operation) => (operation.op === "upsert" ? [Buffer.from(operation.frame.fingerprint, "base64url")] : [])),
  ).toString("base64url");
  expect(ok(await anon.post(`${route}/snapshot`, {}, headers))).not.toHaveProperty("reminderBadge");
  let badgeReads = 0;
  const statement = Object.getPrototypeOf(app.db.$client.prepare("SELECT 1"));
  const get = statement.get;
  const trace = vi.spyOn(statement, "get").mockImplementation(function (this: { source: string }, ...args: unknown[]) {
    if (this.source.includes("due AS MATERIALIZED")) badgeReads++;
    return get.apply(this, args);
  });
  const poll = () => anon.post(`${route}/changes`, { reminderBadge: true, cursor: initial.cursor, baseline }, headers);
  try {
    expect(ok(await poll()).reminderBadge).toBe(2);
    expect(badgeReads).toBe(0);
    vi.setSystemTime(now + 61_000);
    const dueChange = ok(await poll());
    expect(dueChange.reminderBadge).toBe(3);
    expect(dueChange.reminderBadge).toBe(await browserCount());
    expect(badgeReads).toBe(1);
    ok(await member.post("/api/comments/notifications/read", { ids: [mention] }));
    expect(ok(await poll()).reminderBadge).toBe(2);
    expect(badgeReads).toBe(2);
    expect(await browserCount()).toBe(2);
    app.db.$client.prepare("UPDATE page_mentions SET read_at = 0 WHERE id = ?").run(mention);
    expect(await browserCount()).toBe(2);
    expect(ok(await poll()).reminderBadge).toBe(2);
  } finally {
    trace.mockRestore();
  }
  ok(await admin.delete(`/api/pages/${page}/shares/${userId}`));
  const delta = ok(await anon.post(`${route}/changes`, { reminderBadge: true, cursor: initial.cursor, baseline }, headers));
  expect(delta.reminderBadge).toBe(0);
  expect(delta.reminderBadge).toBe(await browserCount());
});

it("drops an unread mention from the badge when the account loses page access", async () => {
  const member = await catalogMember(app, admin, "MentionReader");
  const userId = await member.id();
  const pageId = await admin.createPage(workspace, "Shared mention");
  ok(await admin.put(`/api/pages/${pageId}/shares`, { userId, role: "viewer" }));
  app.db
    .insert(pageMentions)
    .values({ id: randomUUID(), mentionId: randomUUID(), pageId, userId, actorId: await admin.id() })
    .run();
  const headers = await device(member);
  const read = () => anon.post("/api/mobile/v1/personal/snapshot", { reminderBadge: true }, headers);
  expect(ok(await read()).reminderBadge).toBe(1);

  ok(await admin.delete(`/api/pages/${pageId}/shares/${userId}`));

  expect(ok(await read()).reminderBadge).toBe(0);
});

it("drops a descendant's unread mention from the badge when its ancestor is trashed", async () => {
  const member = await catalogMember(app, admin, "DescendantReader");
  const userId = await member.id();
  const parent = await admin.createPage(workspace, "Mention ancestor");
  const pageId = await admin.createPage(workspace, "Mention descendant", parent);
  ok(await admin.put(`/api/pages/${pageId}/shares`, { userId, role: "viewer" }));
  app.db
    .insert(pageMentions)
    .values({ id: randomUUID(), mentionId: randomUUID(), pageId, userId, actorId: await admin.id() })
    .run();
  const headers = await device(member);
  const read = () => anon.post("/api/mobile/v1/personal/snapshot", { reminderBadge: true }, headers);
  expect(ok(await read()).reminderBadge).toBe(1);

  ok(await admin.delete(`/api/pages/${parent}`));

  expect(ok(await read()).reminderBadge).toBe(0);
});

it("does not count a dismissed reminder in the badge", async () => {
  const userId = await admin.id();
  const pageId = await admin.createPage(workspace, "Reminder page");
  const id = randomUUID();
  app.db
    .insert(reminders)
    .values({ id, mentionId: randomUUID(), pageId, userId, date: "2026-12-10", remindAt: new Date(Date.now() - 20_000) })
    .run();
  const headers = await device();
  const read = () => anon.post("/api/mobile/v1/personal/snapshot", { reminderBadge: true }, headers);
  expect(ok(await read()).reminderBadge).toBe(1);

  ok(await admin.post(`/api/reminders/${id}/dismiss`));

  expect(ok(await read()).reminderBadge).toBe(0);
});

it("keeps all sidebar-only events out of legacy and version-one probes", async () => {
  const headers = await device();
  const row = await admin.createPage(workspace, "Trash before title edit");
  ok(await admin.delete(`/api/pages/${row}`));
  const legacy = await snapshot(headers, 0);
  const previous = await snapshot(headers, 1);
  const inputs = [
    { watermark: legacy.watermark, fingerprintVersion: 1 },
    { watermark: previous.watermark, fingerprintVersion: 1, sidebarVersion: 1 },
  ];
  const probe = (input: (typeof inputs)[number]) => anon.post(changesPath, input, headers);
  const expected = await Promise.all(inputs.map(probe));
  expect(expected.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
  let enhanced = await snapshot(headers);
  async function checkUnchanged() {
    for (const [index, input] of inputs.entries()) {
      const response = await probe(input);
      expect([response.statusCode, response.body]).toEqual([200, expected[index]!.body]);
    }
  }
  ok(await admin.patch("/api/admin/plugins/example_nav", { enabled: true }));
  await checkUnchanged();
  enhanced = await advance(headers, enhanced);
  expect(sidebar(enhanced).plugins).toContainEqual(expect.objectContaining({ id: "example_nav", enabled: true }));
  latestRelease = "v3.2.0";
  ok(await admin.post("/api/admin/update/check"));
  await checkUnchanged();
  enhanced = await advance(headers, enhanced);
  expect(sidebar(enhanced).updateWarning).toBe("3.2.0");
  ok(await admin.post("/api/admin/update/dismiss", { version: "3.2.0" }));
  await checkUnchanged();
  enhanced = await advance(headers, enhanced);
  expect(sidebar(enhanced)).not.toHaveProperty("updateWarning");
  app.db.$client.prepare("UPDATE pages SET title = 'Renamed in Trash' WHERE id = ?").run(row);
  await checkUnchanged();
  enhanced = await advance(headers, enhanced);
  expect(sidebar(enhanced).trash!.pages).toContainEqual(expect.objectContaining({ id: row, title: "Renamed in Trash" }));
});

it("keeps a Trash cursor valid when a descendant of a lower-role share changes", async () => {
  const member = await catalogMember(app, admin, "TrashCursorMember");
  const userId = await member.id();
  const team = await catalogSpace(admin, "Shared Trash cursor");
  ok(await admin.put(`/api/workspaces/${team}/members`, { userId, role: "viewer" }));
  const full = await admin.createPage(team, "Full share root");
  const editor = await admin.createPage(team, "Editor share root");
  ok(await admin.put(`/api/pages/${full}/shares`, { userId, role: "full" }));
  ok(await admin.put(`/api/pages/${editor}/shares`, { userId, role: "editor" }));
  const hidden = await admin.createPage(team, "Editor share descendant", editor);
  const tail = await admin.createPage(team, "First trashed", full);
  const first = await admin.createPage(team, "Latest trashed", full);
  const now = Date.now();
  const sqlite = app.db.$client;
  const markTrashed = sqlite.prepare("UPDATE pages SET deleted_at = ? WHERE id = ?");
  markTrashed.run(now - 2000, tail);
  markTrashed.run(now - 1000, first);
  markTrashed.run(now, hidden);
  const headers = await device(member);
  const { pages, cursor } = mobileCatalogTrashPage.parse(ok(await trash(headers, { limit: 1 })));
  expect(pages.map(({ id }) => id)).toEqual([first]);
  expect(cursor).not.toBeNull();

  sqlite.prepare("UPDATE pages SET title = ? WHERE id = ?").run("Changed lower-role descendant", hidden);

  const next = mobileCatalogTrashPage.parse(ok(await trash(headers, { cursor, limit: 1 })));
  expect(next.pages.map(({ id }) => id)).toEqual([tail]);
  expect(next.cursor).toBeNull();
});

it("updates shared-subtree Trash metadata only for eligible full shares and restarts its page cursor", async () => {
  const member = await catalogMember(app, admin, "SubtreeMember");
  const id = await member.id();
  const team = await catalogSpace(admin, "Shared Trash");
  ok(await admin.put(`/api/workspaces/${team}/members`, { userId: id, role: "viewer" }));
  const root = await admin.createPage(team, "Full share root");
  const otherRoot = await admin.createPage(team, "Editor share root");
  ok(await admin.put(`/api/pages/${root}/shares`, { userId: id, role: "full" }));
  ok(await admin.put(`/api/pages/${otherRoot}/shares`, { userId: id, role: "editor" }));
  const sqlite = app.db.$client;
  const insert = sqlite.prepare("INSERT INTO pages (id, workspace_id, parent_id, title, deleted_at) VALUES (?, ?, ?, ?, ?)");
  insert.run("trash-top", team, root, "Top", Date.now());
  insert.run("trash-tail", team, root, "Tail", Date.now() - 1000);
  insert.run("trash-editor", team, otherRoot, "Lower grant", Date.now() + 1000);
  const headers = await device(member);
  const initial = await snapshot(headers);
  expect(sidebar(initial).trash!.pages.map((page) => page.id)).toEqual(["trash-top", "trash-tail"]);
  const first = mobileCatalogTrashPage.parse(ok(await trash(headers, { limit: 1 })));
  expect(first.cursor).not.toBeNull();
  sqlite.prepare("UPDATE pages SET title = 'Remote title' WHERE id = 'trash-tail'").run();
  expect((await trash(headers, { cursor: first.cursor })).statusCode).toBe(409);
  expect(sidebar(await advance(headers, initial)).trash!.pages).toContainEqual(expect.objectContaining({ id: "trash-tail", title: "Remote title" }));
  const current = mobileCatalogTrashPage.parse(ok(await trash(headers, { limit: 1 })));
  ok(await admin.delete(`/api/pages/${root}/shares/${id}`));
  expect((await trash(headers, { cursor: current.cursor })).statusCode).toBe(409);
  expect(mobileCatalogTrashPage.parse(ok(await trash(headers))).pages).toEqual([]);
});

it("excludes guests even with a stored workspace edge and journals a trashed row's permanent removal", async () => {
  const shared = await admin.createPage(workspace, "Guest root");
  const guest = await catalogGuest(app, admin, shared);
  const guestId = await guest.id();
  app.db.$client.prepare("INSERT INTO workspace_members(workspace_id, user_id, role) VALUES (?, ?, 'owner')").run(workspace, guestId);
  const dbId = ok(await admin.post("/api/databases", { workspaceId: workspace, title: "Rows" })).database.id;
  const rowId = ok(await admin.post(`/api/databases/${dbId}/rows`, { values: {} })).row.id;
  const sql = app.db.$client;
  sql.prepare("UPDATE pages SET deleted_at = ? WHERE id = ?").run(Date.now(), rowId);
  const guestHeaders = await device(guest);
  expect(mobileCatalogTrashPage.parse(ok(await trash(guestHeaders))).pages).toEqual([]);
  const ownerHeaders = await device();
  const before = await snapshot(ownerHeaders);
  expect(sidebar(before).trash!.pages).toContainEqual(expect.objectContaining({ id: rowId }));
  sql.prepare("DELETE FROM pages WHERE id = ?").run(rowId);
  expect(
    sql.prepare("SELECT structural FROM mobile_catalog_changes WHERE entity = 'page_delete' AND entity_id = ? ORDER BY seq DESC LIMIT 1").pluck().get(rowId),
  ).toBe(0);
  expect(sidebar(await advance(ownerHeaders, before)).trash!.pages).toEqual([]);
});

it("rechecks the online Trash reader's credentials inside the transaction", async () => {
  const id = await admin.createPage(workspace, "Privileged Trash");
  ok(await admin.delete(`/api/pages/${id}`));
  const headers = await device();
  const sessionId = ok(await anon.request("GET", "/api/mobile/v1/sessions/current", undefined, headers)).session.id;
  const transaction = app.db.transaction.bind(app.db);
  const revoke = vi.spyOn(app.db, "transaction").mockImplementationOnce((operation, config) => {
    app.db.$client.prepare("UPDATE mobile_device_sessions SET revoked_at = ? WHERE id = ?").run(Date.now(), sessionId);
    return transaction(operation, config);
  });
  try {
    const response = await trash(headers);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: "session_revoked" });
  } finally {
    revoke.mockRestore();
  }
});

it("restarts Trash cursors across expiry and restore, and survives unrelated pruning", async () => {
  const first = await admin.createPage(workspace, "First Trash");
  const second = await admin.createPage(workspace, "Second Trash");
  ok(await admin.delete(`/api/pages/${first}`));
  ok(await admin.delete(`/api/pages/${second}`));
  const headers = await device();
  const now = Date.now();
  vi.setSystemTime(now - 31 * 60_000);
  const expired = mobileCatalogTrashPage.parse(ok(await trash(headers, { limit: 1 }))).cursor;
  vi.setSystemTime(now);
  expect(expired).not.toBeNull();
  expect((await trash(headers, { cursor: expired })).statusCode).toBe(409);

  const firstPage = await trash(headers, { limit: 1 });
  const pruned = mobileCatalogTrashPage.parse(ok(firstPage)).cursor;
  expect(pruned).not.toBeNull();
  const before = await trash(headers, { cursor: pruned });
  const sqlite = app.db.$client;
  sqlite.exec("INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('recent', 'other'), ('recent', 'other')");
  sqlite.exec("DELETE FROM mobile_catalog_changes WHERE seq < (SELECT max(seq) FROM mobile_catalog_changes)");
  expect((await trash(headers, { limit: 1 })).body).toBe(firstPage.body);
  expect((await trash(headers, { cursor: pruned })).body).toBe(before.body);

  const old = mobileCatalogTrashPage.parse(ok(await trash(headers, { limit: 1 }))).cursor;
  expect(old).not.toBeNull();
  sqlite.prepare("UPDATE sync_instance SET incarnation = ? WHERE id = 1").run(randomBytes(16).toString("hex"));
  expect((await trash(headers, { cursor: old })).statusCode).toBe(409);
});

it("keeps the browser update warning off until the process checks again and clears saved releases when disabled", async () => {
  const headers = await device();
  const { db, config } = app;
  const release = () => db.$client.prepare("SELECT latest_release FROM mobile_catalog_sidebar_status WHERE id = 1").pluck().get();
  const browser = async () => (await app.inject({ url: "/api/admin/update", headers: { cookie: admin.cookie } })).json();
  latestRelease = "v3.1.0";
  await app.updates.check();
  expect(release()).toContain("3.1.0");
  expect(sidebar(await snapshot(headers))).not.toHaveProperty("updateWarning");
  latestRelease = "v3.2.0";
  await app.updates.check();
  expect(await browser()).toMatchObject({ available: true, dismissed: false });
  const before = await snapshot(headers);
  expect(sidebar(before).updateWarning).toBe("3.2.0");

  await app.close();
  app = await buildApp({ db, config });
  anon = new Client(app);
  expect(await browser()).toMatchObject({ available: false, latest: null });
  expect(sidebar(await advance(headers, before))).not.toHaveProperty("updateWarning");
  await app.updates.check();
  expect(release()).toContain("3.2.0");
  await app.close();
  app = await buildApp({ db, config: { ...config, updateCheck: false } });
  anon = new Client(app);
  expect(release()).toBeNull();
  expect(await browser()).toMatchObject({ available: false, latest: null });
  expect(sidebar(await snapshot(headers))).not.toHaveProperty("updateWarning");
});

it("uses keyset reads for Trash continuations and rechecks the list after a pruned change", async () => {
  const sqlite = app.db.$client;
  sqlite
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 80)
    INSERT INTO pages(id, workspace_id, title, deleted_at) SELECT 'trash-' || i, ?, 'Trash ' || i, i FROM n
  `,
    )
    .run(workspace);
  const headers = await device();
  const credential = deviceCredential(app.db, headers.authorization!.slice("Bearer ".length));
  if (credential.error) throw new Error(credential.error);
  const prepare = sqlite.prepare.bind(sqlite);
  let stampReads = 0;
  vi.spyOn(sqlite, "prepare").mockImplementation((query) => {
    const statement = prepare(query);
    if (query.includes("INDEXED BY mobile_catalog_trash_order_idx")) {
      const iterate = statement.iterate.bind(statement);
      statement.iterate = (...args) => {
        stampReads++;
        return iterate(...args);
      };
    }
    return statement;
  });
  const store = catalogTrash(app.db, app.config.appSecret);
  const read = (cursor?: NonNullable<ReturnType<typeof store.page>["cursor"]>) => store.page(credential.principal, { limit: 1, cursor });
  const first = read();
  // One keyset read per space the user belongs to: their starter space and their private one.
  const perStamp = 2;
  expect(stampReads).toBe(perStamp);
  let cursor = first.cursor!;
  for (let i = 0; i < 10; i++) {
    sqlite.exec("INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('page', 'private-unreadable')");
    cursor = read(cursor).cursor!;
  }
  expect(stampReads).toBe(perStamp);
  sqlite.exec(`UPDATE pages SET title = 'Changed outside the current page' WHERE id = 'trash-1';
    INSERT INTO mobile_catalog_changes(entity, entity_id) VALUES ('recent', 'ambient'), ('recent', 'ambient');
    DELETE FROM mobile_catalog_changes WHERE seq < (SELECT max(seq) FROM mobile_catalog_changes)`);
  expect(() => read(cursor)).toThrow("Refresh Trash to continue paging");
  expect(stampReads).toBe(2 * perStamp);
});
