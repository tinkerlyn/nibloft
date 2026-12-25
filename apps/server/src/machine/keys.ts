import { randomUUID } from "node:crypto";
import { t } from "@nibloft/shared";
import { and, desc, eq, gt, isNotNull, isNull, or } from "drizzle-orm";
import { z } from "zod";
import type { DbLike } from "../db/index.js";
import { machineKeys, machineTeams, MACHINE_SCOPE_KINDS } from "../db/machine-schema.js";
import { teams, users } from "../db/schema.js";
import { hashToken, newToken } from "../auth/tokens.js";
import { HttpError } from "../http.js";
import { ACTIONS_BY_SCOPE, MACHINE_ACTIONS, MADE_KEY_ACTIONS, type MachineKeyScope } from "./actions.js";
import { instanceId } from "./instance.js";

/** Machine keys start with this, so they are never taken for personal (nt_) or iPad (nm_at_) tokens. */
export const MACHINE_KEY_PREFIX = "nmk_";

export type MachineKeyRow = typeof machineKeys.$inferSelect;

export interface MachineKeyInfo {
  id: string;
  name: string;
  prefix: string;
  scope: MachineKeyScope;
  actions: string[];
  status: "active" | "expired" | "revoked";
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  rotatedFrom: string | null;
  /** Only on a key made by another key: that key's ID. */
  issuedBy?: string;
}

export function toKeyInfo(r: MachineKeyRow, now = new Date()): MachineKeyInfo {
  return {
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scope: { kind: r.scopeKind, id: r.scopeId },
    actions: r.actions,
    status: r.revokedAt ? "revoked" : r.expiresAt && r.expiresAt <= now ? "expired" : "active",
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
    expiresAt: r.expiresAt?.toISOString() ?? null,
    revokedAt: r.revokedAt?.toISOString() ?? null,
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
    rotatedFrom: r.rotatedFrom,
    ...(r.issuedBy && { issuedBy: r.issuedBy }),
  };
}

export const issueMachineKeyInput = z
  .strictObject({
    name: z.string().trim().min(1).max(100),
    scope: z.strictObject({ kind: z.enum(MACHINE_SCOPE_KINDS), id: z.string().min(1).max(64).optional() }),
    actions: z.array(z.enum(MACHINE_ACTIONS)).min(1).max(MACHINE_ACTIONS.length),
    expiresInDays: z.int().min(1).max(3650).nullable().optional(),
  })
  .superRefine((input, ctx) => {
    if ((input.scope.kind === "instance") !== (input.scope.id === undefined)) {
      ctx.addIssue({ code: "custom", path: ["scope", "id"], message: t("error.invalidInput") });
    }
    const allowed = ACTIONS_BY_SCOPE[input.scope.kind];
    input.actions.forEach((action, i) => {
      if (!allowed.includes(action)) ctx.addIssue({ code: "custom", path: ["actions", i], message: t("error.invalidInput") });
    });
  });
export type IssueMachineKeyInput = z.infer<typeof issueMachineKeyInput>;

/** What a machine key may ask for when it makes a key for a team. The scope is the team in the path, never in the body. */
export const makeTeamKeyInput = z.strictObject({
  name: issueMachineKeyInput.shape.name,
  actions: z.array(z.enum(MADE_KEY_ACTIONS)).min(1).max(MADE_KEY_ACTIONS.length),
  expiresInDays: issueMachineKeyInput.shape.expiresInDays,
});

export const rotateMachineKeyInput = z.strictObject({
  // How long the old key keeps working, so the caller can switch over. 0 ends it at once.
  overlapMinutes: z
    .int()
    .min(0)
    .max(24 * 60)
    .default(60),
  expiresInDays: z.int().min(1).max(3650).nullable().optional(),
});
export type RotateMachineKeyInput = z.infer<typeof rotateMachineKeyInput>;

/** Whether a key of this scope with these actions has a live target. A pending staged account can have policy-only keys and dedicated identity-only keys. */
export function scopeTargetLive(db: DbLike, scope: MachineKeyScope, actions: readonly string[]): boolean {
  if (scope.kind === "instance") return true;
  if (!scope.id) return false;
  if (scope.kind === "team") return !!db.select({ id: teams.id }).from(teams).where(eq(teams.id, scope.id)).get();
  const account = db.select({ disabled: users.disabled, provisioningState: users.provisioningState }).from(users).where(eq(users.id, scope.id)).get();
  if (!account) return false;
  if (!account.disabled) return true;
  if (account.provisioningState !== "staged") return false;
  const identityOnly = actions.length === 1 && actions[0] === "accounts:identity-check";
  return identityOnly || actions.every((action) => action === "policy:read" || action === "policy:write");
}

