import { storageLimitReason } from "../policy/storage-limit";
import { mobileStepUpActionClass, type MobileStepUpActionClass } from "../reuse/security";
import { mobileSharingConflictSchema, type PageRole } from "../reuse/sharing";
import { WORKSPACE_ROLES, type WorkspaceRole } from "../reuse/spaces";
import type { StorageLimitReason } from "../reuse/storage";
import { unfitKeysSchema, type UnfitKeys } from "../reuse/database";
import { linkConflictsSchema, type LinkConflicts } from "../reuse/links";
import { refusedKeysOf, type RefusedKeys } from "../reuse/rowKeys";

const messages = {
  invalid_url: "Enter a valid server address.",
  invalid_request: "The request uses an invalid limit.",
  insecure_url: "Enter an HTTPS server address.",
  redirect_confirmation: "Confirm the new server address before connecting.",
  redirect_blocked: "The server redirected this request.",
  outside_issuer: "This address does not belong to the selected server.",
  not_nibloft: "This address does not provide the Nibloft mobile API.",
  captive_portal: "The server returned a web page. Check whether your network requires sign-in.",
  malformed: "The server sent an invalid response.",
  update_server: "Ask the server administrator to update or configure Nibloft.",
  upgrade_required: "Update the Nibloft app to connect to this server.",
  mobile_sign_in_unavailable: "This server does not offer iPad sign-in.",
  duplicate_instance: "This Nibloft installation is already listed at another address.",
  profile_has_accounts: "This server still has accounts on this iPad.",
  server_identity_changed: "The Nibloft installation at this address has changed.",
  tls: "The secure connection failed. Check the server certificate.",
  timeout: "The server took too long to respond.",
  request_too_large: "The file exceeds the size limit.",
  response_too_large: "The server response exceeded the size limit.",
  offline: "The server could not be reached.",
  cancelled: "The operation was cancelled.",
  state_mismatch: "The sign-in response does not match the request.",
  issuer_mismatch: "The sign-in response came from a different server.",
  identity_mismatch: "The browser signed in to a different account.",
  callback_mismatch: "The sign-in response was sent to a different callback.",
  replayed_callback: "This sign-in request has already ended. Start again.",
  authorization_failed: "Sign-in could not be completed. Start again.",
  storage: "Secure credential storage is unavailable.",
  catalog_version: "The saved connections require a newer app version.",
  catalog_corrupt: "The saved connection catalog could not be read.",
  signed_out: "Sign in to this account first.",
  needs_sign_in: "Sign in again to reconnect this account.",
  session_expired: "This session expired. Sign in again.",
  session_revoked: "This session was revoked. Sign in again.",
  credential_rejected: "The server rejected this access credential.",
  unauthorized: "The server did not authorize this request.",
  forbidden: "You don’t have permission to do this.",
  gone: "This resource is no longer available.",
  locked: "This resource is locked.",
  throttled: "The server asked the app to wait before trying again.",
  server_error: "The server could not complete the request.",
  api_error: "The server rejected the request.",
} as const;

export type ConnectionErrorCode = keyof typeof messages;

const catalogReasons = {
  catalog_reset: ["grants_changed", "snapshot_unavailable"],
  catalog_changes_retry: ["baseline_required", "batch_changed", "batch_unavailable"],
  catalog_changes_reset: ["generation_changed", "cursor_pruned", "cursor_ahead", "change_too_large"],
  catalog_snapshot_only: ["catalog_too_large", "projection_budget"],
  library_links_reset: ["cursor_unavailable", "access_changed", "projection_limit"],
  personal_reset: ["generation_changed", "batch_unavailable", "access_changed"],
  commands_reset: ["incarnation_changed"],
  database_projection_reset: ["generation_changed", "projection_unavailable", "grants_changed", "cursor_ahead"],
} as const;

type CatalogReason = (typeof catalogReasons)[keyof typeof catalogReasons][number];

