import { and, count, eq, sql } from "drizzle-orm";
import type { DbLike } from "../db/index.js";
import { machineUsage } from "../db/machine-schema.js";
import { invitations, teamInvitations, teamMembers, teams, users } from "../db/schema.js";
import { openInvitation } from "../invitations.js";
import { openTeamInvitation } from "../team-invitations.js";
import { storageUsage } from "../storage-quota.js";
import { periodUsage } from "../usage-limits.js";
import { resourceId, type MachineResource } from "./actions.js";

/** The month a call counts in, in UTC ("2026-12"). */
export const periodOf = (date = new Date()): string => date.toISOString().slice(0, 7);

type Metric = (typeof machineUsage.$inferInsert)["metric"];

/** Adds to a counter (one upsert). */
export function addUsage(db: DbLike, resource: MachineResource, metric: Metric, by = 1, period = periodOf()): void {
  if (by <= 0) return;
  db.insert(machineUsage)
    .values({ scopeKind: resource.kind, scopeId: resourceId(resource) ?? "", period, metric, value: by })
    .onConflictDoUpdate({
      target: [machineUsage.scopeKind, machineUsage.scopeId, machineUsage.period, machineUsage.metric],
      set: { value: sql`${machineUsage.value} + ${by}` },
    })
    .run();
}

function counted(db: DbLike, metric: Metric, period: string, resource: MachineResource | null): number {
  const where = [eq(machineUsage.metric, metric), eq(machineUsage.period, period)];
  if (resource) where.push(eq(machineUsage.scopeKind, resource.kind), eq(machineUsage.scopeId, resourceId(resource) ?? ""));
  return (
    db
      .select({ n: sql<number>`coalesce(sum(${machineUsage.value}), 0)` })
      .from(machineUsage)
      .where(and(...where))
      .get()?.n ?? 0
  );
}

/**
 * What a resource uses: stored bytes (and bytes reserved by uploads under way) now, its people now, and in a month:
 * calls of personal and app tokens to the API (`api.calls`) and to MCP (`mcp.calls`), AI requests and the tokens models
 * reported (usage-limits.ts), and machine API calls addressed to it (`api.machineCalls`). Only counters the server
 * really keeps (docs/API.md › Machine API).
 */
export function usageReport(db: DbLike, resource: MachineResource, period: string) {
  const scope = resource.kind === "instance" ? ({ kind: "instance" } as const) : { kind: resource.kind, id: resource.id };
  const storage = storageUsage(db, scope);
  // Token API, MCP and AI counters of usage-limits.ts. Machine calls are kept apart: they are never API calls.
  const { api, mcp, ai } = periodUsage(db, scope, period);
  if (resource.kind === "instance") {
    const people = db
      .select({
        total: count(),
        disabled: sql<number>`coalesce(sum(${users.disabled}), 0)`,
        admins: sql<number>`coalesce(sum(${users.role} = 'admin' AND NOT ${users.disabled}), 0)`,
        guests: sql<number>`coalesce(sum(${users.role} = 'guest'), 0)`,
      })
      .from(users)
      .get()!;
    const machineCalls = counted(db, "machine_calls", period, null);
    return {
      period,
      storage,
      accounts: {
        total: people.total,
        active: people.total - people.disabled,
        disabled: people.disabled,
        admins: people.admins,
        guests: people.guests,
        pendingInvitations: db.select({ n: count() }).from(invitations).where(openInvitation()).get()?.n ?? 0,
      },
      teams: { total: db.select({ n: count() }).from(teams).get()?.n ?? 0 },
      api: { calls: api.calls, machineCalls },
      mcp,
      ai,
    };
  }
  if (resource.kind === "team") {
    const roles = db
      .select({ role: teamMembers.role, n: count() })
      .from(teamMembers)
      .where(eq(teamMembers.teamId, resource.id))
      .groupBy(teamMembers.role)
      .all();
    const by = (role: string) => roles.find((r) => r.role === role)?.n ?? 0;
    const machineCalls = counted(db, "machine_calls", period, resource);
    return {
      period,
      storage,
      members: {
        total: roles.reduce((sum, r) => sum + r.n, 0),
        owners: by("owner"),
        admins: by("admin"),
        members: by("member"),
        pendingInvitations:
          db
            .select({ n: count() })
            .from(teamInvitations)
            .where(and(eq(teamInvitations.teamId, resource.id), openTeamInvitation()))
            .get()?.n ?? 0,
      },
      api: { calls: api.calls, machineCalls },
      mcp,
      ai,
    };
  }
  const machineCalls = counted(db, "machine_calls", period, resource);
  return {
    period,
    storage,
    teams: { total: db.select({ n: count() }).from(teamMembers).where(eq(teamMembers.userId, resource.id)).get()?.n ?? 0 },
    api: { calls: api.calls, machineCalls },
    mcp,
    ai,
  };
}
