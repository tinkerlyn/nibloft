import { useCallback, useEffect, useRef, useState } from "react";
import type { SyncEngine } from "../../sync/engine";

/** Whoever only passes a page or a view asks nothing. */
export const askAfter = 600;

/** What this iPad has of it, read again whenever something of it may have changed here. */
export function useShown<T>(engine: Pick<SyncEngine, "subscribeWatching"> | undefined, read: () => Promise<T | undefined>): T | undefined {
  const [shown, setShown] = useState<T>();
  useEffect(() => {
    if (!engine) return;
    let live = true;
    let version = 0;
    const refresh = () => {
      const at = ++version;
      const keep = (next?: T) => {
        if (live && at === version) setShown(next);
      };
      void read().then(keep, () => keep());
    };
    const stop = engine.subscribeWatching(refresh);
    refresh();
    return () => {
      live = false;
      stop();
    };
  }, [engine, read]);
  return shown;
}

/**
 * Asks the server when it is opened, when there is a connection again, when a change made here has arrived, and at once when
 * its sheet opens; never by itself. Returns the error of the last answer, and how to ask again.
 */
export function useAsked(ask: () => Promise<void>, { online, waiting, open }: { online: boolean; waiting: boolean; open: boolean }) {
  const [error, setError] = useState<unknown>();
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  const run = useCallback(
    () =>
      void ask().then(
        () => live.current && setError(undefined),
        (reason: unknown) => live.current && setError(reason),
      ),
    [ask],
  );
  useEffect(() => {
    if (!online || waiting) return;
    if (open) return run();
    const timer = setTimeout(run, askAfter);
    return () => clearTimeout(timer);
  }, [online, waiting, open, run]);
  return error;
}
