import type { FastifyInstance } from "fastify";
import { MOBILE_CATALOG_FINGERPRINT_VERSION } from "@nibloft/shared";
import { readerCatalogSecrets } from "../src/mobile/catalog/positions.js";
import { catalogWatermarks } from "../src/mobile/changes/watermark.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { catalogFixture, catalogMember, ok } from "./fixtures/mobile-catalog.js";
import { advanceCatalogDigestWindow, baselineOf, changesPath, pull, snapshot } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

const device = async (browser = admin) => bearer((await signInDevice(anon, browser)).access_token);
const post = (body: object, headers: Record<string, string>) =>
  anon.post(changesPath, { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, ...body }, headers);

it.each([false, true])("crosses private journal pruning and preserves catch-up for a visible edit: %s", async (visible) => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const anotherSession = await device(f.guest);
  const base = await snapshot(anon, auth);
  const sqlite = app.db.$client;
  const through = sqlite.prepare<[], string>("SELECT seq FROM mobile_catalog_clock").pluck().get()!;
  const original = await post({ watermark: base.watermark }, auth);
  expect(original.statusCode).toBe(200);
  if (visible) ok(await admin.patch(`/api/pages/${f.shared}`, { title: "Visible before pruning" }));
  sqlite
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 201000)
    INSERT INTO mobile_catalog_changes (entity, entity_id, scope_id, structural) SELECT 'page', ?, ?, 0 FROM n
  `,
    )
    .run(f.hidden, f.outside);
  const floor = sqlite.prepare<[], string>("SELECT floor FROM mobile_catalog_clock").pluck().get()!;
  expect(BigInt(floor)).toBeGreaterThan(BigInt(through));
  if (visible) {
    const result = await post({ watermark: base.watermark }, auth);
    expect(result.json()).toMatchObject({ reason: "baseline_required" });
    const delta = await pull(anon, anotherSession, base, () => 1);
    const fresh = await snapshot(anon, auth);
    expect(delta.watermark).toEqual(fresh.watermark);
    expect(delta.entries.find((entry) => entry.type === "page" && entry.id === f.shared)).toMatchObject({ title: "Visible before pruning" });
  } else {
    expect((await post({ watermark: base.watermark }, auth)).body).toBe(original.body);
    const sameOtherSession = await post({ watermark: base.watermark }, anotherSession);
    expect(sameOtherSession.statusCode).toBe(200);
    expect(sameOtherSession.json()).toMatchObject({ changes: [], watermark: base.watermark });
    expect((await snapshot(anon, auth)).watermark).toEqual(base.watermark);
  }
  sqlite.prepare("UPDATE sync_instance SET incarnation = ?").run("b".repeat(32));
  expect((await post({ watermark: base.watermark }, auth)).json().reason).toBe("generation_changed");
});

it("keeps 64 reader positions and reconciles older signed positions using their baselines", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const old = await snapshot(anon, auth);
  const complete = (await post({ watermark: old.watermark }, auth)).json().cursor;
  const otherDevice = await device(f.guest);
  const retained = app.db.$client.prepare("SELECT count(*) FROM mobile_catalog_reader_positions").pluck();
  const now = Date.now();
  const time = vi.spyOn(Date, "now");
  for (let i = 1; i <= 64; i++) {
    time.mockReturnValue(now + Math.floor(i / 8) * 61_000);
    app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = ?").run(`Visible revision ${i}`, f.shared);
    const current = await snapshot(anon, auth);
    expect(BigInt(current.watermark.seq)).toBe(BigInt(old.watermark.seq) + BigInt(i));
    expect(retained.get()).toBe(Math.min(i + 1, 64));
  }
  const response = await post({ cursor: complete }, auth);
  expect(response.statusCode).toBe(409);
  expect(response.json()).toMatchObject({ error: "catalog_changes_retry", reason: "baseline_required" });
  expect((await post({ watermark: old.watermark }, otherDevice)).json()).toMatchObject({ reason: "baseline_required" });
  const caughtUp = await pull(anon, otherDevice, old, () => 1);
  const fromCursor = ok(await post({ cursor: complete, baseline: baselineOf(old.entries) }, auth));
  expect(fromCursor.watermark).toEqual(caughtUp.watermark);
  expect(caughtUp.entries.find((entry) => entry.type === "page" && entry.id === f.shared)).toMatchObject({ title: "Visible revision 64" });
  expect((await post({ watermark: (await snapshot(anon, auth)).watermark }, auth)).statusCode).toBe(200);

  const newGeneration = "f".repeat(32);
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ?").run(newGeneration);
  const sign = catalogWatermarks(readerCatalogSecrets(app.config.appSecret)[0]!);
  const watermark = sign.issue(await f.guest.id(), { ...old.watermark, incarnation: newGeneration }, old.entries.length);
  expect((await post({ watermark }, auth)).json()).toMatchObject({ reason: "cursor_pruned", generation: newGeneration });
});

it("uses the checkpoint instead of rescanning 150,000 unrelated events behind the watermark", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const sqlite = app.db.$client;
  const privatePage = await admin.createPage(f.outside, "Hidden", f.hidden);
  const base = await snapshot(anon, auth);
  const request = { watermark: base.watermark, baseline: baselineOf(base.entries) };
  const expected = (await post(request, auth)).body;
  const produce = sqlite.prepare(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
    INSERT INTO mobile_catalog_changes (entity, entity_id, scope_id, parent_id, structural)
    SELECT 'page', ?, ?, ?, 0 FROM n
  `);
  async function warmCheckpoint(n: number) {
    produce.run(n, privatePage, f.outside, f.hidden);
    expect((await post(request, auth)).body).toBe(expected);
    const clock = sqlite.prepare("SELECT seq FROM mobile_catalog_clock").pluck().get();
    const checkpoint = sqlite.prepare("SELECT CAST(scanned_seq AS TEXT) FROM mobile_catalog_reader_positions ORDER BY ordinal DESC LIMIT 1").pluck().get();
    expect(checkpoint).toBe(clock);
    return clock;
  }
  const persisted = () => sqlite.prepare("SELECT CAST(scanned_seq AS TEXT) FROM mobile_catalog_reader_positions ORDER BY ordinal DESC LIMIT 1").pluck().get();
  const start = persisted();
  produce.run(255, privatePage, f.outside, f.hidden);
  expect((await post(request, auth)).body).toBe(expected);
  expect(persisted()).toBe(start);
  await warmCheckpoint(1);
  await warmCheckpoint(1_000);
  const through = await warmCheckpoint(149_000);
  const guestId = await f.guest.id();
  // An older event marked relevant would request a baseline if the next probe rescanned it.
  sqlite.prepare("UPDATE mobile_catalog_changes SET entity = 'user_grants', entity_id = ? WHERE seq = ?").run(guestId, through);
  const after = await post({ watermark: base.watermark }, auth);
  expect(after.statusCode).toBe(200);
  expect(after.body).toBe(expected);
  // A real event after the checkpoint must still be read.
  ok(await admin.patch(`/api/pages/${f.shared}`, { title: "Visible after the checkpoint" }));
  const relevant = await post({ watermark: base.watermark }, auth);
  expect(relevant.statusCode).toBe(409);
  expect(relevant.json().reason).toBe("baseline_required");
}, 120_000);

