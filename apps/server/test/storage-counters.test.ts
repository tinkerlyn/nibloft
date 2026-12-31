import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { openDb, type Db } from "../src/db/index.js";
import {
  attachments,
  commentAttachments,
  customIcons,
  instanceSettings,
  pages,
  pluginUserData,
  pluginUserStore,
  ssoIdentities,
  storageCounters,
  storageRecounts,
  storageReservations,
  surfaceHeads,
  surfaceItems,
  surfaceScopes,
  teams,
  users,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "../src/db/schema.js";
import { workspaceScope, type PolicyScope } from "../src/policy.js";
import { moveSubtreeToSpace } from "../src/spaces-move.js";
import { recountStorage, recountStorageIfDue, storageUsage } from "../src/storage-quota.js";
import { addMobileMigrations } from "./old-migrations.js";

const instance = { kind: "instance" } satisfies PolicyScope;
const alice = { kind: "account", id: "alice" } satisfies PolicyScope;
const bob = { kind: "account", id: "bob" } satisfies PolicyScope;
const carol = { kind: "account", id: "carol" } satisfies PolicyScope;
const studio = { kind: "team", id: "studio" } satisfies PolicyScope;
const scopes: PolicyScope[] = [instance, alice, bob, carol, studio];
const now = Date.now();
const temps: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) removeTestTempDirSync(dir);
});

function sameScope(a: PolicyScope, b: PolicyScope) {
  return a.kind === "instance" || b.kind === "instance" ? a.kind === b.kind : a.kind === b.kind && a.id === b.id;
}

/** The whole-instance scan the counters replace, kept here as the reference they must agree with. */
function scannedUsage(db: Db, scope: PolicyScope) {
  const t = Date.now();
  const rows = db.all<{ workspaceId: string | null; accountId: string | null; usedBytes: number; reservedBytes: number }>(sql`
    WITH usage_rows(workspace_id, account_id, used_bytes, reserved_bytes) AS (
      SELECT p.workspace_id, NULL, sum(a.size), 0 FROM attachments a JOIN pages p ON p.id = a.page_id GROUP BY p.workspace_id
      UNION ALL
      ${db.get(sql`SELECT 1 FROM sqlite_master WHERE name = 'comment_attachments'`) ? sql`SELECT p.workspace_id, NULL, sum(c.size), 0 FROM comment_attachments c JOIN pages p ON p.id = c.page_id GROUP BY p.workspace_id UNION ALL` : sql``}
      SELECT p.workspace_id, NULL, sum(length(CAST(i.payload AS BLOB)) + coalesce(length(i.data), 0) + 128), 0
      FROM surface_items i JOIN surface_heads h ON h.pk = i.head JOIN pages p ON p.id = h.page_id
      WHERE i.payload IS NOT NULL AND i.type NOT IN ('text', 'sticky') GROUP BY p.workspace_id
      UNION ALL
      SELECT NULL, user_id, sum(length(CAST(value AS BLOB))), 0 FROM plugin_user_store GROUP BY user_id
      UNION ALL
      SELECT NULL, user_id, sum(length(CAST(value AS BLOB))), 0 FROM plugin_user_data GROUP BY user_id
      UNION ALL
      SELECT NULL, id, avatar_bytes, 0 FROM users WHERE avatar IS NOT NULL AND avatar_bytes IS NOT NULL
      UNION ALL
      SELECT NULL, created_by, sum(bytes), 0 FROM custom_icons WHERE bytes IS NOT NULL GROUP BY created_by
      UNION ALL
      SELECT NULL, NULL, logo_bytes, 0 FROM instance_settings
      WHERE id = 'default' AND json_extract(config, '$.logo') IS NOT NULL AND logo_bytes IS NOT NULL
      UNION ALL
      SELECT r.workspace_id, NULL, 0, sum(r.bytes) FROM storage_reservations r
      WHERE r.expires_at > ${t} AND (
        (r.kind = 'write' AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = r.id))
        OR (r.kind = 'mobile' AND EXISTS (SELECT 1 FROM mobile_asset_stages s WHERE s.id = r.id AND s.expires_at > ${t}))
      )
      GROUP BY r.workspace_id
    )
    SELECT w.id AS workspaceId, u.account_id AS accountId, sum(u.used_bytes) AS usedBytes, sum(u.reserved_bytes) AS reservedBytes
    FROM usage_rows u LEFT JOIN workspaces w ON w.id = u.workspace_id GROUP BY w.id, u.account_id
  `);
  const usage = { usedBytes: 0, reservedBytes: 0 };
  for (const row of rows) {
    if (scope.kind !== "instance") {
      if (row.workspaceId) {
        if (!sameScope(workspaceScope(db, row.workspaceId), scope)) continue;
      } else if (scope.kind !== "account" || row.accountId !== scope.id) continue;
    }
    usage.usedBytes += row.usedBytes;
    usage.reservedBytes += row.reservedBytes;
  }
  return usage;
}

