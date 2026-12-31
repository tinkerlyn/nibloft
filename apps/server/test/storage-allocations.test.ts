import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { openDb, schema, type Db } from "../src/db/index.js";
import {
  attachments,
  commentAttachments,
  pages,
  storageAllocations,
  storageMemberCounters,
  storageReservations,
  surfaceHeads,
  surfaceItems,
  surfaceScopes,
  teamMembers,
  teams,
  users,
  workspaceOwnership,
  workspaces,
} from "../src/db/schema.js";
import { patchStorageAllocations, readStorageAllocations, teamStorageReport } from "../src/machine/storage-allocations.js";
import { patchPolicy, readPolicy } from "../src/policy.js";
import { moveSubtreeToSpace } from "../src/spaces-move.js";
import {
  beginStorageWrite,
  checkStorageTransfer,
  checkSurfaceStorageGrowth,
  consumeStorage,
  memberStorage,
  recountStorage,
  refreshMobileStorageReservation,
  storageUsage,
} from "../src/storage-quota.js";
import { addMobileMigrations } from "./old-migrations.js";

const studio = { kind: "team", id: "studio" } as const;
const refused = expect.objectContaining({ code: "storage_limit", statusCode: 413 });
const temps: string[] = [];
let db: Db;
let seq = 0;

function seed(target: Db) {
  for (const id of ["ana", "ben", "cy", "guest"]) {
    target.run(sql`INSERT INTO users (id, email, name, password_hash) VALUES (${id}, ${id + "@example.test"}, ${id}, 'fixture')`);
  }
  target
    .insert(teams)
    .values([
      { id: "studio", name: "Studio" },
      { id: "other", name: "Other" },
    ])
    .run();
  target
    .insert(workspaces)
    .values(["one", "two", "elsewhere", "personal"].map((id) => ({ id, name: id, kind: "shared" as const })))
    .run();
  target
    .insert(workspaceOwnership)
    .values([
      { workspaceId: "one", teamId: "studio" },
      { workspaceId: "two", teamId: "studio" },
      { workspaceId: "elsewhere", teamId: "other" },
      { workspaceId: "personal", accountId: "ana" },
    ])
    .run();
  for (const id of ["one", "two", "elsewhere", "personal"]) target.insert(pages).values({ id, workspaceId: id, title: id }).run();
  for (const userId of ["ana", "ben", "cy"]) addMember(target, userId);
}

// Plain SQL, because the upgrade test also seeds a database from before later columns.
const addMember = (target: Db, userId: string, teamId = "studio") =>
  target.run(sql`INSERT INTO team_members (team_id, user_id, role) VALUES (${teamId}, ${userId}, 'member')`);
const leave = (userId: string) =>
  db
    .delete(teamMembers)
    .where(and(eq(teamMembers.teamId, "studio"), eq(teamMembers.userId, userId)))
    .run();

beforeEach(() => {
  db = openDb(":memory:");
  seed(db);
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (db.$client.open) db.$client.close();
  for (const dir of temps.splice(0)) removeTestTempDirSync(dir);
});

const setPool = (bytes: number | null) => patchPolicy(db, studio, readPolicy(db, studio).revision, { limits: { storageBytes: bytes } });
const allocate = (allocations: Record<string, number | null>) =>
  db.transaction((tx) => patchStorageAllocations(tx, "studio", readStorageAllocations(tx, "studio").revision, { allocations }), { behavior: "immediate" });

function addFile(createdBy: string | null, size: number, pageId = "one", target = db) {
  const id = `file-${++seq}`;
  target.insert(attachments).values({ id, pageId, filename: "f", mimeType: "text/plain", size, createdBy }).run();
  return id;
}

/** What an upload does: reserve, then publish the file and release the reservation in one transaction. */
function upload(accountId: string | null, size: number, workspaceId = "one") {
  const id = `file-${++seq}`;
  const lease = beginStorageWrite(db, { id, workspaceId, accountId, bytes: size });
  try {
    db.transaction((tx) => {
      tx.insert(attachments).values({ id, pageId: workspaceId, filename: "f", mimeType: "text/plain", size, createdBy: accountId }).run();
      consumeStorage(tx, { id, workspaceId, bytes: size });
    });
  } finally {
    lease.close();
  }
  return id;
}

const member = (accountId: string) => {
  const { allocationBytes, usedBytes, reservedBytes } = teamStorageReport(db, "studio").members.find((row) => row.accountId === accountId)!;
  return { allocationBytes, usedBytes, reservedBytes };
};
const pool = () => teamStorageReport(db, "studio").pool;

function addBoard(workspaceId: string) {
  const pageId = `board-${++seq}`;
  db.insert(pages).values({ id: pageId, workspaceId, title: pageId, pageType: "whiteboard" }).run();
  const head = db.insert(surfaceHeads).values({ pageId, pageType: "whiteboard", updatedAt: new Date() }).returning().get().pk;
  const scope = db
    .insert(surfaceScopes)
    .values({ head, id: `scope-${seq}`, kind: "board", orderKey: "a", rev: 1, seq: 1, createdAt: new Date(), updatedAt: new Date() })
    .returning()
    .get().pk;
  return { pageId, head, scope };
}

