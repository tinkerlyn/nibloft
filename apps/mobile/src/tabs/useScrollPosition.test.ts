import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent } from "react-native";
import { expect, it, vi } from "vitest";
import { useScrollPosition } from "./useScrollPosition";

vi.mock("react", () => ({ useRef: (current: unknown) => ({ current }) }));

const layout = (height: number) => ({ nativeEvent: { layout: { height } } }) as LayoutChangeEvent;
const scroll = (y: number) => ({ nativeEvent: { contentOffset: { x: 0, y } } }) as NativeSyntheticEvent<NativeScrollEvent>;

it("waits for layout and asynchronously laid-out content before applying the saved offset once", () => {
  const restore = vi.fn();
  const handlers = useScrollPosition(600, restore);
  handlers.onContentSizeChange(400, 900);
  expect(restore).not.toHaveBeenCalled();
  handlers.onLayout(layout(500));
  expect(restore).not.toHaveBeenCalled();
  handlers.onContentSizeChange(400, 1_500);
  handlers.onContentSizeChange(400, 1_800);
  expect(restore).toHaveBeenCalledExactlyOnceWith(600);
});

it("saves only completed dragging and momentum, and cancels pending restoration when the user drags", () => {
  const restore = vi.fn();
  const persist = vi.fn();
  const handlers = useScrollPosition(600, restore, persist);
  handlers.onLayout(layout(500));
  handlers.onScroll(scroll(0));
  handlers.onScrollBeginDrag(scroll(0));
  handlers.onScroll(scroll(20));
  handlers.onScroll(scroll(40));
  expect(persist).not.toHaveBeenCalled();
  handlers.onScrollEndDrag(scroll(50));
  handlers.onContentSizeChange(400, 1_800);
  handlers.onMomentumScrollEnd(scroll(110));
  expect(persist.mock.calls).toEqual([[50], [110]]);
  expect(restore).not.toHaveBeenCalled();
});
