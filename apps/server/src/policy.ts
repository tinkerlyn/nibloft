import { pluginManifestSchema, t } from "@nibloft/shared";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { DbLike } from "./db/index.js";
import { policies, teams, users, workspaceMembers, workspaceOwnership, workspaces } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { policyMessage } from "./policy-messages.js";

export type PolicyScope = { kind: "instance" } | { kind: "account" | "team"; id: string };

const limit = z.int().nonnegative().nullable().optional();
const feature = z.boolean().nullable().optional();
const limitPatch = z.strictObject({
  storageBytes: limit,
  historyDays: limit,
  apiCallsPerMinute: limit,
  mcpCallsPerMinute: limit,
  aiRequestsPerDay: limit,
  activeMembers: limit,
});
const featurePatch = z.strictObject({
  publicLinks: feature,
  publicForms: feature,
  guests: feature,
  api: feature,
  mcp: feature,
  ai: feature,
  plugins: feature,
  personalBackups: feature,
  memberApproval: feature,
});
const policyPatch = z.strictObject({
  limits: limitPatch.optional(),
  features: featurePatch.optional(),
  pluginAllowlist: z.array(pluginManifestSchema.shape.id).nullable().optional(),
  reason: z.string().optional(),
});
const limitKeys = limitPatch.keyof().options;
const featureKeys = featurePatch.keyof().options;

export type PolicyLimits = Partial<Record<keyof z.infer<typeof limitPatch>, number>>;
export type PolicyFeatures = Partial<Record<keyof z.infer<typeof featurePatch>, boolean>>;

type Policy = { revision: number; limits: PolicyLimits; features: PolicyFeatures; pluginAllowlist?: string[] };

export function scopeKey(scope: PolicyScope) {
  return scope.kind === "instance" ? "instance" : `${scope.kind}:${scope.id}`;
}

function requireScope(db: DbLike, scope: PolicyScope) {
  if (scope.kind === "instance") return;
  const table = scope.kind === "account" ? users : teams;
  if (!db.select({ id: table.id }).from(table).where(eq(table.id, scope.id)).get()) throw notFound();
}

const policyFields = { revision: policies.revision, limits: policies.limits, features: policies.features, pluginAllowlist: policies.pluginAllowlist };

function policyResponse({ pluginAllowlist, ...settings }: Pick<typeof policies.$inferSelect, keyof typeof policyFields>): Policy {
  return pluginAllowlist === null ? settings : { ...settings, pluginAllowlist };
}

function storedPolicy(db: DbLike, scope: PolicyScope): Policy {
  const row = db.select(policyFields).from(policies).where(eq(policies.scopeKey, scopeKey(scope))).get();
  return row ? policyResponse(row) : { revision: 0, limits: {}, features: {} };
}

/** Reads the stored settings and revision for exactly this scope. */
export function readPolicy(db: DbLike, scope: PolicyScope): Policy {
  if (scope.kind === "instance") return storedPolicy(db, scope);
  return db.transaction((tx) => {
    requireScope(tx, scope);
    return storedPolicy(tx, scope);
  });
}

const invalidInput = () => new HttpError(400, "invalid_input", t("error.invalidInput"));

/**
 * Updates only the supplied fields. JSON merge patch removes the keys whose values are null.
 * A patch with no settings still checks the revision and leaves it unchanged.
 * The caller may use the reason in the audit record for the same transaction.
 */