function addStroke(board: { head: number; scope: number }, createdBy: string | null, size: number, createdAt = new Date(), type = "stroke") {
  const id = Buffer.from(`item-${++seq}`);
  db.insert(surfaceItems)
    .values({ ...board, id, type, orderKey: "a", rev: 1, seq, payload: {}, data: Buffer.alloc(size), createdBy, createdAt, updatedAt: new Date() })
    .run();
  return id;
}
const stroke = (size: number) => size + 2 + 128;

/** Moves a page as the move routes do, with the capacity check and the change in one write transaction. */
function move(pageId: string, to: string, actor = "ben") {
  db.transaction(
    (tx) => {
      checkStorageTransfer(tx, [pageId], to, actor);
      moveSubtreeToSpace(tx, [pageId], to);
    },
    { behavior: "immediate" },
  );
}

function addPage(id: string, workspaceId = "personal") {
  db.insert(pages).values({ id, workspaceId, title: id }).run();
  return id;
}

/** The refusal's extra fields: undefined when nothing is refused, null when the writer isn't told why. */
function refusalData(write: () => unknown) {
  try {
    write();
  } catch (error) {
    expect(error).toEqual(refused);
    return (error as { data?: object }).data ?? null;
  }
  return undefined;
}

/** The triggers' rows against a recount of the metadata, which must find nothing to correct. */
function expectConsistent() {
  expect(recountStorage(db)).toEqual({ rows: 0, bytes: 0, netBytes: 0 });
}

it("changes nothing for a team without allocations", () => {
  expect(readStorageAllocations(db, "studio")).toEqual({ revision: 0, allocations: [] });
  upload("ana", 1_000);
  expect(pool()).toEqual({ limitBytes: null, usedBytes: 1_000, reservedBytes: 0, unusedAllocatedBytes: 0, unassignedBytes: null });
  setPool(1_500);
  upload("ben", 500);
  expect(() => upload("ana", 1)).toThrow(refused);
});

it("reserves parts of one pool: 200 can't hold 150 for each of two people", () => {
  const exceeds = expect.objectContaining({ code: "storage_allocations_exceed_pool", statusCode: 409 });
  expect(() => allocate({ ana: 10 })).toThrow(expect.objectContaining({ code: "storage_pool_required", statusCode: 409 }));
  setPool(200);
  expect(() => allocate({ ana: 150, ben: 150 })).toThrow(exceeds);
  expect(readStorageAllocations(db, "studio")).toEqual({ revision: 0, allocations: [] });

  allocate({ ana: 150 });
  expect(() => allocate({ ben: 51 })).toThrow(exceeds);
  allocate({ ben: 50 });
  expect(pool()).toMatchObject({ usedBytes: 0, unusedAllocatedBytes: 200, unassignedBytes: 0 });
  // The instance ceiling caps the pool when it is lower than the team's own limit.
  patchPolicy(db, { kind: "instance" }, 0, { limits: { storageBytes: 120 } });
  expect(pool().limitBytes).toBe(120);
  allocate({ ana: 70, ben: 50 });
  expect(() => allocate({ ana: 71 })).toThrow(exceeds);
});

it("uses a member's allocation first, counts their bytes once and keeps the others' part free", () => {
  setPool(200);
  allocate({ ana: 100, ben: 60 });
  upload("ana", 70);
  upload("ana", 20, "two");
  // 90 used of Ana's 100: the pool still sets aside her last 10 and Ben's 60, not 100 + 90.
  expect(member("ana")).toEqual({ allocationBytes: 100, usedBytes: 90, reservedBytes: 0 });
  expect(pool()).toEqual({ limitBytes: 200, usedBytes: 90, reservedBytes: 0, unusedAllocatedBytes: 70, unassignedBytes: 40 });

  // Ana can't go past her allocation although the pool has room; people without one share the unassigned 40.
  expect(() => upload("ana", 11)).toThrow(refused);
  expect(() => upload("cy", 41)).toThrow(refused);
  upload("cy", 25);
  upload("guest", 10);
  expect(() => upload(null, 6)).toThrow(refused);
  upload(null, 5);
  expect(() => upload("cy", 1)).toThrow(refused);
  // Everything unassigned is taken, and both can still use all of theirs.
  upload("ana", 10);
  upload("ben", 60, "two");
  expect(pool()).toMatchObject({ usedBytes: 200, unusedAllocatedBytes: 0, unassignedBytes: 0 });
  expectConsistent();
});