it("replays an older watermark on a session with a checkpoint for a newer watermark", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const old = await snapshot(anon, auth);
  ok(await admin.patch(`/api/pages/${f.shared}`, { title: "Renamed shared root" }));
  const newer = await snapshot(anon, auth);
  const baseline = (await post({ watermark: newer.watermark }, auth)).body;
  app.db.$client
    .prepare(
      `
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
      INSERT INTO mobile_catalog_changes(entity, entity_id, scope_id, structural) SELECT 'page', ?, ?, 0 FROM n
    `,
    )
    .run(f.hidden, f.outside);
  expect((await post({ watermark: newer.watermark }, auth)).body).toBe(baseline);
  expect(app.db.$client.prepare("SELECT CAST(seq AS TEXT) FROM mobile_catalog_reader_positions ORDER BY ordinal DESC LIMIT 1").pluck().get()).toBe(
    newer.watermark.seq,
  );
  const replay = await pull(anon, auth, old, () => 500);
  expect(replay.entries.find((entry) => entry.type === "page" && entry.id === f.shared)).toMatchObject({ title: "Renamed shared root" });
});

it("R3: other invisible event kinds and callers leave the probe byte-identical", async () => {
  const f = await catalogFixture(app, admin);
  const outsider = await catalogMember(app, admin, "Outsider");
  ok(await admin.put(`/api/pages/${f.child}/shares`, { userId: await outsider.id(), role: "viewer" }));
  const callers = { guest: f.guest, grouped: f.grouped, outsider, editor: f.editor };
  const sqlite = app.db.$client;
  const other = await catalogMember(app, admin, "Other");
  const otherId = await other.id();
  const { group: lonely } = ok(await admin.post("/api/admin/groups", { name: "Lonely" }));
  ok(await admin.put(`/api/admin/groups/${lonely.id}/members`, { userId: otherId }));
  const hiddenTwo = await admin.createPage(f.outside, "Hidden two");
  const extra = await admin.createPage(f.outside, "Extra hidden", f.hidden);
  const state: Record<string, { auth: Record<string, string>; base: Awaited<ReturnType<typeof snapshot>>; probe: string; withBaseline: string }> = {};
  for (const [name, browser] of Object.entries(callers)) {
    const auth = await device(browser);
    const base = await snapshot(anon, auth);
    const probe = (await post({ watermark: base.watermark }, auth)).body;
    const withBaseline = (await post({ watermark: base.watermark, baseline: baselineOf(base.entries) }, auth)).body;
    state[name] = { auth, base, probe, withBaseline };
  }
  const events: Array<[string, () => Promise<unknown> | unknown]> = [
    ["move between hidden parents", () => sqlite.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(hiddenTwo, extra)],
    ["move back", () => sqlite.prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(f.hidden, extra)],
    ["share hidden page with another user", async () => ok(await admin.put(`/api/pages/${hiddenTwo}/shares`, { userId: otherId, role: "viewer" }))],
    [
      "group grant to a group the caller is not in",
      () => sqlite.prepare("INSERT INTO page_group_permissions (group_id, page_id, role) VALUES (?, ?, 'viewer')").run(lonely.id, hiddenTwo),
    ],
    ["favorite by another user", () => sqlite.prepare("INSERT INTO favorites (user_id, page_id, position) VALUES (?, ?, 0)").run(otherId, hiddenTwo)],
    [
      "visit by another user",
      () => sqlite.prepare("INSERT INTO page_visits (user_id, page_id, visited_at) VALUES (?, ?, ?)").run(otherId, hiddenTwo, Date.now()),
    ],
    ["hidden reorder", () => sqlite.prepare("UPDATE pages SET position = 77 WHERE id = ?").run(extra)],
    ["permanent delete of a page shared with another user", () => sqlite.prepare("DELETE FROM pages WHERE id = ?").run(hiddenTwo)],
    ["sidebar of another user", () => sqlite.prepare("UPDATE users SET sidebar_hidden = '[\"shared\"]' WHERE id = ?").run(otherId)],
  ];
  for (const [label, run] of events) {
    await run();
    for (const [name, { auth, base, probe, withBaseline }] of Object.entries(state)) {
      if (name === "editor" && label.startsWith("space")) continue;
      const a = (await post({ watermark: base.watermark }, auth)).body;
      const b = (await post({ watermark: base.watermark, baseline: baselineOf(base.entries) }, auth)).body;
      expect(a, `${label} -> ${name}`).toBe(probe);
      expect(b, `${label} with baseline -> ${name}`).toBe(withBaseline);
    }
  }
});