export function patchPolicy(db: DbLike, scope: PolicyScope, expectedRevision: number, patch: unknown, isInstalled?: (id: string) => boolean): Policy {
  const parsed = policyPatch.safeParse(patch);
  if (!parsed.success || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw invalidInput();
  const { pluginAllowlist, limits, features } = parsed.data;
  // These only mean something for a team, and are its own: the instance has no ceiling for a team's members.
  const teamOnly = [pluginAllowlist, limits?.activeMembers, features?.memberApproval];
  if (scope.kind !== "team" && teamOnly.some((value) => value !== undefined)) throw invalidInput();
  if (pluginAllowlist && (new Set(pluginAllowlist).size !== pluginAllowlist.length || pluginAllowlist.some((id) => !isInstalled?.(id)))) {
    throw invalidInput();
  }
  const sortedAllowlist = pluginAllowlist ? [...pluginAllowlist].sort() : pluginAllowlist;
  const limitJson = JSON.stringify(parsed.data.limits ?? {});
  const featureJson = JSON.stringify(parsed.data.features ?? {});
  const key = scopeKey(scope);
  return db.transaction(
    (tx) => {
      requireScope(tx, scope);
      const current = storedPolicy(tx, scope);
      if (current.revision !== expectedRevision) {
        throw new HttpError(412, "policy_revision_conflict", policyMessage("policy_revision_conflict"), { revision: current.revision });
      }
      if (limitJson === "{}" && featureJson === "{}" && sortedAllowlist === undefined) return current;

      const revision = current.revision + 1;
      if (!Number.isSafeInteger(revision)) throw invalidInput();
      const saved = tx
        .insert(policies)
        .values({
          scopeKey: key,
          accountId: scope.kind === "account" ? scope.id : null,
          teamId: scope.kind === "team" ? scope.id : null,
          revision,
          limits: sql`json_patch('{}', ${limitJson})`,
          features: sql`json_patch('{}', ${featureJson})`,
          pluginAllowlist: sortedAllowlist,
        })
        .onConflictDoUpdate({
          target: policies.scopeKey,
          set: {
            revision,
            limits: sql`json_patch(${policies.limits}, ${limitJson})`,
            features: sql`json_patch(${policies.features}, ${featureJson})`,
            ...(sortedAllowlist !== undefined && { pluginAllowlist: sortedAllowlist }),
          },
        })
        .returning(policyFields)
        .get();
      return policyResponse(saved);
    },
    { behavior: "immediate" },
  );
}

/**
 * Applies the instance ceiling to the resource owner's settings. Absent keys leave the server's
 * existing defaults in effect. The revision is the owner's stored revision and is used by readPolicy.
 */
export function effectivePolicy(db: DbLike, scope: PolicyScope): Policy {
  if (scope.kind === "instance") return storedPolicy(db, scope);
  return db.transaction((tx) => {
    requireScope(tx, scope);
    const instance = storedPolicy(tx, { kind: "instance" });
    const owner = storedPolicy(tx, scope);
    const limits = { ...instance.limits };
    for (const key of limitKeys) {
      const value = owner.limits[key];
      if (value !== undefined) limits[key] = Math.min(limits[key] ?? value, value);
    }
    const features = { ...instance.features };
    for (const key of featureKeys) {
      const value = owner.features[key];
      if (value !== undefined) features[key] = features[key] !== false && value;
    }
    return { ...owner, limits, features };
  });
}

/** Each space with each of its direct owners, the one that counts first. */
const ownersOf = (db: DbLike, workspaceIds: readonly string[]) =>
  db
    .select({
      workspaceId: workspaces.id,
      teamId: workspaceOwnership.teamId,
      accountId: workspaceOwnership.accountId,
      directOwnerId: workspaceMembers.userId,
    })
    .from(workspaces)
    .leftJoin(workspaceOwnership, eq(workspaceOwnership.workspaceId, workspaces.id))
    .leftJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, workspaces.id), eq(workspaceMembers.role, "owner")))
    .where(inArray(workspaces.id, [...workspaceIds]))
    .orderBy(
      workspaces.id,
      sql`CASE WHEN ${workspaceMembers.userId} = ${workspaces.createdBy} THEN 0 ELSE 1 END`,
      asc(workspaceMembers.createdAt),
      asc(workspaceMembers.userId),
    );

function scopeOf(owner: { teamId: string | null; accountId: string | null; directOwnerId: string | null }): PolicyScope {
  if (owner.teamId !== null) return { kind: "team", id: owner.teamId };
  const accountId = owner.accountId ?? owner.directOwnerId;
  return accountId === null ? { kind: "instance" } : { kind: "account", id: accountId };
}

/**
 * Uses the explicit owner first. For legacy spaces prefer the creator if still a direct owner,
 * then the oldest direct owner. A space without an identifiable owner gets the instance policy.
 */
export function workspaceScope(db: DbLike, workspaceId: string): PolicyScope {
  const owner = ownersOf(db, [workspaceId]).get();
  if (!owner) throw notFound();
  return scopeOf(owner);
}

/** The same for many spaces, asked once. Those that don't exist are left out. */
export function workspaceScopes(db: DbLike, workspaceIds: readonly string[]): Map<string, PolicyScope> {
  const scopes = new Map<string, PolicyScope>();
  for (const owner of ownersOf(db, workspaceIds).all()) if (!scopes.has(owner.workspaceId)) scopes.set(owner.workspaceId, scopeOf(owner));
  return scopes;
}
