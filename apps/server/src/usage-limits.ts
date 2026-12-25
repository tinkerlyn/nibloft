import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { and, eq, lt, sql } from "drizzle-orm";
import { t } from "@nibloft/shared";
import type { TokenScope } from "./api-tokens.js";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { usageCounters, usageReservations, type UsageMetric } from "./db/usage-schema.js";
import { HttpError } from "./http.js";
import { INTERNAL_SECRET } from "./internal.js";
import { policyMessage } from "./policy-messages.js";
import { effectivePolicy, workspaceScope, type PolicyScope } from "./policy.js";

// Generic usage controls of the server: switches and limits that administrators (or, on a hosted server, the program
// that sets plans) put in policy.ts, and the counters they are checked against. Nothing here knows of plans or prices.
// With no policy set, nothing is refused and the counters just keep the record of use.
//
// What counts, and where:
//  - API calls and MCP calls of personal and app tokens, per minute (the limit) and month (the report). Requests of
//    signed-in sessions (web, desktop, phone PWA, iPad) are not API calls and are never counted or refused here.
//  - AI requests per day (the limit) and month, with the tokens the model reports, per owner of the page asked about.
//    A request is counted before it is sent and the tokens when it ends.
// A call counts for the instance and for each owner it reaches. The instance's own limit is the total of the whole
// instance; an owner's limit (with the instance's as a ceiling, see effectivePolicy) is that owner's total. A switch
// turned off at any of them refuses the call. Refused calls are not counted.

/** The two ways a token reaches the server: its REST API and the MCP server. Each has its own switch, limit and counters. */
export type UsageSurface = "api" | "mcp";

declare module "fastify" {
  interface FastifyInstance {
    /** Set by the server once the usage tables exist; without it tokens are not counted or limited. */
    usageLimits?: UsageGate;
  }
}

/** Marks a call the MCP route makes to the API on a token's behalf: it was counted as an MCP call, not as an API call. */
export const VIA_MCP_HEADER = "x-nibloft-via-mcp";
/** The value of that header; unknown outside the process, so that only the server's own calls can carry it. */
export const VIA_MCP_VALUE = INTERNAL_SECRET;
/** Whether the request is one the MCP route made itself. */
export const isViaMcp = (headers: IncomingHttpHeaders): boolean => headers[VIA_MCP_HEADER] === VIA_MCP_VALUE;

const instance: PolicyScope = { kind: "instance" };
const keyOf = (scope: PolicyScope) => (scope.kind === "instance" ? "instance" : `${scope.kind}:${scope.id}`);

const iso = (now: number) => new Date(now).toISOString();
const minuteOf = (now: number) => iso(now).slice(0, 16);
const dayOf = (now: number) => iso(now).slice(0, 10);
const monthOf = (now: number) => iso(now).slice(0, 7);
// The Assistant's original per-person limit resets at server-local midnight.
function memberDayOf(now: number): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** Ends of the periods kept: minutes and days are only needed while they run (and a little after, for support). */
const KEEP_MINUTES = 15;
const KEEP_DAYS = 10;
const KEEP_RESERVATION_MS = 2 * 86_400_000;

type Policy = ReturnType<typeof effectivePolicy>;

const isNotFound = (error: unknown) => error instanceof HttpError && error.statusCode === 404;