it("ignores edits under a trashed grant on baseline probes", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const base = await snapshot(anon, auth);
  const request = { watermark: base.watermark, baseline: baselineOf(base.entries) };
  const probe = (await post({ watermark: base.watermark }, auth)).body;
  const trashed = app.db.$client.prepare<[], string>("SELECT id FROM pages WHERE title = 'Trashed descendant'").pluck().get()!;
  for (let i = 0; i < 11; i++) {
    app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = ?").run(`Trashed edit ${i}`, trashed);
    expect((await post({ watermark: base.watermark }, auth)).body).toBe(probe);
    expect((await post(request, auth)).body).toBe(probe);
  }
  ok(await admin.patch(`/api/pages/${f.shared}`, { title: "Now visible" }));
  expect((await pull(anon, auth, base, () => 500)).changes.some((change) => change.type === "upsert")).toBe(true);
});

it.each(["private child", "unrelated to a visited child"] as const)(
  "keeps rename probes byte-identical after desktop sync deletes a parent: %s",
  async (scenario) => {
    const f = await catalogFixture(app, admin);
    ok(await admin.put(`/api/pages/${f.shared}/shares`, { userId: await f.editor.id(), role: "viewer" }));
    const callers = [f.guest, f.editor, f.grouped];
    const sqlite = app.db.$client;
    const parent = await admin.createPage(f.outside, "Parent deleted on desktop", f.hidden);
    const orphan = await admin.createPage(f.outside, "Child of deleted parent", parent);
    if (scenario === "unrelated to a visited child") {
      for (const browser of callers) {
        const userId = await browser.id();
        ok(await admin.put(`/api/pages/${orphan}/shares`, { userId, role: "viewer" }));
        sqlite.prepare("INSERT INTO page_visits (user_id, page_id, visited_at) VALUES (?, ?, ?)").run(userId, orphan, Date.now());
      }
    }
    ok(await admin.delete(`/api/pages/${parent}`));
    const reply = ok(await admin.post(`/api/sync/${f.outside}/push`, { peer: "test-desktop", changes: [{ entity: "page", id: parent, deleted: true }] }));
    expect(reply.applied).toBe(1);
    expect(sqlite.prepare("SELECT parent_id FROM pages WHERE id = ?").pluck().get(orphan)).toBe(parent);
    const states = await Promise.all(
      callers.map(async (caller) => {
        const auth = await device(caller);
        const base = await snapshot(anon, auth);
        expect(base.entries.some((entry) => entry.type === "recent" && entry.pageId === orphan)).toBe(scenario === "unrelated to a visited child");
        const request = { watermark: base.watermark };
        const before = await post(request, auth);
        expect(before.statusCode).toBe(200);
        return { auth, base, request, before };
      }),
    );
    for (let i = 0; i < 12; i++) {
      const page = scenario === "private child" ? orphan : f.hidden;
      sqlite.prepare("UPDATE pages SET title = ? WHERE id = ?").run(`Invisible edit ${i}`, page);
      for (const { auth, base, request, before } of states) {
        for (const input of [request, { ...request, baseline: baselineOf(base.entries) }]) {
          const response = await post(input, auth);
          expect(response.statusCode).toBe(200);
          expect(response.body).toBe(before.body);
        }
      }
    }
    if (scenario === "private child") {
      sqlite.prepare("UPDATE pages SET deleted_at = ? WHERE id = ?").run(Date.now(), orphan);
      for (const { auth, request, before } of states) expect((await post(request, auth)).body).toBe(before.body);
    }
    ok(await admin.patch(`/api/pages/${f.shared}`, { title: "Visible after all twelve edits" }));
    for (const { auth, base } of states) {
      const synced = await pull(anon, auth, base, () => 500);
      expect(synced.entries.find((entry) => entry.type === "page" && entry.id === f.shared)).toMatchObject({ title: "Visible after all twelve edits" });
    }
  },
);

