import { useCallback, useEffect, useState } from "react";

/** Pages are drawn again once the zoom has been still for this long; meanwhile what is drawn is stretched. */
export const SETTLED = 220;

/**
 * The zoom that pages are drawn at, for the one they are shown at. It follows once that stops changing, except before
 * anything is drawn (`onDrawn`): there is nothing to stretch yet, and the zoom only gets its first value as the view is
 * measured, so a page drawn sooner would be drawn twice.
 */
export function useRenderScale(scale: number) {
  const [drawn, setDrawn] = useState(false);
  const [renderScale, setRenderScale] = useState(scale);
  if (!drawn && renderScale !== scale) setRenderScale(scale);
  useEffect(() => {
    if (renderScale === scale) return;
    const timer = setTimeout(() => setRenderScale(scale), SETTLED);
    return () => clearTimeout(timer);
  }, [scale, renderScale]);
  return { renderScale, onDrawn: useCallback(() => setDrawn(true), []) };
}
