import { useEffect, useSyncExternalStore } from "react";
import { accountManagementDestination, t } from "@nibloft/shared";
import { supportsExternalAccountManagement } from "./desktop";
import {
  acceptAuthorization,
  authorizationClock,
  authorizationContinuity,
  beginAuthorization,
  checkAuthorization,
  endAuthorization,
  workspaceAuthorization,
  workspaceDenialVersion,
} from "./offline-authorization";
import { sessionStamp } from "./session-change";

const messages = {
  policy_revision_conflict: "policy.revisionConflict",
  storage_limit: "policy.storageLimit",
  public_links_off: "policy.publicLinksOff",
  public_forms_off: "policy.publicFormsOff",
  guests_off: "policy.guestsOff",
  plugins_off: "policy.pluginsOff",
  api_off: "policy.apiOff",
  mcp_off: "policy.mcpOff",
  ai_off: "policy.aiOff",
  too_many_requests: "policy.rateLimited",
  daily_limit: "policy.dailyLimit",
} as const;

export function policyMessage(code: string) {
  return Object.hasOwn(messages, code) ? t(messages[code as keyof typeof messages]) : undefined;
}

export function retryDeadline(header: string | null, seconds: unknown, now = Date.now()) {
  const fromHeader = header === null ? NaN : /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  const fromBody = typeof seconds === "number" && seconds >= 0 ? now + seconds * 1000 : NaN;
  const valid = [fromHeader, fromBody].filter(Number.isFinite);
  return valid.length ? Math.max(now, ...valid) : undefined;
}

interface PolicySnapshot {
  revision: number;
  instanceRevision: number;
  limits: Partial<Record<string, number>>;
  features: Partial<Record<"publicLinks" | "publicForms" | "guests" | "plugins" | "api" | "mcp" | "ai", boolean>>;
  storage: { usedBytes: number; reservedBytes: number } | null;
  pluginAllowlist?: string[];
  accountManagementUrl?: unknown;
}

interface Scope {
  workspaceId?: string;
  snapshot?: PolicySnapshot;
  unsupported?: boolean;
  pluginRead?: "current" | "legacy" | "unavailable";
  pluginVersion?: object;
  pluginChecked?: object;
  pluginRefusals?: Set<string>;
  request?: { controller: AbortController; done: Promise<void> };
}

const workspaces = new Map<string, { scope: Scope; views: number }>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listen) => listen());
export const subscribeClientPolicy = (listen: () => void) => {
  listeners.add(listen);
  return () => listeners.delete(listen);
};
interface PluginPolicy {
  accountId: string;
  denied: boolean;
  generation: number;
}

let pluginGeneration = 0;
let session: { stamp: string; guest: boolean; live: boolean; account: Scope; plugins: PluginPolicy } | undefined;
let sessionLost = () => {};
let recheckAccess: () => void | Promise<void> = () => {};
let verifyPrincipal: (accountId: string) => Promise<boolean | undefined> = async () => true;
const currentSession = () => (session?.stamp === sessionStamp() ? session : undefined);
const scopes = () => (session && !session.guest ? [session.account, ...Array.from(workspaces.values(), ({ scope }) => scope)] : []);

const denialKey = (accountId: string) => `nibloft-plugin-denial:${accountId}`;

function rememberedPluginDenial(accountId: string): boolean {
  try {
    return localStorage.getItem(denialKey(accountId)) === "1";
  } catch {
    return false;
  }
}

function setPluginDenial(owner: NonNullable<typeof session>, denied: boolean) {
  const { accountId } = owner.plugins;
  try {
    if (denied) localStorage.setItem(denialKey(accountId), "1");
    else localStorage.removeItem(denialKey(accountId));
  } catch {
    // Keep enforcing the denial in this tab when browser storage is unavailable.
  }
  if (owner.plugins.denied === denied) return;
  owner.plugins = { accountId, denied, generation: ++pluginGeneration };
  notify();
}

export const pluginPolicy = () => currentSession()?.plugins;
export const pluginPolicySession = () => currentSession();

/** A tab can learn about a refusal before another tab makes its next plugin request. */
export function observePluginDenial(event: StorageEvent) {
  const owner = currentSession();
  if (!owner || event.key !== denialKey(owner.plugins.accountId)) return;
  if (event.newValue === "1" && rememberedPluginDenial(owner.plugins.accountId)) setPluginDenial(owner, true);
  if (event.newValue === null && owner.plugins.denied) void refreshScope(owner.account);
}

