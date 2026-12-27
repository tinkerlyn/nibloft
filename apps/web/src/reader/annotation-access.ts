import type { FileInfo, PageBody, PageDetail } from "@nibloft/shared";
import { apiWithSource, ApiError } from "../lib/api";
import { answersNameAccount, refreshClientPolicy } from "../lib/client-policy";
import { hasPageAccessLoss } from "../lib/offline-authorization";
import { draftAccessError } from "../lib/draft-access";
import type { AnnotationDestination } from "./annotation-journal";
import { sessionChanging, sessionStamp } from "../lib/session-change";
import { readServerIdentity } from "../lib/server-identity";
import { observeAnnotationPdf } from "./annotation-recovery";

const attachmentInfoUrl = (id: string) => `/attachments/${encodeURIComponent(id)}/info?offline-access=1`;

async function live<T>(path: string, signal: AbortSignal, account?: string): Promise<T> {
  const result = await apiWithSource<T>(path, signal);
  if (result.fromOffline) throw new ApiError(0, "offline", "");
  if (account && result.account && result.account !== account) throw draftAccessError();
  return result.data;
}

/**
 * Whether this account may annotate this very file, from live answers only. Where the server names the account an answer
 * is for, the questions are asked together; what they say is still looked at one after the other, so the first that
 * says no decides. Otherwise each waits for the one before, as does what registers a recovery.
 */
export async function verifyAnnotationAccess(account: string, target: AnnotationDestination, signal: AbortSignal, registerRecovery = false) {
  const probe = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const stamp = sessionStamp();
  const checkAccount = async () => {
    const { user } = await live<{ user?: { id: string } }>("/auth/me?offline-access=1", probe);
    if (user?.id !== account || sessionChanging() || sessionStamp() !== stamp) throw draftAccessError();
  };
  const policies = () => refreshClientPolicy();
  const identity = () => readServerIdentity(probe, true);
  const file = () => live<FileInfo>(attachmentInfoUrl(target.attachmentId), probe, account);
  const together = !registerRecovery && answersNameAccount();
  const asked = together ? { policies: policies(), identity: identity(), file: file() } : undefined;
  // One that fails after another has said no has nobody left to tell.
  if (asked) void Promise.allSettled(Object.values(asked));
  await checkAccount();
  await (asked?.policies ?? policies());
  const instance = await (asked?.identity ?? identity());
  if (hasPageAccessLoss(target.pageId)) {
    const { page } = await live<{ page: PageDetail }>(`/pages/${encodeURIComponent(target.pageId)}?offline-access=1`, probe);
    if (page?.id !== target.pageId || page.workspaceId !== target.workspaceId) throw draftAccessError();
  }
  const info = await (asked?.file ?? file());
  if (registerRecovery && target.filePage) {
    const body = await live<PageBody>(`/pages/${encodeURIComponent(target.pageId)}/body?offline-access=1`, probe);
    if (body.pageType !== "file" || !("attachmentId" in body) || body.attachmentId !== target.attachmentId) throw draftAccessError();
  }
  await checkAccount();
  probe.throwIfAborted();
  if (instance && info.file?.id === target.attachmentId) observeAnnotationPdf(account, instance, info, registerRecovery);
  if (
    info.file?.id !== target.attachmentId ||
    info.page?.id !== target.pageId ||
    info.workspace?.id !== target.workspaceId ||
    info.file.sha256 !== target.sha
  ) {
    throw draftAccessError();
  }
  if (typeof info.permissions?.canAnnotate !== "boolean" || typeof info.permissions.canEditAll !== "boolean") throw draftAccessError();
  return { instance, permissions: info.permissions };
}