function expectConsistent(db: Db) {
  for (const scope of scopes) expect(storageUsage(db, scope), JSON.stringify(scope)).toEqual(scannedUsage(db, scope));
  expect(recountStorage(db)).toEqual({ rows: 0, bytes: 0, netBytes: 0 });
}

function seedPeople(db: Db) {
  // The upgrade fixture uses the 0073 user schema, before provisioning_state existed.
  const insertUser = db.$client.prepare("INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, 'fixture')");
  for (const id of ["alice", "bob", "carol"]) insertUser.run(id, `${id}@example.test`, id);
  db.insert(teams).values({ id: "studio", name: "Studio" }).run();
  db.insert(workspaces)
    .values([
      { id: "personal", name: "Personal", kind: "account", createdBy: "alice" },
      { id: "team", name: "Team", kind: "shared", createdBy: "bob" },
      // No explicit owner: charged to the creator while a direct owner, otherwise the oldest direct owner.
      { id: "legacy", name: "Legacy", kind: "shared", createdBy: "carol" },
    ])
    .run();
  // The upgrade fixture also runs this against 0073, before team_grants_only existed.
  db.run(sql`INSERT INTO workspace_ownership (workspace_id, account_id, team_id)
    VALUES ('personal', 'alice', NULL), ('team', NULL, 'studio')`);
  db.insert(workspaceMembers)
    .values([
      { workspaceId: "legacy", userId: "bob", role: "owner", createdAt: new Date(now - 2000) },
      { workspaceId: "legacy", userId: "carol", role: "owner", createdAt: new Date(now - 1000) },
    ])
    .run();
}

let seq = 0;
function addPage(db: Db, workspaceId: string, pageType: "whiteboard" | null = null) {
  const id = `page-${++seq}`;
  db.insert(pages).values({ id, workspaceId, title: id, pageType }).run();
  return id;
}

function addAttachment(db: Db, pageId: string, size: number) {
  const id = `file-${++seq}`;
  db.insert(attachments).values({ id, pageId, filename: "f.bin", mimeType: "application/octet-stream", size, createdBy: "alice" }).run();
  return id;
}

function addCommentFile(db: Db, pageId: string, size: number, createdBy = "alice") {
  const id = `file-${++seq}`;
  db.insert(commentAttachments).values({ id, pageId, filename: "f.bin", mimeType: "application/octet-stream", size, sha256: "", createdBy }).run();
  return id;
}

function addBoard(db: Db, workspaceId: string) {
  const pageId = addPage(db, workspaceId, "whiteboard");
  const head = db.insert(surfaceHeads).values({ pageId, pageType: "whiteboard", updatedAt: new Date() }).returning().get().pk;
  const scope = db
    .insert(surfaceScopes)
    .values({ head, id: `scope-${++seq}`, kind: "board", orderKey: "a", rev: 1, seq: 1, createdAt: new Date(), updatedAt: new Date() })
    .returning()
    .get().pk;
  return { pageId, head, scope };
}

function addItem(db: Db, board: { head: number; scope: number }, type: string, payload: Record<string, unknown> | null, data: Buffer | null = null) {
  const id = Buffer.from(`item-${++seq}`);
  db.insert(surfaceItems)
    .values({ head: board.head, scope: board.scope, id, type, orderKey: "a", rev: 1, seq, payload, data, createdAt: new Date(), updatedAt: new Date() })
    .run();
  return id;
}

