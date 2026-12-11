import { ConnectionError, isTerminal } from "../connection/errors";
import type { MessageKey } from "../reuse/i18n";
import { needsCatalogRefresh, sameSharingScope, type ShareContext, type ShareSnapshot, type SharingCache } from "./cache";
import type { SharingClient } from "./client";
import { allowsChange, changeTarget, directShareForEmail, visibleShares, type GroupChoice, type ShareChange, type SharingPermission } from "./model";

export type SharingFailure = {
  message: MessageKey;
  retry: "read" | "write" | "sync" | false;
  hide?: boolean;
  retryAfter?: number;
};

export class SharingConflict extends ConnectionError {
  constructor(
    readonly snapshot: ShareSnapshot,
    readonly person?: { userId: string; email: string },
  ) {
    super("api_error", { status: 409, serverCode: person ? "already_shared" : "shares_changed" });
  }
}

export function sharingFailure(error: unknown, writing = false, change?: ShareChange): SharingFailure {
  if (error instanceof ConnectionError) {
    const { serverCode, status, delivery, retryAfterMs = 0 } = error.details;
    if (isTerminal(error) || error.code === "signed_out") return { message: "mobileSharing.sessionEnded", retry: false, hide: true };
    if (error.code === "server_identity_changed" || error.code === "upgrade_required")
      return { message: "mobileSharing.unavailable", retry: false, hide: true };
    if (serverCode === "mobile_generation_changed" || serverCode === "commands_reset")
      return { message: "mobileSharing.generationChanged", retry: "sync", hide: true };
    if (serverCode === "catalog_changed") return { message: "mobileSharing.catalogChanged", retry: "read", hide: true };
    if (serverCode === "shares_changed") return { message: "mobileSharing.changedMeanwhile", retry: false };
    if (serverCode === "already_shared") return { message: "guest.alreadyMember", retry: false };
    if (serverCode === "manage_sharing_denied" || (writing && status === 404 && serverCode === "not_found"))
      return { message: "mobileSharing.manageDenied", retry: "read" };
    if (status === 404 && serverCode === "not_found") return { message: "mobileSharing.accessDenied", retry: false, hide: true };
    if (serverCode === "group_not_found") return { message: "error.groupNotFound", retry: "read" };
    if (serverCode === "guest_forbidden") return { message: "error.guestForbidden", retry: "read", hide: !writing };
    if (serverCode === "mobile_route_not_allowed") return { message: "mobileSharing.unavailable", retry: false, hide: true };
    if (serverCode === "guests_off") return { message: "error.guestsOff", retry: "read" };
    if (serverCode === "guest_role") return { message: "error.guestRole", retry: "read" };
    if (serverCode === "user_not_found") return { message: "error.userNotFound", retry: "read" };
    if (error.code === "throttled") return { message: "mobileSharing.rateLimited", retry: writing ? "write" : "read", retryAfter: Date.now() + retryAfterMs };
    if (error.code === "invalid_request" && change?.kind === "invite") return { message: "mobileSharing.invalidEmail", retry: false };
    if (writing && delivery === "unsent") return { message: "mobileSharing.writeInterrupted", retry: "write" };
    if (writing && (delivery === "unknown" || status === undefined || status >= 500)) return { message: "mobileSharing.writeUncertain", retry: "read" };
  }
  return { message: writing ? "mobileSharing.refused" : "mobileSharing.readFailed", retry: "read" };
}

export type ShareAttempt = {
  context: ShareContext;
  change: ShareChange;
  before: string | undefined;
  dispatched?: boolean;
  failure?: SharingFailure;
};

const sharingUnavailable = () => new ConnectionError("api_error", { status: 404, serverCode: "not_found" });
const catalogChanged = () => new ConnectionError("api_error", { status: 409, serverCode: "catalog_changed" });
const generationChanged = () => new ConnectionError("api_error", { status: 409, serverCode: "mobile_generation_changed" });
const manageDenied = () => new ConnectionError("api_error", { status: 403, serverCode: "manage_sharing_denied" });

export function createSharingOperation(client: SharingClient, cache: SharingCache, pageId: string, guest: boolean) {
  async function refresh(signal?: AbortSignal, readOnly = false): Promise<ShareSnapshot> {
    const context = await cache.context(pageId);
    if (!context) throw sharingUnavailable();
    try {
      if (needsCatalogRefresh(context.reset)) throw generationChanged();
      const list = visibleShares(await client.read(pageId, signal), { ...context, role: readOnly ? "viewer" : context.role, guest, online: true });
      const snapshot = { list, readAt: Date.now() };
      if (signal?.aborted) throw new ConnectionError("cancelled");
      if (!(await cache.save(pageId, context, snapshot))) {
        const current = await cache.context(pageId);
        if (!current) throw sharingUnavailable();
        if (needsCatalogRefresh(current.reset) || context.generation !== current.generation) throw generationChanged();
        throw catalogChanged();
      }
      return snapshot;
    } catch (error) {
      if (sharingFailure(error).hide) await cache.clear(pageId).catch(() => undefined);
      throw error;
    }
  }

  return {
    refresh,
    async prepare(change: ShareChange, snapshot: ShareSnapshot, groups: readonly GroupChoice[], permission: SharingPermission): Promise<ShareAttempt> {
      const context = await cache.context(pageId);
      if (!context) throw sharingUnavailable();
      if (needsCatalogRefresh(context.reset)) throw generationChanged();
      if (!allowsChange(change, snapshot.list, groups, { ...permission, role: context.role, guest })) throw new ConnectionError("forbidden");
      return { context, change, before: changeTarget(change, snapshot.list) };
    },
    async send(attempt: ShareAttempt, groups: readonly GroupChoice[], online: boolean, signal: AbortSignal, retry = false) {
      if (!online || signal.aborted) throw new ConnectionError("cancelled");
      if (retry || attempt.dispatched) {
        if (!retry || attempt.failure?.retry !== "write" || (attempt.failure.retryAfter ?? 0) > Date.now()) throw new ConnectionError("forbidden");
      }
      attempt.failure = undefined;
      const context = await cache.context(pageId);
      if (!context) throw sharingUnavailable();
      if (context.generation !== attempt.context.generation || needsCatalogRefresh(context.reset)) throw generationChanged();
      if (context.session !== attempt.context.session) throw new ConnectionError("signed_out");

      const snapshot = await refresh(signal);
      const current = await cache.context(pageId);
      if (!current) throw sharingUnavailable();
      if (signal.aborted) throw new ConnectionError("cancelled");
      if (current.role !== "full") throw manageDenied();
      if (!sameSharingScope(context, current) || needsCatalogRefresh(current.reset)) throw catalogChanged();
      if (attempt.change.kind === "invite") {
        const person = directShareForEmail(snapshot.list, attempt.change.email);
        if (person) throw new SharingConflict(snapshot, person);
      }
      if (changeTarget(attempt.change, snapshot.list) !== attempt.before) throw new SharingConflict(snapshot);
      if (!allowsChange(attempt.change, snapshot.list, groups, { role: current.role, guest, online })) throw new ConnectionError("forbidden");

      attempt.dispatched = true;
      try {
        // These routes keep no receipts. See tinkerlyn/nibloft#237.
        const result = await client.change(pageId, attempt.change, undefined, signal);
        return { result };
      } catch (error) {
        attempt.failure = sharingFailure(error, true, attempt.change);
        if (attempt.failure.hide) await cache.clear(pageId).catch(() => undefined);
        throw error;
      }
    },
  };
}

export type SharingOperation = ReturnType<typeof createSharingOperation>;
