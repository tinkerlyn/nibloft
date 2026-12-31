import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiToken } from "../src/api-tokens.js";
import { buildApp } from "../src/app.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import {
  auditEvents,
  historyRetentionReviews,
  pages,
  pageSnapshots,
  teamMembers,
  teams,
  users,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "../src/db/schema.js";
import { applyHistoryRetention, beginHistoryRetentionReview, previewHistoryRetention } from "../src/history-retention.js";
import { getSnapshot, listVersions, recordSnapshot } from "../src/history.js";
import { issueMachineKey } from "../src/machine/keys.js";
import { patchPolicy } from "../src/policy.js";

const DAY = 86_400_000;
const START = Date.UTC(2026, 0, 1);
const account = { kind: "account", id: "alice" } as const;
const instance = { kind: "instance" } as const;
const team = { kind: "team", id: "team" } as const;
const body = { type: "doc", content: [{ type: "paragraph" }] };

let db: Db;
let time: number;
let dataDir: string | undefined;

function seed() {
  db.insert(users)
    .values(["alice", "bob"].map((id) => ({ id, email: `${id}@example.test`, name: id, passwordHash: "unused" })))
    .run();
  db.insert(workspaces)
    .values([
      { id: "space", name: "Space", kind: "shared", createdBy: "alice" },
      { id: "other", name: "Other", kind: "shared", createdBy: "bob" },
    ])
    .run();
  db.insert(workspaceMembers)
    .values([
      { workspaceId: "space", userId: "alice", role: "owner" },
      { workspaceId: "space", userId: "bob", role: "owner" },
      { workspaceId: "other", userId: "bob", role: "owner" },
    ])
    .run();
  db.insert(pages).values({ id: "document", workspaceId: "space", title: "Current", contentJson: body }).run();
}

beforeEach(() => {
  db = openDb(":memory:");
  time = START;
  seed();
});

afterEach(() => {
  if (db?.$client.open) db.$client.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  dataDir = undefined;
});

function version(id: string, ageDays: number, pageId = "document") {
  db.insert(pageSnapshots)
    .values({ id, pageId, title: "Saved", content: body, createdAt: new Date(START - ageDays * DAY) })
    .run();
}

function review(graceDays = 1) {
  const result = beginHistoryRetentionReview(db, "space", "alice", { graceDays, now: time });
  if (result.status !== "configured") throw new Error("Expected configured retention");
  return {
    ...result,
    preview: (userId: string) => previewHistoryRetention(db, "space", userId, { graceDays, now: time }),
    apply: (userId: string, confirmation: ReturnType<typeof approval>) => applyHistoryRetention(db, "space", userId, confirmation, { graceDays, now: time }),
  };
}

const approval = (previewId: string) => ({ previewId, confirmed: true as const });
const stale = expect.objectContaining({ code: "history_retention_preview_stale" });

