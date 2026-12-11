import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ConnectionError } from "../connection/errors";
import { assertActive } from "../connection/http";
import { writeAdmin, type AdminWrite } from "./operation";
import type { AdminSectionProps } from "./sections";
import { isAdminRefusal, type AdminCheck, type AdminSession } from "./session";

export type AdminNotice = { kind: "saved" | "observed" | "unobserved" | "linkLost" | "needsCheck" } | { kind: "error"; error: unknown };

export function useAdminBusy(session: AdminSession) {
  return useSyncExternalStore(session.subscribe, session.isBusy, session.isBusy);
}

export function useAdminResource<T>(session: AdminSession, online: boolean, key: string, read: (signal: AbortSignal) => Promise<T>) {
  const resource = session.resource<T>(key);
  const [snapshot, setSnapshot] = useState(resource.snapshot);
  const [notice, setNotice] = useState<AdminNotice | undefined>(() => resource.check && { kind: "needsCheck" });
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(online);
  const current = useRef<AbortController | null>(null);

  const update = useCallback(
    (value: T) => {
      assertActive(session.signal);
      const snapshot = { value, at: Date.now() };
      resource.snapshot = snapshot;
      setSnapshot(snapshot);
      if (resource.check) {
        const { observed, invitation } = resource.check;
        setNotice({ kind: observed(value) ? (invitation ? "linkLost" : "observed") : "unobserved" });
        resource.check = undefined;
      }
    },
    [session, resource],
  );

  const load = useCallback(
    async (get = read) => {
      if (!session.isOnline() || current.current) return;
      const controller = new AbortController();
      const abort = () => controller.abort();
      current.current = controller;
      session.signal.addEventListener("abort", abort, { once: true });
      setError(undefined);
      setLoading(true);
      try {
        const value = await get(controller.signal);
        assertActive(controller.signal);
        update(value);
      } catch (error) {
        if (isAdminRefusal(error)) session.accessDenied();
        if (!controller.signal.aborted) setError(error);
      } finally {
        session.signal.removeEventListener("abort", abort);
        if (current.current === controller) current.current = null;
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [read, session, update],
  );

  useEffect(() => {
    if (online && !session.isBusy()) void load();
  }, [load, online, session]);
  useEffect(() => () => current.current?.abort(), []);

  return { snapshot, resource, loading, error, load, notice, setNotice };
}

export function useAdminChange<T>(props: AdminSectionProps, list: ReturnType<typeof useAdminResource<T>>) {
  const { session, stepUp, online } = props;
  const busy = useAdminBusy(session);
  const disabled = !online || busy || list.loading || list.error !== undefined || !list.snapshot || !!list.resource.check;
  const [refusal, setRefusal] = useState<unknown>();

  function change<R>(write: AdminWrite<R>, check: AdminCheck<T>, onSaved?: (value: R) => void, preflight?: () => boolean) {
    if (disabled || list.resource.check || !session.isOnline() || session.isBusy()) return;
    void session.exclusive(async () => {
      if (preflight && !preflight()) return;
      setRefusal(undefined);
      list.setNotice(undefined);
      const result = await writeAdmin(session, stepUp, write, (possible) => {
        if (possible) list.resource.check = check;
        else if (list.resource.check === check) list.resource.check = undefined;
      });
      if (session.signal.aborted) return;
      if (result.kind === "saved") {
        list.resource.check = undefined;
        onSaved?.(result.value);
        if (session.signal.aborted) return;
        list.setNotice({ kind: "saved" });
        await list.load();
      } else if (result.kind === "unknown") {
        const error = result.error;
        if (error instanceof ConnectionError && (error.details.status ?? 0) >= 500) setRefusal(error);
        list.setNotice({ kind: "needsCheck" });
        if (!session.isOnline()) await session.recheck().catch(() => undefined);
        await list.load();
      } else {
        list.setNotice({ kind: "error", error: result.error });
        if (result.error instanceof ConnectionError && [404, 409].includes(result.error.details.status ?? 0)) await list.load();
      }
    });
  }

  return { change, disabled, busy, refusal };
}
