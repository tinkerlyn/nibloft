import type { FileInfo, PageBody, PageDetail } from "@nibloft/shared";
import { apiWithSource, ApiError } from "../lib/api";
import { refreshClientPolicy } from "../lib/client-policy";
import { hasPageAccessLoss } from "../lib/offline-authorization";
import { draftAccessError } from "../lib/draft-access";
import type { AnnotationDestination } from "./annotation-journal";
import { sessionChanging, sessionStamp } from "../lib/session-change";
import { readServerIdentity } from "../lib/server-identity";
import { observeAnnotationPdf } from "./annotation-recovery";

const attachmentInfoUrl = (id: string) => `/attachments/${encodeURIComponent(id)}/info?offline-access=1`;

async function live<T>(path: string, signal: AbortSignal): Promise<T> {
  const result = await apiWithSource<T>(path, signal);
  if (result.fromOffline) throw new ApiError(0, "offline", "");
  return result.data;
}

export async function verifyAnnotationAccess(account: string, target: AnnotationDestination, signal: AbortSignal, registerRecovery = false) {
  const probe = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const stamp = sessionStamp();
  const checkAccount = async () => {
    const { user } = await live<{ user?: { id: string } }>("/auth/me?offline-access=1", probe);
    if (user?.id !== account || sessionChanging() || sessionStamp() !== stamp) throw draftAccessError();
  };
  await checkAccount();
  await refreshClientPolicy();
  const instance = await readServerIdentity(probe, true);
  if (hasPageAccessLoss(target.pageId)) {
    const { page } = await live<{ page: PageDetail }>(`/pages/${encodeURIComponent(target.pageId)}?offline-access=1`, probe);
    if (page?.id !== target.pageId || page.workspaceId !== target.workspaceId) throw draftAccessError();
  }
  const info = await live<FileInfo>(attachmentInfoUrl(target.attachmentId), probe);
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
