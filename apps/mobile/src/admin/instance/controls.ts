import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ConnectionError } from "../../connection/errors";
import { accountKey } from "../../connection/types";
import type { MessageKey } from "../../reuse/i18n";
import type { AccountRequest } from "../../security/request";
import { useAdminBusy } from "../resource";
import type { AdminSectionProps } from "../sections";
import { isAdminRefusal } from "../session";
import { performInstanceWrite, requireOnline, UncertainWrite, type Send } from "./writes";

export type Notice = { key: MessageKey; values?: Record<string, string | number> } | { error: unknown; key?: never };
type Observation<D> = (data: D) => boolean | undefined;
type Pending<D> = { observe: Observation<D>; result?: Notice };
type Write<D, T> = (
  | { run: (request: AccountRequest, signal: AbortSignal, send: Send) => Promise<T>; operate?: never }
  | { operate: (signal: AbortSignal) => Promise<T>; run?: never }
) & {
  observe: Observation<D>;
  done?: (result: T) => Notice;
  accept?: (result: T) => D;
  keepsSnapshot?: boolean;
  onObserved?: () => void;
  onError?: (error: unknown) => Notice | undefined;
};

export function useSessionScope({ session }: AdminSectionProps) {
  const { signal, identity } = session;
  const subscribe = useCallback(
    (update: () => void) => {
      signal.addEventListener("abort", update);
      return () => signal.removeEventListener("abort", update);
    },
    [signal],
  );
  const active = useSyncExternalStore(subscribe, () => !signal.aborted);
  const [scope, setScope] = useState({ signal, generation: 0 });
  if (scope.signal !== signal) setScope({ signal, generation: scope.generation + 1 });
  return { active, key: `${accountKey(identity)}:${scope.generation}` };
}

function sessionEnded(error: unknown) {
  return (
    error instanceof ConnectionError && ["signed_out", "needs_sign_in", "session_revoked", "session_expired", "server_identity_changed"].includes(error.code)
  );
}

function errorNotice(error: unknown): Notice {
  if (error instanceof ConnectionError) {
    if (["state_mismatch", "issuer_mismatch", "identity_mismatch"].includes(error.code)) return { key: "mobileSecurity.wrongCallback" };
    if (error.code === "throttled" && !error.details.status) return { key: "mobileInstance.rateLimit" };
  }
  return { error };
}

