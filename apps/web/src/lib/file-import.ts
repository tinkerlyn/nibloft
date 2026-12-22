import { atLeast, SURFACE_IMPORT_SUFFIX, t, type FileImportJob, type FileImportStatus, type MessageKey, type PageDetail } from "@nibloft/shared";
import { api, apiWithSource, ApiError, beginApiOperation, isOnline } from "./api";
import { policyMessage } from "./client-policy";
import { draftAccessError } from "./draft-access";
import {
  accountAuthorization,
  hasAuthorizationSession,
  hasPageAccessLoss,
  hasPageEditLoss,
  subscribeAuthorizationFence,
  workspaceAuthorization,
} from "./offline-authorization";
import { sessionChanging, sessionStamp, subscribeToSessionChange } from "./session-change";

const surfaceArchive = (file: File) => file.name.toLowerCase().endsWith(SURFACE_IMPORT_SUFFIX);

export function fileImportSelectionError(files: File[]): MessageKey | undefined {
  if (files.some((file) => file.name.toLowerCase().endsWith(".json") && !surfaceArchive(file))) return "fileImport.error.json";
  if (files.length > 1 && files.some(surfaceArchive)) return "fileImport.error.surfaceBatch";
}

const importErrors = {
  unsupported_surface_version: "fileImport.error.surfaceVersion",
  unsupported_item_type: "error.surfaceUnsupportedItem",
  unsupported_surface_layout: "fileImport.error.surfaceLayout",
  file_manifest_batch: "fileImport.error.manifestBatch",
  page_type_disabled: "typedCreate.disabled",
  page_type_leaf: "error.pageTypeLeaf",
} as const satisfies Record<string, MessageKey>;

export function fileImportErrorMessage(code: string | null | undefined, fallback: string) {
  if (!code) return fallback;
  if (Object.hasOwn(importErrors, code)) return t(importErrors[code as keyof typeof importErrors]);
  // Keep the server's message for invalid_input. Earlier servers used it to say that surface import is unavailable.
  return policyMessage(code) ?? fallback;
}

export async function pollImportFiles(workspaceId: string, signal?: AbortSignal) {
  try {
    return await api<FileImportStatus>(`/import/files?workspaceId=${encodeURIComponent(workspaceId)}`, { signal });
  } catch (error) {
    // This GET returns a null job on a supported server, even if nobody has imported into the workspace yet.
    if (error instanceof ApiError && error.status === 404) throw new ApiError(404, "import_unavailable", t("fileImport.error.unavailable"));
    throw error;
  }
}

interface Destination {
  workspaceId: string;
  parentId?: string;
}

function importLocked({ workspaceId, parentId }: Destination) {
  if (sessionChanging()) return true;
  if (!hasAuthorizationSession()) return false;
  if (["locked", "unknown"].includes(accountAuthorization())) return true;
  const workspaceAccess = workspaceAuthorization(workspaceId);
  if (workspaceAccess === "locked") return true;
  // A directly shared page can grant access even without membership in its workspace.
  return parentId ? hasPageAccessLoss(parentId) || hasPageEditLoss(parentId) : workspaceAccess === "unavailable";
}

/** Sends the picker selection using the same cookie and access checks as the rest of the web app. */
export async function uploadImportFiles(destination: Destination, files: File[], onProgress: (percent: number) => void): Promise<{ job: FileImportJob }> {
  const selectionError = fileImportSelectionError(files);
  if (selectionError) throw new ApiError(400, "invalid_input", t(selectionError));
  if (!isOnline()) throw new ApiError(0, "offline", t("offline.unavailable"));
  const stamp = sessionStamp();
  const hadSession = hasAuthorizationSession();
  const locked = () => stamp !== sessionStamp() || (hadSession && !hasAuthorizationSession()) || importLocked(destination);
  if (locked()) throw draftAccessError();

  const { workspaceId, parentId } = destination;
  if (parentId) {
    const {
      data: { page },
      fromOffline,
    } = await apiWithSource<{ page: PageDetail }>(`/pages/${encodeURIComponent(parentId)}`);
    if (fromOffline || page?.id !== parentId || page.workspaceId !== workspaceId || !atLeast(page.role, "editor")) throw draftAccessError();
    if (page.locked && page.kind !== "database") throw new ApiError(423, "locked", t("error.pageLocked"));
  }
  if (locked()) throw draftAccessError();

  const form = new FormData();
  // The server checks where the import goes before receiving any files.
  form.append("workspaceId", workspaceId);
  if (parentId) form.append("parentId", parentId);
  for (const file of files) form.append("files", file, file.name);

  return new Promise((resolve, reject) => {
    const onError = beginApiOperation("/import/files", "POST");
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/import/files");
    xhr.withCredentials = true;
    xhr.responseType = "json";
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      if (locked()) return reject(draftAccessError());
      const data = xhr.response as { job?: FileImportJob; error?: string; message?: string } | null;
      if (xhr.status >= 200 && xhr.status < 300 && data?.job) return resolve({ job: data.job });
      const error = onError(xhr.status, data, xhr.getResponseHeader("retry-after"));
      reject(new ApiError(error.status, error.code, fileImportErrorMessage(error.code, error.message), error.retryAt));
    };
    xhr.onerror = () => reject(new ApiError(0, "offline", t("offline.unavailable")));
    xhr.onabort = () => reject(draftAccessError());
    const abortIfLocked = () => {
      if (locked()) xhr.abort();
    };
    const stopFence = subscribeAuthorizationFence(abortIfLocked);
    const stopSession = subscribeToSessionChange(abortIfLocked);
    const cleanup = () => {
      stopFence();
      stopSession();
    };
    xhr.onloadend = cleanup;
    try {
      xhr.send(form);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
