import { useCallback, useLayoutEffect, useRef } from "react";
import type { PaletteAction } from "../reuse/palette";

/** A palette selection may finish its dismissal after permissions or the active page change. */
export function useCommandRunner(actions: readonly PaletteAction[], pageId: string | undefined, run: (id: string, action: PaletteAction) => void) {
  const latest = useRef({ actions, pageId, run });
  useLayoutEffect(() => {
    latest.current = { actions, pageId, run };
  }, [actions, pageId, run]);
  return useCallback(
    (id: string) => {
      const { actions, pageId: currentPage, run } = latest.current;
      if (id.startsWith("page:") && pageId !== currentPage) return;
      const action = actions.find((item) => item.id === id);
      if (action) run(id, action);
    },
    [pageId],
  );
}