describe("history retention review", () => {
  it("leaves history unlimited by default and preserves existing writes and reads with a policy", () => {
    version("old", 500);
    expect(beginHistoryRetentionReview(db, "space", "alice")).toEqual({ status: "unconfigured" });
    expect(db.select().from(historyRetentionReviews).all()).toEqual([]);
    expect(db.select().from(auditEvents).all()).toEqual([]);
    patchPolicy(db, account, 0, { limits: { historyDays: 2 } });
    expect(recordSnapshot(db, "document", { content: { type: "doc" }, now: new Date(time) })).toBe(true);
    expect(listVersions(db, "bob", "document")).toHaveLength(2);
    expect(getSnapshot(db, "document", "old")?.content).toEqual(body);
  });

  it("requires owner review and confirmation after configured grace and removes the exact older batch", () => {
    patchPolicy(db, instance, 0, { limits: { historyDays: 10 } });
    patchPolicy(db, account, 0, { limits: { historyDays: 20 } });
    version("old", 12);
    version("at-cutoff", 10);
    version("recent", 1);
    const active = review(3);
    expect(active.eligibleAt).toBe(START + 3 * DAY);
    time = active.eligibleAt - 1;
    const preview = active.preview("alice");
    expect(preview).toMatchObject({ historyDays: 10, cutoff: time - 10 * DAY, hasMore: false });
    expect(preview.versions.map(({ id }) => id)).toEqual(["old", "at-cutoff"]);
    expect(() => active.apply("alice", { previewId: preview.id } as ReturnType<typeof approval>)).toThrow(expect.objectContaining({ code: "invalid_input" }));
    expect(() => active.apply("alice", approval(preview.id))).toThrow(expect.objectContaining({ code: "history_retention_grace_period" }));
    expect(listVersions(db, "bob", "document")).toHaveLength(3);

    time = active.eligibleAt;
    preview.versions.push({ id: "recent", pageId: "document", createdAt: START - DAY });
    expect(active.apply("alice", approval(preview.id))).toEqual({ removed: 2 });
    expect(listVersions(db, "bob", "document").map(({ id }) => id)).toEqual(["recent"]);
    expect(db.select().from(pages).where(eq(pages.id, "document")).get()).toMatchObject({ title: "Current", contentJson: body });
    expect(() => active.apply("alice", approval(preview.id))).toThrow(stale);
  });

  it("preserves the cutoff boundary, last day, latest versions, typed bodies and trash", () => {
    patchPolicy(db, account, 0, { limits: { historyDays: 0 } });
    db.insert(pages)
      .values([
        { id: "other-doc", workspaceId: "other" },
        { id: "sole", workspaceId: "space" },
        { id: "typed", workspaceId: "space", pageType: "notebook" },
        { id: "unknown", workspaceId: "space", pageType: "future_type" },
        { id: "database", workspaceId: "space", kind: "database" },
        { id: "row", workspaceId: "space", kind: "row", parentId: "database" },
        { id: "trash", workspaceId: "space", deletedAt: new Date(START) },
        { id: "trash-child", workspaceId: "space", parentId: "trash" },
      ])
      .run();
    for (const page of ["other-doc", "typed", "unknown", "database", "row", "trash", "trash-child"]) {
      version(`${page}-old`, 15, page);
      version(`${page}-latest`, 10, page);
    }
    version("only", 30, "sole");
    version("old", 5);
    version("boundary", 1);
    version("newest-a", 0.1);
    version("newest-b", 0.1);

    const active = review();
    const preview = active.preview("alice");
    expect(preview.cutoff).toBe(START - DAY);
    expect(preview.versions.map(({ id }) => id)).toEqual(["row-old", "old"]);
    time = active.eligibleAt;
    const applyPreview = active.preview("alice");
    expect(active.apply("alice", approval(applyPreview.id))).toEqual({ removed: 3 });
    expect(
      listVersions(db, "bob", "document")
        .map(({ id }) => id)
        .sort(),
    ).toEqual(["newest-a", "newest-b"].sort());
    expect(listVersions(db, "bob", "sole").map(({ id }) => id)).toEqual(["only"]);
    expect(listVersions(db, "bob", "row").map(({ id }) => id)).toEqual(["row-latest"]);
    for (const page of ["other-doc", "typed", "unknown", "database", "trash", "trash-child"]) expect(listVersions(db, "bob", page)).toHaveLength(2);
  });

  it("requires team ownership and space ownership, then checks them again when applying", () => {
    db.insert(teams).values({ id: team.id, name: "Team" }).run();
    db.insert(workspaceOwnership).values({ workspaceId: "space", teamId: team.id }).run();
    db.insert(teamMembers)
      .values([
        { teamId: team.id, userId: "alice", role: "owner" },
        { teamId: team.id, userId: "bob", role: "admin" },
      ])
      .run();
    patchPolicy(db, team, 0, { limits: { historyDays: 7 } });
    patchPolicy(db, { kind: "account", id: "bob" }, 0, { limits: { historyDays: 1 } });
    version("old", 20);
    version("latest", 0);
    expect(() => beginHistoryRetentionReview(db, "space", "bob")).toThrow(expect.objectContaining({ statusCode: 404 }));

    const active = review();
    time = active.eligibleAt;
    const preview = active.preview("alice");
    expect(preview.historyDays).toBe(7);
    expect(() => active.apply("bob", approval(preview.id))).toThrow(expect.objectContaining({ statusCode: 404 }));
    db.update(teamMembers).set({ role: "owner" }).where(eq(teamMembers.userId, "bob")).run();
    expect(() => active.apply("bob", approval(preview.id))).toThrow(expect.objectContaining({ statusCode: 404 }));
    db.update(workspaceMembers).set({ role: "editor" }).where(eq(workspaceMembers.userId, "alice")).run();
    expect(() => active.apply("alice", approval(preview.id))).toThrow(expect.objectContaining({ statusCode: 404 }));
    expect(listVersions(db, "bob", "document")).toHaveLength(2);
  });

  it.each(["owner policy", "instance policy", "ownership", "removed snapshot", "new older snapshot", "trashed page", "expired preview", "replaced preview"])(
    "refuses a stale preview after %s changes",
    (change) => {
      patchPolicy(db, account, 0, { limits: { historyDays: 2 } });
      version("first", 30);
      version("second", 10);
      version("latest", 0);
      const active = review();
      time = active.eligibleAt;
      const preview = active.preview("alice");
      if (change === "owner policy") patchPolicy(db, account, 1, { limits: { historyDays: 1 } });
      if (change === "instance policy") patchPolicy(db, instance, 0, { limits: { historyDays: 100 } });
      if (change === "ownership") {
        db.insert(teams).values({ id: team.id, name: "Team" }).run();
        db.insert(teamMembers).values({ teamId: team.id, userId: "alice", role: "owner" }).run();
        db.insert(workspaceOwnership).values({ workspaceId: "space", teamId: team.id }).run();
      }
      if (change === "removed snapshot") db.delete(pageSnapshots).where(eq(pageSnapshots.id, "first")).run();
      if (change === "new older snapshot") version("new", 60);
      if (change === "trashed page")
        db.update(pages)
          .set({ deletedAt: new Date(time) })
          .where(eq(pages.id, "document"))
          .run();
      if (change === "expired preview") time = preview.expiresAt;
      if (change === "replaced preview") active.preview("alice");
      expect(() => active.apply("alice", approval(preview.id))).toThrow(stale);
      expect(getSnapshot(db, "document", "second")).toBeDefined();
    },
  );

  it("bounds application and requires a fresh review of each batch without restarting the grace clock", () => {
    patchPolicy(db, account, 0, { limits: { historyDays: 2 } });
    version("latest", 0);
    for (let i = 0; i < 105; i++) version(`old-${i}`, 1000 - i);
    const active = review();
    time = active.eligibleAt;
    const first = active.preview("alice");
    expect(first.hasMore).toBe(true);
    expect(first.versions).toHaveLength(100);
    expect(active.apply("alice", approval(first.id))).toEqual({ removed: 100 });
    expect(listVersions(db, "bob", "document")).toHaveLength(6);
    const last = active.preview("alice");
    expect(last.hasMore).toBe(false);
    expect(last.versions).toHaveLength(5);
    expect(active.apply("alice", approval(last.id))).toEqual({ removed: 5 });
    expect(listVersions(db, "bob", "document").map(({ id }) => id)).toEqual(["latest"]);
  });

  it("keeps the approved cutoff when time advances and rolls back a partial deletion", () => {
    patchPolicy(db, account, 0, { limits: { historyDays: 2 } });
    version("old-a", 50);
    version("old-b", 20);
    version("boundary", 1);
    version("latest", 0);
    const active = review();
    time = active.eligibleAt;
    const preview = active.preview("alice");
    expect(preview.versions.map(({ id }) => id)).toEqual(["old-a", "old-b"]);
    time += 1;

    db.$client.exec(`CREATE TEMP TRIGGER omit_snapshot BEFORE DELETE ON page_snapshots WHEN OLD.id = 'old-b' BEGIN SELECT RAISE(IGNORE); END`);
    expect(() => active.apply("alice", approval(preview.id))).toThrow(stale);
    expect(listVersions(db, "bob", "document")).toHaveLength(4);
    db.$client.exec("DROP TRIGGER omit_snapshot");

    expect(active.apply("alice", approval(preview.id))).toEqual({ removed: 2 });
    expect(listVersions(db, "bob", "document").map(({ id }) => id)).toEqual(["latest", "boundary"]);
  });

  it("persists grace and the one-use preview across independent connections and restarts", () => {
    db.$client.close();
    dataDir = mkdtempSync(join(tmpdir(), "nibloft-retention-"));
    const file = join(dataDir, "retention.sqlite");
    db = openDb(file);
    seed();
    patchPolicy(db, account, 0, { limits: { historyDays: 2 } });
    version("old", 20);
    version("latest", 0);
    const active = review();
    time = active.eligibleAt - 1;
    const preview = active.preview("alice");
    db.$client.close();
    db = openDb(file);
    expect(review()).toMatchObject({ startedAt: START, eligibleAt: START + DAY });
    expect(() => active.apply("alice", approval(preview.id))).toThrow(expect.objectContaining({ code: "history_retention_grace_period" }));
    time++;
    expect(active.apply("alice", approval(preview.id))).toEqual({ removed: 1 });
    db.$client.close();
    db = openDb(file);
    expect(() => active.apply("alice", approval(preview.id))).toThrow(stale);
    expect(listVersions(db, "bob", "document").map(({ id }) => id)).toEqual(["latest"]);
    expect(db.select({ action: auditEvents.action, details: auditEvents.details }).from(auditEvents).orderBy(auditEvents.id).all()).toEqual([
      { action: "workspace.history_retention_started", details: { historyDays: 2, startedAt: START, eligibleAt: START + DAY } },
      { action: "workspace.history_retention_applied", details: { historyDays: 2, cutoff: preview.cutoff, removed: 1 } },
    ]);
  });

  it("requires a fresh begin after a policy revision changes and starts a new grace period", () => {
    patchPolicy(db, account, 0, { limits: { historyDays: 2 } });
    const active = review();
    time = active.eligibleAt;
    const preview = active.preview("alice");
    patchPolicy(db, account, 1, { limits: { historyDays: 2 } });
    expect(() => active.preview("alice")).toThrow(expect.objectContaining({ code: "history_retention_review_required" }));
    expect(() => active.apply("alice", approval(preview.id))).toThrow(stale);
    expect(review()).toMatchObject({ startedAt: time, eligibleAt: time + DAY });
    expect(() => active.apply("alice", approval(preview.id))).toThrow(stale);
  });

  it("rolls back both snapshots and preview consumption if the activity log write fails", () => {
    patchPolicy(db, account, 0, { limits: { historyDays: 2 } });
    version("old", 20);
    version("latest", 0);
    const active = review();
    time = active.eligibleAt;
    const preview = active.preview("alice");
    db.$client.exec("CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(IGNORE); END");
    expect(() => active.apply("alice", approval(preview.id))).toThrow("Could not record history retention");
    expect(getSnapshot(db, "document", "old")).toBeDefined();
    expect(db.select().from(auditEvents).all()).toHaveLength(1);
    db.$client.exec("DROP TRIGGER fail_audit");
    expect(active.apply("alice", approval(preview.id))).toEqual({ removed: 1 });
    expect(db.select().from(auditEvents).all()).toHaveLength(2);
  });
});

