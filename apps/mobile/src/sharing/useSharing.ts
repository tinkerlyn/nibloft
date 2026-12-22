import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ConnectionError } from "../connection/errors";
import { sameSharingScope, type ShareSnapshot, type SharingCache } from "./cache";
import { directoryRefused, sameShareTeam, type DirectoryEntry } from "../teams/directory";
import type { InvitationResult, SharingClient } from "./client";
import { SharingFlight } from "./flight";
import { canManageShares, type GroupChoice, type ShareChange, type SharingPermission } from "./model";
import { createSharingOperation, SharingConflict, sharingFailure, type ShareAttempt, type SharingFailure, type SharingOptions } from "./operation";

type ReadState = { snapshot?: ShareSnapshot; live?: boolean; failure?: SharingFailure };
type WriteState = {
  failure?: SharingFailure;
  attempt?: ShareAttempt;
  person?: SharingConflict["person"];
  notice?: "mobileSharing.shared";
  result?: InvitationResult;
};

export function useSharing(
  client: SharingClient,
  cache: SharingCache,
  pageId: string,
  permission: SharingPermission,
  sync: () => Promise<unknown>,
  options?: SharingOptions,
) {
  const { guest, online, role } = permission;
  const operation = useMemo(() => createSharingOperation(client, cache, pageId, guest, options), [client, cache, pageId, guest, options]);
  const [read, setRead] = useState<ReadState>({});
  const [write, setWrite] = useState<WriteState>({});
  const [picker, setPicker] = useState<{
    snapshot?: ShareSnapshot;
    groups?: GroupChoice[];
    members?: DirectoryEntry[];
    failure?: SharingFailure;
  }>({});
  const [readVersion, reloadRead] = useState(0);
  const [busy, setBusy] = useState(false);
  const [manageDenied, denyManage] = useState(false);
  const writing = useMemo(() => new SharingFlight(), [operation]);
  const currentPermission = useRef(permission);
  const liveSnapshot = useRef<ShareSnapshot | undefined>(read.live ? read.snapshot : undefined);
  const readSequence = useRef(0);
  useLayoutEffect(() => {
    currentPermission.current = permission;
  }, [permission]);

  const refresh = useCallback(
    async (signal: AbortSignal, readOnly = false) => {
      const sequence = ++readSequence.current;
      try {
        const snapshot = await operation.refresh(signal, readOnly);
        if (signal.aborted || sequence !== readSequence.current) return false;
        liveSnapshot.current = snapshot;
        setRead({ snapshot, live: true });
        return true;
      } catch (error) {
        if (!signal.aborted && sequence === readSequence.current) {
          liveSnapshot.current = undefined;
          const failure = sharingFailure(error);
          setRead((previous) => ({ snapshot: failure.hide ? undefined : previous.snapshot, failure }));
        }
        return false;
      }
    },
    [operation],
  );

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setRead((previous) => (previous.live ? { snapshot: previous.snapshot } : previous));
    if (online) {
      void refresh(signal, manageDenied);
    } else {
      void cache.read(pageId).then(
        (snapshot) => {
          if (!signal.aborted) setRead({ snapshot });
        },
        () => {
          if (!signal.aborted) setRead({});
        },
      );
    }
    let access = cache.context(pageId);
    const unsubscribe = cache.subscribe(pageId, () => {
      const previousAccess = access;
      access = cache.context(pageId);
      void Promise.all([previousAccess, access]).then(
        ([before, after]) => {
          if (signal.aborted || !online || (!before && !after)) return;
          if (
            before &&
            after &&
            before.reset === after.reset &&
            sameSharingScope(before, after) &&
            (!liveSnapshot.current?.list.team || before.catalogSeq === after.catalogSeq)
          )
            return;
          readSequence.current++;
          liveSnapshot.current = undefined;
          setRead({});
          reloadRead((value) => value + 1);
          if (!after || after.reset) options?.refreshTeamDiscovery?.();
        },
        () => undefined,
      );
      void cache.read(pageId).then(
        (snapshot) => {
          if (signal.aborted) return;
          setRead((previous) => (previous.snapshot && !snapshot ? { failure: { message: "mobileSharing.catalogChanged", retry: "read" } } : previous));
        },
        () => {
          if (!signal.aborted) setRead({});
        },
      );
    });
    const stopAuthorization = options?.subscribeAuthorization?.(() => {
      controller.abort();
      writing.cancel();
      liveSnapshot.current = undefined;
      denyManage(false);
      setBusy(false);
      setRead({});
      setWrite({});
      setPicker({});
      reloadRead((value) => value + 1);
    });
    return () => {
      liveSnapshot.current = undefined;
      controller.abort();
      unsubscribe();
      stopAuthorization?.();
    };
  }, [online, cache, pageId, role, refresh, readVersion, manageDenied, options, writing]);

  const manage = canManageShares(permission) && !manageDenied;
  const active = online && manage && read.live ? read.snapshot : undefined;
  const groupChoices = active && picker.snapshot === active ? picker : {};
  useEffect(() => {
    setPicker({});
    if (!active) return;
    const controller = new AbortController();
    const signal = controller.signal;
    void operation.picker(active, signal).then(
      (choices) => {
        if (!signal.aborted && liveSnapshot.current === active) setPicker({ snapshot: active, ...choices });
      },
      async (error) => {
        if (signal.aborted) return;
        if (active.list.team && (directoryRefused(error) || (error instanceof ConnectionError && error.details.serverCode === "share_team_changed"))) {
          options?.refreshTeamDiscovery?.();
          try {
            const checked = await operation.refresh(signal);
            if (signal.aborted || liveSnapshot.current !== active) return;
            if (!sameShareTeam(checked.list.team, active.list.team)) {
              liveSnapshot.current = checked;
              setRead({ snapshot: checked, live: true });
              return;
            }
          } catch (refusal) {
            if (signal.aborted || liveSnapshot.current !== active) return;
            liveSnapshot.current = undefined;
            setRead({ failure: sharingFailure(refusal) });
            void sync().catch(() => undefined);
            return;
          }
        }
        if (!signal.aborted && liveSnapshot.current === active) {
          const failure = sharingFailure(error);
          setPicker({
            snapshot: active,
            failure: active.list.team ? { ...failure, message: "mobileSharing.teamDirectoryUnavailable", retry: "read" } : failure,
          });
        }
      },
    );
    return () => controller.abort();
  }, [active, operation, sync, options]);

  useEffect(() => () => writing.cancel(), [writing]);

  useEffect(() => {
    const controller = new AbortController();
    void operation.pendingAttempt().then(
      (attempt) => {
        if (!controller.signal.aborted && attempt?.failure) {
          setWrite((previous) => (previous.failure || previous.result || previous.notice ? previous : { attempt, failure: attempt.failure }));
        }
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [operation, online, role, read.live]);

  const waiting = write.attempt?.receipt && write.attempt.dispatched ? write.attempt : undefined;

  async function send(change: ShareChange, attempt?: ShareAttempt) {
    const snapshot = read.snapshot;
    const replay = !!attempt?.receipt && attempt.dispatched === true;
    const controller = writing.start(
      currentPermission.current.online && manage && (replay || (!!snapshot && liveSnapshot.current === snapshot && (!waiting || !!attempt))),
    );
    if (!controller) return false;
    const { signal } = controller;
    const retrying = attempt !== undefined;
    setBusy(true);
    setWrite({});
    try {
      const groups = groupChoices.groups ?? [];
      attempt ??= await operation.prepare(change, snapshot!, groups, permission, groupChoices.members);
      const { result } = await operation.send(attempt, groups, currentPermission.current.online, signal, retrying);
      if (signal.aborted) return false;
      if (attempt.team) options?.refreshTeamDiscovery?.();
      const confirmed = await refresh(signal);
      if (!signal.aborted) {
        const context = await cache.context(pageId);
        if (confirmed && !signal.aborted && context?.role === "full" && !currentPermission.current.guest) {
          setWrite(result?.shared ? { notice: "mobileSharing.shared" } : { result });
        }
        await sync().catch(() => undefined);
      }
      return true;
    } catch (error) {
      if (signal.aborted || (error instanceof ConnectionError && error.code === "cancelled")) return false;
      const failure = attempt?.failure ?? sharingFailure(error, !attempt, change);
      if (error instanceof SharingConflict) {
        liveSnapshot.current = error.snapshot;
        setRead({ snapshot: error.snapshot, live: true });
        setWrite({ failure, person: error.person });
      } else {
        setWrite({ failure, attempt: failure.retry === "write" ? attempt : undefined });
        if (failure.hide) {
          liveSnapshot.current = undefined;
          setRead({});
          void sync().catch(() => undefined);
        } else if (failure.message === "mobileSharing.manageDenied") {
          denyManage(true);
          void sync().catch(() => undefined);
        } else if (
          failure.message === "mobileSharing.writeUncertain" ||
          failure.message === "mobileSharing.changedMeanwhile" ||
          failure.message === "mobileSharing.teamDirectoryUnavailable" ||
          (attempt?.team && error instanceof ConnectionError && error.details.status === 404)
        ) {
          const confirmed = await refresh(signal);
          if (!confirmed || failure.message === "mobileSharing.teamDirectoryUnavailable") void sync().catch(() => undefined);
        }
      }
      return false;
    } finally {
      writing.finish(controller);
      if (!signal.aborted) setBusy(false);
    }
  }

  async function discard() {
    if (!waiting) return;
    const controller = writing.start(true);
    if (!controller) return;
    try {
      if (!operation.discard(waiting)) return;
      setBusy(true);
      setWrite({});
      liveSnapshot.current = undefined;
      setRead((previous) => ({ ...previous, live: false }));
      if (online) {
        await refresh(controller.signal);
      } else {
        const snapshot = await cache.read(pageId).catch(() => undefined);
        if (!controller.signal.aborted) setRead({ snapshot });
      }
    } finally {
      writing.finish(controller);
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const retry = (failure: SharingFailure) => {
    if (failure.retry === "write" && write.attempt) {
      return send(write.attempt.change, write.attempt);
    }
    if (failure.retry === "sync") {
      void sync().then(
        () => reloadRead((value) => value + 1),
        () => reloadRead((value) => value + 1),
      );
    } else {
      reloadRead((value) => value + 1);
    }
  };

  return {
    snapshot: read.snapshot,
    live: !!read.live && online,
    manage,
    readFailure: read.failure,
    write,
    waiting,
    groupChoices,
    retry,
    reloadGroups: () => {
      setPicker({});
      reloadRead((value) => value + 1);
    },
    busy,
    send,
    discard,
  };
}
