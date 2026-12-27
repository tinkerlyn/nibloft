import { createContext, useContext, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { t } from "@nibloft/shared";
import { SurfaceStatus } from "./SurfaceStatus";

/** A page that opens sooner shows no words, only its frame. */
export const QUIET = 1_000;
/** Words once shown stay this long, even if the page is ready the next moment. */
export const STAY = 500;

/** Since when a page is waited for, and since when it says so (`performance.now()`). One for all it waits for in turn. */
export interface Wait {
  since?: number;
  said?: number;
}
export const WaitContext = createContext<Wait>({});

/**
 * The same for the skeletons in something, which otherwise show after 150 ms (`.nt-skeleton` in index.css). For what
 * `Opening` holds back: the second goes on from there, and after words they show at once.
 */
export function QuietSkeletons({ children }: { children: ReactNode }) {
  const wait = useContext(WaitContext);
  const [left] = useState(() => (wait.since === undefined ? QUIET : Math.max(0, wait.since + QUIET - performance.now())));
  return (
    <div className="contents" style={{ "--nt-waited": `${150 - left}ms` } as CSSProperties}>
      {children}
    </div>
  );
}

/** Whether to say that something is waited for: not at first, and then for a moment even if it is `ready` by then. */
export function useWaitSaid(ready: boolean): boolean {
  const wait = useContext(WaitContext);
  // The code, the store and the content are waited for by different components: the words go on from one to the next.
  const [said, setSaid] = useState(() => wait.said !== undefined);
  useEffect(() => {
    const now = performance.now();
    if (ready && !said) {
      wait.since = wait.said = undefined;
      return;
    }
    wait.since ??= now;
    if (said && !ready) return;
    const timer = setTimeout(
      () => {
        if (!ready) wait.said = performance.now();
        setSaid(!ready);
      },
      (ready ? (wait.said ?? now) + STAY : wait.since + QUIET) - now,
    );
    return () => clearTimeout(timer);
  }, [wait, ready, said]);
  return said;
}

/** In the place of a page's body until that is `ready`: nothing at first, and words once it takes long. */
export function Opening({ type, ready = false, children }: { type: string | null; ready?: boolean; children?: ReactNode }) {
  const said = useWaitSaid(ready);
  if (ready && !said) return children;
  return (
    <SurfaceStatus loading>
      {said && t(type === "notebook" ? "notebook.loading" : type === "whiteboard" ? "whiteboard.loading" : "common.loading")}
    </SurfaceStatus>
  );
}