function catalogReason(error: unknown, reason: unknown): CatalogReason | undefined {
  if (typeof error !== "string" || !Object.hasOwn(catalogReasons, error) || typeof reason !== "string") return;
  const allowed: readonly string[] = catalogReasons[error as keyof typeof catalogReasons];
  if (allowed.includes(reason)) return reason as CatalogReason;
}

export class ConnectionError extends Error {
  constructor(
    readonly code: ConnectionErrorCode,
    readonly details: {
      status?: number;
      importLimitMessage?: string;
      /** Why a team can't take the person in yet, in the server's words: it is full, or its administrator has to approve them. */
      memberLimitMessage?: string;
      /** Why the settings or the keys of an ID column can't be saved, in the server's words. */
      refusal?: string;
      /** With `project_keys_unfit`: the projects whose keys can't be used. */
      unfitKeys?: UnfitKeys;
      /** With `links_conflict`: the rows whose links keep a column from becoming a kind of link. */
      linkConflicts?: LinkConflicts;
      /** With `keys_refused`: the keys of a file that can't be kept. */
      refusedKeys?: RefusedKeys;
      maxBytes?: number;
      /** Which limit a `storage_limit` refusal names. Absent when the server names none or one this app doesn't know. */
      storageReason?: StorageLimitReason;
      target?: string;
      instanceId?: string;
      retryAfterMs?: number;
      rejectedBeforeGrant?: boolean;
      delivery?: "unsent" | "unknown";
      serverCode?: string;
      currentSharingRole?: PageRole | null;
      currentWorkspaceRole?: WorkspaceRole | null;
      actionClass?: MobileStepUpActionClass;
      endedBecause?: "account_deleted";
      deletionRefusal?: { message?: string; spaces: { id: string; name: string }[] };
      reason?: "access_denied" | CatalogReason;
      /** Bounded server text for display only. Never use these fields to identify an account. */
      account?: { name?: string; email?: string };
    } = {},
  ) {
    super(messages[code]);
    this.name = "ConnectionError";
  }
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

// Keep known application and OAuth codes here. Never expose a raw server body in an exception.
const apiCodes: Record<string, ConnectionErrorCode> = {
  session_expired: "session_expired",
  session_revoked: "session_revoked",
  refresh_reused: "session_revoked",
  unknown_refresh_token: "needs_sign_in",
  bad_token: "credential_rejected",
  access_token_expired: "credential_rejected",
  mobile_route_not_allowed: "forbidden",
  forbidden: "forbidden",
  gone: "gone",
  locked: "locked",
  upgrade_required: "upgrade_required",
  mobile_upgrade_required: "upgrade_required",
  mobile_contract_unsupported: "upgrade_required",
  unsupported_contract_version: "upgrade_required",
  invalid_contract_version: "upgrade_required",
};

/** The refusals about row keys, about the settings that give them and about kinds of links name columns, projects and keys: their own words are shown. */
const settingRefusals = new Set([
  "project_keys_unfit",
  "project_key_used",
  "project_key_format",
  "next_number_low",
  "meaning_taken",
  "meaning_unfit",
  "link_unfit",
  "link_kind_taken",
  "links_conflict",
  "several_entries",
  "keys_refused",
  "keys_need_full",
]);

export function apiError(status: number, body: unknown, retryAfterMs?: number, oauth = false): ConnectionError {
  const { error, error_reason: reason, actionClass: requestedClass, reason: resetReason, retryAfter, retryAfterSeconds, message, spaces, maxBytes } = record(body);
  const actionClass = status === 403 && error === "step_up_required" ? mobileStepUpActionClass.safeParse(requestedClass).data : undefined;
  const sharingConflict = status === 409 && error === "sharing_role_conflict" ? mobileSharingConflictSchema.safeParse(body).data : undefined;
  const { currentRole } = record(body);
  const workspaceConflict = WORKSPACE_ROLES.find((role) => role === currentRole);
  const wireCode = oauth && error === "invalid_grant" ? reason : error;
  const known = typeof wireCode === "string" && Object.hasOwn(apiCodes, wireCode) ? apiCodes[wireCode] : undefined;
  let fallback: ConnectionErrorCode = "api_error";
  if (status === 426) fallback = "upgrade_required";
  else if (status === 429) fallback = "throttled";
  else if (status >= 500) fallback = "server_error";
  else if (oauth) fallback = "authorization_failed";
  else if (status === 401) fallback = "unauthorized";
  else if (status === 403) fallback = "forbidden";
  else if (status === 410) fallback = "gone";
  else if (status === 423) fallback = "locked";
  const storageReason = status === 413 && error === "storage_limit" ? storageLimitReason(resetReason) : undefined;
  const knownForStatus = status === 429 || status >= 500 ? undefined : known;
  return new ConnectionError(knownForStatus ?? fallback, {
    status,
    ...(status === 413 && (error === "too_large" || error === "file_too_large") && { importLimitMessage: displayText(message, 512) }),
    ...(status === 409 && error === "team_member_limit" && { memberLimitMessage: displayText(message, 500) }),
    ...(status >= 400 && status < 500 && typeof error === "string" && settingRefusals.has(error) && { refusal: displayText(message, 500) }),
    ...(status === 409 && error === "project_keys_unfit" && { unfitKeys: unfitKeysSchema.safeParse(body).data }),
    ...(status === 409 && error === "links_conflict" && { linkConflicts: linkConflictsSchema.safeParse(body).data }),
    ...(status === 409 && error === "keys_refused" && { refusedKeys: refusedKeysOf(record(body).problems) }),
    ...(status === 413 && Number.isSafeInteger(maxBytes) && typeof maxBytes === "number" && maxBytes > 0 && { maxBytes }),
    ...(storageReason && { storageReason }),
    ...(actionClass && { actionClass }),
    ...(sharingConflict && { currentSharingRole: sharingConflict.currentRole }),
    ...(status === 409 && error === "sharing_role_conflict" && { currentWorkspaceRole: currentRole === null ? null : workspaceConflict }),
    ...(wireCode === "session_revoked" &&
      resetReason === "account_deleted" &&
      (oauth ? status === 400 && error === "invalid_grant" : status === 401) && { endedBecause: resetReason }),
    ...(status === 409 &&
      (error === "sole_owner" || error === "last_admin") && {
        deletionRefusal: {
          message: displayText(message, 8192),
          spaces: Array.isArray(spaces)
            ? spaces.slice(0, 1000).flatMap((value: unknown) => {
                const { id, name } = record(value);
                const safeName = displayText(name, 512);
                return typeof id === "string" && /^[!-~]{1,128}$/.test(id) && safeName ? [{ id, name: safeName }] : [];
              })
            : [],
        },
      }),
    retryAfterMs:
      retryAfterMs ??
      (status === 429 && typeof retryAfterSeconds === "number" && Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds >= 0
        ? Math.min(Number.MAX_SAFE_INTEGER, retryAfterSeconds * 1000)
        : undefined) ??
      (status === 409 &&
      error === "catalog_snapshot_only" &&
      Number.isSafeInteger(retryAfter) &&
      typeof retryAfter === "number" &&
      retryAfter > 0 &&
      retryAfter <= 3600
        ? retryAfter * 1000
        : undefined),
    ...(status === 409 && { reason: catalogReason(error, resetReason) }),
    ...(typeof error === "string" && /^[a-z0-9_]{1,64}$/.test(error) && { serverCode: error }),
    rejectedBeforeGrant: oauth && status === 429 && error === "too_many_requests",
  });
}

export function displayText(value: unknown, limit: number) {
  return typeof value === "string"
    ? value
        .slice(0, limit)
        .replace(/[\p{Cc}\p{Cf}]/gu, "")
        .trim() || undefined
    : undefined;
}

export const isTerminal = (error: ConnectionError) => ["session_expired", "session_revoked", "needs_sign_in"].includes(error.code);
export const isUnreachable = (error: ConnectionError) => error.code === "offline" || error.code === "timeout";
export const canRetry = (error: ConnectionError) => isUnreachable(error) || error.code === "throttled" || error.code === "server_error";