it("lets an administrator redistribute free space, and lowering an allocation frees no stored bytes", () => {
  setPool(200);
  allocate({ ana: 150, ben: 50 });
  upload("ana", 120);
  // Only Ana's unused 30 can go to Ben.
  expect(() => allocate({ ana: 100, ben: 81 })).toThrow(expect.objectContaining({ code: "storage_allocations_exceed_pool" }));
  allocate({ ana: 100, ben: 80 });
  expect(member("ana")).toEqual({ allocationBytes: 100, usedBytes: 120, reservedBytes: 0 });
  expect(pool()).toMatchObject({ usedBytes: 120, unusedAllocatedBytes: 80, unassignedBytes: 0 });
  expect(() => upload("ana", 1)).toThrow(refused);
  upload("ben", 80);
  expect(db.select().from(attachments).all()).toHaveLength(2);

  // Zero is an allocation too; removing it puts the member back on the unassigned space.
  allocate({ cy: 0 });
  setPool(210);
  expect(() => upload("cy", 1)).toThrow(refused);
  allocate({ cy: null });
  upload("cy", 10);
});

it("shares what a shrunk pool still has without giving away the others' part", () => {
  setPool(200);
  allocate({ ana: 100, ben: 100 });
  upload("ana", 20);
  setPool(150);
  // 130 are free and 100 of them are Ben's: Ana has 30 left whatever her allocation says, and Ben 50.
  expect(pool()).toMatchObject({ limitBytes: 150, unusedAllocatedBytes: 180, unassignedBytes: 0 });
  expect(() => upload("cy", 1)).toThrow(refused);
  expect(() => upload("ana", 31)).toThrow(refused);
  upload("ana", 30);
  expect(() => upload("ben", 51)).toThrow(refused);
  upload("ben", 50);
  // Raising is refused until everything fits; lowering always works.
  expect(() => allocate({ ana: 101 })).toThrow(expect.objectContaining({ code: "storage_allocations_exceed_pool" }));
  allocate({ ana: 90 });
  allocate({ ana: 60, ben: 60 });
  setPool(40);
  expect(() => upload("ben", 1)).toThrow(refused);
  expect(db.select().from(attachments).all()).toHaveLength(3);
  // Without a limit there is no pool to protect. The assigned maximum still applies.
  setPool(null);
  allocate({ ana: 55 });
  expect(() => allocate({ ana: 56 })).toThrow(expect.objectContaining({ code: "storage_pool_required" }));
  expect(() => upload("ana", 6)).toThrow(refused);
  upload("cy", 500);
});

it("returns only the unused allocation when someone leaves, and never gives their files to anyone else", () => {
  setPool(200);
  allocate({ ana: 100, ben: 100 });
  const { revision } = readStorageAllocations(db, "studio");
  upload("ana", 40);
  leave("ana");
  expect(readStorageAllocations(db, "studio")).toEqual({ revision: revision + 1, allocations: [{ accountId: "ben", bytes: 100 }] });
  expect(pool()).toMatchObject({ usedBytes: 40, unusedAllocatedBytes: 100, unassignedBytes: 60 });
  expectConsistent();

  // Nobody inherits them: neither a replacement nor the same person joining again.
  db.insert(users).values({ id: "new", email: "new@example.test", name: "New", passwordHash: "fixture" }).run();
  addMember(db, "new");
  vi.useFakeTimers({ now: Date.now() + 1_000, toFake: ["Date"] });
  try {
    db.insert(teamMembers).values({ teamId: "studio", userId: "ana", role: "member", createdAt: new Date() }).run();
    allocate({ new: 30, ana: 30 });
    expect(member("new")).toEqual({ allocationBytes: 30, usedBytes: 0, reservedBytes: 0 });
    expect(member("ana")).toEqual({ allocationBytes: 30, usedBytes: 0, reservedBytes: 0 });
    db.insert(attachments)
      .values({ id: "after", pageId: "one", filename: "f", mimeType: "text/plain", size: 5, createdBy: "ana", createdAt: new Date() })
      .run();
    expect(member("ana").usedBytes).toBe(5);
    expectConsistent();
  } finally {
    vi.useRealTimers();
  }
  // Removing the account keeps the files in the pool's usage.
  db.delete(users).where(eq(users.id, "ana")).run();
  expect(pool().usedBytes).toBe(45);
  expect(db.select().from(storageMemberCounters).where(eq(storageMemberCounters.accountId, "ana")).all()).toEqual([]);
  expectConsistent();
});

it("keeps personal files and other teams apart", () => {
  setPool(100);
  allocate({ ana: 10 });
  addMember(db, "ana", "other");
  upload("ana", 500, "personal");
  upload("ana", 500, "elsewhere");
  expect(member("ana").usedBytes).toBe(0);
  upload("ana", 10);
  expect(() => upload("ana", 1)).toThrow(refused);
  upload("ana", 1, "personal");
  upload("ana", 1, "elsewhere");
  // Leaving one team doesn't touch the other's figures.
  leave("ana");
  expect(teamStorageReport(db, "other").members).toEqual([expect.objectContaining({ accountId: "ana", usedBytes: 501 })]);
  expectConsistent();
});