/** The settings in force for an owner; none for one that no longer exists (its counters still count). */
function policyOf(tx: DbLike, scope: PolicyScope): Policy | null {
  try {
    return effectivePolicy(tx, scope);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** The instance first, then each owner once. */
function withInstance(scopes: readonly PolicyScope[]): PolicyScope[] {
  const seen = new Map<string, PolicyScope>([["instance", instance]]);
  for (const scope of scopes) seen.set(keyOf(scope), scope);
  return [...seen.values()];
}

const where = (key: string, metric: UsageMetric, period: "minute" | "day" | "month", bucket: string) =>
  and(eq(usageCounters.scopeKey, key), eq(usageCounters.metric, metric), eq(usageCounters.period, period), eq(usageCounters.bucket, bucket));

function read(tx: DbLike, key: string, metric: UsageMetric, period: "minute" | "day" | "month", bucket: string): number | undefined {
  return tx
    .select({ value: usageCounters.value })
    .from(usageCounters)
    .where(where(key, metric, period, bucket))
    .get()?.value;
}

function add(tx: DbLike, key: string, metric: UsageMetric, period: "minute" | "day" | "month", bucket: string, by: number) {
  if (by <= 0) return;
  tx.insert(usageCounters)
    .values({ scopeKey: key, metric, period, bucket, value: by })
    .onConflictDoUpdate({
      target: [usageCounters.scopeKey, usageCounters.metric, usageCounters.period, usageCounters.bucket],
      set: { value: sql`${usageCounters.value} + ${by}` },
    })
    .run();
}

function subtract(tx: DbLike, key: string, metric: UsageMetric, period: "minute" | "day" | "month", bucket: string, by: number) {
  tx.update(usageCounters)
    .set({ value: sql`max(${usageCounters.value} - ${by}, 0)` })
    .where(where(key, metric, period, bucket))
    .run();
}

const prune = (tx: DbLike, period: "minute" | "day", cutoff: string) =>
  tx
    .delete(usageCounters)
    .where(and(eq(usageCounters.period, period), lt(usageCounters.bucket, cutoff)))
    .run();

const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0);

// The refusals. The codes are stable: clients may match on them. Messages are the existing translations.
const switchedOff = (feature: UsageSurface | "ai") => {
  const code = `${feature}_off` as const;
  return new HttpError(403, code, policyMessage(code));
};
const rateLimited = (limit: number, now: number) =>
  new HttpError(429, "too_many_requests", policyMessage("too_many_requests"), { limit, retryAfterSeconds: 60 - Math.floor((now % 60_000) / 1000) });
const dailyLimit = (limit: number, member = false) =>
  new HttpError(429, "daily_limit", policyMessage("daily_limit"), { limit, ...(member ? { member: true } : {}) });

/**
 * Counts calls of a token, or refuses them: a switch turned off at the instance or an owner (`api_off`, `mcp_off`,
 * 403), or an owner over its limit for the minute (`too_many_requests`, 429, with `limit` and `retryAfterSeconds`).
 * Checks and counts in one transaction, so calls made together cannot both pass the last free place. `cost` is the
 * number of calls (an MCP batch); 0 only checks the switch.
 */
export function meterCall(db: DbLike, surface: UsageSurface, scopes: readonly PolicyScope[], opts: { cost?: number; now?: number } = {}): void {
  const cost = opts.cost ?? 1;
  if (!Number.isSafeInteger(cost) || cost < 0) throw new RangeError("Invalid call count");
  const now = opts.now ?? Date.now();
  const metric = surface === "api" ? "api_calls" : "mcp_calls";
  const limitName = surface === "api" ? "apiCallsPerMinute" : "mcpCallsPerMinute";
  const owners = withInstance(scopes);
  db.transaction(
    (tx) => {
      const limits = new Map<string, { limit: number; used: number | undefined }>();
      const minute = minuteOf(now);
      for (const scope of owners) {
        const policy = policyOf(tx, scope);
        if (policy?.features[surface] === false) throw switchedOff(surface);
        const limit = policy?.limits[limitName];
        if (limit !== undefined && cost > 0) limits.set(keyOf(scope), { limit, used: read(tx, keyOf(scope), metric, "minute", minute) });
      }
      for (const { limit, used } of limits.values()) if ((used ?? 0) + cost > limit) throw rateLimited(limit, now);
      if (cost === 0) return;
      let newMinute = false;
      for (const scope of owners) {
        const key = keyOf(scope);
        add(tx, key, metric, "month", monthOf(now), cost);
        const counted = limits.get(key);
        if (!counted) continue;
        add(tx, key, metric, "minute", minute, cost);
        newMinute ||= counted.used === undefined;
      }
      if (newMinute) prune(tx, "minute", minuteOf(now - KEEP_MINUTES * 60_000));
    },
    { behavior: "immediate" },
  );
}

/**
 * The owners a token's request reaches: those of the spaces the token is limited to, else its person's account. A
 * token spanning several owners is held to all of them.
 */
export function tokenScopes(db: DbLike, userId: string, workspaceIds: readonly string[]): PolicyScope[] {
  const owners = new Map<string, PolicyScope>();
  for (const workspaceId of workspaceIds) {
    try {
      const owner = workspaceScope(db, workspaceId);
      owners.set(keyOf(owner), owner);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  if (!owners.size) owners.set(`account:${userId}`, { kind: "account", id: userId });
  return [...owners.values()];
}

/** Counts a request made with a token (see meterCall), against the owners of the token's spaces. */
export function meterToken(
  db: DbLike,
  surface: UsageSurface,
  user: { id: string },
  scope: Pick<TokenScope, "workspaceIds">,
  opts: { cost?: number; now?: number } = {},
): void {
  meterCall(db, surface, tokenScopes(db, user.id, scope.workspaceIds), opts);
}

export interface ReserveAiInput {
  /** The person asking. */
  userId: string;
  /** The page asked about: its space's owner is charged. Without one, the person's account is. */
  pageId?: string | null;
  /** A cap on this person's requests per day, whatever the page (0 or none: no cap). */
  memberLimit?: number | null;
  now?: number;
}

export interface AiUsage {
  inputTokens?: number;
  outputTokens?: number;
}

/** A request counted before it is sent. Settle it when it ends, or release it if the model was never reached. */
export interface AiReservation {
  /** Adds the tokens the model reported, once. Never throws. */
  settle(usage?: AiUsage): boolean;
  /** Takes the request back, once, when nothing reached the model. Never throws. */
  release(): boolean;
}

function aiOwner(tx: DbLike, input: ReserveAiInput): PolicyScope {
  const page = input.pageId ? tx.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, input.pageId)).get() : undefined;
  if (page) {
    try {
      return workspaceScope(tx, page.workspaceId);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  return { kind: "account", id: input.userId };
}

/** Counts in the caller's write transaction, alongside its dispatch record. */
export function countAiRequest(tx: DbLike, owner: PolicyScope, userId: string, now: number, memberLimit = 0) {
  const day = dayOf(now);
  const month = monthOf(now);
  const memberKey = `account:${userId}`;
  const memberDay = memberDayOf(now);
  const owners = withInstance([owner]);
  const policies = owners.map((scope) => [keyOf(scope), policyOf(tx, scope)] as const);
  for (const [, policy] of policies) if (policy?.features.ai === false) throw switchedOff("ai");
  const memberUsed = read(tx, memberKey, "ai_member_requests", "day", memberDay);
  if (memberLimit > 0 && (memberUsed ?? 0) >= memberLimit) throw dailyLimit(memberLimit, true);
  let newDay = memberUsed === undefined;
  for (const [key, policy] of policies) {
    const limit = policy?.limits.aiRequestsPerDay;
    const used = read(tx, key, "ai_requests", "day", day);
    newDay ||= used === undefined;
    if (limit !== undefined && (used ?? 0) >= limit) throw dailyLimit(limit);
  }
  const counted: { scopeKey: string; metric: "ai_requests" | "ai_member_requests" }[] = [];
  for (const [key] of policies) {
    add(tx, key, "ai_requests", "day", day, 1);
    add(tx, key, "ai_requests", "month", month, 1);
    counted.push({ scopeKey: key, metric: "ai_requests" });
  }
  add(tx, memberKey, "ai_member_requests", "day", memberDay, 1);
  counted.push({ scopeKey: memberKey, metric: "ai_member_requests" });
  if (newDay) prune(tx, "day", dayOf(now - KEEP_DAYS * 86_400_000));
  return { counted, day, month };
}

function addAiTokens(tx: DbLike, key: string, day: string, month: string, usage: AiUsage) {
  for (const [name, tokens] of [
    ["ai_input_tokens", count(usage.inputTokens)],
    ["ai_output_tokens", count(usage.outputTokens)],
  ] as const) {
    add(tx, key, name, "day", day, tokens);
    add(tx, key, name, "month", month, tokens);
  }
}

/** Settles provider usage in the same transaction that takes its durable receipt to a terminal state. */
export function recordAiTokens(tx: DbLike, owner: PolicyScope, admittedAt: number, usage: AiUsage) {
  for (const scope of withInstance([owner])) addAiTokens(tx, keyOf(scope), dayOf(admittedAt), monthOf(admittedAt), usage);
}

/** Returns the admission only for a provider refusal known to have occurred before inference. */
export function releaseCountedAiRequest(tx: DbLike, owner: PolicyScope, userId: string, admittedAt: number) {
  for (const scope of withInstance([owner])) {
    subtract(tx, keyOf(scope), "ai_requests", "day", dayOf(admittedAt), 1);
    subtract(tx, keyOf(scope), "ai_requests", "month", monthOf(admittedAt), 1);
  }
  subtract(tx, `account:${userId}`, "ai_member_requests", "day", memberDayOf(admittedAt), 1);
}

/**
 * Counts an AI request before it is sent, or refuses it: the `ai` switch off (`ai_off`, 403) or the day's requests
 * used up (`daily_limit`, 429, with `limit`). Parallel requests cannot pass the last free place together. A request
 * counts for the instance and page owner in UTC and for the person on the server's local day.
 */
export function reserveAi(db: DbLike, input: ReserveAiInput, onError?: (error: unknown) => void): AiReservation {
  const now = input.now ?? Date.now();
  const memberDay = memberDayOf(now);
  const id = randomUUID();
  db.transaction(
    (tx) => {
      const { counted, day, month } = countAiRequest(tx, aiOwner(tx, input), input.userId, now, count(input.memberLimit));
      tx.insert(usageReservations).values({ id, counted, day, month, createdAt: now }).run();
      tx.delete(usageReservations)
        .where(lt(usageReservations.createdAt, now - KEEP_RESERVATION_MS))
        .run();
    },
    { behavior: "immediate" },
  );
  const once = (work: (tx: DbLike, row: typeof usageReservations.$inferSelect) => void) => {
    try {
      return db.transaction(
        (tx) => {
          const row = tx.select().from(usageReservations).where(eq(usageReservations.id, id)).get();
          if (!row) return false;
          tx.delete(usageReservations).where(eq(usageReservations.id, id)).run();
          work(tx, row);
          return true;
        },
        { behavior: "immediate" },
      );
    } catch (error) {
      onError?.(error);
      return false;
    }
  };
  return {
    settle: (usage = {}) =>
      once((tx, row) => {
        for (const { scopeKey, metric } of row.counted) {
          if (metric !== "ai_requests") continue;
          addAiTokens(tx, scopeKey, row.day, row.month, usage);
        }
      }),
    release: () =>
      once((tx, row) => {
        for (const { scopeKey, metric } of row.counted) {
          subtract(tx, scopeKey, metric, "day", metric === "ai_member_requests" ? memberDay : row.day, 1);
          if (metric === "ai_requests") subtract(tx, scopeKey, metric, "month", row.month, 1);
        }
      }),
  };
}

/** Requests a person has made today, for the assistant's menu. */
export function aiRequestsToday(db: DbLike, userId: string, now = Date.now()): number {
  return read(db, `account:${userId}`, "ai_member_requests", "day", memberDayOf(now)) ?? 0;
}

/** Import the legacy per-person totals once without attributing them to page owners or UTC reports. */
function importLegacyMemberUsage(db: DbLike, day: string, counts: Record<string, unknown>): void {
  if (day !== memberDayOf(Date.now())) return;
  const marker = "assistant:legacy-import";
  db.transaction(
    (tx) => {
      if (read(tx, marker, "ai_member_requests", "day", day) !== undefined) return;
      for (const [userId, value] of Object.entries(counts)) {
        add(tx, `account:${userId}`, "ai_member_requests", "day", day, count(value));
      }
      add(tx, marker, "ai_member_requests", "day", day, 1);
    },
    { behavior: "immediate" },
  );
}

export interface PeriodUsage {
  /** "2026-12" (UTC). */
  period: string;
  api: { calls: number };
  mcp: { calls: number };
  ai: { requests: number; inputTokens: number; outputTokens: number };
}

/**
 * What an owner (or the whole instance) used in a month, for the machine API's usage report. Calls and AI requests are
 * those that were let through; the tokens are those the model reported. Months without use are all zeros.
 */
export function periodUsage(db: DbLike, scope: PolicyScope, period: string): PeriodUsage {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  const rows = db
    .select({ metric: usageCounters.metric, value: usageCounters.value })
    .from(usageCounters)
    .where(and(eq(usageCounters.scopeKey, keyOf(scope)), eq(usageCounters.period, "month"), eq(usageCounters.bucket, period)))
    .all();
  const used = (metric: UsageMetric) => rows.find((row) => row.metric === metric)?.value ?? 0;
  return {
    period,
    api: { calls: used("api_calls") },
    mcp: { calls: used("mcp_calls") },
    ai: { requests: used("ai_requests"), inputTokens: used("ai_input_tokens"), outputTokens: used("ai_output_tokens") },
  };
}

/** The controls, bound to the server's database: what the server keeps as `app.usageLimits`. */
export interface UsageGate {
  meterToken: (surface: UsageSurface, user: { id: string }, scope: Pick<TokenScope, "workspaceIds">, opts?: { cost?: number; now?: number }) => void;
  meterCall: (surface: UsageSurface, scopes: readonly PolicyScope[], opts?: { cost?: number; now?: number }) => void;
  reserveAi: (input: ReserveAiInput) => AiReservation;
  periodUsage: (scope: PolicyScope, period: string) => PeriodUsage;
}

export function createUsageGate(db: DbLike, onError?: (error: unknown) => void): UsageGate {
  return {
    meterToken: (surface, user, scope, opts) => meterToken(db, surface, user, scope, opts),
    meterCall: (surface, scopes, opts) => meterCall(db, surface, scopes, opts),
    reserveAi: (input) => reserveAi(db, input, onError),
    periodUsage: (scope, period) => periodUsage(db, scope, period),
  };
}

/** What plugin code may use (the assistant): AI requests only, for the person and page in front of it. */
export interface PluginUsage {
  reserveAi: (input: Pick<ReserveAiInput, "userId" | "pageId" | "memberLimit">) => AiReservation;
  /** Requests the person made on the server's local day, even with no member limit. */
  usedToday: (userId: string) => number;
  importLegacyMemberUsage: (day: string, counts: Record<string, unknown>) => void;
}

export function createPluginUsage(db: DbLike, onError?: (error: unknown) => void): PluginUsage {
  return {
    reserveAi: ({ userId, pageId, memberLimit }) => reserveAi(db, { userId, pageId, memberLimit }, onError),
    usedToday: (userId) => aiRequestsToday(db, userId),
    importLegacyMemberUsage: (day, counts) => importLegacyMemberUsage(db, day, counts),
  };
}
