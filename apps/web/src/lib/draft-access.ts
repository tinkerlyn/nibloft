import { atLeast, type PageDetail } from "@nibloft/shared";
import { apiWithSource, ApiError } from "./api";
import { refreshClientPolicy } from "./client-policy";
import {
  authorizationGeneration,
  authorizedPageWorkspace,
  checkAuthorization,
  hasAuthorizationSession,
  hasPageAccessLoss,
  hasPageEditLoss,
  hasWorkspaceAccessLoss,
  mayUseLegacyPage,
  pageAuthorization,
} from "./offline-authorization";
import { offlineAccessMessage } from "./offline-access-message";
import { admitPage } from "./resource-authorization";
import { sessionStamp } from "./session-change";

export const draftAccessError = () => new ApiError(403, "offline_access_locked", offlineAccessMessage());

export function mayUseDraft(pageId: string, editing = true, databaseId?: string) {
  if (!hasAuthorizationSession()) return true;
  checkAuthorization();
  if (!hasAuthorizationSession() || hasPageAccessLoss(pageId) || (editing && hasPageEditLoss(pageId))) return false;
  if (authorizedPageWorkspace(pageId)) return pageAuthorization(pageId, editing);
  const workspaceId = databaseId && authorizedPageWorkspace(databaseId);
  if (workspaceId && hasWorkspaceAccessLoss(workspaceId)) return false;
  return mayUseLegacyPage(pageId, workspaceId) || (!!databaseId && pageAuthorization(databaseId, editing));
}

/** A fresh matching cookie, policy and resource grant must all survive this check. */
export async function verifyDraftAccess(accountId: string, pageId: string, editing: boolean, signal?: AbortSignal, refresh = true) {
  const requestSignal = AbortSignal.any([AbortSignal.timeout(8_000), ...(signal ? [signal] : [])]);
  const stamp = sessionStamp();
  const generation = authorizationGeneration();
  const current = () => {
    checkAuthorization();
    return !requestSignal.aborted && stamp === sessionStamp() && generation === authorizationGeneration();
  };
  const session = await apiWithSource<{ user: { id: string } }>("/auth/me", requestSignal);
  if (!current() || session.fromOffline || session.data.user.id !== accountId) throw draftAccessError();
  if (refresh) await refreshClientPolicy();
  if (!current()) throw draftAccessError();
  const result = await apiWithSource<{ page: PageDetail }>(`/pages/${encodeURIComponent(pageId)}?offline-access=1`, requestSignal);
  const page = result.data.page;
  if (!current() || result.fromOffline || page?.id !== pageId || !page.workspaceId || (editing && (page.locked !== false || !atLeast(page.role, "editor")))) {
    throw draftAccessError();
  }
  if (!(await admitPage(pageId, page.workspaceId, atLeast(page.role, "editor") && !page.locked, current, refresh))) throw draftAccessError();
  return page;
}
