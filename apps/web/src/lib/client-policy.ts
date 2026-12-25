import { useEffect, useSyncExternalStore } from "react";
import { accountManagementDestination, t, type MemberStorage } from "@nibloft/shared";
import { supportsExternalAccountManagement } from "./desktop";
import {
  acceptAuthorization,
  accountAuthorization,
  authorizationClock,
  authorizationContinuity,
  beginAuthorization,
  checkAuthorization,
  endAuthorization,
  subscribeAuthorization,
  workspaceAuthorization,
  workspaceDenialVersion,
} from "./offline-authorization";
import { forgetServerIdentity } from "./server-identity";
import { sessionStamp } from "./session-change";
import { storageLimitMessage } from "./storage-limit";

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

/** `reason` is the one a storage refusal can carry (docs/CLIENT-POLICY.md). */
export function policyMessage(code: string, reason?: unknown) {
  if (code === "storage_limit") return storageLimitMessage(reason);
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
  /** The server has teams, whether or not this person is in one. */
  teams?: boolean;
}

/** The person's figures, or "checking" while the ones shown are being read again. */
export type MemberStorageView = MemberStorage | "checking";

interface Scope {
  workspaceId?: string;
  snapshot?: PolicySnapshot;
  /** Only while they are shown (`storageViews`), and never kept apart from this tab's memory. */
  memberStorage?: MemberStorageView;
  storageViews?: number;
  /** Counts what can have changed the figures: a read that began before the last change can't bring them back. */
  storageChange?: number;
  unsupported?: boolean;
  /** Replaced by each read that got an answer, so a caller can tell a new answer from an interrupted read. */
  answered?: object;
  pluginRead?: "current" | "legacy" | "unavailable";
  pluginVersion?: object;
  pluginChecked?: object;
  pluginRefusals?: Set<string>;
  request?: { controller: AbortController; done: Promise<void>; storageChange?: number };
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
  scope.memberStorage = undefined;
  scope.unsupported = undefined;
  scope.answered = undefined;
  scope.pluginRead = undefined;
  scope.pluginVersion = undefined;
  scope.pluginChecked = undefined;
  scope.pluginRefusals = undefined;
}

/** The app came back to the foreground: what was read before no longer counts. */
export function cancelClientPolicyReads() {
  for (const scope of scopes()) {
    cancelScopeRead(scope);
    withdrawStorage(scope);
  }
}

/** The figures may have changed. The ones shown go at once, until a read that begins after this. */
function withdrawStorage(scope: Scope) {
  scope.storageChange = (scope.storageChange ?? 0) + 1;
  if (!scope.memberStorage || scope.memberStorage === "checking") return;
  scope.memberStorage = "checking";
  notify();
}

/** Nothing current is known, for example offline: no figures rather than old ones. */
function dropStorage(scope: Scope) {
  if (!scope.memberStorage) return;
  scope.memberStorage = undefined;
  notify();
}

export function endPolicySession(confirmedLoss = false) {
  // The next session can be on another server at the same address.
  forgetServerIdentity();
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

/** The caller's own part, or undefined where the server says nothing or something this version can't read. */
function ownStorage(value: unknown): MemberStorage | undefined {
  if (!value || typeof value !== "object") return;
  const { allocationBytes, usedBytes, reservedBytes, availableBytes } = value as Partial<MemberStorage>;
  const isSize = (size: unknown): size is number => Number.isSafeInteger(size) && (size as number) >= 0;
  if (!isSize(usedBytes) || !isSize(reservedBytes)) return;
  if ((allocationBytes !== null && !isSize(allocationBytes)) || (availableBytes !== null && !isSize(availableBytes))) return;
  return { allocationBytes, usedBytes, reservedBytes, availableBytes };
}

function isSnapshot(data: unknown): data is PolicySnapshot & { memberStorage?: unknown } {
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
  if (!owner?.live || owner.guest || !navigator.onLine) {
    dropStorage(scope);
    return Promise.resolve();
  }
  if (scope.request && !replace) return scope.request.done;
  scope.request?.controller.abort();
  const { storageChange } = scope;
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
    let read = false;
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
        scope.answered = {};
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
      const { memberStorage, ...snapshot } = data;
      scope.snapshot = snapshot;
      if (scope.workspaceId && scope.storageViews && scope.storageChange === storageChange) scope.memberStorage = ownStorage(memberStorage);
      read = true;
      scope.unsupported = false;
      scope.answered = {};
      if (scope.snapshot) acceptAuthorization(scope.workspaceId, { headers: response.headers, sent, received });
      if (scope === owner.account && scope.snapshot) setPluginDenial(owner, scope.snapshot.features.plugins === false);
      notify();
    } catch {
      // An interrupted refresh leaves the last advisory snapshot in this session, without the storage figures.
    } finally {
      if (isCurrent()) {
        scope.request = undefined;
        if (!read) dropStorage(scope);
      }
    }
  });
  scope.request = { controller, done, storageChange };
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

/** Whether the server has teams: without any, their settings are left out. */
export function serverHasTeams(accountId?: string) {
  const owner = currentSession();
  if (!owner?.live || (accountId !== undefined && owner.plugins.accountId !== accountId)) return false;
  return owner.account.snapshot?.teams === true;
}