function insertKey(db: DbLike, values: Omit<typeof machineKeys.$inferInsert, "id" | "tokenHash" | "prefix" | "instanceId">) {
  const secret = MACHINE_KEY_PREFIX + newToken();
  const row = db
    .insert(machineKeys)
    .values({ ...values, id: randomUUID(), tokenHash: hashToken(secret), prefix: secret.slice(0, MACHINE_KEY_PREFIX.length + 6), instanceId: instanceId(db) })
    .returning()
    .get();
  return { secret, row };
}

/**
 * Makes a key. The secret returned is the only time it is seen: only its hash is stored. `issuedBy` is the machine key
 * that makes it, if it isn't an administrator.
 */
export function issueMachineKey(db: DbLike, adminId: string, input: IssueMachineKeyInput, now = new Date(), issuedBy: string | null = null) {
  const scope: MachineKeyScope = { kind: input.scope.kind, id: input.scope.id ?? null };
  const actions = [...new Set(input.actions)];
  if (!scopeTargetLive(db, scope, actions)) throw new HttpError(404, "not_found", t("error.notFound"));
  return insertKey(db, {
    name: input.name,
    scopeKind: scope.kind,
    scopeId: scope.id,
    actions,
    createdBy: adminId,
    issuedBy,
    expiresAt: input.expiresInDays ? new Date(now.getTime() + input.expiresInDays * 86_400_000) : null,
  });
}

/**
 * Replaces a live key by a new one with the same scope and actions. The old key keeps working for the overlap (never
 * longer than it would have anyway), then stops. A key made by another key still depends on that one afterwards.
 */
export function rotateMachineKey(db: DbLike, adminId: string, id: string, input: RotateMachineKeyInput, now = new Date()) {
  const { overlapMinutes, expiresInDays } = input;
  const old = db
    .select()
    .from(machineKeys)
    .where(and(eq(machineKeys.id, id), isNull(machineKeys.revokedAt)))
    .get();
  if (!old || (old.expiresAt && old.expiresAt <= now)) return null;
  if (!scopeTargetLive(db, { kind: old.scopeKind, id: old.scopeId }, old.actions)) return null;
  if (old.issuedBy && !lineUsable(db, old.issuedBy, now)) return null;
  const until = new Date(now.getTime() + overlapMinutes * 60_000);
  if (overlapMinutes === 0) db.update(machineKeys).set({ revokedAt: now, revokedBy: adminId }).where(eq(machineKeys.id, old.id)).run();
  else if (!old.expiresAt || old.expiresAt > until) db.update(machineKeys).set({ expiresAt: until }).where(eq(machineKeys.id, old.id)).run();
  return insertKey(db, {
    name: old.name,
    scopeKind: old.scopeKind,
    scopeId: old.scopeId,
    actions: old.actions,
    createdBy: adminId,
    expiresAt: expiresInDays ? new Date(now.getTime() + expiresInDays * 86_400_000) : null,
    rotatedFrom: old.id,
    issuedBy: old.issuedBy,
  });
}

/** The key that a line of rotations started with. A rotated key is the same writer as the ones before it. */
export function machineWriterId(db: DbLike, key: MachineKeyRow): string {
  let first = key;
  while (first.rotatedFrom) {
    const previous: MachineKeyRow | undefined = db.select().from(machineKeys).where(eq(machineKeys.id, first.rotatedFrom)).get();
    if (!previous) break;
    first = previous;
  }
  return first.id;
}

/** Ends a key at once. `by` is the administrator's id, or "self" when the key revoked itself. */
export function revokeMachineKey(db: DbLike, id: string, by: string, now = new Date()): MachineKeyRow | null {
  return (
    db
      .update(machineKeys)
      .set({ revokedAt: now, revokedBy: by })
      .where(and(eq(machineKeys.id, id), isNull(machineKeys.revokedAt)))
      .returning()
      .get() ?? null
  );
}

/** All keys. A key that ended because the one that made it did is listed as revoked, without a time of its own. */
export function listMachineKeys(db: DbLike): MachineKeyInfo[] {
  const now = new Date();
  const ended = new Map<string, boolean>();
  const lineEnded = (id: string) => {
    if (!ended.has(id)) ended.set(id, !keyLine(db, id).some((key) => unended(key, now)));
    return ended.get(id)!;
  };
  return db
    .select()
    .from(machineKeys)
    .orderBy(desc(machineKeys.createdAt), desc(machineKeys.id))
    .all()
    .map((r) => {
      const info = toKeyInfo(r, now);
      return info.status === "active" && r.issuedBy && lineEnded(r.issuedBy) ? { ...info, status: "revoked" } : info;
    });
}

