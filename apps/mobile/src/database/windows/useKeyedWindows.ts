import { useEffect, useState, useSyncExternalStore } from "react";
import type { Viewport } from "../table/window";
import { KeyedWindows, emptyWindows } from "./keyed";

const emptySubscribe = () => () => undefined;
const emptySnapshot = () => emptyWindows;

/** Keyed windows (board columns, calendar days) over the page's open view; they follow it when another saved view opens. */
export function useKeyedWindows(viewport: Viewport | undefined) {
  const [windows, setWindows] = useState<KeyedWindows>();
  useEffect(() => {
    if (!viewport) return;
    const next = new KeyedWindows(viewport.reader());
    setWindows(next);
    return () => {
      next.close();
      setWindows((current) => (current === next ? undefined : current));
    };
  }, [viewport]);
  // The page re-renders whenever its viewport publishes, including after it switched to another open view.
  useEffect(() => {
    if (windows && viewport) windows.replace(viewport.reader());
  });
  const snapshot = useSyncExternalStore(windows?.subscribe ?? emptySubscribe, windows?.getSnapshot ?? emptySnapshot);
  return { windows, snapshot };
}