it("migrates a fresh database through 0074 with empty counters and a recorded recount", () => {
  const db = openDb(":memory:");
  try {
    const names = db.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'storage_counter_%'").pluck().all() as string[];
    expect(names).toHaveLength(26);
    expect(db.select().from(storageCounters).all()).toEqual([]);
    expect(db.select().from(storageRecounts).get()).toMatchObject({ id: "default", driftRows: 0, driftBytes: 0 });
    for (const scope of scopes) expect(storageUsage(db, scope)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  } finally {
    db.$client.close();
  }
});

it("keeps counters equal to a full recount through writes, cascades, moves and ownership changes", () => {
  const db = openDb(":memory:");
  try {
    seedPeople(db);
    const personal = addPage(db, "personal");
    const teamPage = addPage(db, "team");
    const legacyPage = addPage(db, "legacy");
    const first = addAttachment(db, personal, 100);
    addAttachment(db, teamPage, 40);
    addAttachment(db, legacyPage, 7);
    expectConsistent(db);
    expect(storageUsage(db, alice).usedBytes).toBe(100);
    expect(storageUsage(db, studio).usedBytes).toBe(40);
    expect(storageUsage(db, carol).usedBytes).toBe(7);

    // Drawings count by payload and packed data; text and sticky notes stay free.
    const board = addBoard(db, "team");
    const stroke = addItem(db, board, "stroke", { color: "red" }, Buffer.alloc(50));
    addItem(db, board, "text", { text: "free" });
    addItem(db, board, "sticky", { text: "free" });
    expectConsistent(db);
    expect(storageUsage(db, studio).usedBytes).toBe(40 + JSON.stringify({ color: "red" }).length + 50 + 128);
    db.update(surfaceItems)
      .set({ payload: { color: "a much longer colour value" } })
      .where(eq(surfaceItems.id, stroke))
      .run();
    db.update(surfaceItems).set({ data: null }).where(eq(surfaceItems.id, stroke)).run();
    expectConsistent(db);
    db.update(surfaceItems).set({ payload: null, deletedAt: new Date() }).where(eq(surfaceItems.id, stroke)).run();
    expectConsistent(db);
    addItem(db, board, "stroke", { n: 1 }, Buffer.alloc(9));
    db.delete(surfaceScopes).where(eq(surfaceScopes.pk, board.scope)).run();
    expectConsistent(db);
    const second = { ...board, ...{ scope: 0 } };
    second.scope = db
      .insert(surfaceScopes)
      .values({ head: board.head, id: "again", kind: "board", orderKey: "b", rev: 1, seq: 2, createdAt: new Date(), updatedAt: new Date() })
      .returning()
      .get().pk;
    addItem(db, second, "stroke", { n: 2 }, Buffer.alloc(11));
    db.delete(surfaceHeads).where(eq(surfaceHeads.pk, board.head)).run();
    expectConsistent(db);

    // Attachments change size, move between pages and spaces, and leave with their page.
    db.update(attachments).set({ size: 120 }).where(eq(attachments.id, first)).run();
    db.update(attachments).set({ pageId: teamPage }).where(eq(attachments.id, first)).run();
    expectConsistent(db);
    expect(storageUsage(db, alice).usedBytes).toBe(0);
    const moving = addBoard(db, "personal");
    addItem(db, moving, "stroke", { n: 3 }, Buffer.alloc(13));
    addAttachment(db, moving.pageId, 5);
    moveSubtreeToSpace(db, [moving.pageId], "legacy");
    expectConsistent(db);
    db.delete(pages).where(eq(pages.id, moving.pageId)).run();
    expectConsistent(db);

    // Account-held bytes: plugin data, avatars, custom icons and the logo.
    db.insert(pluginUserStore).values({ pluginId: "p", userId: "alice", key: "k", value: "ééé" }).run();
    db.insert(pluginUserStore)
      .values({ pluginId: "p", userId: "alice", key: "k", value: "longer value" })
      .onConflictDoUpdate({ target: [pluginUserStore.pluginId, pluginUserStore.userId, pluginUserStore.key], set: { value: "longer value" } })
      .run();
    db.insert(pluginUserData).values({ pluginId: "p", userId: "bob", value: "{}" }).run();
    db.update(users).set({ avatar: "avatar-file", avatarBytes: 300 }).where(eq(users.id, "bob")).run();
    db.insert(customIcons).values({ id: "icon", name: "i", file: "i.png", bytes: 30, createdBy: "bob" }).run();
    db.insert(customIcons).values({ id: "orphan", name: "o", file: "o.png", bytes: 3, createdBy: null }).run();
    db.insert(instanceSettings)
      .values({ id: "default", config: { logo: "logo.png" }, logoBytes: 20 })
      .onConflictDoUpdate({ target: instanceSettings.id, set: { config: { logo: "logo.png" }, logoBytes: 20 } })
      .run();
    expectConsistent(db);
    db.update(instanceSettings).set({ config: {} }).where(eq(instanceSettings.id, "default")).run();
    db.update(users).set({ avatarBytes: 310 }).where(eq(users.id, "bob")).run();
    expectConsistent(db);

    // Ownership is read from current membership: a legacy space follows its owners, an explicit owner wins.
    db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "carol")).run();
    expectConsistent(db);
    expect(storageUsage(db, carol).usedBytes).toBe(0);
    db.insert(workspaceOwnership).values({ workspaceId: "legacy", teamId: "studio" }).run();
    expectConsistent(db);
    db.update(workspaceOwnership).set({ teamId: null, accountId: "carol" }).where(eq(workspaceOwnership.workspaceId, "legacy")).run();
    expectConsistent(db);

    // Removing an account or a space drops its rows; icons of a removed creator stay on the instance.
    db.delete(users).where(eq(users.id, "bob")).run();
    expectConsistent(db);
    expect(db.select().from(storageCounters).where(eq(storageCounters.ownerId, "bob")).all()).toEqual([]);
    db.delete(workspaces).where(eq(workspaces.id, "legacy")).run();
    expectConsistent(db);
    expect(db.select().from(storageCounters).where(eq(storageCounters.ownerId, "legacy")).all()).toEqual([]);
  } finally {
    db.$client.close();
  }
});

