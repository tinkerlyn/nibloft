import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb, type Db } from "../src/db/index.js";
import { pages, teams, users, workspaceOwnership, workspaces } from "../src/db/schema.js";
import { usageCounters, usageReservations } from "../src/db/usage-schema.js";
import { patchPolicy, type PolicyScope } from "../src/policy.js";
import {
  aiRequestsToday,
  createPluginUsage,
  createUsageGate,
  isViaMcp,
  meterCall,
  meterToken,
  periodUsage,
  reserveAi,
  tokenScopes,
  VIA_MCP_HEADER,
  VIA_MCP_VALUE,
} from "../src/usage-limits.js";

const instance = { kind: "instance" } satisfies PolicyScope;
const alice = { kind: "account", id: "alice" } satisfies PolicyScope;
const bob = { kind: "account", id: "bob" } satisfies PolicyScope;
const studio = { kind: "team", id: "studio" } satisfies PolicyScope;

// 2026-12-21 10:03:20 UTC
const NOON = Date.UTC(2026, 11, 21, 10, 3, 20);
const MINUTE = 60_000;
const DAY = 86_400_000;

const refusal = (statusCode: number, code: string, data?: Record<string, unknown>) =>
  expect.objectContaining({ statusCode, code, ...(data ? { data: expect.objectContaining(data) } : {}) });

let db: Db;

