import { createContext, useContext, useEffect, useRef, useState, type RefObject } from "react";
import type { ViewInstance } from "react-native";

/** What an item's page tells its sections, so that one can wait with what it loads until it is about to be seen. */
export type SeenPage = {
  /** What scrolls, or stands still, on the screen. */
  pane: RefObject<ViewInstance | null>;
  /** After each scroll and whenever something got another place or size. */
  onMove(listener: () => void): () => void;
  /**
   * A field of the app's own native text view is written in, or opened for it: the page keeps all of it above the keyboard.
   * React Native does that for its own fields only. Called again as the field grows and as something is typed.
   */
  keepInSight(field: ViewInstance): void;
  /** Writing in it has ended. */
  letGo(field: ViewInstance): void;
  /** Scrolls to something once, as far as needed. */
  show(view: ViewInstance): void;
};
export const SeenContext = createContext<SeenPage | undefined>(undefined);

/**
 * How far the page scrolls to show a field above the keyboard, with `margin` around it; 0 when it is in sight. Of one higher
 * than what is left, the end is shown: there it is typed. `y` counts from the top of the page's visible part.
 */
export function scrollToShow({ y, height, shown, margin }: { y: number; height: number; shown: number; margin: number }): number {
  const below = y + height + margin - shown;
  if (below > 0) return below;
  const above = y - margin;
  return above < 0 ? Math.max(above, below) : 0;
}

/** So early before it comes into sight, in points: as on the web. */
const MARGIN = 200;

/**
 * Whether the place of a section has been in sight, or nearly. `waits`: what is above it isn't there yet, so where it stands
 * says nothing about where it will.
 */
export function useSeen(waits: boolean) {
  const place = useRef<ViewInstance>(null);
  const look = useRef<() => void>(undefined);
  const page = useContext(SeenContext);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (seen || waits) return;
    if (!page) return setSeen(true);
    let current = true;
    const measure = () =>
      page.pane.current?.measureInWindow((_x, top, _width, height) =>
        place.current?.measureInWindow((_left, y, width, own) => {
          // Before the first layout nothing has a size.
          if (current && height > 0 && width > 0 && y < top + height + MARGIN && y + own > top - MARGIN) setSeen(true);
        }),
      );
    look.current = measure;
    measure();
    const stop = page.onMove(measure);
    return () => {
      current = false;
      look.current = undefined;
      stop();
    };
  }, [page, seen, waits]);
  /** `onLayout`: its place is known first when it is laid out. */
  return { place, seen, onLayout: () => look.current?.() };
}