it("counts the files of comments with their page, wherever it goes", () => {
  const db = openDb(":memory:");
  try {
    seedPeople(db);
    const [page, other] = [addPage(db, "personal"), addPage(db, "personal")];
    addAttachment(db, page, 100);
    const first = addCommentFile(db, page, 30);
    addCommentFile(db, page, 4);
    addCommentFile(db, other, 500, "carol");
    expectConsistent(db);
    expect(storageUsage(db, alice).usedBytes).toBe(634);
    db.delete(commentAttachments).where(eq(commentAttachments.id, first)).run();
    expectConsistent(db);
    expect(storageUsage(db, alice).usedBytes).toBe(604);
    moveSubtreeToSpace(db, [page], "team");
    expectConsistent(db);
    expect(storageUsage(db, studio).usedBytes).toBe(104);
    db.delete(pages).where(eq(pages.id, page)).run();
    expectConsistent(db);
    expect(storageUsage(db, studio).usedBytes).toBe(0);
    // They go with their writer, and with the space.
    db.delete(users).where(eq(users.id, "carol")).run();
    expectConsistent(db);
    expect(storageUsage(db, alice).usedBytes).toBe(0);
    addCommentFile(db, other, 5);
    db.delete(workspaces).where(eq(workspaces.id, "personal")).run();
    expectConsistent(db);
  } finally {
    db.$client.close();
  }
});

it("rolls counters back with the write that failed", () => {
  const db = openDb(":memory:");
  try {
    seedPeople(db);
    const page = addPage(db, "personal");
    addAttachment(db, page, 10);
    expect(() =>
      db.transaction((tx) => {
        tx.insert(attachments).values({ id: "doomed", pageId: page, filename: "f", mimeType: "text/plain", size: 99 }).run();
        expect(storageUsage(tx, alice).usedBytes).toBe(109);
        throw new Error("publication failed");
      }),
    ).toThrow("publication failed");
    expect(storageUsage(db, alice).usedBytes).toBe(10);
    expectConsistent(db);
  } finally {
    db.$client.close();
  }
});