it("counts uploads in progress across connections and hands their space over once", () => {
  const dir = makeTestTempDir("storage-allocations-");
  temps.push(dir);
  const file = join(dir, "team.db");
  db.$client.close();
  db = openDb(file);
  seed(db);
  setPool(100);
  allocate({ ana: 50 });
  const client = new Database(file, { timeout: 5_000 });
  const other = drizzle(client, { schema }) as Db;
  try {
    const first = beginStorageWrite(db, { id: "first", workspaceId: "one", accountId: "ana", bytes: 30 });
    expect(() => beginStorageWrite(other, { id: "second", workspaceId: "two", accountId: "ana", bytes: 21 })).toThrow(refused);
    const second = beginStorageWrite(other, { id: "second", workspaceId: "two", accountId: "ana", bytes: 20 });
    const third = beginStorageWrite(other, { id: "third", workspaceId: "one", accountId: "cy", bytes: 50 });
    expect(() => beginStorageWrite(db, { id: "fourth", workspaceId: "one", accountId: "ben", bytes: 1 })).toThrow(refused);
    expect(member("ana")).toEqual({ allocationBytes: 50, usedBytes: 0, reservedBytes: 50 });

    // Published before its lease goes: never counted twice, also when the release is late or repeated.
    db.insert(attachments).values({ id: "first", pageId: "one", filename: "f", mimeType: "text/plain", size: 30, createdBy: "ana" }).run();
    expect(member("ana")).toEqual({ allocationBytes: 50, usedBytes: 30, reservedBytes: 20 });
    first.close();
    first.close();
    expect(member("ana")).toEqual({ allocationBytes: 50, usedBytes: 30, reservedBytes: 20 });
    // Leaving mid-upload: the bytes on their way still count in the pool.
    leave("ana");
    expect(pool()).toMatchObject({ usedBytes: 30, reservedBytes: 70, unusedAllocatedBytes: 0, unassignedBytes: 0 });
    second.close();
    third.close();
    expect(pool()).toMatchObject({ usedBytes: 30, reservedBytes: 0, unassignedBytes: 70 });
  } finally {
    client.close();
  }
});

it("rechecks a staged upload against the allocation in force when it is finished", () => {
  setPool(100);
  allocate({ ana: 50 });
  const now = Date.now();
  const expiresAt = now + 60_000;
  db.run(sql`INSERT INTO mobile_device_sessions (id, user_id) SELECT 's', 'ana' WHERE 0`);
  db.$client.pragma("foreign_keys = OFF");
  // A stage from before the reservation carried its account.
  db.run(sql`INSERT INTO mobile_asset_stages (id, user_id, session_id, incarnation, input, size, expires_at)
    VALUES ('stage', 'ana', 's', ${"0".repeat(32)}, '{}', 40, ${expiresAt})`);
  db.run(sql`INSERT INTO storage_reservations (id, kind, workspace_id, bytes, expires_at) VALUES ('stage', 'mobile', 'one', 40, ${expiresAt})`);
  db.$client.pragma("foreign_keys = ON");
  expect(member("ana").reservedBytes).toBe(40);
  const refresh = () => refreshMobileStorageReservation(db, { id: "stage", workspaceId: "one", accountId: "ana", bytes: 40 }, expiresAt);
  refresh();
  allocate({ ana: 39 });
  expect(refresh).toThrow(refused);
  allocate({ ana: 40 });
  refresh();
  expect(member("ana")).toEqual({ allocationBytes: 40, usedBytes: 0, reservedBytes: 40 });
});

it("charges moved files to their creators, whoever moves them", () => {
  setPool(100);
  allocate({ ana: 30, ben: 40 });
  db.insert(pages).values({ id: "mixed", workspaceId: "personal", title: "Mixed" }).run();
  addFile("ana", 25, "mixed");
  addFile("ben", 10, "mixed");
  addFile("guest", 30, "mixed");
  move("mixed", "one");
  expect(member("ana").usedBytes).toBe(25);
  expect(member("ben").usedBytes).toBe(10);
  expect(pool()).toMatchObject({ usedBytes: 65, unusedAllocatedBytes: 35, unassignedBytes: 0 });
  // Within the team nothing changes, so nothing is refused.
  move("mixed", "two");
  expect(pool()).toMatchObject({ usedBytes: 65, unusedAllocatedBytes: 35 });
  expectConsistent();
  move("mixed", "personal");
  expect(member("ana").usedBytes).toBe(0);
  allocate({ ana: 24 });
  expect(() => move("mixed", "one")).toThrow(refused);
  allocate({ ana: 31 });
  // Fits Ana and the pool as a whole, but would take a byte set aside for her.
  expect(() => move("mixed", "one")).toThrow(refused);
  allocate({ ana: 30 });
  move("mixed", "one");
});

