import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { codeFor } from "../auth/authorization";
import { ConnectionError } from "../connection/errors";
import { sectionState, type SectionState } from "./online";

type ActionError = "cancelled" | "timeout" | "wrongAccount" | "failed" | "badCode" | "noSetup";

function actionError(error: unknown): ActionError {
  const code = codeFor(error);
  if (code === "cancelled" || code === "timeout") return code;
  if (["callback_mismatch", "state_mismatch", "issuer_mismatch"].includes(code)) return "wrongAccount";
  if (error instanceof ConnectionError) {
    if (error.details.serverCode === "bad_code") return "badCode";
    if (error.details.serverCode === "no_setup") return "noSetup";
  }
  return "failed";
}

export function useSection<T>(read: (signal: AbortSignal) => Promise<T>, online: boolean, enabled = true) {
  const [state, setState] = useState<SectionState<T>>({});
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (!enabled) return;
    if (!online) {
      setState((previous) => sectionState(previous, "offline"));
      return;
    }
    const controller = new AbortController();
    setState((previous) => sectionState(previous, "loading"));
    void read(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState((previous) => sectionState(previous, { data }));
      },
      () => {
        if (!controller.signal.aborted) setState((previous) => sectionState(previous, "failed"));
      },
    );
    return () => controller.abort();
  }, [enabled, online, read, revision]);
  return { ...state, refresh };
}

/** A dialog can only display results while this mounted instance owns the request. */
export function useSecurityAction() {
  const [status, setStatus] = useState<{ busy?: boolean; error?: ActionError; done?: string }>({});
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);

  async function run<T>(work: (signal: AbortSignal) => Promise<T>, receive?: (value: T) => void) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setStatus({ busy: true });
    try {
      const result = await work(controller.signal);
      if (!controller.signal.aborted) receive?.(result);
    } catch (error) {
      if (!controller.signal.aborted) setStatus({ error: actionError(error) });
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setStatus((current) => ({ ...current, busy: false }));
    }
  }
  /** Says what the last action did, until the next one starts. */
  const notify = (done: string) => setStatus((current) => ({ ...current, done }));
  return { ...status, run, notify };
}
