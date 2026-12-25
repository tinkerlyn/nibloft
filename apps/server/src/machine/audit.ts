import { and, desc, eq, gt, lt, not, or, type SQL } from "drizzle-orm";
import type { DbLike } from "../db/index.js";
import { machineAudit, machineIdempotency } from "../db/machine-schema.js";
import { teamApprovalReceipts } from "../db/schema.js";
import { timeOrderedId } from "../audit.js";
import { getInstanceSettings } from "../settings.js";
import type { Db } from "../db/index.js";
import { resourceId, type MachineResource } from "./actions.js";

export interface MachineAuditLine {
  key: { id: string; name: string };
  resource: MachineResource;
  action: string | null;
  event: string;
  method: string;
  route: string;
  status: number;
  target?: { type: string; id: string | null } | null;
  details?: Record<string, unknown> | null;
  idempotencyKey?: string | null;
  ip?: string | null;
}

const SECRET_NAME = /secret|token|password|authorization|cookie|hash/i;

/** Keeps small facts only: short strings, numbers, booleans and short lists of strings. Never anything secret-looking. */
export function sanitizeDetails(details: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!details) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (SECRET_NAME.test(k)) continue;
    if (typeof v === "string") out[k] = v.slice(0, 200);
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (Array.isArray(v) && v.every((x) => typeof x === "string")) out[k] = v.slice(0, 20).map((x) => x.slice(0, 100));
  }
  return Object.keys(out).length ? out : null;
}

/** Adds a line. Writes call it inside their transaction, so a write and its line commit together. */
export function writeMachineAudit(db: DbLike, line: MachineAuditLine): string {
  const id = timeOrderedId();
  db.insert(machineAudit)
    .values({
      id,
      keyId: line.key.id,
      keyName: line.key.name,
      scopeKind: line.resource.kind,
      scopeId: resourceId(line.resource),
      action: line.action,
      event: line.event,
      method: line.method,
      route: line.route,
      status: line.status,
      targetType: line.target?.type ?? null,
      targetId: line.target?.id ?? null,
      details: sanitizeDetails(line.details),
      idempotencyKey: line.idempotencyKey ?? null,
      ip: line.ip ?? null,
    })
    .run();
  return id;
}

export interface MachineAuditEntry {
  id: string;
  createdAt: string;
  key: { id: string; name: string };
  resource: MachineResource;
  action: string | null;
  event: string;
  method: string;
  route: string;
  status: number;
  target: { type: string; id: string | null } | null;
  details: Record<string, unknown> | null;
  idempotencyKey: string | null;
  ip?: string | null;
}

const cursorOf = (r: { createdAt: Date; id: string }) => Buffer.from(`${r.createdAt.getTime()}:${r.id}`).toString("base64url");

function parseCursor(cursor: string): { at: Date; id: string } | null {
  const [at, id] = Buffer.from(cursor, "base64url").toString().split(":");
  return Number.isFinite(Number(at)) && id ? { at: new Date(Number(at)), id } : null;
}

/**
 * A page of lines, latest first. `resource` limits them to what addressed one team or account; the instance sees all.
 * Addresses are shown to the instance's administrators only (`withIp`).
 */
export function listMachineAudit(
  db: DbLike,
  q: { resource: MachineResource; keyId?: string; limit: number; before?: string },
  withIp = false,
): { entries: MachineAuditEntry[]; next: string | null } {
  const where: SQL[] = [];
  if (q.resource.kind !== "instance") where.push(eq(machineAudit.scopeKind, q.resource.kind), eq(machineAudit.scopeId, q.resource.id));
  if (q.keyId) where.push(eq(machineAudit.keyId, q.keyId));
  const cursor = q.before ? parseCursor(q.before) : null;
  if (cursor) where.push(or(lt(machineAudit.createdAt, cursor.at), and(eq(machineAudit.createdAt, cursor.at), lt(machineAudit.id, cursor.id)))!);
  const rows = db
    .select()
    .from(machineAudit)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(machineAudit.createdAt), desc(machineAudit.id))
    .limit(q.limit + 1)
    .all();
  const page = rows.slice(0, q.limit);
  return {
    entries: page.map((r) => ({
      id: r.id,
      createdAt: r.createdAt.toISOString(),
      key: { id: r.keyId, name: r.keyName },
      resource: r.scopeKind === "instance" || !r.scopeId ? { kind: "instance" } : { kind: r.scopeKind, id: r.scopeId },
      action: r.action,
      event: r.event,
      method: r.method,
      route: r.route,
      status: r.status,
      target: r.targetType ? { type: r.targetType, id: r.targetId } : null,
      details: r.details ?? null,
      idempotencyKey: r.idempotencyKey,
      ...(withIp ? { ip: r.ip } : {}),
    })),
    next: rows.length > q.limit ? cursorOf(page[page.length - 1]!) : null,
  };
}

/**
 * Stored answers count for a day. The receipt of a request that waits counts for a month, well past the end of what it
 * waits for, so that a late retry is still recognised.
 */
export function currentReceipt(now = Date.now()) {
  const { createdAt, state } = machineIdempotency;
  return or(gt(createdAt, new Date(now - 86_400_000)), and(eq(state, "waiting"), gt(createdAt, new Date(now - 30 * 86_400_000))))!;
}

/** How long it can be asked why an approval of a new member ended unused. That one was used stays known as long as the team. */
const ENDED_APPROVAL_RETENTION_MS = 90 * 86_400_000;

/** Old lines follow the activity log's retention (Administration › Activity log); see currentReceipt for stored answers. */
export function purgeMachineData(db: Db, now = Date.now()): void {
  db.delete(machineIdempotency)
    .where(not(currentReceipt(now)))
    .run();
  db.delete(teamApprovalReceipts)
    .where(lt(teamApprovalReceipts.endedAt, new Date(now - ENDED_APPROVAL_RETENTION_MS)))
    .run();
  const days = getInstanceSettings(db).auditRetentionDays;
  if (days) {
    db.delete(machineAudit)
      .where(lt(machineAudit.createdAt, new Date(now - days * 86_400_000)))
      .run();
  }
}
