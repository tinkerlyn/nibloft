import { useEffect, useRef, useState, type ComponentRef } from "react";
import { Animated, type GestureResponderEvent, type View } from "react-native";

export type DragOptions<D, S> = {
  /** The drop target under a point, in the dragging view's coordinates. */
  spotAt: (x: number, y: number) => S | undefined;
  sameSpot: (a: S | undefined, b: S | undefined) => boolean;
  /** The item was let go over a target. */
  drop: (drag: D, spot: S) => void;
  /** Called on every frame of a drag, with where the finger is: scroll near an edge, and say whether it scrolled. */
  frame?: (x: number, y: number) => boolean;
};

/**
 * Touch and hold, then move: the dragging view takes the touch over from the item that was held, a copy of the item
 * follows the finger, and the target under it is tracked until the finger lifts. Used by the board (cards and columns)
 * and the calendar (entries moved to another day). Items also offer a way to move without dragging, for VoiceOver.
 */
export function useDrag<D, S>(options: DragOptions<D, S>) {
  const latest = useRef(options);
  latest.current = options;
  const [drag, setDrag] = useState<D>();
  const [over, setOver] = useState<S>();
  const dragRef = useRef<D | undefined>(undefined);
  const overRef = useRef<S | undefined>(undefined);
  const responder = useRef(false);
  const origin = useRef({ x: 0, y: 0 });
  const grab = useRef({ x: 0, y: 0 });
  const point = useRef({ x: 0, y: 0 });
  const ghost = useRef(new Animated.ValueXY()).current;
  const root = useRef<ComponentRef<typeof View>>(null);
  const frame = useRef<number | undefined>(undefined);

  const measure = () => root.current?.measureInWindow((x, y) => (origin.current = { x, y }));
  function track(x: number, y: number) {
    point.current = { x, y };
    ghost.setValue({ x: x - grab.current.x, y: y - grab.current.y });
    const spot = latest.current.spotAt(x, y);
    if (!latest.current.sameSpot(spot, overRef.current)) {
      overRef.current = spot;
      setOver(spot);
    }
  }
  function step() {
    frame.current = undefined;
    if (!dragRef.current) return;
    if (latest.current.frame?.(point.current.x, point.current.y)) track(point.current.x, point.current.y);
    frame.current = requestAnimationFrame(step);
  }
  /** Starts a drag from a touch and hold; `itemWidth` keeps the copy under the finger when the item is wider. */
  function lift(next: D, event: GestureResponderEvent, itemWidth: number) {
    const { pageX, pageY, locationX, locationY } = event.nativeEvent;
    measure();
    grab.current = { x: Math.min(locationX, itemWidth), y: locationY };
    dragRef.current = next;
    responder.current = false;
    setDrag(next);
    track(pageX - origin.current.x, pageY - origin.current.y);
    frame.current ??= requestAnimationFrame(step);
  }
  function finish(drop: boolean) {
    const current = dragRef.current;
    const spot = overRef.current;
    dragRef.current = undefined;
    overRef.current = undefined;
    responder.current = false;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    setDrag(undefined);
    setOver(undefined);
    if (drop && current !== undefined && spot !== undefined) latest.current.drop(current, spot);
  }
  // A touch and hold that ends without moving leaves the item as the responder: end the drag there.
  const release = () => requestAnimationFrame(() => dragRef.current && !responder.current && finish(false));
  useEffect(
    () => () => {
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    },
    [],
  );

  /** The dragging view's touch handlers: it captures the touch while something is lifted. */
  const handlers = {
    ref: root,
    onLayout: measure,
    onStartShouldSetResponderCapture: () => !!dragRef.current,
    onMoveShouldSetResponderCapture: () => !!dragRef.current,
    onResponderGrant: () => {
      responder.current = true;
    },
    onResponderMove: ({ nativeEvent }: GestureResponderEvent) => track(nativeEvent.pageX - origin.current.x, nativeEvent.pageY - origin.current.y),
    onResponderRelease: () => finish(true),
    onResponderTerminate: () => finish(false),
    onResponderTerminationRequest: () => false,
  };
  return { drag, over, lift, release, ghost, handlers, dragging: () => !!dragRef.current };
}