export function useAdminSection<D>(props: AdminSectionProps, id: string, read: (signal: AbortSignal) => Promise<D>) {
  const { session, stepUp, online } = props;
  const { isOnline } = session;
  const sheetBusy = useAdminBusy(session);
  const resource = session.resource<D, Pending<D>>(`instance:${id}`);
  const [snapshot, setSnapshot] = useState(resource.snapshot);
  const [notice, setNotice] = useState<Notice | undefined>(() => resource.check && checkNotice(resource.check));
  const [status, setStatus] = useState({ busy: false, failed: false });
  const lifetime = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const onObserved = useRef<Write<D, unknown>["onObserved"]>(undefined);
  const onlineRef = useRef(online);

  useLayoutEffect(() => {
    onlineRef.current = online;
  }, [online]);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const abort = () => controller.abort();
    if (session.signal.aborted) abort();
    session.signal.addEventListener("abort", abort, { once: true });
    return () => {
      abort();
      session.signal.removeEventListener("abort", abort);
    };
  }, [session.signal]);

  const available = useCallback(() => onlineRef.current && isOnline(), [isOnline]);
  const receive = useCallback(
    (value: D) => {
      if (session.signal.aborted) return;
      resource.snapshot = { value, at: Date.now() };
      setSnapshot(resource.snapshot);
    },
    [resource, session],
  );

  const load = useCallback(
    async (signal: AbortSignal) => {
      const data = await read(signal);
      if (signal.aborted) return;
      receive(data);
      const check = resource.check;
      resource.check = undefined;
      if (check) {
        const observed = check.result ? undefined : check.observe(data);
        if (observed) onObserved.current?.();
        onObserved.current = undefined;
        setNotice(
          check.result ?? {
            key: observed === true ? "mobileInstance.observed" : observed === false ? "mobileInstance.notObserved" : "mobileInstance.unconfirmed",
          },
        );
      }
    },
    [read, receive, resource],
  );

  const run = useCallback(
    async (work: (signal: AbortSignal) => Promise<void>, fail?: (error: unknown) => Notice | undefined) => {
      const signal = lifetime.current?.signal;
      if (!signal || signal.aborted || inFlight.current || !available()) return;
      inFlight.current = true;
      setStatus((previous) => ({ ...previous, busy: true }));
      setNotice(undefined);
      try {
        await work(signal);
        if (signal.aborted) return;
        if (resource.check) setNotice(checkNotice(resource.check));
        setStatus({ busy: false, failed: false });
      } catch (error) {
        if (signal.aborted) return;
        if (isAdminRefusal(error) || sessionEnded(error)) {
          setSnapshot(undefined);
          setNotice({ key: "mobileAdmin.accessEnded" });
          setStatus({ busy: false, failed: true });
          session.accessDenied(isAdminRefusal(error));
          return;
        }
        setNotice(resource.check ? checkNotice(resource.check) : (fail?.(error) ?? errorNotice(error)));
        setStatus({ busy: false, failed: !fail });
      } finally {
        inFlight.current = false;
      }
    },
    [available, resource, session],
  );

  const refresh = useCallback(() => void run(load), [run, load]);
  useEffect(() => {
    if (online) refresh();
  }, [online, refresh]);

  function write<T>(intent: Write<D, T>) {
    if (!snapshot || status.failed || resource.check || inFlight.current || session.isBusy() || !available()) return;
    void session
      .exclusive(() =>
        run(
          async (signal) => {
            let result: T;
            try {
              result = intent.operate
                ? await intent.operate(signal)
                : await performInstanceWrite(stepUp, available, signal, intent.run, (possible) => {
                    resource.check = possible ? { observe: intent.observe } : undefined;
                  });
            } catch (error) {
              if (intent.operate && error instanceof ConnectionError && ["approval_invalid", "cancelled"].includes(error.code) && available()) {
                try {
                  await load(signal);
                } catch (readError) {
                  if (isAdminRefusal(readError) || sessionEnded(readError)) throw readError;
                }
              }
              if (!(error instanceof UncertainWrite)) throw error;
              if (signal.aborted) return;
              if (intent.operate) resource.check = { observe: intent.observe };
              onObserved.current = intent.onObserved;
              if (intent.operate && !session.isOnline()) await session.recheck().catch(() => undefined);
              if (!signal.aborted && (intent.operate ? session.isOnline() : available())) await load(signal);
              return;
            }
            if (signal.aborted) return;
            resource.check = undefined;
            const done = intent.done?.(result) ?? { key: "common.saved" };
            if (intent.accept) {
              receive(intent.accept(result));
            } else if (!intent.keepsSnapshot) {
              resource.check = { observe: intent.observe, result: done };
              if (available()) await load(signal);
              return;
            }
            setNotice(done);
          },
          intent.onError ?? (() => undefined),
        ),
      )
      .catch((error: unknown) => {
        if (!session.signal.aborted) setNotice(errorNotice(error));
      });
  }

  return {
    snapshot,
    notice,
    ...status,
    pending: !!resource.check && !status.busy,
    refresh,
    write,
    receive,
    disabled: !snapshot || !online || sheetBusy || status.busy || !!resource.check || status.failed,
  };
}

function checkNotice(check: { result?: Notice }): Notice {
  return check.result ? { key: "mobileInstance.refreshSaved" } : { key: "mobileInstance.checkNeeded" };
}

export function checkOnline(props: AdminSectionProps, signal: AbortSignal) {
  requireOnline(() => props.online && props.session.isOnline(), signal);
}

export type InstanceSection<D> = ReturnType<typeof useAdminSection<D>>;