it("repairs drifted counters from metadata, records the drift and runs at most daily", () => {
  const db = openDb(":memory:");
  try {
    seedPeople(db);
    const page = addPage(db, "personal");
    addAttachment(db, page, 50);
    addAttachment(db, addPage(db, "team"), 25);
    const files = db.select().from(attachments).all();
    db.run(sql`UPDATE storage_counters SET bytes = bytes + 7 WHERE kind = 'workspace' AND owner_id = 'personal'`);
    db.run(sql`DELETE FROM storage_counters WHERE kind = 'workspace' AND owner_id = 'team'`);
    db.run(sql`INSERT INTO storage_counters (kind, owner_id, bytes) VALUES ('workspace', 'gone', 11)`);
    expect(storageUsage(db, instance).usedBytes).toBe(50 + 7 + 11);

    const started = db.select().from(storageRecounts).get()!.startedAt;
    expect(recountStorageIfDue(db, started + 60_000)).toBeNull();
    expect(recountStorageIfDue(db, started + 25 * 60 * 60_000)).toEqual({ rows: 3, bytes: 7 + 25 + 11, netBytes: -7 + 25 - 11 });
    expect(db.select().from(storageRecounts).get()).toMatchObject({ startedAt: started + 25 * 60 * 60_000, driftRows: 3, driftBytes: 43 });
    expect(recountStorageIfDue(db, started + 26 * 60 * 60_000)).toBeNull();
    expectConsistent(db);
    expect(db.select().from(storageCounters).where(eq(storageCounters.ownerId, "gone")).all()).toEqual([]);
    // Only counters change: metadata is left exactly as it was.
    expect(db.select().from(attachments).all()).toEqual(files);
  } finally {
    db.$client.close();
  }
});

it("reads usage and checks writes from counters and membership, not from content", () => {
  const db = openDb(":memory:");
  try {
    seedPeople(db);
    // A bounded synthetic instance: many spaces and accounts, with drawings and files in each.
    const insertUser = db.$client.prepare("INSERT INTO users (id, email, name, password_hash) VALUES (?, ?, ?, 'x')");
    db.$client.transaction(() => {
      for (let n = 0; n < 60; n++) {
        insertUser.run(`u${n}`, `u${n}@example.test`, `u${n}`);
        db.insert(workspaces)
          .values({ id: `w${n}`, name: `w${n}`, kind: "shared", createdBy: `u${n}` })
          .run();
        db.insert(workspaceMembers)
          .values({ workspaceId: `w${n}`, userId: `u${n}`, role: "owner" })
          .run();
        const board = addBoard(db, `w${n}`);
        for (let i = 0; i < 20; i++) addItem(db, board, "stroke", { pad: "x".repeat(200) }, Buffer.alloc(64));
        for (let i = 0; i < 10; i++) addAttachment(db, board.pageId, 1000 + i);
        db.insert(pluginUserStore)
          .values({ pluginId: "p", userId: `u${n}`, key: "k", value: "v".repeat(100) })
          .run();
      }
    })();
    db.insert(storageReservations)
      .values({ id: "lease", kind: "write", workspaceId: "w1", bytes: 5, expiresAt: now + 60_000 })
      .run();
    expectConsistent(db);

    const statements: string[] = [];
    const prepare = db.$client.prepare.bind(db.$client);
    const spy = vi.spyOn(db.$client, "prepare").mockImplementation((source: string) => {
      statements.push(source);
      return prepare(source);
    });
    for (const scope of [instance, { kind: "account", id: "u1" } as PolicyScope, studio]) storageUsage(db, scope);
    spy.mockRestore();
    expect(statements.length).toBeGreaterThan(0);
    for (const source of statements) {
      const params = (source.match(/\?/g) ?? []).map(() => null);
      const plan = (db.$client.prepare(`EXPLAIN QUERY PLAN ${source}`).all(...params) as { detail: string }[]).map((row) => row.detail);
      // Only the counters and the short-lived reservation and staging tables are scanned. Files are looked up by key
      // to match a lease; drawings, plugin values and membership are never scanned across the instance.
      expect(
        plan.filter((line) => /^SCAN /.test(line) && !/^SCAN (CONSTANT ROW|storage_counters|r|s)$/.test(line)),
        plan.join("\n"),
      ).toEqual([]);
      expect(
        plan.filter((line) => /^SEARCH (a|p) /.test(line) && !/USING (COVERING )?INDEX sqlite_autoindex_(attachments|pages)_1 \(id=\?\)/.test(line)),
        plan.join("\n"),
      ).toEqual([]);
    }
    expect(storageUsage(db, { kind: "account", id: "u1" })).toEqual({
      usedBytes: 20 * (JSON.stringify({ pad: "x".repeat(200) }).length + 64 + 128) + 10 * 1000 + 45 + 100,
      reservedBytes: 5,
    });
  } finally {
    db.$client.close();
  }
});