export function useServerHasTeams(accountId: string) {
  return useSyncExternalStore(subscribeClientPolicy, () => serverHasTeams(accountId), () => false);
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
    scope.memberStorage = undefined;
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

/** Joins a read that began after the last change, or begins one. Only figures that are shown are worth a request. */
async function readStorage(scope: Scope) {
  const running = scope.request;
  if (running && running.storageChange !== scope.storageChange) await running.done;
  if (scope.storageViews && !scope.unsupported) await refreshScope(scope);
}

/**
 * Call after something that can change what the person stores: an upload, an import, a move, a permanent deletion. Which
 * spaces belong to the same team isn't known here, so all figures shown are read. Not for each refused stroke of a
 * drawing: a refusal changes nothing, and the notice about it reads the figures when it appears.
 */
export async function storageChanged() {
  const tracked = Array.from(workspaces.values(), ({ scope }) => scope);
  tracked.forEach(withdrawStorage);
  await Promise.all(tracked.filter((scope) => scope.storageViews).map(readStorage));
}

/**
 * Reads one policy anew when a person retries what storage refused: that of the space, or their own without one. Only
 * "ready" allows the retry. "denied" means that the session or the space is gone, "unreachable" that nothing current is
 * known. The figures are advice, so a space that still looks full is "ready" too: the server decides. `ofPage` is for a
 * retry that also checks its page afterwards: the page can be shared with someone who can't read its space.
 */
export async function recheckStorage(workspaceId?: string, ofPage = false): Promise<"ready" | "denied" | "unreachable"> {
  const owner = currentSession();
  if (!navigator.onLine) return "unreachable";
  // Another tab changed the session, and this one hasn't been told yet.
  if (session && !owner) return "denied";
  // Guests have no policy to read, and the request itself is refused without a session.
  if (!owner || owner.guest) return "ready";
  if (!owner.live) return "unreachable";
  const access = () => (workspaceId ? workspaceAuthorization(workspaceId) : accountAuthorization());
  const known = access();
  if (ofPage && known === "unavailable") return "ready";
  let { account: scope } = owner;
  if (workspaceId) {
    const entry = workspaces.get(workspaceId) ?? { scope: { workspaceId }, views: 0 };
    workspaces.set(workspaceId, entry);
    ({ scope } = entry);
  }
  const before = scope.answered;
  withdrawStorage(scope);
  // A read already on its way began before this request, so it doesn't count.
  void refreshScope(scope, true);
  // Another refusal can replace this read with a newer one.
  while (currentSession() === owner && scope.request) await scope.request.done;
  if (currentSession() !== owner) return "denied";
  // Not a loss: the first answer about a space of which the person only has the page.
  if (ofPage && known === "unknown" && access() === "unavailable") return "ready";
  if (["locked", "unavailable"].includes(access())) return "denied";
  return scope.answered && scope.answered !== before ? "ready" : "unreachable";
}

/** While the figures are shown: reads them when they appear and when the person comes back to the window. */
export function watchMemberStorage(workspaceId: string) {
  const known = workspaces.get(workspaceId)?.scope;
  // A read already on its way is recent enough, unless something changed since it began (readStorage).
  if (known && !known.request) withdrawStorage(known);
  const release = trackWorkspacePolicy(workspaceId);
  const { scope } = workspaces.get(workspaceId)!;
  scope.storageViews = (scope.storageViews ?? 0) + 1;
  void readStorage(scope);
  const onFocus = () => {
    if (document.visibilityState !== "visible") return;
    withdrawStorage(scope);
    void readStorage(scope);
  };
  window.addEventListener("focus", onFocus);
  return () => {
    window.removeEventListener("focus", onFocus);
    scope.storageViews = (scope.storageViews ?? 1) - 1;
    if (!scope.storageViews) scope.memberStorage = undefined;
    release();
  };
}

/** Undefined where nothing can be said: no allocations in the team, no team, an older server, offline or locked. */
export function memberStorage(workspaceId?: string | null): MemberStorageView | undefined {
  const owner = currentSession();
  if (!workspaceId || !owner?.live || owner.guest || !navigator.onLine) return;
  if (["locked", "unavailable"].includes(workspaceAuthorization(workspaceId))) return;
  return workspaces.get(workspaceId)?.scope.memberStorage;
}

function subscribeMemberStorage(listen: () => void) {
  const stop = [subscribeClientPolicy(listen), subscribeAuthorization(listen)];
  return () => stop.forEach((unsubscribe) => unsubscribe());
}

export function useMemberStorage(workspaceId?: string | null) {
  useEffect(() => (workspaceId ? watchMemberStorage(workspaceId) : undefined), [workspaceId]);
  return useSyncExternalStore(
    subscribeMemberStorage,
    () => memberStorage(workspaceId),
    () => undefined,
  );
}

/**
 * Why storage was refused. The server gives a reason only to people who may see the owner's totals, and one kept with a
 * draft can outlive that access: then the general message is shown.
 */
export function useStorageLimitMessage(workspaceId: string | null | undefined, reason: unknown) {
  const isHidden = () => !!workspaceId && (workspacePolicy(workspaceId)?.storage === null || workspaceAuthorization(workspaceId) === "unavailable");
  const hidden = useSyncExternalStore(subscribeMemberStorage, isHidden, isHidden);
  return storageLimitMessage(hidden ? undefined : reason);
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
    for (const scope of targets) {
      if (!visible.includes(scope)) continue;
      if (code === "storage_limit") withdrawStorage(scope);
      void refreshScope(scope, true);
    }
    if (["public_links_off", "public_forms_off", "guests_off"].includes(code)) void recheckAccess();
  };
}