it("ignores edits to rows only another member visited", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.editor);
  const sqlite = app.db.$client;
  const owner = await admin.id();
  const rows: string[] = [];
  for (let i = 0; i < 11; i++) {
    const row = ok(await admin.post(`/api/databases/${f.database}/rows`, { values: {} })).row.id as string;
    sqlite.prepare("INSERT INTO page_visits (user_id, page_id, visited_at) VALUES (?, ?, ?)").run(owner, row, 1);
    rows.push(row);
  }
  const base = await snapshot(anon, auth);
  const probe = (await post({ watermark: base.watermark }, auth)).body;
  const request = { watermark: base.watermark, baseline: baselineOf(base.entries) };
  for (const row of rows) {
    sqlite.prepare("UPDATE pages SET title = 'edited' WHERE id = ?").run(row);
    expect((await post({ watermark: base.watermark }, auth)).body).toBe(probe);
    expect((await post(request, auth)).body).toBe(probe);
  }
  ok(await f.editor.put(`/api/favorites/${rows[0]}`, {}));
  const referenced = await pull(anon, auth, base, () => 500);
  expect(referenced.entries.some((entry) => entry.type === "page" && entry.id === rows[0])).toBe(true);
  sqlite.prepare("UPDATE pages SET title = 'visible edit' WHERE id = ?").run(rows[0]);
  advanceCatalogDigestWindow();
  const changed = await pull(anon, auth, referenced, () => 500);
  expect(changed.entries.find((entry) => entry.type === "page" && entry.id === rows[0])).toMatchObject({ title: "visible edit" });
});

