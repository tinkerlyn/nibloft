import { preferenceCommandId } from "../account/preferences/sync";
import { ConnectionError, isTerminal } from "../connection/errors";
import type { MessageKey } from "../reuse/i18n";
import type { PageRole } from "../reuse/sharing";
import { needsCatalogRefresh, sameSharingScope, type ShareContext, type ShareSnapshot, type SharingCache } from "./cache";
import type { SharingClient, ShareWriteOptions } from "./client";
import {
  allowsChange,
  changeTarget,
  directShareForEmail,
  emailAddress,
  expectedDirectRole,
  guestRoleForMenu,
  pendingInvitationForEmail,
  shareRecipient,
  visibleShares,
  type GroupChoice,
  type ShareChange,
  type SharingPermission,
} from "./model";

export type SharingFailure = {
  message: MessageKey;
  retry: "read" | "write" | "sync" | false;
  hide?: boolean;
  retryAfter?: number;
  currentRole?: PageRole | null;
};

export class SharingConflict extends ConnectionError {
  constructor(
    readonly snapshot: ShareSnapshot,
    readonly person?: { userId: string; email: string },
  ) {
    super("api_error", { status: 409, serverCode: person ? "already_shared" : "shares_changed" });
  }
}

const uncertainWrite = (replayable: boolean): SharingFailure => ({ message: "mobileSharing.writeUncertain", retry: replayable ? "write" : "read" });

export function sharingFailure(error: unknown, writing = false, change?: ShareChange, replayable = false): SharingFailure {
  if (error instanceof ConnectionError) {
    const { serverCode, status, delivery, retryAfterMs = 0 } = error.details;
    if (isTerminal(error) || error.code === "signed_out") return { message: "mobileSharing.sessionEnded", retry: false, hide: true };
    if (error.code === "server_identity_changed" || error.code === "upgrade_required")
      return { message: "mobileSharing.unavailable", retry: false, hide: true };
    if (serverCode === "mobile_generation_changed" || serverCode === "commands_reset")
      return { message: "mobileSharing.generationChanged", retry: "sync", hide: true };
    if (serverCode === "catalog_changed") return { message: "mobileSharing.catalogChanged", retry: "read", hide: true };
    if (serverCode === "shares_changed") return { message: "mobileSharing.changedMeanwhile", retry: false };
    if (serverCode === "sharing_role_conflict")
      return { message: "mobileSharing.changedMeanwhile", retry: false, currentRole: error.details.currentSharingRole };
    if (serverCode === "expired") return uncertainWrite(false);
    if (serverCode === "idempotency_key_reused") return { message: "mobileSharing.refused", retry: false };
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
    if (serverCode === "clock_skew") return { message: "mobileSharing.clockSkew", retry: "read" };
    if (error.code === "invalid_request" && change?.kind === "invite") return { message: "mobileSharing.invalidEmail", retry: false };
    if (writing && delivery === "unsent") return { message: "mobileSharing.writeInterrupted", retry: "write" };
    if (writing && (delivery === "unknown" || status === undefined || status >= 500 || (replayable && status >= 200 && status < 300))) {
      return uncertainWrite(replayable);
    }
  }
  return { message: writing ? "mobileSharing.refused" : "mobileSharing.readFailed", retry: "read" };
}

export type ShareAttempt = {
  readonly context: ShareContext;
  readonly pageId: string;
  readonly change: ShareChange;
  readonly before: string | undefined;
  readonly receipt?: { key: string; generation: string };
  readonly expectedRole?: PageRole | null;
  recipientName: string;
  wireChange?: ShareChange;
  dispatched?: boolean;
  sending?: boolean;
  failure?: SharingFailure;
};

export type SharingOptions = {
  receipts?: {
    randomBytes: (length: number) => Uint8Array;
    pin: (session: string, signal: AbortSignal) => Promise<SharingClient>;
  };
  expectedRoles?: boolean;
  emailLookup?: boolean;
};