/** Some personal plugin routes can refuse only on the account or instance policy. */
export function personalPluginRefusal() {
  const owner = currentSession();
  return () => {
    if (owner && currentSession() === owner) setPluginDenial(owner, true);
  };
}

/** Guests and older servers can establish availability with a live plugin list. */
export function acceptPluginList(policy: PluginPolicy | undefined) {
  const owner = currentSession();
  if (owner && owner.plugins === policy && (owner.guest || owner.account.unsupported)) {
    setPluginDenial(owner, false);
  }
}

export function watchPolicyAccess(onSessionLost: () => void, onRecheckAccess: () => void | Promise<void>, onVerifyPrincipal?: typeof verifyPrincipal) {
  sessionLost = onSessionLost;
  recheckAccess = onRecheckAccess;
  if (onVerifyPrincipal) verifyPrincipal = onVerifyPrincipal;
  return () => {
    sessionLost = recheckAccess = () => {};
    verifyPrincipal = async () => true;
  };
}

export async function matchPolicyPrincipal() {
  const owner = currentSession();
  if (!owner?.live) return false;
  const matches = await verifyPrincipal(owner.plugins.accountId);
  if (owner !== currentSession()) return false;
  if (matches === false) {
    endPolicySession(true);
    sessionLost();
  }
  return matches === true;
}

function cancelScopeRead(scope: Scope) {
  scope.request?.controller.abort();
  scope.request = undefined;
}

function clearScope(scope: Scope) {
  cancelScopeRead(scope);
  scope.snapshot = undefined;
  scope.unsupported = undefined;
  scope.pluginRead = undefined;
  scope.pluginVersion = undefined;
  scope.pluginChecked = undefined;
  scope.pluginRefusals = undefined;
}

export function cancelClientPolicyReads() {
  scopes().forEach(cancelScopeRead);
}

export function endPolicySession(confirmedLoss = false) {
  scopes().forEach(clearScope);
  for (const [id, workspace] of workspaces) if (!workspace.views) workspaces.delete(id);
  session = undefined;
  endAuthorization(confirmedLoss);
  notify();
}

export function startPolicySession(accountId: string, guest: boolean, fromOffline = false) {
  const current = currentSession();
  if (current?.plugins.accountId === accountId && current.guest === guest) {
    if (!fromOffline) {
      const recovered = !current.live;
      current.live = true;
      beginAuthorization(accountId, guest, false);
      if (recovered) void refreshClientPolicy();
    }
    return;
  }
  endPolicySession();
  session = {
    stamp: sessionStamp(),
    guest,
    live: !fromOffline,
    account: {},
    plugins: { accountId, denied: rememberedPluginDenial(accountId), generation: ++pluginGeneration },
  };
  beginAuthorization(accountId, guest, fromOffline);
  notify();
  if (!fromOffline) void refreshClientPolicy();
}

function isSnapshot(data: unknown): data is PolicySnapshot {
  if (!data || typeof data !== "object") return false;
  const value = data as Partial<PolicySnapshot>;
  return (
    Number.isInteger(value.revision) &&
    Number.isInteger(value.instanceRevision) &&
    !!value.features &&
    typeof value.features === "object" &&
    !Array.isArray(value.features) &&
    !!value.limits &&
    typeof value.limits === "object" &&
    !Array.isArray(value.limits) &&
    (value.pluginAllowlist === undefined || (Array.isArray(value.pluginAllowlist) && value.pluginAllowlist.every((id) => typeof id === "string"))) &&
    (value.storage === null || (Number.isFinite(value.storage?.usedBytes) && Number.isFinite(value.storage?.reservedBytes)))
  );
}

