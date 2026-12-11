import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConnectionError } from "../connection/errors";
import type { ShareSnapshot, SharingCache } from "./cache";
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
  const [groupChoices, setGroupChoices] = useState<{ groups?: GroupChoice[]; failure?: SharingFailure }>({});
  const [groupVersion, reloadGroups] = useState(0);
  const [readVersion, reloadRead] = useState(0);
  const [busy, setBusy] = useState(false);
  const [manageDenied, denyManage] = useState(false);
  const writing = useMemo(() => new SharingFlight(), [operation]);
  const currentPermission = useRef(permission);
  useEffect(() => {
    currentPermission.current = permission;
  }, [permission]);

  const refresh = useCallback(
    async (signal: AbortSignal, readOnly = false) => {
      try {
        const snapshot = await operation.refresh(signal, readOnly);
        if (!signal.aborted) setRead({ snapshot, live: true });
        return true;
      } catch (error) {
        if (!signal.aborted) {
          const failure = sharingFailure(error);
          setRead((previous) => ({ snapshot: failure.hide ? undefined : previous.snapshot, failure }));
        }
        return false;
      }
    },
    [operation],
  );

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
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
    const unsubscribe = cache.subscribe(pageId, () => {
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
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [online, cache, pageId, role, refresh, readVersion, manageDenied]);

  const manage = canManageShares(permission) && !manageDenied;
  useEffect(() => {
    if (!online || !manage) return;
    const controller = new AbortController();
    void client.groups(controller.signal).then(
      (groups) => {
        if (!controller.signal.aborted) setGroupChoices({ groups });
      },
      (error) => {
        if (!controller.signal.aborted) setGroupChoices({ groups: [], failure: sharingFailure(error) });
      },
    );
    return () => controller.abort();
  }, [client, online, manage, groupVersion]);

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
    const controller = writing.start(online && manage && (replay || (!!snapshot && !!read.live && (!waiting || !!attempt))));
    if (!controller) return false;
    const { signal } = controller;
    const retrying = attempt !== undefined;
    setBusy(true);
    setWrite({});
    try {
      const groups = groupChoices.groups ?? [];
      attempt ??= await operation.prepare(change, snapshot!, groups, permission);
      const { result } = await operation.send(attempt, groups, currentPermission.current.online, signal, retrying);
      if (signal.aborted) return false;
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
        setRead({ snapshot: error.snapshot, live: true });
        setWrite({ failure, person: error.person });
      } else {
        setWrite({ failure, attempt: failure.retry === "write" ? attempt : undefined });
        if (failure.hide) {
          setRead({});
          void sync().catch(() => undefined);
        } else if (failure.message === "mobileSharing.manageDenied") {
          denyManage(true);
          void sync().catch(() => undefined);
        } else if (failure.message === "mobileSharing.writeUncertain" || failure.message === "mobileSharing.changedMeanwhile") {
          await refresh(signal);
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
      reloadGroups((value) => value + 1);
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
    reloadGroups: () => reloadGroups((value) => value + 1),
    busy,
    send,
    discard,
  };
}
