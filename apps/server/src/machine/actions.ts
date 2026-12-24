import type { MachineScopeKind } from "../db/machine-schema.js";

/**
 * The named actions a machine key can be granted (docs/API.md › Machine API). A key holds only the actions it was
 * issued with, and each action only reaches resources inside the key's scope.
 */
export const MACHINE_ACTIONS = [
  "accounts:read",
  "accounts:write",
  "accounts:identity-check",
  "teams:write",
  "members:read",
  "members:match",
  "members:write",
  "groups:read",
  "groups:write",
  "policy:read",
  "policy:write",
  "usage:read",
  "ai:verify-actor",
  "backup:read",
  "backup:run",
  "audit:read",
] as const;
export type MachineAction = (typeof MACHINE_ACTIONS)[number];

/**
 * The actions each kind of key may hold. A policy writer can change settings only within its key's scope.
 * Account administration and team creation require an instance key. Groups and matching waiting requests to one account
 * require a key of the exact team.
 */
export const ACTIONS_BY_SCOPE: Record<MachineScopeKind, readonly MachineAction[]> = {
  instance: MACHINE_ACTIONS.filter((action) => action !== "groups:read" && action !== "groups:write" && action !== "members:match"),
  team: [
    "members:read",
    "members:match",
    "members:write",
    "groups:read",
    "groups:write",
    "policy:read",
    "policy:write",
    "usage:read",
    "backup:read",
    "backup:run",
    "audit:read",
  ],
  account: ["accounts:identity-check", "policy:read", "policy:write", "usage:read", "backup:read", "backup:run", "audit:read"],
};

/** The kinds of resource each action addresses. */
export const RESOURCES_BY_ACTION: Record<MachineAction, readonly MachineScopeKind[]> = {
  "accounts:read": ["instance"],
  "accounts:write": ["instance"],
  "accounts:identity-check": ["account"],
  "teams:write": ["instance"],
  "members:read": ["team"],
  "members:match": ["team"],
  "members:write": ["team"],
  "groups:read": ["team"],
  "groups:write": ["team"],
  "policy:read": ["instance", "team", "account"],
  "policy:write": ["instance", "team", "account"],
  "usage:read": ["instance", "team", "account"],
  "ai:verify-actor": ["instance"],
  "backup:read": ["instance", "team", "account"],
  "backup:run": ["instance", "team", "account"],
  "audit:read": ["instance", "team", "account"],
};

/** What a call addresses: the instance, a team or an account. */
export type MachineResource = { kind: "instance" } | { kind: "team" | "account"; id: string };

export interface MachineKeyScope {
  kind: MachineScopeKind;
  id: string | null;
}

/** Whether a key with this scope may reach this resource: an instance key reaches all, others only themselves. */
export function scopeReaches(scope: MachineKeyScope, resource: MachineResource): boolean {
  if (scope.kind === "instance") return true;
  return resource.kind === scope.kind && resource.id === scope.id;
}

export const resourceId = (resource: MachineResource): string | null => (resource.kind === "instance" ? null : resource.id);