it("counts uploads in progress when pages with files and drawings move in", () => {
  setPool(1_000);
  allocate({ ana: 400, ben: 300 });
  const board = addBoard("personal");
  addStroke(board, "ana", 20);
  addFile("ana", 100, board.pageId);
  const size = stroke(20) + 100;
  const mine = beginStorageWrite(db, { id: "mine", workspaceId: "two", accountId: "ana", bytes: 400 - size + 1 });
  expect(() => move(board.pageId, "one")).toThrow(refused);
  expect(db.select().from(pages).where(eq(pages.id, board.pageId)).get()?.workspaceId).toBe("personal");
  expect(pool()).toMatchObject({ usedBytes: 0, reservedBytes: 400 - size + 1 });
  mine.close();

  // Cy's page fits the unassigned 300, but not next to a guest's upload there.
  addFile("cy", 200, addPage("shared"));
  const theirs = beginStorageWrite(db, { id: "theirs", workspaceId: "two", accountId: "guest", bytes: 101 });
  expect(() => move("shared", "one")).toThrow(refused);
  theirs.close();
  move("shared", "one");
  move(board.pageId, "one");
  expect(member("ana")).toEqual({ allocationBytes: 400, usedBytes: size, reservedBytes: 0 });
  expect(pool()).toMatchObject({ usedBytes: size + 200, unusedAllocatedBytes: 700 - size, unassignedBytes: 100 });
  expectConsistent();
});

it("moves everything a workspace holds into a team only as far as it fits", () => {
  setPool(100);
  allocate({ ben: 40 });
  const ids = Array.from({ length: 5 }, (_, i) => addPage(`root-${i}`));
  for (const id of ids) addFile("guest", 20, id);
  const moved = ids.filter((id) => refusalData(() => move(id, "one")) === undefined);
  expect(moved).toHaveLength(3);
  expect(pool()).toEqual({ limitBytes: 100, usedBytes: 60, reservedBytes: 0, unusedAllocatedBytes: 40, unassignedBytes: 0 });
  // Nothing was deleted, and Ben still has all of his.
  expect(db.select().from(attachments).all()).toHaveLength(5);
  upload("ben", 40);
  expectConsistent();
});

it("checks an upload that was under way when its page moved into the team", () => {
  setPool(100);
  allocate({ ana: 30 });
  addPage("draft");
  // An ordinary upload reserved space in the page's old workspace, so it can't be published in the new one.
  const lease = beginStorageWrite(db, { id: "late", workspaceId: "personal", accountId: "ana", bytes: 31 });
  move("draft", "one");
  expect(() => db.transaction((tx) => consumeStorage(tx, { id: "late", workspaceId: "one", bytes: 31 }))).toThrow(expect.objectContaining({ statusCode: 404 }));
  lease.close();
  expect(pool()).toMatchObject({ usedBytes: 0, reservedBytes: 0 });

  // An iPad upload is checked against the page's current team before it is finished.
  const expiresAt = Date.now() + 60_000;
  db.$client.pragma("foreign_keys = OFF");
  db.run(sql`INSERT INTO mobile_asset_stages (id, user_id, session_id, incarnation, input, size, expires_at)
    VALUES ('stage', 'ana', 's', ${"0".repeat(32)}, '{}', 31, ${expiresAt})`);
  db.$client.pragma("foreign_keys = ON");
  db.insert(storageReservations).values({ id: "stage", kind: "mobile", workspaceId: "personal", accountId: "ana", bytes: 31, expiresAt }).run();
  const refresh = () =>
    db.transaction((tx) => refreshMobileStorageReservation(tx, { id: "stage", workspaceId: "one", accountId: "ana", bytes: 31 }, expiresAt));
  expect(refusalData(refresh)).toEqual({ reason: "member_allocation" });
  expect(member("ana").reservedBytes).toBe(0);
  allocate({ ana: 31 });
  refresh();
  expect(member("ana").reservedBytes).toBe(31);
});

