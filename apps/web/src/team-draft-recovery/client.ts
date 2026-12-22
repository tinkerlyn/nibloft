import { ApiError } from "../lib/api";
import { retryDeadline } from "../lib/client-policy";
import { authorizationGeneration, checkAuthorization, subscribeAuthorizationFence } from "../lib/offline-authorization";
import { isOfflineDataPaused, subscribeToOfflinePause } from "../lib/offline";
import { hasPendingSignOut, subscribeToSignOut } from "../lib/session-actions";
import { sessionChanging, sessionStamp, stableSession, subscribeToSessionChange } from "../lib/session-change";

export interface RecoveryScope {
  readonly instanceId: string;
  readonly teamId: string;
  readonly workspaceId: string;
  readonly scopeId: string;
}

export interface DraftBinding extends RecoveryScope {
  readonly draftRef: string;
}

export type Decision = "approved" | "denied";
export type DecisionState = Decision | "pending";
export interface ReviewRequest {
  requestId: string;
  accountName: string;
  workspaceName: string;
  createdAt: string;
}

const uuid = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export const recoveryId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 64;
const record = (value: unknown) => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});
export const recoveryUnavailable = () => new ApiError(403, "draft_recovery_unavailable", "");

export function draftTuple(scope: DraftBinding): DraftBinding {
  const { instanceId, teamId, workspaceId, scopeId, draftRef } = scope;
  if (!recoveryId(instanceId) || !recoveryId(teamId) || !recoveryId(workspaceId) || !uuid(scopeId) || !uuid(draftRef)) {
    throw recoveryUnavailable();
  }
  return { instanceId, teamId, workspaceId, scopeId, draftRef };
}
export function sameBinding(a: DraftBinding | undefined, b: DraftBinding) {
  return a?.draftRef === b.draftRef && a.scopeId === b.scopeId && a.workspaceId === b.workspaceId && a.teamId === b.teamId && a.instanceId === b.instanceId;
}

const prefix = "/api/auth/draft-recovery";
const mePath = "/api/auth/me?offline-access=1";
const cooldowns = new Map<string, number>();
const cooldownKey = (path: string) => `nibloft-recovery-retry:${path}`;

function cooldown(path: string) {
  let wait = cooldowns.get(path) ?? 0;
  try {
    const saved = Number(localStorage.getItem(cooldownKey(path)));
    if (Number.isFinite(saved)) wait = Math.max(wait, saved);
  } catch {
    // The active tab can still honor the deadline.
  }
  return wait;
}

function rememberCooldown(path: string, deadline: number) {
  const until = Math.max(cooldown(path), deadline);
  cooldowns.set(path, until);
  try {
    localStorage.setItem(cooldownKey(path), String(until));
  } catch {
    // The active tab can still honor the deadline.
  }
  return until;
}