/** How many keys made by other keys may be active in a team at once, those in the overlap of a rotation included. */
export const MAX_MADE_KEYS_PER_TEAM = 10;

/** Whether this key, or one it was rotated from or to, created the team through the machine API. */
export function createdTeam(db: DbLike, key: MachineKeyRow, teamId: string): boolean {
  const team = db.select().from(machineTeams).where(eq(machineTeams.teamId, teamId)).get();
  return !!team && team.writerId === machineWriterId(db, key);
}

/** The active keys of a team that a machine key made. Only the line that created the team can make any (createdTeam). */
export function madeTeamKeys(db: DbLike, teamId: string, now = new Date()): MachineKeyRow[] {
  return db
    .select()
    .from(machineKeys)
    .where(
      and(
        eq(machineKeys.scopeKind, "team"),
        eq(machineKeys.scopeId, teamId),
        isNotNull(machineKeys.issuedBy),
        isNull(machineKeys.revokedAt),
        or(isNull(machineKeys.expiresAt), gt(machineKeys.expiresAt, now)),
      ),
    )
    .orderBy(desc(machineKeys.createdAt), desc(machineKeys.id))
    .all();
}

/** The keys rotated from one another that this one belongs to, itself included. */
function keyLine(db: DbLike, id: string): MachineKeyRow[] {
  const key = db.select().from(machineKeys).where(eq(machineKeys.id, id)).get();
  if (!key) return [];
  const line = db
    .select()
    .from(machineKeys)
    .where(eq(machineKeys.id, machineWriterId(db, key)))
    .all();
  // A key can be rotated more than once during its overlap. The loop also visits what it adds.
  for (const { id: previous } of line) line.push(...db.select().from(machineKeys).where(eq(machineKeys.rotatedFrom, previous)).all());
  return line;
}

const unended = (key: MachineKeyRow, now: Date) => !key.revokedAt && (!key.expiresAt || key.expiresAt > now);

/** Whether any key of the line still works. The keys it made then do too, so rotating a key keeps them. */
const lineUsable = (db: DbLike, id: string, now: Date) => keyLine(db, id).some((key) => usableMachineKey(db, key, now, false));

/** The instance, issuer, scope and revocation checks shared by HTTP calls and queued work. */
function usableMachineKey(db: DbLike, key: MachineKeyRow, now: Date, identityCheck: boolean): boolean {
  if (!unended(key, now)) return false;
  if (key.instanceId !== instanceId(db)) return false;
  // Made by another key: that line answers for it, with its own administrator.
  if (key.issuedBy) return lineUsable(db, key.issuedBy, now) && scopeTargetLive(db, { kind: key.scopeKind, id: key.scopeId }, key.actions);
  const issuer = db.select({ role: users.role, disabled: users.disabled }).from(users).where(eq(users.id, key.createdBy)).get();
  if (!issuer || issuer.role !== "admin" || issuer.disabled) return false;
  // The identity check decides account eligibility as part of the match, so an unavailable target also gives 404.
  const checksAccount = identityCheck && key.scopeKind === "account" && key.actions.includes("accounts:identity-check");
  return checksAccount || scopeTargetLive(db, { kind: key.scopeKind, id: key.scopeId }, key.actions);
}

/** Recheck the authority that a durable job was submitted under, without storing its bearer. */
export function activeMachineKey(db: DbLike, id: string): MachineKeyRow | null {
  const key = db.select().from(machineKeys).where(eq(machineKeys.id, id)).get();
  return key && usableMachineKey(db, key, new Date(), false) ? key : null;
}

/** Look up a bearer and refresh its approximate last-use time only if the key is still usable. */
export function authenticateMachineKey(db: DbLike, secret: string, { identityCheck = false, now = new Date() } = {}): MachineKeyRow | null {
  if (!secret.startsWith(MACHINE_KEY_PREFIX)) return null;
  const key = db.select().from(machineKeys).where(eq(machineKeys.tokenHash, hashToken(secret))).get();
  if (!key || !usableMachineKey(db, key, now, identityCheck)) return null;
  if (!key.lastUsedAt || now.getTime() - key.lastUsedAt.getTime() > 60_000) {
    db.update(machineKeys).set({ lastUsedAt: now }).where(eq(machineKeys.id, key.id)).run();
  }
  return key;
}
