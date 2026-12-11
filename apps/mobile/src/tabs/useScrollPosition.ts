import { useRef } from "react";
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from "react-native";

type ScrollEvent = NativeSyntheticEvent<NativeScrollEvent>;

/** Callers remount per history entry. Restore once its contents can reach the saved position. */
export function useScrollPosition(initialOffset: number, scrollTo: (y: number) => void, save?: (y: number) => void) {
  const position = useRef({ offset: initialOffset, restore: initialOffset > 0, viewport: 0, content: 0 });

  function restore() {
    const state = position.current;
    if (!state.restore || !state.viewport || state.content - state.viewport < state.offset) return;
    state.restore = false;
    scrollTo(state.offset);
  }

  function remember(event: ScrollEvent) {
    const state = position.current;
    if (!state.restore) state.offset = event.nativeEvent.contentOffset.y;
  }

  function savePosition(event: ScrollEvent) {
    remember(event);
    if (!position.current.restore) save?.(position.current.offset);
  }

  return {
    onLayout: (event: LayoutChangeEvent) => {
      position.current.viewport = event.nativeEvent.layout.height;
      restore();
    },
    onContentSizeChange: (_width: number, height: number) => {
      position.current.content = height;
      restore();
    },
    onScrollBeginDrag: (event: ScrollEvent) => {
      position.current.restore = false;
      remember(event);
    },
    onScroll: remember,
    onScrollEndDrag: savePosition,
    onMomentumScrollEnd: savePosition,
  };
}
