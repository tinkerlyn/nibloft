import { atLeast, t, type PageDetail } from "@nibloft/shared";
import { apiWithSource, ApiError } from "../lib/api";
import { refreshClientPolicy, refreshWorkspacePluginDecision, workspacePluginDecision } from "../lib/client-policy";
import { offlineAccessMessage } from "../lib/offline-access-message";
import { accountAuthorization, checkAuthorization, mayUnlockPage, pageAuthorization, workspaceAuthorization } from "../lib/offline-authorization";
import { recoveryUnavailable, withRecoverySession, type DraftBinding, type RecoveryScope } from "../team-draft-recovery/client";

export interface TimerDestination {
  accountId: string;
  databaseId: string;
  workspaceId: string;
}

const locked = () => new ApiError(403, "offline_access_locked", offlineAccessMessage());
const unavailable = () => new ApiError(404, "timer_destination_unavailable", offlineAccessMessage());

export function timerDestinationAccess(destination: TimerDestination) {
  checkAuthorization();
  const { databaseId, workspaceId } = destination;
  const offline = !navigator.onLine;
  return (
    workspaceAuthorization(workspaceId) !== "unavailable" &&
    (pageAuthorization(databaseId, true, offline, workspaceId) || (mayUnlockPage(databaseId) && pageAuthorization(databaseId, false, offline, workspaceId))) &&
    (!navigator.onLine || workspacePluginDecision(destination.workspaceId, "timer") === "allowed")
  );
}

export async function verifyTimerDestination(accountId: string, databaseId: string, workspaceId: string | undefined, signal: AbortSignal) {
  if (!navigator.onLine) throw locked();
  if (["locked", "unknown"].includes(accountAuthorization())) await refreshClientPolicy();
  signal.throwIfAborted();
  if (workspaceId) {
    const decision = await refreshWorkspacePluginDecision(workspaceId, "timer");
    if (workspaceAuthorization(workspaceId) === "unavailable") throw unavailable();
    if (decision === "denied") throw new ApiError(403, "plugins_off", t("policy.pluginsOff"));
    if (decision !== "allowed") throw locked();
  }
  const { data: principal, fromOffline: offlinePrincipal } = await apiWithSource<{ user: { id: string } }>("/auth/me?offline-access=1", signal);
  if (offlinePrincipal || principal.user?.id !== accountId) throw locked();
  const { data, fromOffline } = await apiWithSource<{ page: PageDetail }>(`/pages/${encodeURIComponent(databaseId)}?offline-access=1`, signal);
  const page = data.page;
  signal.throwIfAborted();
  if (fromOffline) throw locked();
  if (page?.id !== databaseId || page.kind !== "database" || !atLeast(page.role, "editor") || (workspaceId && workspaceId !== page.workspaceId)) {
    throw unavailable();
  }
  const destination = { accountId, databaseId, workspaceId: page.workspaceId };
  if (!workspaceId) {
    const decision = await refreshWorkspacePluginDecision(page.workspaceId, "timer");
    if (workspaceAuthorization(page.workspaceId) === "unavailable") throw unavailable();
    if (decision === "denied") throw new ApiError(403, "plugins_off", t("policy.pluginsOff"));
    if (decision !== "allowed") throw locked();
  }
  if (!timerDestinationAccess(destination)) throw locked();
  return destination;
}

export async function timerRecoveryScope(destination: TimerDestination, signal: AbortSignal): Promise<RecoveryScope | undefined> {
  try {
    return await withRecoverySession(destination.accountId, signal, (session) => session.scope(destination.workspaceId));
  } catch {
    // The timer can still log normally for personal workspaces and servers without recovery.
    return undefined;
  }
}

export function timerRecovery(accountId: string, binding: DraftBinding, action: "request" | "recover", signal: AbortSignal, release?: () => void) {
  return withRecoverySession(accountId, signal, async (session) => {
    if (action === "request") {
      await session.request(binding);
      return "requested";
    }
    if (!release) throw recoveryUnavailable();
    const result = await session.check(binding);
    if (result !== "approved") return result;
    session.assertCurrent();
    release();
    return "saved";
  });
}