export function sharingOptions(
  flags: { writeReceipts?: boolean; expectedRoles?: boolean; emailLookup?: boolean } | undefined,
  receipts: SharingOptions["receipts"],
): SharingOptions {
  return {
    receipts: flags?.writeReceipts === true ? receipts : undefined,
    expectedRoles: flags?.expectedRoles === true,
    emailLookup: flags?.emailLookup === true,
  };
}

const sharingUnavailable = () => new ConnectionError("api_error", { status: 404, serverCode: "not_found" });
const catalogChanged = () => new ConnectionError("api_error", { status: 409, serverCode: "catalog_changed" });
const generationChanged = () => new ConnectionError("api_error", { status: 409, serverCode: "mobile_generation_changed" });
const manageDenied = () => new ConnectionError("api_error", { status: 403, serverCode: "manage_sharing_denied" });

export function createSharingOperation(client: SharingClient, cache: SharingCache, pageId: string, guest: boolean, options: SharingOptions = {}) {
  const { receipts, expectedRoles, emailLookup } = options;

  function forget(attempt: ShareAttempt) {
    if (cache.pendingWrites.get(pageId) === attempt) cache.pendingWrites.delete(pageId);
  }

  function pendingIn(context: ShareContext | undefined) {
    const pending = cache.pendingWrites.get(pageId);
    if (!pending || !context) return;
    if (context.session !== pending.context.session || context.generation !== pending.context.generation) {
      forget(pending);
      return;
    }
    if (!guest && context.role === "full" && !needsCatalogRefresh(context.reset)) return pending;
  }

  async function checkScope(context: ShareContext, signal: AbortSignal) {
    const current = await cache.context(pageId);
    if (!current) throw sharingUnavailable();
    if (signal.aborted) throw new ConnectionError("cancelled");
    if (context.generation !== current.generation || needsCatalogRefresh(current.reset)) throw generationChanged();
    if (context.session !== current.session) throw new ConnectionError("signed_out");
    if (current.role !== "full" || guest) throw manageDenied();
    if (!sameSharingScope(context, current)) throw catalogChanged();
    return current;
  }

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
    async pendingAttempt() {
      return pendingIn(await cache.context(pageId));
    },
    discard(attempt: ShareAttempt) {
      if (attempt.sending || attempt.pageId !== pageId) return false;
      forget(attempt);
      attempt.failure = undefined;
      return true;
    },
    async prepare(change: ShareChange, snapshot: ShareSnapshot, groups: readonly GroupChoice[], permission: SharingPermission): Promise<ShareAttempt> {
      const context = await cache.context(pageId);
      if (!context) throw sharingUnavailable();
      if (needsCatalogRefresh(context.reset)) throw generationChanged();
      if (pendingIn(context) || !allowsChange(change, snapshot.list, groups, { ...permission, role: context.role, guest }, emailLookup)) {
        throw new ConnectionError("forbidden");
      }
      if (change.kind === "invite" && pendingInvitationForEmail(snapshot.list, change.email)?.id !== change.replaceInvitationId) {
        throw new SharingConflict(snapshot);
      }
      return {
        context,
        pageId,
        change: Object.freeze({ ...change }),
        before: changeTarget(change, snapshot.list),
        receipt: receipts && Object.freeze({ key: preferenceCommandId(Date.now(), receipts.randomBytes(16)), generation: context.generation }),
        expectedRole: expectedRoles ? expectedDirectRole(change, snapshot.list) : undefined,
        recipientName: shareRecipient(change, snapshot.list, groups),
      };
    },
    async send(attempt: ShareAttempt, groups: readonly GroupChoice[], online: boolean, signal: AbortSignal, retry = false) {
      if (!online || signal.aborted) throw new ConnectionError("cancelled");
      if (attempt.pageId !== pageId || attempt.sending) throw new ConnectionError("forbidden");
      if (retry || attempt.dispatched) {
        if (!retry || attempt.failure?.retry !== "write" || (attempt.failure.retryAfter ?? 0) > Date.now()) throw new ConnectionError("forbidden");
      }
      attempt.sending = true;
      let stage: "read" | "lookup" | "session" | "write" = "read";
      try {
        const context = await cache.context(pageId);
        if (!context) throw sharingUnavailable();
        if (context.generation !== attempt.context.generation || needsCatalogRefresh(context.reset)) throw generationChanged();
        if (context.session !== attempt.context.session) throw new ConnectionError("signed_out");
        const receiptServices = attempt.receipt ? receipts : undefined;
        if (attempt.receipt && !receiptServices) throw new ConnectionError("api_error", { status: 409, serverCode: "expired" });

        const change = attempt.change;
        let wireChange = attempt.wireChange;
        // A receipted request may already have changed the list. Only the server can settle the original write.
        if (!wireChange) {
          const snapshot = await refresh(signal);
          const current = await checkScope(context, signal);
          if (change.kind === "invite") {
            const person = directShareForEmail(snapshot.list, change.email);
            if (person) throw new SharingConflict(snapshot, person);
          }
          const serverGuardsRole = attempt.expectedRole !== undefined && change.kind !== "invite";
          if (!serverGuardsRole) {
            if (changeTarget(change, snapshot.list) !== attempt.before) throw new SharingConflict(snapshot);
            if (!allowsChange(change, snapshot.list, groups, { role: current.role, guest, online }, emailLookup)) throw new ConnectionError("forbidden");
          }
          wireChange = change;
          if (change.kind === "invite" && emailLookup) {
            const email = emailAddress.safeParse(change.email);
            if (!email.success) throw new ConnectionError("invalid_request");
            stage = "lookup";
            const person = await client.lookup(email.data, signal);
            stage = "read";
            if (person) {
              wireChange = { kind: "person", id: person.id, role: change.role };
              attempt.recipientName = person.name || email.data;
            } else if (!snapshot.list.guestsAllowed) throw new ConnectionError("forbidden", { status: 403, serverCode: "guests_off" });
            else if (!guestRoleForMenu(change.role)) throw new ConnectionError("forbidden", { status: 403, serverCode: "guest_role" });
          }
        }

        stage = "session";
        const writer = receiptServices ? await receiptServices.pin(context.session, signal) : client;
        stage = "read";
        if (attempt.receipt || emailLookup) await checkScope(context, signal);
        if (attempt.receipt) {
          const pending = pendingIn(context);
          if (pending && pending !== attempt) throw new ConnectionError("forbidden", { status: 403 });
          attempt.wireChange = wireChange;
          attempt.failure = uncertainWrite(true);
          cache.pendingWrites.set(pageId, attempt);
        }
        attempt.dispatched = true;
        const writeOptions: ShareWriteOptions = { ...attempt.receipt, expectedRole: attempt.expectedRole };
        stage = "write";
        const result = await writer.change(pageId, wireChange, writeOptions, signal);
        attempt.failure = undefined;
        return { result: change.kind === "invite" && wireChange.kind === "person" ? { shared: true as const } : result };
      } catch (error) {
        const replayable = !!attempt.receipt && attempt.dispatched === true;
        const failure: SharingFailure =
          stage === "lookup" && error instanceof ConnectionError && error.details.status === 404
            ? { message: "mobileSharing.readFailed", retry: "read" }
            : sharingFailure(error, stage === "write", attempt.change, replayable);
        const retryLookup = stage === "lookup" && error instanceof ConnectionError && error.code === "throttled";
        const retrySession = stage === "session" && replayable && failure.retry === "read" && !failure.hide;
        attempt.failure = retryLookup || retrySession ? { ...failure, retry: "write" } : failure;
        if (attempt.failure.hide) await cache.clear(pageId).catch(() => undefined);
        throw error;
      } finally {
        attempt.sending = false;
        if (attempt.failure?.retry !== "write") forget(attempt);
      }
    },
  };
}

export type SharingOperation = ReturnType<typeof createSharingOperation>;