function refreshScope(scope: Scope, replace = false): Promise<void> {
  const owner = currentSession();
  if (!owner?.live || owner.guest || !navigator.onLine) return Promise.resolve();
  if (scope.request && !replace) return scope.request.done;
  scope.request?.controller.abort();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]);
  const continuity = authorizationContinuity();
  checkAuthorization();
  const denialVersion = workspaceDenialVersion(scope.workspaceId);
  const isCurrent = () => currentSession() === owner && scope.request?.controller === controller;
  const applicable = () => {
    checkAuthorization();
    return isCurrent() && !signal.aborted && continuity === authorizationContinuity();
  };
  const path = scope.workspaceId ? `/api/auth/workspaces/${encodeURIComponent(scope.workspaceId)}/policy` : "/api/auth/me/policy";
  const done = Promise.resolve().then(async () => {
    const sent = authorizationClock();
    try {
      if (controller.signal.aborted) return;
      const response = await fetch(path, {
        credentials: "same-origin",
        cache: "no-store",
        signal,
      });
      const received = authorizationClock();
      if (!applicable() || response.headers.has("x-nibloft-offline")) return;
      if (response.status === 401) {
        endPolicySession(true);
        sessionLost();
        return;
      }
      const unsupported = [403, 404, 405].includes(response.status);
      if (!response.ok && !unsupported) return;
      if (!(await matchPolicyPrincipal()) || !applicable()) return;
      if (scope.workspaceId && owner.account.request) await owner.account.request.done;
      if (!applicable()) return;
      if (unsupported) {
        // A missing policy endpoint can also be from an older server or a page-only share.
        const hadWorkspacePolicy = !!scope.workspaceId && !!scope.snapshot;
        const denied = !!scope.workspaceId && (hadWorkspacePolicy || !!owner.account.snapshot) && response.status !== 405;
        if (!scope.workspaceId || denied || owner.account.unsupported || owner.account.snapshot) {
          acceptAuthorization(scope.workspaceId, denied ? "unavailable" : "unsupported");
        }
        scope.snapshot = undefined;
        scope.unsupported = true;
        if (scope.workspaceId) {
          const next = denied ? "unavailable" : owner.account.unsupported ? "legacy" : undefined;
          if (scope.pluginRead !== next) scope.pluginVersion = {};
          scope.pluginRead = next;
          scope.pluginChecked = {};
        }
        notify();
        if (hadWorkspacePolicy) void recheckAccess();
        return;
      }
      const data: unknown = await response.json().catch(() => undefined);
      if (!applicable() || denialVersion !== workspaceDenialVersion(scope.workspaceId)) return;
      if (!isSnapshot(data)) return;
      if (scope.workspaceId) {
        const previous = scope.snapshot;
        if (
          scope.pluginRead !== "current" ||
          previous?.features.plugins !== data.features.plugins ||
          JSON.stringify(previous?.pluginAllowlist) !== JSON.stringify(data.pluginAllowlist) ||
          scope.pluginRefusals?.size
        ) scope.pluginVersion = {};
        scope.pluginRead = "current";
        scope.pluginChecked = {};
        scope.pluginRefusals?.clear();
      }
      scope.snapshot = data;
      scope.unsupported = false;
      if (scope.snapshot) acceptAuthorization(scope.workspaceId, { headers: response.headers, sent, received });
      if (scope === owner.account && scope.snapshot) setPluginDenial(owner, scope.snapshot.features.plugins === false);
      notify();
    } catch {
      // An interrupted refresh leaves the last advisory snapshot in this session.
    } finally {
      if (isCurrent()) scope.request = undefined;
    }
  });
  scope.request = { controller, done };
  return done;
}

export async function refreshClientPolicy(replace = false) {
  await Promise.all(scopes().map((scope) => refreshScope(scope, replace)));
}

export function accountManagementUrl(accountId?: string) {
  const owner = currentSession();
  if (!owner?.live || owner.guest || (accountId !== undefined && owner.plugins.accountId !== accountId)) return;
  if (!owner.account.snapshot?.accountManagementUrl || !supportsExternalAccountManagement()) return;
  return accountManagementDestination(owner.account.snapshot.accountManagementUrl, window.location.href);
}

export function useAccountManagementUrl(accountId: string) {
  return useSyncExternalStore(subscribeClientPolicy, () => accountManagementUrl(accountId), () => undefined);
}

/** Returning from the system browser can restore focus without changing document visibility. */
export function watchAccountManagementFocus(refresh: () => void) {
  const onFocus = () => {
    if (document.visibilityState === "visible" && accountManagementUrl()) refresh();
  };
  window.addEventListener("focus", onFocus);
  return () => window.removeEventListener("focus", onFocus);
}

export async function waitForAccountPolicy() {
  const owner = currentSession();
  while (owner && currentSession() === owner && owner.account.request) await owner.account.request.done;
}

/** A reconnect may already be refreshing policy when the outbox starts checking its session. */
export async function waitForClientPolicy() {
  while (true) {
    const pending = scopes().flatMap((scope) => (scope.request ? [scope.request.done] : []));
    if (!pending.length) return;
    await Promise.all(pending);
  }
}