it("leaves what someone made before rejoining to the pool, without using their new allocation", () => {
  setPool(10_000);
  const board = addBoard("one");
  addStroke(board, "ana", 50);
  addFile("ana", 300, addPage("old"));
  leave("ana");
  vi.useFakeTimers({ now: Date.now() + 1_000, toFake: ["Date"] });
  try {
    db.insert(teamMembers).values({ teamId: "studio", userId: "ana", role: "member", createdAt: new Date() }).run();
    allocate({ ana: 100, ben: 9_000 });
    // Her old files move in as anyone's, whatever her allocation says.
    move("old", "one");
    expect(member("ana").usedBytes).toBe(0);
    expect(pool()).toMatchObject({ usedBytes: stroke(50) + 300, unusedAllocatedBytes: 9_100 });
    const { unassignedBytes } = pool();

    // Someone enlarging her old drawing takes unassigned space, not hers: it has to be free.
    const at = db.select().from(surfaceItems).get()!.createdAt;
    const grow = (bytes: number, actor = "ben") => {
      db.update(surfaceItems)
        .set({ data: Buffer.alloc(50 + bytes) })
        .run();
      checkSurfaceStorageGrowth(db, board.pageId, actor, [{ accountId: "ana", at, bytes }]);
    };
    const attempt = (bytes: number, actor?: string) => refusalData(() => db.transaction(() => grow(bytes, actor)));
    expect(attempt(unassignedBytes! + 1)).toEqual({ reason: "reserved_for_members" });
    expect(attempt(unassignedBytes! + 1, "ana")).toEqual({ reason: "reserved_for_members" });
    expect(attempt(unassignedBytes!)).toBeUndefined();
    expect(member("ana")).toEqual({ allocationBytes: 100, usedBytes: 0, reservedBytes: 0 });
    expect(pool().unassignedBytes).toBe(0);
    upload("ana", 100);
    expectConsistent();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a disabled member's allocation until they are removed", () => {
  setPool(100);
  allocate({ ana: 60 });
  upload("ana", 10);
  db.update(users).set({ disabled: true }).where(eq(users.id, "ana")).run();
  expect(member("ana")).toEqual({ allocationBytes: 60, usedBytes: 10, reservedBytes: 0 });
  expect(() => upload("cy", 41)).toThrow(refused);
  leave("ana");
  upload("cy", 41);
  expect(pool()).toMatchObject({ usedBytes: 51, unusedAllocatedBytes: 0, unassignedBytes: 49 });
});

it("says which limit refused a write, but never that another person's allocation did", () => {
  setPool(100);
  // Without allocations: the owner's limit, for members only.
  expect(refusalData(() => upload("ana", 101))).toEqual({ reason: "pool_limit" });
  expect(refusalData(() => upload("guest", 101))).toBeNull();
  expect(refusalData(() => upload(null, 101))).toBeNull();
  allocate({ ana: 30, ben: 40 });
  expect(refusalData(() => upload("ana", 31))).toEqual({ reason: "member_allocation" });
  expect(refusalData(() => upload("cy", 31))).toEqual({ reason: "reserved_for_members" });
  expect(refusalData(() => upload("guest", 31))).toBeNull();
  // The widest limit is named when several refuse.
  expect(refusalData(() => upload("ana", 101))).toEqual({ reason: "pool_limit" });
  addFile("ana", 31, addPage("mixed"));
  addFile("ben", 10, "mixed");
  expect(refusalData(() => move("mixed", "one", "ana"))).toEqual({ reason: "member_allocation" });
  expect(refusalData(() => move("mixed", "one", "ben"))).toBeNull();
  const board = addBoard("one");
  const grow = (actor: string) => () => checkSurfaceStorageGrowth(db, board.pageId, actor, [{ accountId: "ana", at: new Date(), bytes: 31 }]);
  addStroke(board, "ana", 1);
  setPool(1_000);
  expect(refusalData(grow("ana"))).toEqual({ reason: "member_allocation" });
  expect(refusalData(grow("ben"))).toBeNull();

  patchPolicy(db, { kind: "instance" }, 0, { limits: { storageBytes: 200 } });
  expect(refusalData(() => upload("cy", 201))).toEqual({ reason: "instance_limit" });
  // A personal workspace: its owner knows their own limit, someone it is shared with only that it was refused.
  patchPolicy(db, { kind: "account", id: "ana" }, 0, { limits: { storageBytes: 5 } });
  expect(refusalData(() => upload("ana", 6, "personal"))).toEqual({ reason: "pool_limit" });
  expect(refusalData(() => upload("ben", 6, "personal"))).toBeNull();
});

it("tells members exactly what they can still add", () => {
  const own = (accountId: string) => memberStorage(db, "studio", accountId);
  /** The figure is the largest upload that is accepted, and one byte more is refused. */
  const checkAvailable = (accountId: string, expected: number) => {
    expect(own(accountId)?.availableBytes).toBe(expected);
    expect(() => upload(accountId, expected + 1)).toThrow(refused);
    if (expected) beginStorageWrite(db, { id: `probe-${++seq}`, workspaceId: "one", accountId, bytes: expected }).close();
  };
  setPool(200);
  upload("cy", 10);
  expect(own("cy")).toBeUndefined();
  allocate({ ana: 100, ben: 60 });
  upload("ana", 70);
  const lease = beginStorageWrite(db, { id: "lease", workspaceId: "two", accountId: "ana", bytes: 5 });
  expect(own("ana")).toEqual({ allocationBytes: 100, usedBytes: 70, reservedBytes: 5, availableBytes: 25 });
  expect(own("ben")).toEqual({ allocationBytes: 60, usedBytes: 0, reservedBytes: 0, availableBytes: 60 });
  expect(own("cy")).toEqual({ allocationBytes: null, usedBytes: 10, reservedBytes: 0, availableBytes: 30 });
  for (const [accountId, bytes] of [
    ["ana", 25],
    ["ben", 60],
    ["cy", 30],
  ] as const)
    checkAvailable(accountId, bytes);
  lease.close();
  expect(own("guest")).toBeUndefined();
  expect(memberStorage(db, "other", "ana")).toBeUndefined();

  // A pool smaller than what was promised: 70 are left and 60 of them are Ben's.
  setPool(150);
  checkAvailable("ana", 10);
  checkAvailable("ben", 40);
  checkAvailable("cy", 0);
  allocate({ ana: 50 });
  expect(own("ana")).toMatchObject({ allocationBytes: 50, usedBytes: 70, availableBytes: 0 });
  setPool(null);
  checkAvailable("ben", 60);
  expect(own("cy")?.availableBytes).toBeNull();
});

it("follows drawings by creator, also when an import carries old dates", () => {
  setPool(10_000);
  const board = addBoard("one");
  const mine = addStroke(board, "ana", 50);
  addStroke(board, "ben", 10);
  addStroke(board, "ana", 999, new Date(), "text");
  expect(member("ana").usedBytes).toBe(stroke(50));
  // Drawn long before joining according to the archive, but on a sheet made here since.
  const imported = addStroke(board, "cy", 20, new Date("2020-01-01"));
  expect(member("cy").usedBytes).toBe(stroke(20));
  expectConsistent();

  db.update(surfaceItems)
    .set({ data: Buffer.alloc(70) })
    .where(eq(surfaceItems.id, mine))
    .run();
  expect(member("ana").usedBytes).toBe(stroke(70));
  allocate({ ana: stroke(70) - 1, ben: 1_000 });
  const growth = (accountId: string, bytes: number, others = 0) =>
    checkSurfaceStorageGrowth(db, board.pageId, "ben", [
      { accountId, at: new Date(), bytes },
      { accountId: "cy", at: new Date(), bytes: others },
    ]);
  expect(() => growth("ana", 20)).toThrow(refused);
  // Even when someone else's deletion makes the page as a whole smaller.
  expect(() => growth("ana", 20, -500)).toThrow(refused);
  growth("ana", -20);
  growth("ben", 10);

  db.update(surfaceItems).set({ payload: null, data: null, deletedAt: new Date() }).where(eq(surfaceItems.id, imported)).run();
  expect(member("cy").usedBytes).toBe(0);
  moveSubtreeToSpace(db, [board.pageId], "two");
  expectConsistent();
  db.delete(surfaceScopes).where(eq(surfaceScopes.pk, board.scope)).run();
  expect(member("ana").usedBytes).toBe(0);
  expectConsistent();
});

it("keeps member counters equal to a recount through cascades, moves and ownership changes", () => {
  const board = addBoard("one");
  addStroke(board, "ana", 10);
  const first = addFile("ana", 100);
  addFile("ben", 40, board.pageId);
  addFile("guest", 7);
  expectConsistent();
  db.update(attachments).set({ size: 120 }).where(eq(attachments.id, first)).run();
  db.update(attachments).set({ pageId: "two" }).where(eq(attachments.id, first)).run();
  db.update(attachments).set({ createdBy: "ben" }).where(eq(attachments.id, first)).run();
  expect(member("ben").usedBytes).toBe(160);
  expectConsistent();
  db.insert(pages).values({ id: "target", workspaceId: "two", title: "Target" }).run();
  db.update(surfaceHeads).set({ pageId: "target" }).where(eq(surfaceHeads.pk, board.head)).run();
  expectConsistent();
  db.delete(surfaceHeads).where(eq(surfaceHeads.pk, board.head)).run();
  expect(member("ana").usedBytes).toBe(0);
  expectConsistent();

  const again = addBoard("two");
  addStroke(again, "cy", 10);
  addFile("cy", 3, again.pageId);
  expect(member("cy").usedBytes).toBe(stroke(10) + 3);
  db.delete(pages).where(eq(pages.id, again.pageId)).run();
  expect(member("cy").usedBytes).toBe(0);
  expectConsistent();

  // A workspace that changes hands takes its files along.
  addFile("cy", 9);
  db.update(workspaceOwnership).set({ teamId: "other" }).where(eq(workspaceOwnership.workspaceId, "one")).run();
  expect(member("cy").usedBytes).toBe(0);
  expectConsistent();
  db.update(workspaceOwnership).set({ teamId: "studio" }).where(eq(workspaceOwnership.workspaceId, "one")).run();
  expect(member("cy").usedBytes).toBe(9);
  db.delete(workspaceOwnership).where(eq(workspaceOwnership.workspaceId, "one")).run();
  expect(member("cy").usedBytes).toBe(0);
  db.delete(workspaces).where(eq(workspaces.id, "two")).run();
  expect(db.select().from(storageMemberCounters).all()).toEqual([]);
  expectConsistent();
});

it("counts the files of comments as their writers'", () => {
  const add = (createdBy: string, size: number, pageId = "one", createdAt = new Date()) => {
    const id = `file-${++seq}`;
    db.insert(commentAttachments).values({ id, pageId, filename: "f", mimeType: "text/plain", size, sha256: "", createdBy, createdAt }).run();
    return id;
  };
  const used = (...bytes: number[]) => {
    expect(["ana", "ben", "cy"].map((id) => member(id).usedBytes)).toEqual(bytes);
    expectConsistent();
  };
  setPool(1000);
  addFile("ana", 100);
  const first = add("ana", 20);
  add("ben", 3);
  used(120, 3, 0);
  db.delete(commentAttachments).where(eq(commentAttachments.id, first)).run();
  used(100, 3, 0);

  // With the page to another space of the team, out of it and in again, for as long as it is there.
  db.insert(pages).values({ id: "mixed", workspaceId: "personal", title: "Mixed" }).run();
  add("cy", 7, "mixed");
  used(100, 3, 0);
  move("mixed", "two");
  used(100, 3, 7);
  move("mixed", "personal");
  used(100, 3, 0);
  move("mixed", "one");
  allocate({ cy: 6 });
  move("mixed", "personal");
  setPool(110);
  expect(() => move("mixed", "one")).toThrow(refused);
  setPool(null);
  allocate({ cy: null });
  move("mixed", "one");
  db.delete(pages).where(eq(pages.id, "mixed")).run();
  used(100, 3, 0);

  // With the space to another owner and back, and with a member who comes back.
  db.update(workspaceOwnership).set({ teamId: "other" }).where(eq(workspaceOwnership.workspaceId, "one")).run();
  used(0, 0, 0);
  db.update(workspaceOwnership).set({ teamId: "studio" }).where(eq(workspaceOwnership.workspaceId, "one")).run();
  used(100, 3, 0);
  db.delete(workspaceOwnership).where(eq(workspaceOwnership.workspaceId, "one")).run();
  db.insert(workspaceOwnership).values({ workspaceId: "one", teamId: "studio" }).run();
  used(100, 3, 0);
  leave("ben");
  expectConsistent();
  const later = Date.now() + 60_000;
  add("ben", 11, "one", new Date(later + 1000));
  db.insert(teamMembers).values({ teamId: "studio", userId: "ben", role: "member", createdAt: new Date(later) }).run();
  used(100, 11, 0);
});

it("repairs drifted member counters without touching files", () => {
  addFile("ana", 50);
  addFile("ben", 20, "two");
  db.run(sql`UPDATE storage_member_counters SET bytes = bytes + 7 WHERE account_id = 'ana'`);
  db.run(sql`DELETE FROM storage_member_counters WHERE account_id = 'ben'`);
  db.run(sql`INSERT INTO storage_member_counters (workspace_id, account_id, bytes) VALUES ('one', 'gone', 11)`);
  expect(recountStorage(db)).toEqual({ rows: 3, bytes: 7 + 20 + 11, netBytes: -7 + 20 - 11 });
  expect(member("ana").usedBytes).toBe(50);
  expect(member("ben").usedBytes).toBe(20);
  expect(db.select().from(storageMemberCounters).all()).toHaveLength(2);
  expect(storageUsage(db, studio).usedBytes).toBe(70);
});

it("upgrades from 0085 with everyone's current files and no allocations", () => {
  const dir = makeTestTempDir("storage-allocations-");
  temps.push(dir);
  const migrations = join(dir, "migrations");
  const bundled = join(import.meta.dirname, "../migrations");
  const journal = JSON.parse(readFileSync(join(bundled, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  const last = journal.entries.findIndex(({ tag }) => tag === "0085_team_plugin_allowlist");
  expect(journal.entries[last + 1]?.tag).toBe("0086_storage_allocations");
  // Everything up to 0085 as one migration with its date, applied in memory: hundreds of small disk writes can take
  // longer than a test may.
  const earlier = journal.entries.slice(0, last + 1).map(({ tag }) => readFileSync(join(bundled, `${tag}.sql`), "utf8"));
  mkdirSync(join(migrations, "meta"), { recursive: true });
  writeFileSync(join(migrations, "0085_team_plugin_allowlist.sql"), earlier.join("\n--> statement-breakpoint\n"));
  writeFileSync(join(migrations, "meta/_journal.json"), JSON.stringify({ ...journal, entries: [journal.entries[last]] }));
  addMobileMigrations(migrations, journal.entries.slice(0, last + 1));

  db.$client.close();
  vi.stubEnv("MIGRATIONS_DIR", migrations);
  db = openDb(":memory:");
  seed(db);
  addFile("ana", 60);
  addFile("ben", 30);
  addFile(null, 5);
  addStroke(addBoard("two"), "ana", 10);
  leave("ben");
  db.run(sql`INSERT INTO storage_reservations (id, kind, workspace_id, bytes, expires_at) VALUES ('lease', 'write', 'one', 6, ${Date.now() + 60_000})`);
  expect(db.get(sql`SELECT 1 FROM sqlite_master WHERE name = 'storage_allocations'`)).toBeUndefined();
  writeFileSync(join(dir, "team.db"), db.$client.serialize());
  db.$client.close();

  vi.stubEnv("MIGRATIONS_DIR", bundled);
  db = openDb(join(dir, "team.db"));
  expect(db.select().from(storageAllocations).all()).toEqual([]);
  expect(member("ana")).toEqual({ allocationBytes: null, usedBytes: 60 + stroke(10), reservedBytes: 0 });
  expect(pool()).toMatchObject({ limitBytes: null, usedBytes: 95 + stroke(10), reservedBytes: 6 });
  expectConsistent();
});