it("backfills counters on upgrade from 0073 with the totals the old scan reported", () => {
  const dir = makeTestTempDir("storage-counters-");
  temps.push(dir);
  const migrations = join(dir, "migrations");
  const bundled = join(import.meta.dirname, "../migrations");
  const journal = JSON.parse(readFileSync(join(bundled, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  const lastLegacyEntry = journal.entries.findIndex(({ tag }) => tag === "0073_local_image_storage");
  expect(lastLegacyEntry).toBeGreaterThanOrEqual(0);
  expect(journal.entries[lastLegacyEntry + 1]?.tag).toBe("0074_storage_counters");
  // Everything up to 0073 as one migration with its date, which is how Drizzle decides what is pending, applied in memory:
  // copying the folder and hundreds of small disk writes can take longer than a test may.
  const earlier = journal.entries.slice(0, lastLegacyEntry + 1).map(({ tag }) => readFileSync(join(bundled, `${tag}.sql`), "utf8"));
  mkdirSync(join(migrations, "meta"), { recursive: true });
  writeFileSync(join(migrations, "0073_local_image_storage.sql"), earlier.join("\n--> statement-breakpoint\n"));
  writeFileSync(join(migrations, "meta/_journal.json"), JSON.stringify({ ...journal, entries: [journal.entries[lastLegacyEntry]] }));
  addMobileMigrations(migrations, journal.entries.slice(0, lastLegacyEntry + 1));
  const file = join(dir, "nibloft.db");

  vi.stubEnv("MIGRATIONS_DIR", migrations);
  let db = openDb(":memory:");
  const before = new Map<PolicyScope, ReturnType<typeof scannedUsage>>();
  try {
    expect(db.$client.prepare("SELECT name FROM sqlite_master WHERE name IN ('storage_counters', 'sso_identities')").all()).toEqual([]);
    seedPeople(db);
    addAttachment(db, addPage(db, "personal"), 100);
    addAttachment(db, addPage(db, "legacy"), 9);
    const board = addBoard(db, "team");
    addItem(db, board, "stroke", { color: "blue" }, Buffer.alloc(30));
    addItem(db, board, "text", { text: "free" });
    db.insert(pluginUserData).values({ pluginId: "p", userId: "alice", value: '{"a":1}' }).run();
    db.update(users).set({ avatar: "a.png", avatarBytes: 70 }).where(eq(users.id, "carol")).run();
    db.insert(customIcons).values({ id: "orphan", name: "o", file: "o.png", bytes: 4, createdBy: null }).run();
    db.insert(instanceSettings)
      .values({ id: "default", config: { logo: "l.png" }, logoBytes: 12 })
      .run();
    // Before account_id existed.
    db.run(sql`INSERT INTO storage_reservations (id, kind, workspace_id, bytes, expires_at) VALUES ('lease', 'write', 'team', 6, ${now + 60_000})`);
    for (const scope of scopes) before.set(scope, scannedUsage(db, scope));
    expect(before.get(instance)!.usedBytes).toBeGreaterThan(0);
    writeFileSync(file, db.$client.serialize());
  } finally {
    db.$client.close();
  }

  vi.stubEnv("MIGRATIONS_DIR", bundled);
  db = openDb(file);
  try {
    for (const scope of scopes) expect(storageUsage(db, scope), JSON.stringify(scope)).toEqual(before.get(scope));
    expectConsistent(db);
    expect(db.select().from(ssoIdentities).all()).toEqual([]);
  } finally {
    db.$client.close();
  }
});