/** A background destination can need policy even when none of its views are mounted. */
export async function resolveWorkspacePolicy(workspaceId: string, refresh = false) {
  const owner = currentSession();
  if (!owner) return;
  if (owner.guest) {
    acceptAuthorization(workspaceId, "unsupported");
    return;
  }
  const existing = workspaces.get(workspaceId);
  const entry = existing ?? { scope: { workspaceId }, views: 0 };
  workspaces.set(workspaceId, entry);
  if (refresh || (!owner.account.unsupported && (!existing || ["unknown", "locked"].includes(workspaceAuthorization(workspaceId))))) {
    await refreshScope(entry.scope);
  }
}

export function trackWorkspacePolicy(workspaceId: string) {
  const existing = workspaces.get(workspaceId);
  const entry = existing ?? { scope: { workspaceId }, views: 0 };
  const firstView = entry.views++ === 0;
  workspaces.set(workspaceId, entry);
  if (firstView || !entry.scope.snapshot) void refreshScope(entry.scope);
  return () => {
    if (--entry.views) return;
    clearScope(entry.scope);
    workspaces.delete(workspaceId);
  };
}

export function workspacePolicy(workspaceId?: string | null) {
  return currentSession() && workspaceId ? workspaces.get(workspaceId)?.scope.snapshot : undefined;
}

/** Availability is advisory and belongs to a verified workspace, never to the focused team. */
export function workspacePluginDecision(workspaceId: string, pluginId: string): "allowed" | "denied" | "unknown" {
  const owner = currentSession();
  const scope = owner && workspaces.get(workspaceId)?.scope;
  if (scope?.pluginRead === "unavailable" || workspaceAuthorization(workspaceId) === "unavailable") return "denied";
  const snapshot = scope?.snapshot;
  if (scope?.pluginRefusals?.has(pluginId) || snapshot?.features.plugins === false || (snapshot?.pluginAllowlist && !snapshot.pluginAllowlist.includes(pluginId))) {
    return "denied";
  }
  if (!owner?.live || !navigator.onLine || workspaceAuthorization(workspaceId) === "locked") return "unknown";
  if (scope?.pluginRead === "current" || (owner.account.unsupported && !scope?.pluginRefusals?.size)) return "allowed";
  return "unknown";
}

export function workspacePluginVersion(workspaceId: string) {
  return workspaces.get(workspaceId)?.scope.pluginVersion;
}

export async function refreshWorkspacePluginDecision(workspaceId: string, pluginId: string) {
  const before = workspaces.get(workspaceId)?.scope.pluginChecked;
  await resolveWorkspacePolicy(workspaceId, true);
  const decision = workspacePluginDecision(workspaceId, pluginId);
  return decision === "allowed" && before === workspaces.get(workspaceId)?.scope.pluginChecked ? "unknown" : decision;
}

/** Reconnect needs a new plugin-policy read. Retain the previous snapshot's denials until then. */
export function suspendWorkspacePluginPolicies() {
  for (const { scope } of workspaces.values()) {
    cancelScopeRead(scope);
    if (scope.pluginRead === "current" || scope.pluginRead === "legacy") scope.pluginRead = undefined;
    scope.pluginVersion = {};
  }
  notify();
}

export function workspacePluginRefusal(workspaceId: string, pluginId: string) {
  const owner = currentSession();
  const scope = workspaces.get(workspaceId)?.scope;
  return () => {
    if (!scope || !owner || currentSession() !== owner || workspaces.get(workspaceId)?.scope !== scope) return;
    (scope.pluginRefusals ??= new Set()).add(pluginId);
    scope.pluginVersion = {};
    notify();
    void refreshScope(scope, true);
  };
}

export function useWorkspacePolicy(workspaceId?: string | null) {
  useEffect(() => (workspaceId ? trackWorkspacePolicy(workspaceId) : undefined), [workspaceId]);
  return useSyncExternalStore(
    subscribeClientPolicy,
    () => workspacePolicy(workspaceId),
    () => undefined,
  );
}

/** The reply belongs to these views and this cookie session, even if the user moves before it arrives. */
export function policyRequest() {
  const owner = currentSession();
  const targets = scopes();
  return (code: string, status: number) => {
    if (!owner || currentSession() !== owner) return;
    if (status === 401 && code === "unauthorized") {
      endPolicySession(true);
      sessionLost();
      return;
    }
    if (!policyMessage(code)) return;
    const visible = scopes();
    for (const scope of targets) if (visible.includes(scope)) void refreshScope(scope, true);
    if (["public_links_off", "public_forms_off", "guests_off"].includes(code)) void recheckAccess();
  };
}
