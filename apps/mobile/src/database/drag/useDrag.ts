import { useEffect, useRef, useState, type ComponentRef } from "react";
import { Animated, type GestureResponderEvent, type View } from "react-native";
import { holdLive } from "../model/live";

export type DragOptions<D, S> = {
  /** The drop target under a point, in the dragging view's coordinates. */
  spotAt: (x: number, y: number) => S | undefined;
  sameSpot: (a: S | undefined, b: S | undefined) => boolean;
  /** The item was let go over a target. */
  drop: (drag: D, spot: S) => void;
  /** Called on every frame of a drag, with where the finger is: scroll near an edge, and say whether it scrolled. */
  frame?: (x: number, y: number) => boolean;
  /**
   * Told of each target under the finger, and of none when the drag ends. With it `over` stays empty: nothing is drawn
   * again while something is dragged past hundreds of cards, except what listens.
   */
  onOver?: (spot: S | undefined) => void;
};

export type Frame = { x: number; y: number; width: number; height: number };
/** Where a view is on the screen, as React's layout has it: answered at once by React Native's new architecture. */
export function frameOf(view: Pick<ComponentRef<typeof View>, "measure"> | null | undefined): Frame | undefined {
  let frame: Frame | undefined;
  view?.measure((_x, _y, width, height, x, y) => {
    if (width || height) frame = { x, y, width, height };
  });
  return frame;
}

/**
 * Drawn inside an item while it is lifted. An item that goes before the finger moves (another device deleted or moved it)
 * takes its touch along, and nothing would tell of the end: the drag ends with it.
 */
export function Lifted({ release }: { release: (() => void) | undefined }) {
  const latest = useRef(release);
  latest.current = release;
  useEffect(() => () => latest.current?.(), []);
  return null;
}

/**
 * Touch and hold, then move: the dragging view takes the touch over from the item that was held, a copy of the item
 * follows the finger, and the target under it is tracked until the finger lifts. Used by the board (cards and columns)
 * the rows of lists and tables, and the calendar (entries moved to another day). Items also offer a way to move without dragging, for VoiceOver.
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
  /** What others change waits for the end of the drag: nothing moves under the finger. */
  const resume = useRef<(() => void) | undefined>(undefined);

  /** Where the touches are said to be, less where React's layout puts the touched view: see `lift`. */
  const shift = useRef({ x: 0, y: 0 });

  const measure = () => root.current?.measure((_x, _y, _width, _height, pageX, pageY) => (origin.current = { x: pageX, y: pageY }));
  const toView = (pageX: number, pageY: number) => ({ x: pageX - origin.current.x - shift.current.x, y: pageY - origin.current.y - shift.current.y });
  function track(x: number, y: number) {
    point.current = { x, y };
    ghost.setValue({ x: x - grab.current.x, y: y - grab.current.y });
    const spot = latest.current.spotAt(x, y);
    if (latest.current.onOver) {
      overRef.current = spot;
      latest.current.onOver(spot);
      return;
    }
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
    // A native container can move the React content without React's layout knowing (the open sidebar of the split
    // view does), while touches count from the screen: the touched view tells the two apart.
    const target = event.target as unknown as Partial<Pick<ComponentRef<typeof View>, "measure">> | null;
    shift.current = { x: 0, y: 0 };
    target?.measure?.((_x, _y, _width, _height, viewX, viewY) => (shift.current = { x: pageX - locationX - viewX, y: pageY - locationY - viewY }));
    grab.current = { x: Math.min(locationX, itemWidth), y: locationY };
    dragRef.current = next;
    resume.current ??= holdLive();
    responder.current = false;
    setDrag(next);
    const at = toView(pageX, pageY);
    track(at.x, at.y);
    frame.current ??= requestAnimationFrame(step);
  }
  function finish(drop: boolean) {
    const current = dragRef.current;
    // Worked out again: what is under the finger may have changed since it last moved.
    const spot = drop && current !== undefined ? latest.current.spotAt(point.current.x, point.current.y) : undefined;
    dragRef.current = undefined;
    overRef.current = undefined;
    responder.current = false;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    setDrag(undefined);
    setOver(undefined);
    latest.current.onOver?.(undefined);
    if (drop && current !== undefined && spot !== undefined) latest.current.drop(current, spot);
    resume.current?.();
    resume.current = undefined;
  }
  // A touch and hold that ends without moving leaves the item as the responder: end the drag there.
  const release = () => requestAnimationFrame(() => dragRef.current && !responder.current && finish(false));
  useEffect(
    () => () => {
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
      resume.current?.();
      resume.current = undefined;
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
    onResponderMove: ({ nativeEvent }: GestureResponderEvent) => {
      if (!dragRef.current) return;
      const at = toView(nativeEvent.pageX, nativeEvent.pageY);
      track(at.x, at.y);
    },
    onResponderRelease: () => finish(true),
    onResponderTerminate: () => finish(false),
    onResponderTerminationRequest: () => false,
  };
  return { drag, over, lift, release, ghost, handlers, root, dragging: () => !!dragRef.current };
}