beforeEach(async () => {
  db = openDb(":memory:");
  db.insert(users)
    .values(["alice", "bob"].map((id) => ({ id, name: id, email: `${id}@example.test`, passwordHash: "unused" })))
    .run();
  db.insert(teams).values({ id: "studio", name: "Studio" }).run();
  // A space and a page for each owner.
  for (const [id, owner] of [
    ["alices", { accountId: "alice" }],
    ["bobs", { accountId: "bob" }],
    ["studios", { teamId: "studio" }],
  ] as const) {
    db.insert(workspaces).values({ id, name: id, kind: "shared", createdBy: "alice" }).run();
    db.insert(workspaceOwnership)
      .values({ workspaceId: id, ...owner })
      .run();
    db.insert(pages)
      .values({ id: `page-${id}`, workspaceId: id })
      .run();
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  db.$client.close();
});

describe("API and MCP calls", () => {
  it("refuses nothing and only keeps the count while no policy is set", () => {
    for (let i = 0; i < 400; i++) meterCall(db, "api", [alice], { now: NOON });
    meterCall(db, "mcp", [alice, studio], { now: NOON, cost: 3 });
    expect(periodUsage(db, alice, "2026-12")).toEqual({
      period: "2026-12",
      api: { calls: 400 },
      mcp: { calls: 3 },
      ai: { requests: 0, inputTokens: 0, outputTokens: 0 },
    });
    // The instance holds the total of every owner.
    expect(periodUsage(db, instance, "2026-12").api.calls).toBe(400);
    expect(periodUsage(db, studio, "2026-12").mcp.calls).toBe(3);
    expect(periodUsage(db, bob, "2026-11")).toEqual({
      period: "2026-11",
      api: { calls: 0 },
      mcp: { calls: 0 },
      ai: { requests: 0, inputTokens: 0, outputTokens: 0 },
    });
    // No limit anywhere: no minute rows to keep.
    expect(
      db
        .select()
        .from(usageCounters)
        .all()
        .every((r) => r.period === "month"),
    ).toBe(true);
  });

  it("keeps the switches of the API and of MCP apart, at the instance and at each owner", () => {
    patchPolicy(db, alice, 0, { features: { api: false } });
    expect(() => meterCall(db, "api", [alice], { now: NOON })).toThrow(refusal(403, "api_off"));
    meterCall(db, "mcp", [alice], { now: NOON });
    meterCall(db, "api", [bob], { now: NOON });

    patchPolicy(db, instance, 0, { features: { mcp: false } });
    for (const owner of [alice, bob, studio]) expect(() => meterCall(db, "mcp", [owner], { now: NOON })).toThrow(refusal(403, "mcp_off"));
    // The batch of a token that spans a team and a person is held to the one that says no.
    expect(() => meterCall(db, "api", [bob, alice], { now: NOON })).toThrow(refusal(403, "api_off"));
    // A switch the owner turns on again does not lift the instance's.
    patchPolicy(db, bob, 0, { features: { mcp: true } });
    expect(() => meterCall(db, "mcp", [bob], { now: NOON })).toThrow(refusal(403, "mcp_off"));
    // Even answers to the server are refused while it is off, but cost nothing.
    expect(() => meterCall(db, "mcp", [bob], { now: NOON, cost: 0 })).toThrow(refusal(403, "mcp_off"));
    // What was refused is not counted.
    expect(periodUsage(db, alice, "2026-12").api.calls).toBe(0);
  });

  it("limits calls per minute for each owner and for the instance, and counts only what it lets through", () => {
    patchPolicy(db, alice, 0, { limits: { apiCallsPerMinute: 3 } });
    patchPolicy(db, instance, 0, { limits: { apiCallsPerMinute: 5, mcpCallsPerMinute: 1 } });
    for (let i = 0; i < 3; i++) meterCall(db, "api", [alice], { now: NOON });
    expect(() => meterCall(db, "api", [alice], { now: NOON })).toThrow(refusal(429, "too_many_requests", { limit: 3, retryAfterSeconds: 40 }));
    // Another owner has its own count, up to what is left of the instance's.
    meterCall(db, "api", [bob], { now: NOON, cost: 2 });
    expect(() => meterCall(db, "api", [bob], { now: NOON })).toThrow(refusal(429, "too_many_requests", { limit: 5 }));
    // The limits of the API and of MCP are separate.
    meterCall(db, "mcp", [alice], { now: NOON });
    expect(() => meterCall(db, "mcp", [bob], { now: NOON })).toThrow(refusal(429, "too_many_requests", { limit: 1 }));
    // A new minute starts again, the refused calls were not counted, and the month keeps the total.
    meterCall(db, "api", [alice], { now: NOON + MINUTE });
    expect(periodUsage(db, alice, "2026-12").api.calls).toBe(4);
    expect(periodUsage(db, instance, "2026-12").api.calls).toBe(6);
  });

  it("counts a batch as many calls as it holds, all or none", () => {
    patchPolicy(db, alice, 0, { limits: { mcpCallsPerMinute: 4 } });
    meterCall(db, "mcp", [alice], { now: NOON, cost: 3 });
    expect(() => meterCall(db, "mcp", [alice], { now: NOON, cost: 2 })).toThrow(refusal(429, "too_many_requests"));
    meterCall(db, "mcp", [alice], { now: NOON, cost: 1 });
    expect(periodUsage(db, alice, "2026-12").mcp.calls).toBe(4);
    // A limit of zero lets nothing through.
    patchPolicy(db, bob, 0, { limits: { apiCallsPerMinute: 0 } });
    expect(() => meterCall(db, "api", [bob], { now: NOON })).toThrow(refusal(429, "too_many_requests", { limit: 0 }));
    expect(() => meterCall(db, "api", [alice], { cost: -1 })).toThrow(RangeError);
  });

  it("forgets old minutes and days but keeps the months", () => {
    patchPolicy(db, alice, 0, { limits: { apiCallsPerMinute: 10, aiRequestsPerDay: 10 } });
    meterCall(db, "api", [alice], { now: NOON });
    reserveAi(db, { userId: "alice", now: NOON });
    meterCall(db, "api", [alice], { now: NOON + 30 * MINUTE });
    reserveAi(db, { userId: "alice", now: NOON + 12 * DAY });
    const rows = db.select().from(usageCounters).all();
    const buckets = (period: string) => [...new Set(rows.filter((r) => r.period === period).map((r) => r.bucket))];
    expect(buckets("minute")).toEqual(["2026-12-21T10:33"]);
    expect(buckets("day")).toEqual(["2027-01-02"]);
    expect(periodUsage(db, alice, "2026-12")).toMatchObject({ api: { calls: 2 }, ai: { requests: 1 } });
    expect(periodUsage(db, alice, "2027-01").ai.requests).toBe(1);
  });

  it("finds the owners a token reaches", () => {
    expect(tokenScopes(db, "alice", ["alices", "studios", "alices", "gone"])).toEqual([alice, studio]);
    expect(tokenScopes(db, "alice", [])).toEqual([alice]);
    expect(tokenScopes(db, "alice", ["gone"])).toEqual([alice]);
    patchPolicy(db, studio, 0, { limits: { apiCallsPerMinute: 1 } });
    meterToken(db, "api", { id: "alice" }, { workspaceIds: ["studios"] }, { now: NOON });
    expect(() => meterToken(db, "api", { id: "bob" }, { workspaceIds: ["studios", "bobs"] }, { now: NOON })).toThrow(refusal(429, "too_many_requests"));
    // Only the owner of a space is charged for it, not the person whose token it is.
    expect(periodUsage(db, alice, "2026-12").api.calls).toBe(0);
    expect(periodUsage(db, studio, "2026-12").api.calls).toBe(1);
  });

  it("marks the calls the MCP route makes itself with a value only this process knows", () => {
    expect(isViaMcp({ [VIA_MCP_HEADER]: VIA_MCP_VALUE })).toBe(true);
    expect(isViaMcp({ [VIA_MCP_HEADER]: "true" })).toBe(false);
    expect(isViaMcp({})).toBe(false);
  });
});

describe("AI requests", () => {
  it("counts a request before it is sent and keeps it counted when it ends", () => {
    patchPolicy(db, alice, 0, { limits: { aiRequestsPerDay: 2 } });
    const first = reserveAi(db, { userId: "alice", now: NOON });
    expect(periodUsage(db, alice, "2026-12").ai.requests).toBe(1);
    const second = reserveAi(db, { userId: "alice", now: NOON });
    // Nothing has ended yet, and the day is already full.
    expect(() => reserveAi(db, { userId: "alice", now: NOON })).toThrow(refusal(429, "daily_limit", { limit: 2 }));
    expect(first.settle({ inputTokens: 120, outputTokens: 30 })).toBe(true);
    expect(second.settle({ inputTokens: 80 })).toBe(true);
    expect(periodUsage(db, alice, "2026-12").ai).toEqual({ requests: 2, inputTokens: 200, outputTokens: 30 });
    expect(periodUsage(db, instance, "2026-12").ai).toEqual({ requests: 2, inputTokens: 200, outputTokens: 30 });
    // The day starts again at midnight UTC; the month goes on.
    reserveAi(db, { userId: "alice", now: NOON + DAY });
    expect(periodUsage(db, alice, "2026-12").ai.requests).toBe(3);
  });

  it("gives the place back when the model was never reached, once", () => {
    patchPolicy(db, alice, 0, { limits: { aiRequestsPerDay: 1 } });
    const lost = reserveAi(db, { userId: "alice", now: NOON });
    expect(() => reserveAi(db, { userId: "alice", now: NOON })).toThrow(refusal(429, "daily_limit"));
    expect(lost.release()).toBe(true);
    expect(lost.release()).toBe(false);
    expect(lost.settle({ inputTokens: 5 })).toBe(false);
    const kept = reserveAi(db, { userId: "alice", now: NOON });
    // A second release of the first does not take away the place of the second.
    expect(lost.release()).toBe(false);
    expect(() => reserveAi(db, { userId: "alice", now: NOON })).toThrow(refusal(429, "daily_limit"));
    expect(kept.settle()).toBe(true);
    expect(kept.settle({ inputTokens: 9 })).toBe(false);
    expect(periodUsage(db, alice, "2026-12").ai).toEqual({ requests: 1, inputTokens: 0, outputTokens: 0 });
    expect(db.select().from(usageReservations).all()).toEqual([]);
  });

  it("charges the owner of the page: a team's page counts for the team and the instance, not for the asking person", () => {
    patchPolicy(db, studio, 0, { limits: { aiRequestsPerDay: 1 } });
    patchPolicy(db, alice, 0, { limits: { aiRequestsPerDay: 1 } });
    reserveAi(db, { userId: "alice", pageId: "page-studios", now: NOON }).settle({ inputTokens: 10, outputTokens: 4 });
    expect(() => reserveAi(db, { userId: "bob", pageId: "page-studios", now: NOON })).toThrow(refusal(429, "daily_limit", { limit: 1 }));
    // Alice's own pages are unaffected by what she asked in the team's.
    reserveAi(db, { userId: "alice", pageId: "page-alices", now: NOON });
    expect(() => reserveAi(db, { userId: "alice", pageId: "page-alices", now: NOON })).toThrow(refusal(429, "daily_limit"));
    expect(periodUsage(db, studio, "2026-12").ai).toEqual({ requests: 1, inputTokens: 10, outputTokens: 4 });
    expect(periodUsage(db, alice, "2026-12").ai).toEqual({ requests: 1, inputTokens: 0, outputTokens: 0 });
    expect(periodUsage(db, instance, "2026-12").ai).toEqual({ requests: 2, inputTokens: 10, outputTokens: 4 });
    // Without a page, or with one that is gone, the asking person's account is charged.
    reserveAi(db, { userId: "bob", pageId: "missing", now: NOON });
    reserveAi(db, { userId: "bob", now: NOON });
    expect(periodUsage(db, bob, "2026-12").ai.requests).toBe(2);
  });

  it("refuses when the AI switch is off at the instance or the owner, without counting", () => {
    patchPolicy(db, studio, 0, { features: { ai: false } });
    expect(() => reserveAi(db, { userId: "alice", pageId: "page-studios", now: NOON })).toThrow(refusal(403, "ai_off"));
    reserveAi(db, { userId: "alice", pageId: "page-alices", now: NOON });
    patchPolicy(db, instance, 0, { features: { ai: false } });
    expect(() => reserveAi(db, { userId: "alice", pageId: "page-alices", now: NOON })).toThrow(refusal(403, "ai_off"));
    expect(periodUsage(db, instance, "2026-12").ai.requests).toBe(1);
  });

  it("holds the instance to its own total for the day", () => {
    patchPolicy(db, instance, 0, { limits: { aiRequestsPerDay: 3 } });
    reserveAi(db, { userId: "alice", now: NOON });
    reserveAi(db, { userId: "bob", now: NOON });
    reserveAi(db, { userId: "alice", pageId: "page-studios", now: NOON });
    expect(() => reserveAi(db, { userId: "bob", now: NOON })).toThrow(refusal(429, "daily_limit", { limit: 3 }));
  });

  it("keeps a cap per person, whatever the page, and shows what was used", () => {
    const cap = { memberLimit: 2, now: NOON };
    reserveAi(db, { userId: "alice", pageId: "page-alices", ...cap });
    reserveAi(db, { userId: "alice", pageId: "page-studios", ...cap });
    expect(() => reserveAi(db, { userId: "alice", pageId: "page-alices", ...cap })).toThrow(refusal(429, "daily_limit", { limit: 2 }));
    reserveAi(db, { userId: "bob", ...cap });
    expect(aiRequestsToday(db, "alice", NOON)).toBe(2);
    expect(aiRequestsToday(db, "bob", NOON)).toBe(1);
    expect(aiRequestsToday(db, "alice", NOON + DAY)).toBe(0);
    // A request taken back frees the person's place too, and uncapped requests still count.
    const taken = reserveAi(db, { userId: "bob", ...cap });
    expect(taken.release()).toBe(true);
    expect(aiRequestsToday(db, "bob", NOON)).toBe(1);
    reserveAi(db, { userId: "bob", now: NOON });
    expect(aiRequestsToday(db, "bob", NOON)).toBe(2);
    // The person's cap is not the account's policy: both are counted apart.
    expect(periodUsage(db, alice, "2026-12").ai.requests).toBe(1);
  });

  it("resets the member count at local midnight and owner and instance counts at UTC midnight", () => {
    vi.stubEnv("TZ", "Pacific/Auckland");
    const before = Date.UTC(2026, 11, 31, 10, 59);
    const localMidnight = Date.UTC(2026, 11, 31, 11);
    const utcMidnight = Date.UTC(2027, 0, 1);
    const limits = { aiRequestsPerDay: 1 };
    patchPolicy(db, instance, 0, { limits });
    patchPolicy(db, alice, 0, { limits });

    const yesterday = reserveAi(db, { userId: "alice", now: before, memberLimit: 1 });
    expect(aiRequestsToday(db, "alice", before)).toBe(1);
    expect(aiRequestsToday(db, "alice", localMidnight)).toBe(0);
    expect(() => reserveAi(db, { userId: "alice", now: localMidnight, memberLimit: 1 })).toThrow(
      refusal(429, "daily_limit", { limit: 1 }),
    );
    expect(yesterday.release()).toBe(true);
    expect(aiRequestsToday(db, "alice", before)).toBe(0);

    const released = reserveAi(db, { userId: "alice", now: localMidnight, memberLimit: 1 });
    expect(released.release()).toBe(true);
    expect(aiRequestsToday(db, "alice", localMidnight)).toBe(0);
    reserveAi(db, { userId: "alice", now: localMidnight, memberLimit: 1 }).settle();
    expect(aiRequestsToday(db, "alice", utcMidnight)).toBe(1);
    expect(() => reserveAi(db, { userId: "alice", now: utcMidnight, memberLimit: 1 })).toThrow(
      refusal(429, "daily_limit", { limit: 1, member: true }),
    );
    reserveAi(db, { userId: "alice", now: utcMidnight }).settle();
    for (const scope of [alice, instance]) {
      expect(periodUsage(db, scope, "2026-12").ai.requests).toBe(1);
      expect(periodUsage(db, scope, "2027-01").ai.requests).toBe(1);
    }
  });

  it("ignores token counts that are not counts, and leaves an unsettled request counted", () => {
    const one = reserveAi(db, { userId: "alice", now: NOON });
    one.settle({ inputTokens: -4, outputTokens: Number.NaN });
    const two = reserveAi(db, { userId: "alice", now: NOON });
    two.settle({ inputTokens: 1.5, outputTokens: 7 });
    reserveAi(db, { userId: "alice", now: NOON });
    expect(periodUsage(db, alice, "2026-12").ai).toEqual({ requests: 3, inputTokens: 0, outputTokens: 7 });
    expect(db.select().from(usageReservations).all()).toHaveLength(1);
    // The leftover is removed once it is old; the request stays counted.
    reserveAi(db, { userId: "alice", now: NOON + 3 * DAY });
    expect(db.select().from(usageReservations).all()).toHaveLength(1);
    expect(periodUsage(db, alice, "2026-12").ai.requests).toBe(4);
  });

  it("does not throw from settling or releasing when the database fails", () => {
    const errors: unknown[] = [];
    const reservation = reserveAi(db, { userId: "alice", now: NOON }, (error) => errors.push(error));
    db.$client.exec("ALTER TABLE usage_reservations RENAME TO usage_reservations_away");
    expect(reservation.settle({ inputTokens: 1 })).toBe(false);
    expect(reservation.release()).toBe(false);
    expect(errors).toHaveLength(2);
  });

  it("refuses to report a month that is not one", () => {
    for (const bad of ["2026-13", "2026-12-21", "2026", "december", ""]) {
      expect(() => periodUsage(db, alice, bad)).toThrow(refusal(400, "invalid_input"));
    }
  });
});

describe("bound to the database", () => {
  it("serves the server's routes and the assistant plugin with the same checks", () => {
    const gate = createUsageGate(db);
    patchPolicy(db, alice, 0, { limits: { apiCallsPerMinute: 1 } });
    gate.meterToken("api", { id: "alice" }, { workspaceIds: [] });
    expect(() => gate.meterToken("api", { id: "alice" }, { workspaceIds: [] })).toThrow(refusal(429, "too_many_requests"));
    gate.meterCall("mcp", [bob]);
    gate.reserveAi({ userId: "alice" }).settle({ outputTokens: 2 });
    const month = new Date().toISOString().slice(0, 7);
    expect(gate.periodUsage(alice, month)).toMatchObject({ api: { calls: 1 }, ai: { requests: 1, outputTokens: 2 } });
    expect(gate.periodUsage(bob, month).mcp.calls).toBe(1);

    const plugin = createPluginUsage(db);
    plugin.reserveAi({ userId: "bob", pageId: "page-bobs", memberLimit: 1 });
    expect(plugin.usedToday("bob")).toBe(1);
    expect(() => plugin.reserveAi({ userId: "bob", memberLimit: 1 })).toThrow(refusal(429, "daily_limit", { limit: 1 }));
  });
});

describe("at the same time", () => {
  /** Two connections to one file, as two processes would be: what one counts the other sees. */
  it("cannot pass a limit together, from separate connections, and keeps the counts after a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nibloft-usage-"));
    const file = join(dir, "db.sqlite");
    const first = openDb(file);
    const second = openDb(file);
    try {
      first.insert(users).values({ id: "carol", name: "carol", email: "carol@example.test", passwordHash: "unused" }).run();
      const carol = { kind: "account", id: "carol" } satisfies PolicyScope;
      patchPolicy(first, carol, 0, { limits: { apiCallsPerMinute: 6, aiRequestsPerDay: 4 } });
      let calls = 0;
      const held: ReturnType<typeof reserveAi>[] = [];
      for (let i = 0; i < 20; i++) {
        for (const connection of [first, second]) {
          try {
            meterCall(connection, "api", [carol], { now: NOON });
            calls++;
          } catch (error) {
            expect(error).toEqual(refusal(429, "too_many_requests"));
          }
          try {
            held.push(reserveAi(connection, { userId: "carol", now: NOON }));
          } catch (error) {
            expect(error).toEqual(refusal(429, "daily_limit"));
          }
        }
      }
      expect(calls).toBe(6);
      expect(held).toHaveLength(4);
      // Each settles once, whichever connection it is settled from.
      held.forEach((reservation, i) => expect(reservation.settle({ inputTokens: i + 1 })).toBe(true));
      first.$client.close();
      second.$client.close();
      const reopened = openDb(file);
      try {
        expect(periodUsage(reopened, carol, "2026-12")).toEqual({
          period: "2026-12",
          api: { calls: 6 },
          mcp: { calls: 0 },
          ai: { requests: 4, inputTokens: 10, outputTokens: 0 },
        });
        expect(() => meterCall(reopened, "api", [carol], { now: NOON })).toThrow(refusal(429, "too_many_requests"));
      } finally {
        reopened.$client.close();
      }
    } finally {
      if (first.$client.open) first.$client.close();
      if (second.$client.open) second.$client.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
