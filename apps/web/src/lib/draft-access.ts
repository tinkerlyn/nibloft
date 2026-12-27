import { atLeast, type PageDetail } from "@nibloft/shared";
import { apiWithSource, ApiError, checkStorageRetry, readAhead } from "./api";
import { answersNameAccount, refreshClientPolicy, renewClientPolicy } from "./client-policy";
import {
  authorizedPageWorkspace,
  checkAuthorization,
  hasAuthorizationSession,
  hasPageAccessLoss,
  hasPageEditLoss,
  hasWorkspaceAccessLoss,
  lockGeneration,
  mayUseLegacyPage,
  pageAuthorization,
  resourceGeneration,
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

/**
 * A fresh matching cookie, policy and resource grant must all survive this check.
 *
 * "together", for the editor's connection: one read of the page says who is signed in and what they may do with it, and
 * the policies that no longer count are asked for beside it. Where the server doesn't name the account, each waits for
 * the one before.
 *
 * `unseen`, for a page loaded ahead: as long as it holds, a refusal is only thrown (`readAhead` in api.ts). The policies
 * are asked for after the page then, and only if the person may see it.
 */
export async function verifyDraftAccess(
  accountId: string,
  pageId: string,
  editing: boolean,
  signal?: AbortSignal,
  refresh: boolean | "together" = true,
  unseen?: () => boolean,
) {
  const requestSignal = AbortSignal.any([AbortSignal.timeout(8_000), ...(signal ? [signal] : [])]);
  const stamp = sessionStamp();
  const generation = resourceGeneration(pageId);
  const current = () => {
    checkAuthorization();
    return !requestSignal.aborted && stamp === sessionStamp() && generation === resourceGeneration(pageId);
  };
  const together = refresh === "together" && answersNameAccount();
  if (unseen && !together) throw draftAccessError();
  const renew = () => (together ? renewClientPolicy(authorizedPageWorkspace(pageId)) : undefined);
  const policies = unseen ? undefined : renew();
  if (!together) {
    const session = await apiWithSource<{ user: { id: string } }>("/auth/me", requestSignal);
    if (!current() || session.fromOffline || session.data.user.id !== accountId) throw draftAccessError();
    if (refresh) await refreshClientPolicy();
    if (!current()) throw draftAccessError();
  }
  const locks = lockGeneration(pageId);
  const read = () => apiWithSource<{ page: PageDetail }>(`/pages/${encodeURIComponent(pageId)}?offline-access=1`, requestSignal);
  const result = await (unseen ? readAhead(unseen, read) : read());
  await (unseen ? renew() : policies);
  if (together && result.account && result.account !== accountId) throw draftAccessError();
  const page = result.data.page;
  if (!current() || result.fromOffline || page?.id !== pageId || !page.workspaceId || (editing && (page.locked !== false || !atLeast(page.role, "editor")))) {
    throw draftAccessError();
  }
  const canWrite = atLeast(page.role, "editor");
  const stillCurrent = (editing?: boolean) => current() && (!editing || locks === lockGeneration(pageId));
  const again = !together && !!refresh;
  if (!(await admitPage(pageId, page.workspaceId, canWrite && !page.locked, stillCurrent, result.account ?? null, again, canWrite && page.locked))) {
    throw draftAccessError();
  }
  return page;
}

/** A live read of the page that files are about to go into: only someone who can edit it now may add them. */
export async function verifyUploadPage(pageId: string, workspaceId?: string) {
  const {
    data: { page },
    fromOffline,
  } = await apiWithSource<{ page: PageDetail }>(`/pages/${encodeURIComponent(pageId)}`);
  if (
    fromOffline ||
    page?.id !== pageId ||
    !page.workspaceId ||
    (workspaceId !== undefined && page.workspaceId !== workspaceId) ||
    !atLeast(page.role, "editor")
  ) {
    throw draftAccessError();
  }
  return page;
}

/**
 * Wait for this before a new page's PDF that storage refused is sent again. Throws, with nothing sent, unless the policy
 * was read now and the person may still add the page: a page or database can be shared with them without its space.
 */
export async function checkFilePageRetry(destination: { workspaceId: string; parentId?: string } | { databaseId: string }) {
  const pageId = "databaseId" in destination ? destination.databaseId : destination.parentId;
  if (!pageId) return checkStorageRetry("workspaceId" in destination ? destination.workspaceId : undefined);
  const workspaceId = "databaseId" in destination ? (authorizedPageWorkspace(pageId) ?? (await verifyUploadPage(pageId)).workspaceId) : destination.workspaceId;
  await checkStorageRetry(workspaceId, true);
  // Last, so that the page's own access is the newest answer when the file is sent.
  await verifyUploadPage(pageId, workspaceId);
}
