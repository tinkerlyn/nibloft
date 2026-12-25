import { preferenceCommandId } from "../account/preferences/sync";
import { ConnectionError, isTerminal } from "../connection/errors";
import type { MessageKey } from "../reuse/i18n";
import type { PageRole } from "../reuse/sharing";
import { includeTeamEntries, sameShareTeam, type DirectoryEntry, type ShareTeam } from "../teams/directory";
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
    if (serverCode === "share_team_changed") return { message: "mobileSharing.teamDirectoryUnavailable", retry: "read" };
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
  readonly team?: ShareTeam;
  readonly newTeamRecipient?: boolean;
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
  pinRead?: (session: string, signal: AbortSignal) => Promise<SharingClient>;
  subscribeAuthorization?: (invalidate: () => void) => () => void;
  refreshTeamDiscovery?: () => void;
};

export function sharingOptions(
  flags: { writeReceipts?: boolean; expectedRoles?: boolean; emailLookup?: boolean } | undefined,
  receipts: SharingOptions["receipts"],
): SharingOptions {
  return {
    receipts: flags?.writeReceipts === true ? receipts : undefined,
    pinRead: receipts?.pin,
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
  const teamChanged = () => new ConnectionError("forbidden", { serverCode: "share_team_changed" });
  let restrictedSession: string | undefined;
  const access = new WeakMap<ShareSnapshot, ShareContext>();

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
      const readSignal = signal ?? new AbortController().signal;
      const readPinned = receipts && options.pinRead;
      const reader = readPinned ? await readPinned(context.session, readSignal) : client;
      let response = await reader.read(pageId, readSignal);
      if (readSignal.aborted) throw new ConnectionError("cancelled");
      if (response.team && options.pinRead && !readPinned) {
        if (response.team.grantsOnly) restrictedSession = context.session;
        response = await (await options.pinRead(context.session, readSignal)).read(pageId, readSignal);
      }
      const list = visibleShares(response, { ...context, role: readOnly ? "viewer" : context.role, guest, online: true });
      if (readSignal.aborted) throw new ConnectionError("cancelled");
      if (list.team?.grantsOnly) restrictedSession = context.session;
      if (!readOnly && context.role === "full" && !guest && !list.team && restrictedSession === context.session) throw teamChanged();
      const snapshot = { list, readAt: Date.now() };
      if (!(await cache.save(pageId, context, snapshot, readSignal))) {
        if (readSignal.aborted) throw new ConnectionError("cancelled");
        const current = await cache.context(pageId);
        if (!current) throw sharingUnavailable();
        if (needsCatalogRefresh(current.reset) || context.generation !== current.generation) throw generationChanged();
        throw catalogChanged();
      }
      access.set(snapshot, context);
      return snapshot;
    } catch (error) {
      if (!signal?.aborted && sharingFailure(error).hide) await cache.clear(pageId).catch(() => undefined);
      throw error;
    }
  }

  async function picker(snapshot: ShareSnapshot, signal: AbortSignal) {
    const context = access.get(snapshot);
    if (!context) throw catalogChanged();
    const { team } = snapshot.list;
    const reader = options.pinRead && (team || receipts) ? await options.pinRead(context.session, signal) : client;
    await checkScope(context, signal);
    const directory = team && (await reader.directory(team, signal));
    const groups = team?.grantsOnly ? (directory?.groups ?? []) : includeTeamEntries(await reader.groups(signal), directory?.groups ?? []);
    if (team && !sameShareTeam((await reader.read(pageId, signal)).team, team)) throw teamChanged();
    const current = await checkScope(context, signal);
    if (team && (current.reset || current.catalogSeq !== context.catalogSeq)) throw catalogChanged();
    return { members: directory?.members, groups };
  }

  return {
    refresh,
    picker,
    async pendingAttempt() {
      return pendingIn(await cache.context(pageId));
    },
    discard(attempt: ShareAttempt) {
      if (attempt.sending || attempt.pageId !== pageId) return false;
      forget(attempt);
      attempt.failure = undefined;
      return true;
    },
    async prepare(
      change: ShareChange,
      snapshot: ShareSnapshot,
      groups: readonly GroupChoice[],
      permission: SharingPermission,
      members: readonly DirectoryEntry[] = [],
    ): Promise<ShareAttempt> {
      const context = await cache.context(pageId);
      if (!context) throw sharingUnavailable();
      if (needsCatalogRefresh(context.reset)) throw generationChanged();
      const original = access.get(snapshot);
      if (original && !sameSharingScope(original, context)) throw catalogChanged();
      const { team } = snapshot.list;
      if (
        pendingIn(context) ||
        !allowsChange(change, snapshot.list, groups, { ...permission, role: context.role, guest }, emailLookup && !team?.grantsOnly, members)
      ) {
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
        team,
        newTeamRecipient: !!team && (change.kind === "group" || change.kind === "person") && expectedDirectRole(change, snapshot.list) === null,
        recipientName: shareRecipient(change, snapshot.list, groups, members),
      };
    },
    async send(attempt: ShareAttempt, groups: readonly GroupChoice[], online: boolean, signal: AbortSignal, retry = false) {
      if (!online || signal.aborted) throw new ConnectionError("cancelled");
      if (attempt.pageId !== pageId || attempt.sending) throw new ConnectionError("forbidden");
      if (retry || attempt.dispatched) {
        if (!retry || attempt.failure?.retry !== "write" || (attempt.failure.retryAfter ?? 0) > Date.now()) throw new ConnectionError("forbidden");
      }
      const alreadyDispatched = attempt.dispatched;
      attempt.sending = true;
      let stage: "read" | "recheck" | "lookup" | "session" | "write" = "read";
      try {
        const context = await cache.context(pageId);
        if (!context) throw sharingUnavailable();
        if (context.generation !== attempt.context.generation || needsCatalogRefresh(context.reset)) throw generationChanged();
        if (context.session !== attempt.context.session) throw new ConnectionError("signed_out");
        const receiptServices = attempt.receipt ? receipts : undefined;
        if (attempt.receipt && !receiptServices) throw new ConnectionError("api_error", { status: 409, serverCode: "expired" });

        const change = attempt.change;
        let wireChange = attempt.wireChange;
        if (wireChange && attempt.team) {
          // A receipt can settle the old payload only while the resource is still in the reviewed team.
          stage = "recheck";
          const current = await refresh(signal);
          if (!sameShareTeam(attempt.team, current.list.team)) throw teamChanged();
          await checkScope(context, signal);
          stage = "read";
        }
        // A receipted request may already have changed the list. Only the server can settle the original write.
        if (!wireChange) {
          const snapshot = await refresh(signal);
          const current = await checkScope(context, signal);
          if (!sameShareTeam(attempt.team, snapshot.list.team)) throw teamChanged();
          let members: DirectoryEntry[] = [];
          if (attempt.newTeamRecipient && (change.kind === "group" || change.kind === "person")) {
            const choices = await picker(snapshot, signal);
            members = choices.members ?? [];
            if (!(change.kind === "group" ? choices.groups : members).some(({ id }) => id === change.id)) throw teamChanged();
          }
          if (change.kind === "invite") {
            const person = directShareForEmail(snapshot.list, change.email);
            if (person) throw new SharingConflict(snapshot, person);
          }
          const serverGuardsRole = attempt.expectedRole !== undefined && change.kind !== "invite";
          if (!serverGuardsRole) {
            if (changeTarget(change, snapshot.list) !== attempt.before) throw new SharingConflict(snapshot);
            if (!allowsChange(change, snapshot.list, groups, { role: current.role, guest, online }, emailLookup && !attempt.team?.grantsOnly, members)) {
              throw new ConnectionError("forbidden");
            }
          }
          wireChange = change;
          if (change.kind === "invite" && emailLookup && !attempt.team?.grantsOnly) {
            const email = emailAddress.safeParse(change.email);
            if (!email.success) throw new ConnectionError("invalid_request");
            stage = "lookup";
            const lookup = attempt.team && options.pinRead ? await options.pinRead(context.session, signal) : client;
            const person = await lookup.lookup(email.data, signal);
            stage = "read";
            if (person) {
              wireChange = { kind: "person", id: person.id, role: change.role };
              attempt.recipientName = person.name || email.data;
            } else if (!snapshot.list.guestsAllowed) throw new ConnectionError("forbidden", { status: 403, serverCode: "guests_off" });
            else if (!guestRoleForMenu(change.role)) throw new ConnectionError("forbidden", { status: 403, serverCode: "guest_role" });
          }
        }

        stage = "session";
        const pin = receiptServices?.pin ?? (attempt.team ? options.pinRead : undefined);
        const writer = pin ? await pin(context.session, signal) : client;
        stage = "read";
        if (pin || emailLookup) await checkScope(context, signal);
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
        const details = error instanceof ConnectionError ? error.details : undefined;
        const missingTeamResource = attempt.team && details?.status === 404;
        const blockedScope = ["share_team_changed", "manage_sharing_denied"].includes(details?.serverCode ?? "");
        const retryRecheck =
          stage === "recheck" && (signal.aborted || details?.serverCode === "catalog_changed" || (failure.retry === "read" && !failure.hide && !blockedScope));
        attempt.failure = missingTeamResource
          ? alreadyDispatched
            ? uncertainWrite(false)
            : {
                message: stage === "write" && attempt.change.kind === "invite" ? "mobileSharing.refused" : "mobileSharing.teamDirectoryUnavailable",
                retry: "read",
              }
          : retryRecheck
            ? { ...uncertainWrite(true), retryAfter: failure.retryAfter }
            : retryLookup || retrySession
              ? { ...failure, retry: "write" }
              : failure;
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
