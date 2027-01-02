import type { AuthoredFile } from "../connection/assets";
import { ConnectionError, record } from "../connection/errors";
import type { MessageKey } from "../reuse/i18n";
import type { StorageLimitReason } from "../reuse/storage";
import { hasDocumentBody } from "../reuse/sidebar";
import { ReplicaError } from "../storage/errors";
import type { PageFrame } from "../sync/types";

export type Destination =
  { workspaceId: string; parentId: string | null; databaseId?: never } | { workspaceId: string; databaseId: string; props?: string; parentId?: never };
export type FileIntent = { destination: Destination; title: string; file: AuthoredFile; localPageId?: string };
/** `reason` only refines the wording of a storage refusal. `message` stays the general one, which the queue acts on. */
export type FileFailure = { message: MessageKey; reason?: StorageLimitReason; limit?: number; retry?: boolean };
export type PendingFile = { id: string; title: string; destination: Destination; failure?: FileFailure; pageId?: string };

export function writableParent(page: PageFrame) {
  return (page.role === "full" || page.role === "editor") && (page.kind === "database" || hasDocumentBody(page));
}

/** The cells of a File page that is made as a row of a database. */
export function fileRow(destination: Destination) {
  if (!destination.databaseId) return;
  const { props } = destination;
  return { values: props ? (JSON.parse(props) as Record<string, unknown>) : {} };
}

export function fileFields({ title, destination, localPageId }: FileIntent) {
  const fields: Record<string, string> = { title };
  if (localPageId) fields.localPageId = localPageId;
  if (destination.databaseId) {
    fields.databaseId = destination.databaseId;
    if (destination.props) fields.props = destination.props;
  } else {
    fields.workspaceId = destination.workspaceId;
    if (destination.parentId) fields.parentId = destination.parentId;
  }
  return fields;
}

export type FileReceipt = { pageId: string; attachmentId?: string };

export function fileReceipt(data: unknown, file: AuthoredFile): FileReceipt {
  const page = record(record(data).page);
  const body = record(record(data).body);
  if (typeof page.id !== "string" || !page.id || page.pageType !== "file" || body.pageType !== "file" || body.sha256 !== file.hash || body.size !== file.size)
    throw new ConnectionError("malformed");
  const download = Array.isArray(body.actions) && body.actions.includes("download");
  return { pageId: page.id, attachmentId: download && typeof body.attachmentId === "string" ? body.attachmentId : undefined };
}

// Return immediate refusals here. The queue bounds retries for uncertain deliveries.
export function fileFailure(error: unknown): FileFailure | undefined {
  // Free space can come back, and the protected original is still on the iPad.
  if (error instanceof ReplicaError && error.code === "disk-full") return { message: "mobileDownloads.freeSpace", retry: true };
  if (!(error instanceof ConnectionError)) return;
  if (error.details.serverCode === "pdf_disk_full") return { message: "mobileDownloads.freeSpace", retry: true };
  const { status, serverCode, maxBytes, storageReason } = error.details;
  if (status === 413 && serverCode === "storage_limit") {
    return { message: "policy.storageLimit", ...(storageReason && { reason: storageReason }), retry: true };
  }
  if (status === 413 || error.code === "request_too_large")
    return maxBytes ? { message: "typedCreate.tooLargeWithLimit", limit: maxBytes / 1048576 } : { message: "typedCreate.tooLarge" };
  if (status === 415) return { message: "typedCreate.notPdf" };
  if (status === 422) return { message: "typedCreate.invalidPdf" };
  if (status === 503 && serverCode === "pdf_validation_unavailable") return { message: "error.filePageParserUnavailable", retry: true };
  if (serverCode === "page_type_leaf") return { message: "error.pageTypeLeaf" };
  if (serverCode === "page_type_disabled") return { message: "typedCreate.disabled", retry: true };
  if (serverCode === "idempotency_key_reused") return { message: "typedCreate.keyReused" };
  if (serverCode === "mobile_route_not_allowed") return { message: "mobileAccount.updateNeeded", retry: true };
  if (serverCode === "pdf_copy_changed") return { message: "mobileImport.damagedCopy" };
  if (serverCode === "pdf_stage_failed") return { message: "mobileImport.pickFailed", retry: true };
  if (status === 403 || status === 404 || status === 410 || status === 423 ||
    (status === undefined && (error.code === "forbidden" || error.code === "gone" || error.code === "locked"))) return { message: "typedCreate.noAccess" };
  if (status === 400 || status === 409) return { message: "typedCreate.invalidInput" };
}