it("updates the page frame of a row in the caller's own recents", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.editor);
  const row: string = ok(await admin.post(`/api/databases/${f.database}/rows`, { values: {} })).row.id;
  const sqlite = app.db.$client;
  sqlite.prepare("INSERT INTO page_visits (user_id, page_id, visited_at) VALUES (?, ?, ?)").run(await f.editor.id(), row, Date.now());
  const base = await snapshot(anon, auth);
  expect(base.entries.some((entry) => entry.type === "recent" && entry.pageId === row)).toBe(true);
  sqlite.prepare("UPDATE pages SET title = 'Visible row edit' WHERE id = ?").run(row);
  const synced = await pull(anon, auth, base, () => 500);
  expect(synced.entries.find((entry) => entry.type === "page" && entry.id === row)).toMatchObject({ title: "Visible row edit" });
});

it("R6: moving one page within a 10,000-page space upserts one frame", async () => {
  const auth = await device();
  const space = await admin.personalWorkspace();
  app.db.$client
    .prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
       INSERT INTO pages (id, workspace_id, title, position) SELECT 'm-' || i, ?, 'Flat', i % 7 FROM n`,
    )
    .run(space);
  let replica = await snapshot(anon, auth);
  app.db.$client.prepare("UPDATE pages SET parent_id = 'm-9000' WHERE id = 'm-5'").run();
  let delta = await pull(anon, auth, replica, () => 500);
  expect(delta.changes.filter((c) => c.type === "upsert")).toHaveLength(1);
  replica = delta;
  app.db.$client.prepare("UPDATE pages SET parent_id = NULL, position = 3 WHERE id = 'm-5'").run();
  advanceCatalogDigestWindow();
  delta = await pull(anon, auth, replica, () => 500);
  expect(delta.changes.filter((c) => c.type === "upsert")).toHaveLength(1);
}, 120_000);

it("keeps earlier positions replayable after more than 64 unchanged snapshots and private writes", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const old = await snapshot(anon, auth);
  ok(await admin.patch(`/api/pages/${f.shared}`, { title: "Visible revision after the old replica" }));
  const latest = await snapshot(anon, auth);
  expect(latest.watermark.seq).not.toBe(old.watermark.seq);
  const now = Date.now();
  const time = vi.spyOn(Date, "now");
  const rename = app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = ?");
  for (let i = 1; i <= 66; i++) {
    time.mockReturnValue(now + Math.floor(i / 8) * 61_000);
    rename.run(`Private rename ${i}`, f.hidden);
    expect((await snapshot(anon, auth)).watermark).toEqual(latest.watermark);
  }
  const replay = await pull(anon, auth, old, () => 1);
  expect(replay.watermark).toEqual(latest.watermark);
  expect(replay.entries.find((entry) => entry.type === "page" && entry.id === f.shared)).toMatchObject({ title: "Visible revision after the old replica" });
});