describe("workspace history retention HTTP API", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  const start = (graceDays?: string) =>
    buildApp({
      db,
      config: loadConfig({
        APP_SECRET: "fixture-retention-0123456789",
        APP_URL: "http://localhost:3000",
        DATA_DIR: dataDir,
        UPDATE_CHECK: "false",
        HISTORY_RETENTION_GRACE_DAYS: graceDays,
      }),
    });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
    dataDir = mkdtempSync(join(tmpdir(), "nibloft-retention-http-"));
    app = await start();
  });

  afterEach(async () => {
    try {
      await app?.close();
    } finally {
      vi.useRealTimers();
    }
  });

  const url = (step: string, space = "space") => `/api/workspaces/${space}/history-retention/${step}`;
  const session = (userId: string) => ({ cookie: `${SESSION_COOKIE}=${createSession(db, userId).token}` });

  it("uses configured grace and revokes older reviews across restarts without reviving an old approval", async () => {
    patchPolicy(db, account, 0, { limits: { historyDays: 2 } });
    version("old", 20);
    version("latest", 0);
    const request = (step: string, payload?: object) => app.inject({ method: "POST", url: url(step), headers: session("alice"), payload });
    expect((await request("review")).json()).toMatchObject({ eligibleAt: START + 90 * DAY });
    const old = (await request("preview")).json();

    await app.close();
    app = await start("2");
    expect((await request("preview")).json()).toMatchObject({ error: "history_retention_review_required" });
    expect((await request("apply", approval(old.id))).json()).toMatchObject({ error: "history_retention_preview_stale" });
    expect(db.select().from(historyRetentionReviews).all()).toEqual([]);
    expect(db.select().from(auditEvents).all()).toHaveLength(1);

    await app.close();
    app = await start();
    expect((await request("apply", approval(old.id))).json()).toMatchObject({ error: "history_retention_preview_stale" });
    expect(getSnapshot(db, "document", "old")).toBeDefined();

    await app.close();
    app = await start("2");
    const eligibleAt = START + 2 * DAY;
    expect((await request("review")).json()).toEqual({ status: "configured", historyDays: 2, startedAt: START, eligibleAt });
    vi.setSystemTime(eligibleAt - 1);
    const fresh = (await request("preview")).json();
    expect((await request("apply", approval(fresh.id))).json()).toMatchObject({ error: "history_retention_grace_period", eligibleAt });
    vi.setSystemTime(eligibleAt);
    expect((await request("apply", approval(fresh.id))).json()).toEqual({ removed: 1 });
  });

  it("uses a signed-in owner, exposes only the workspace batch, and applies once after grace", async () => {
    let headers = session("alice");
    const begin = () => app.inject({ method: "POST", url: url("review"), headers });
    const previewBatch = () => app.inject({ method: "POST", url: url("preview"), headers });
    const absent = await begin();
    expect(absent.statusCode).toBe(200);
    expect(absent.json()).toEqual({ status: "unconfigured" });
    patchPolicy(db, account, 0, { limits: { historyDays: 2 } });
    expect((await previewBatch()).json()).toMatchObject({ error: "history_retention_review_required" });
    version("old", 20);
    version("latest", 0);
    db.insert(pages).values({ id: "other-private-page", workspaceId: "other" }).run();
    version("private-old", 500, "other-private-page");
    version("private-latest", 0, "other-private-page");

    const started = await begin();
    const eligibleAt = START + 90 * DAY;
    expect(started.statusCode).toBe(200);
    expect(started.json()).toEqual({ status: "configured", historyDays: 2, startedAt: START, eligibleAt });
    const early = await previewBatch();
    expect(early.statusCode).toBe(200);
    expect(early.headers["cache-control"]).toBe("private, no-store");
    expect(early.json().versions).toEqual([{ id: "old", pageId: "document", createdAt: START - 20 * DAY }]);
    expect(early.body).not.toContain("other-private-page");
    const apply = (payload: unknown) => app.inject({ method: "POST", url: url("apply"), headers, payload: payload as object });
    const refused = await apply(approval(early.json().id));
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "history_retention_grace_period", eligibleAt });

    vi.setSystemTime(eligibleAt);
    headers = session("alice");
    const ready = await previewBatch();
    expect(ready.statusCode).toBe(200);
    const approved = approval(ready.json().id);
    expect((await apply({ ...approved, confirmed: false })).statusCode).toBe(400);
    expect((await apply({ ...approved, versions: ["private-old"] })).statusCode).toBe(400);
    const attempts = await Promise.all([apply(approved), apply(approved)]);
    expect(attempts.map((res) => res.statusCode).sort()).toEqual([200, 409]);
    expect(attempts.find((res) => res.statusCode === 200)?.json()).toEqual({ removed: 1 });
    expect(attempts.find((res) => res.statusCode === 409)?.json()).toMatchObject({ error: "history_retention_preview_stale" });
    expect(getSnapshot(db, "other-private-page", "private-old")).toBeDefined();
  });

  it("blocks missing sessions, other owners, editors, and scoped credentials on every step", async () => {
    const alice = session("alice");
    const bob = session("bob");
    const personal = createApiToken(db, "alice", { name: "fixture", workspaceIds: ["space"], readOnly: false, expiresInDays: null });
    const machine = issueMachineKey(db, "alice", { name: "fixture", scope: { kind: "instance" }, actions: ["policy:write", "audit:read"] });
    patchPolicy(db, account, 0, { limits: { historyDays: 2 } });
    const validBody = approval("b09ceae3-ed42-442a-9fd8-4a4595804b5e");
    for (const step of ["review", "preview", "apply"]) {
      const request = { method: "POST" as const, url: url(step), ...(step === "apply" && { payload: validBody }) };
      expect((await app.inject(request)).statusCode).toBe(401);
      expect((await app.inject({ ...request, headers: bob })).statusCode).toBe(404);
      expect((await app.inject({ ...request, headers: { ...alice, authorization: `Bearer ${personal.token}` } })).statusCode).toBe(403);
      expect((await app.inject({ ...request, headers: { ...alice, authorization: `Bearer ${machine.secret}` } })).statusCode).toBe(401);
    }
    db.update(workspaceMembers).set({ role: "editor" }).where(eq(workspaceMembers.userId, "alice")).run();
    expect((await app.inject({ method: "POST", url: url("review"), headers: alice })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: url("review", "other"), headers: alice })).statusCode).toBe(404);
    expect(db.select().from(historyRetentionReviews).all()).toEqual([]);
  });
});

it.each(["", "0", "-1", "1.5", "90 days", "99999999999999"])("rejects an invalid operator grace setting (%j)", (value) => {
  expect(() => loadConfig({ HISTORY_RETENTION_GRACE_DAYS: value })).toThrow("HISTORY_RETENTION_GRACE_DAYS");
});
