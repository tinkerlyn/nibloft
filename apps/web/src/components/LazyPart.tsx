import { createElement, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { t } from "@nibloft/shared";
import type { code } from "../lib/screens";
import { serverReachable } from "../lib/staleChunk";
import { Button, CancelButton, Modal } from "./ui";

/*
 * Parts of a page (a dialog, a menu, a setting) whose code is loaded when they are drawn. When it can't be loaded they
 * say so in their own place, with a way to try again, and the page around them stays. Every such part goes through here,
 * never through React's lazy() alone, whose failure takes the whole screen with it.
 *
 * Whole screens are another matter (lib/screens.ts, ChunkErrorBoundary): they reload the tab to get a new version. A
 * part never does, as the page behind it may be in the middle of an edit.
 */

type Part<M> = ReturnType<typeof code<M>>;

/**
 * "outdated": the server answers but the file doesn't come. As after an update; or in Safari, which remembers that a
 * file it imports once failed. Reloading helps with both.
 */
export type LoadFailure = "unreachable" | "outdated";

export async function loadPart<M>(part: Part<M>, reachable = serverReachable): Promise<{ module: M } | { failure: LoadFailure }> {
  try {
    return { module: await part.get() };
  } catch {
    if (!(await reachable())) return { failure: "unreachable" };
    // Once more: the connection may just have come back.
    return part.get().then(
      (module) => ({ module }),
      () => ({ failure: "outdated" as const }),
    );
  }
}

/** The code of a part, once it is there, or why it isn't. A new value of `again` asks once more, as `retry` does. */
export function usePart<M>(part: Part<M>, again?: unknown) {
  const [module, setModule] = useState(part.loaded);
  const [failure, setFailure] = useState<LoadFailure>();
  const [attempt, setAttempt] = useState(0);
  const [trying, setTrying] = useState(false);
  useEffect(() => {
    if (module) return;
    let open = true;
    void loadPart(part).then((result) => {
      if (!open) return;
      setTrying(false);
      if ("module" in result) setModule(() => result.module);
      else setFailure(result.failure);
    });
    return () => void (open = false);
  }, [part, module, attempt, again]);
  const retry = () => {
    setTrying(true);
    setAttempt((n) => n + 1);
  };
  return { module, failure, trying, retry };
}

/** What stands in the place of a part that couldn't be loaded: a dialog where one was asked for (`onClose`). */
export function LoadFailed({ failure, trying, onRetry, onClose }: { failure: LoadFailure; trying: boolean; onRetry: () => void; onClose?: () => void }) {
  const outdated = failure === "outdated";
  const hint = <p>{t(outdated ? "common.loadOutdatedHint" : "common.loadFailedHint")}</p>;
  const again = (
    <Button type="button" disabled={trying} onClick={outdated ? () => window.location.reload() : onRetry}>
      {t(outdated ? "offline.reload" : "common.tryAgain")}
    </Button>
  );
  if (onClose)
    return (
      <Modal title={t("common.loadFailed")} onClose={onClose} trapFocus>
        <div role="alert" data-load-failed={failure} className="space-y-4 text-sm text-neutral-600 dark:text-neutral-400">
          {hint}
          <div className="flex justify-end gap-2">
            <CancelButton onClose={onClose} label={t("common.close")} />
            {again}
          </div>
        </div>
      </Modal>
    );
  return (
    <div role="alert" data-load-failed={failure} className="flex flex-col items-start gap-2 p-2 text-left text-sm text-neutral-600 dark:text-neutral-400">
      <p className="font-medium text-neutral-800 dark:text-neutral-200">{t("common.loadFailed")}</p>
      {hint}
      {again}
    </div>
  );
}

/** A component in such a part. One already loaded is drawn at once. */
export function lazyPart<M, P extends object>(
  part: Part<M>,
  pick: (module: M) => ComponentType<P>,
  {
    closes,
    fallback = null,
    frame = (notice) => notice,
  }: {
    /** For a dialog: how it is closed. Its failure is then a dialog too. */
    closes?: (props: P) => () => void;
    /** While it loads. */
    fallback?: ReactNode;
    /** What the notice of a failure stands in. */
    frame?: (notice: ReactNode) => ReactNode;
  } = {},
) {
  return function LazyPart(props: P) {
    const { module, failure, trying, retry } = usePart(part);
    if (module) return createElement(pick(module), props);
    if (!failure) return fallback;
    return frame(<LoadFailed failure={failure} trying={trying} onRetry={retry} onClose={closes?.(props)} />);
  };
}