async function liveJson(path: string, signal: AbortSignal, body?: object): Promise<unknown> {
  const retryAt = cooldown(path);
  if (retryAt > Date.now()) throw new ApiError(429, "rate_limit", "", retryAt);
  const response = await fetch(path, {
    method: body ? "POST" : "GET",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal,
    ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  if (response.headers.has("x-nibloft-offline")) throw recoveryUnavailable();
  const data: unknown = await response.json().catch(() => undefined);
  if (response.status === 429) {
    const deadline = retryDeadline(response.headers.get("retry-after"), record(data).retryAfterSeconds);
    throw new ApiError(429, "rate_limit", "", rememberCooldown(path, deadline ?? Date.now() + 60_000));
  }
  if (!response.ok) throw new ApiError(response.status, "draft_recovery_unavailable", "");
  // Only accept the recovery contract from a live instance.
  if (body && !/\bno-store\b/i.test(response.headers.get("cache-control") ?? "")) throw recoveryUnavailable();
  return data;
}

/** All actions are fenced by the browser session. Only the server can authorize a matching account or current owner. */
export async function withRecoverySession<T>(
  accountId: string,
  abort: AbortSignal,
  work: (session: ReturnType<typeof recoverySession>) => Promise<T>,
): Promise<T> {
  let result!: T;
  const interrupted = new AbortController();
  const signal = AbortSignal.any([abort, interrupted.signal, AbortSignal.timeout(10_000)]);
  const session = recoverySession(accountId, signal);
  const cancel = () => interrupted.abort();
  const hidden = () => {
    if (document.visibilityState === "hidden") cancel();
  };
  const stop = [subscribeToSessionChange(cancel), subscribeToSignOut(cancel), subscribeToOfflinePause(cancel), subscribeAuthorizationFence(cancel)];
  document.addEventListener("visibilitychange", hidden);
  window.addEventListener("offline", cancel);
  window.addEventListener("pagehide", cancel);
  try {
    await stableSession(async () => {
      await session.verify();
      result = await work(session);
      session.assertCurrent();
    }, signal);
    return result;
  } finally {
    stop.forEach((unsubscribe) => unsubscribe());
    document.removeEventListener("visibilitychange", hidden);
    window.removeEventListener("offline", cancel);
    window.removeEventListener("pagehide", cancel);
  }
}

function recoverySession(accountId: string, signal: AbortSignal) {
  checkAuthorization();
  const stamp = sessionStamp();
  const generation = authorizationGeneration();
  const origin = location.origin;
  const assertCurrent = () => {
    checkAuthorization();
    if (
      signal.aborted ||
      !navigator.onLine ||
      document.visibilityState === "hidden" ||
      hasPendingSignOut() ||
      isOfflineDataPaused() ||
      sessionChanging() ||
      sessionStamp() !== stamp ||
      authorizationGeneration() !== generation ||
      location.origin !== origin
    )
      throw recoveryUnavailable();
  };
  const verify = async () => {
    assertCurrent();
    const principal = record(record(await liveJson(mePath, signal)).user);
    assertCurrent();
    if (principal.id !== accountId || (principal.role !== "member" && principal.role !== "admin")) throw recoveryUnavailable();
  };
  const post = async (action: string, body: object) => {
    assertCurrent();
    const data = record(await liveJson(`${prefix}/${action}`, signal, body));
    assertCurrent();
    return data;
  };

  return {
    signal,
    assertCurrent,
    verify,
    async scope(workspaceId: string): Promise<RecoveryScope> {
      const data = await post("scope", { workspaceId });
      const { instanceId, teamId, scopeId } = data;
      if (!recoveryId(instanceId) || !recoveryId(teamId) || !uuid(scopeId) || data.workspaceId !== workspaceId) throw recoveryUnavailable();
      return { instanceId, teamId, workspaceId, scopeId };
    },
    async request(binding: DraftBinding) {
      const data = await post("request", draftTuple(binding));
      if (!uuid(data.requestId)) throw recoveryUnavailable();
    },
    async check(binding: DraftBinding): Promise<DecisionState> {
      const { state } = await post("check", draftTuple(binding));
      if (state !== "pending" && state !== "approved" && state !== "denied") throw recoveryUnavailable();
      return state;
    },
    async review(teamId: string, after?: string) {
      const { requests, next } = await post("review", { teamId, ...(after ? { after } : {}) });
      if (!Array.isArray(requests) || (next !== null && !uuid(next))) throw recoveryUnavailable();
      const rows = requests.map((value): ReviewRequest => {
        const { requestId, accountName, workspaceName, createdAt } = record(value);
        if (
          !uuid(requestId) ||
          typeof accountName !== "string" ||
          typeof workspaceName !== "string" ||
          typeof createdAt !== "string" ||
          !Number.isFinite(Date.parse(createdAt))
        )
          throw recoveryUnavailable();
        return { requestId, accountName, workspaceName, createdAt };
      });
      // Review isn't bound to a claimant ID. Reject a result if the cookie switched while it was in flight.
      await verify();
      return { rows, next };
    },
    async decide(teamId: string, requestId: string, decision: Decision) {
      const { state } = await post("decide", { teamId, requestId, decision });
      if (state !== decision) throw recoveryUnavailable();
    },
  };
}
