import { useEffect, useState, useSyncExternalStore } from "react";
import type { Viewport } from "../table/window";
import { BoardWindows, emptyBoard } from "./windows";

const emptySubscribe = () => () => undefined;
const emptySnapshot = () => emptyBoard;

/** The board's column windows over the page's open view; they follow the view when another saved view opens. */
export function useBoardWindows(viewport: Viewport | undefined) {
  const [windows, setWindows] = useState<BoardWindows>();
  useEffect(() => {
    if (!viewport) return;
    const next = new BoardWindows(viewport.reader());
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
