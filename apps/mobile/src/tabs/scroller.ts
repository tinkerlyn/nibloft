import { createContext, useRef, type RefObject } from "react";
import type { ScrollViewInstance } from "react-native";

/** The scroll view a page's body is in, for what has to scroll it to a place in the body. */
export type Scroller = {
  view: RefObject<ScrollViewInstance | null>;
  /** The visible height, once laid out. */
  height: number;
  /** The scroll view came back to a saved offset: that is where the person was, not the place the page was opened at. */
  readonly restored: boolean;
  /** Tells the scroller that the person drags the content; `onDrag` listens. */
  dragged(): void;
  onDrag(listener: () => void): () => void;
};

export const ScrollerContext = createContext<Scroller | undefined>(undefined);

function createScroller(restored: boolean): Scroller {
  const listeners = new Set<() => void>();
  return {
    view: { current: null },
    height: 0,
    restored,
    dragged: () => [...listeners].forEach((listener) => listener()),
    onDrag(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/** The scroller of a scroll view this component draws: give it the view's `ref`, its layouts and its drags. */
export function useScroller(restored = false): Scroller {
  const own = useRef<Scroller>(undefined);
  return (own.current ??= createScroller(restored));
}
