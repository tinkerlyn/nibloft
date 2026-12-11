import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";
import type { WorkspaceRole } from "../reuse/spaces";
import { type AccountConnection, accountKey, connection, profileKey } from "../connection";
import type { ConnectionClient } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import type { MessageKey } from "../reuse/i18n";
import type { SyncEngine } from "../sync";
import { assertSpaceWrite, spaceAdminClient, spaceWriteScope, type SpaceAttempt, type SpaceChange } from "./admin";
import { SettledSpaceWrite, writeSpace } from "./operation";

const reasons: Record<string, MessageKey> = {
  last_owner: "error.lastOwner",
  guest_forbidden: "error.guestForbidden",
  guest_not_member: "error.guestNoSpace",
  unknown_person: "error.unknownEmail",
  user_not_found: "error.userNotFound",
  group_not_found: "error.groupNotFound",
  member_through_group: "error.memberThroughGroup",
  personal_workspace: "error.personalWorkspace",
  idempotency_key_reused: "error.creationKeyReused",
  mobile_generation_changed: "mobileSharing.generationChanged",
  clock_skew: "mobileAccount.checkClock",
  expired: "mobileSpaces.receiptExpired",
  mobile_route_not_allowed: "mobileSpaces.managementUnavailable",
  sharing_role_conflict: "error.sharingRoleConflict",
  invalid_input: "error.invalidInput",
};

export type SpaceFailure = { message: MessageKey; retryAt?: number; role?: WorkspaceRole | null; settled?: boolean };
export function spaceFailure(error: unknown, fallback: MessageKey): SpaceFailure {
  if (error instanceof SettledSpaceWrite) {
    if (error.outcomeUnknown) return { message: "mobileSpaces.outcomeUnknown", settled: true };
    return { ...spaceFailure(new ConnectionError(error.code, error.details), fallback), settled: true };
  }
  if (error instanceof ConnectionError) {
    const { serverCode, currentWorkspaceRole, retryAfterMs } = error.details;
    if (error.code === "throttled") return { message: "mobileSharing.rateLimited", retryAt: Date.now() + (retryAfterMs ?? 60_000) };
    if (serverCode === "sharing_role_conflict") return { message: "error.sharingRoleConflict", role: currentWorkspaceRole };
    if (serverCode === "not_found") return { message: fallback === "mobileSpaces.refused" ? "mobileSpaces.ownerOnly" : "error.forbidden" };
    if (serverCode && Object.hasOwn(reasons, serverCode)) return { message: reasons[serverCode]! };
    if (error.code === "forbidden") return { message: "mobileSpaces.ownerOnly" };
    if (error.code === "offline" || error.code === "timeout") return { message: "mobileSpaces.offline" };
  }
  return { message: fallback };
}

export function useRetryWait(retryAt?: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!retryAt) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= retryAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAt]);
  return retryAt ? Math.max(0, Math.ceil((retryAt - now) / 1000)) : 0;
}

type WriteResult = { created?: string; accessLost?: boolean; refreshed: boolean };

export function useSpaceAdmin(account: AccountConnection, engine: SyncEngine | undefined, online: boolean, guest: boolean) {
  const current = useRef({ online, guest });
  useLayoutEffect(() => {
    current.current = { online, guest };
  }, [online, guest]);
  const lifetime = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<SpaceAttempt[]>();
  const [failure, setFailure] = useState<SpaceFailure>();
  const [result, setResult] = useState<WriteResult>();
  const [revision, setRevision] = useState(0);
  const wait = useRetryWait(failure?.retryAt);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    setPending(undefined);
    setBusy(false);
    if (engine) {
      void engine.spaceAdmin.attempts().then(
        (saved) => {
          if (!controller.signal.aborted) setPending(saved);
        },
        () => {
          if (!controller.signal.aborted) setFailure({ message: "mobileSpaces.readFailed" });
        },
      );
    }
    return () => controller.abort();
  }, [engine]);

  async function run(change?: SpaceChange, retryKey?: string): Promise<boolean> {
    const signal = lifetime.current?.signal;
    if (!engine || !signal || signal.aborted || pending === undefined || wait || engine.spaceAdmin.sending) return false;
    const { identity } = account;
    const key = accountKey(identity);
    const guard = (intent: SpaceChange) => {
      const snapshot = connection.getSnapshot();
      const state = snapshot.accounts.find((entry) => accountKey(entry.identity) === key);
      const operations = snapshot.profiles.find(({ profile }) => profileKey(profile) === profileKey(identity))?.profile.descriptor.operations;
      if (signal.aborted || !state || state.recoveryPending || state.deletionIntent) throw new ConnectionError("cancelled");
      assertSpaceWrite(operations, intent, current.current.online && state.state === "online", current.current.guest);
    };
    setBusy(true);
    setFailure(undefined);
    setResult(undefined);
    try {
      // Wiring the pin lazily lets the durable attempt reserve the write before any async send.
      let pinned: ReturnType<ConnectionClient["pinAccount"]> | undefined;
      const client = spaceAdminClient(async (path, options) => (await (pinned ??= connection.pinAccount(identity))).request(path, options));
      const next = await writeSpace({ engine, client, accountId: identity.userId, guard }, change, signal, retryKey);
      if (!next || signal.aborted) return false;
      setResult(next);
      return true;
    } catch (error) {
      if (!signal.aborted) setFailure(spaceFailure(error, "mobileSpaces.refused"));
      return false;
    } finally {
      if (!signal.aborted) {
        try {
          const saved = await engine.spaceAdmin.attempts();
          if (!signal.aborted) setPending(saved);
        } catch {
          if (!signal.aborted) setPending(undefined);
        }
        if (!signal.aborted) {
          setBusy(false);
          setRevision((value) => value + 1);
        }
      }
    }
  }

  const blocked = (space?: string) =>
    !online ||
    busy ||
    wait > 0 ||
    pending === undefined ||
    pending.some(({ change }) => spaceWriteScope(change) === (space === undefined ? "create" : "space:" + space));
  const discard = () => {
    setFailure(undefined);
    setResult(undefined);
  };
  return { busy, pending, failure, result, revision, wait, run, blocked, discard };
}

export function useAnnounce(message: string | undefined) {
  useEffect(() => {
    if (message) AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
}
