import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, Animated, StyleSheet, View, type StyleProp, type ViewInstance, type ViewStyle } from "react-native";
import { colors, radius } from "../../design/tokens";
import type { Scroller } from "../../tabs/scroller";
import type { Place } from "../places";
import { findPlace } from "./load";
import { pathOf } from "./model";
import { useReader } from "./Prose";
import { RevealContext, route, type Reveal } from "./reveal";

/** A jump to a part of the body, by its path (`readPath` in places.ts), in the copy of the page it was looked up in. */
export type Jump = { path: string; n: number; shown: string };
let jumps = 0;
/** Jumps that ended: a body drawn again does not make them again. */
const ended = new WeakSet<Jump>();

type Shown = { shown: string } | null | undefined;

/**
 * The jump a page's body makes: to `place` once the body is there, or to a place or an entry of its contents asked for
 * later. A place the body does not hold leaves the page where it is, and is looked for again in the next copy of the
 * page until the person scrolls. A page that came back to a saved offset stays there.
 */
export function useJump(queue: Parameters<typeof findPlace>[0] | undefined, pageId: string, document: Shown, place: Place | undefined, scroller: Scroller | undefined) {
  const [jump, setJump] = useState<Jump>();
  const wanted = useRef<Place>(undefined);
  const opened = useRef(false);
  const shown = document?.shown;

  const seek = useCallback(() => {
    const goal = wanted.current;
    if (!queue || shown === undefined || !goal) return;
    void findPlace(queue, pageId, shown, goal).then(
      (path) => {
        if (path !== undefined && wanted.current === goal) setJump({ path, n: ++jumps, shown });
      },
      () => undefined,
    );
  }, [queue, pageId, shown]);

  const key = place && JSON.stringify(place);
  useEffect(() => {
    const back = !opened.current && scroller?.restored;
    opened.current = true;
    wanted.current = key && !back ? (JSON.parse(key) as Place) : undefined;
  }, [key, scroller]);
  useEffect(seek, [seek, key]);
  const settled = useCallback(() => {
    wanted.current = undefined;
  }, []);
  useEffect(() => scroller?.onDrag(settled), [scroller, settled]);

  return {
    jump: jump?.shown === shown ? jump : undefined,
    settled,
    jumpTo: useCallback(
      (to: Place) => {
        wanted.current = to;
        seek();
      },
      [seek],
    ),
    /** To a block by its key in the copy on screen: an entry of the page's contents. */
    jumpToKey: useCallback(
      (block: string) => {
        wanted.current = undefined;
        if (shown !== undefined) setJump({ path: pathOf(block), n: ++jumps, shown });
      },
      [shown],
    ),
  };
}

type Rect = { x: number; y: number; width: number; height: number };

/**
 * When a jump measures its part again, in milliseconds after it first found it: toggles, tabs and tables on the way
 * mount after it, and images above it take their size. The first ones always scroll, the later ones only if it moved.
 */
const MEASURES = [0, 50, 100, 200, 400, 700, 1_000, 1_500, 2_000];
const SCROLLS_UNTIL = 200;
const FOCUS_AT = 400;
const FLASH_MS = 2_500;
/** How long a part may take to mount: a long page draws its blocks a batch per frame. */
const MOUNT_MS = 10_000;

/**
 * The body of a page, scrolled to the part a jump leads to and coloured there for a moment, as the web does. With Reduce
 * Motion the colour goes at once rather than fading. A drag ends the jump: the page stays where the person moved it.
 */
export function JumpBody({
  jump,
  scroller,
  settled,
  style,
  children,
}: {
  jump: Jump | undefined;
  scroller: Scroller | undefined;
  settled: () => void;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}) {
  const { scheme } = useReader();
  const body = useRef<ViewInstance>(null);
  const [views] = useState(() => new Map<string, ViewInstance>());
  const [refs] = useState(() => new Map<string, (view: ViewInstance | null) => void>());
  const passed = useRef<ReadonlyMap<string, number>>(new Map());
  const width = useRef(0);
  const [flash, setFlash] = useState<{ n: number; rect: Rect }>();

  const reveal = useMemo<Reveal>(() => {
    if (jump) passed.current = new Map([...passed.current, ...route(jump.path).map((path) => [path, jump.n] as const)]);
    return {
      passed: passed.current,
      ref(path) {
        let ref = refs.get(path);
        if (!ref) {
          ref = (view) => {
            if (view) views.set(path, view);
            else views.delete(path);
          };
          refs.set(path, ref);
        }
        return ref;
      },
    };
  }, [jump, refs, views]);

  useEffect(() => {
    if (!jump || ended.has(jump)) return;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const later = (run: () => void, ms: number) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        run();
      }, ms);
      timers.add(timer);
    };
    // The part itself, or the nearest one around it that is mounted.
    const target = () => {
      for (const path of route(jump.path).reverse()) {
        const view = views.get(path);
        if (view) return view;
      }
    };
    let last: number | undefined;
    const measure = (scrolls: boolean) => {
      const view = target();
      const container = body.current;
      if (!view || !container) return;
      view.measureLayout(
        container,
        (x, y, own, height) => {
          // A cell a wide table has scrolled out of view: its whole row is coloured.
          const inside = width.current - x;
          setFlash({ n: jump.n, rect: inside < 24 ? { x: 0, y, width: width.current, height } : { x, y, width: Math.min(own, inside), height } });
          const content = scroller?.view.current?.getInnerViewRef();
          if (!scroller || !content) return;
          container.measureLayout(
            content,
            (_x, top) => {
              const offset = Math.max(0, Math.round(top + y - scroller.height / 5));
              if (!scrolls && offset === last) return;
              last = offset;
              scroller.view.current?.scrollTo({ y: offset, animated: false });
            },
            () => undefined,
          );
        },
        () => undefined,
      );
    };
    const focus = () =>
      void AccessibilityInfo.isScreenReaderEnabled().then((reading) => {
        const view = reading && target();
        if (view) AccessibilityInfo.sendAccessibilityEvent(view, "focus");
      });
    const end = () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    };
    const stop = scroller?.onDrag(() => {
      ended.add(jump);
      end();
    });
    const started = Date.now();
    const begin = () => {
      if (!target()) {
        if (Date.now() - started < MOUNT_MS) later(begin, 16);
        return;
      }
      for (const at of MEASURES) later(() => measure(at <= SCROLLS_UNTIL), at);
      later(focus, FOCUS_AT);
      later(() => {
        ended.add(jump);
        settled();
      }, FLASH_MS);
    };
    begin();
    return () => {
      end();
      stop?.();
    };
  }, [jump, scroller, settled, views]);

  const flashed = flash?.n;
  const gone = useCallback(() => setFlash((current) => (current?.n === flashed ? undefined : current)), [flashed]);
  return (
    <View
      ref={body}
      style={style}
      onLayout={({ nativeEvent }) => {
        width.current = nativeEvent.layout.width;
      }}
    >
      <RevealContext.Provider value={reveal}>{children}</RevealContext.Provider>
      {flash && <Flash key={flash.n} rect={flash.rect} color={colors.tint[scheme]} gone={gone} />}
    </View>
  );
}

function Flash({ rect, color, gone }: { rect: Rect; color: string; gone: () => void }) {
  const [opacity] = useState(() => new Animated.Value(0.28));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .catch(() => false)
      .then((reduced) => {
        if (!live) return;
        if (!reduced) Animated.timing(opacity, { toValue: 0, duration: FLASH_MS, useNativeDriver: true }).start();
        timer = setTimeout(gone, FLASH_MS);
      });
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [opacity, gone]);
  return (
    <Animated.View
      pointerEvents="none"
      accessibilityElementsHidden
      style={[
        styles.flash,
        { left: rect.x - 4, top: rect.y - 2, width: rect.width + 8, height: rect.height + 4, backgroundColor: color, opacity },
      ]}
    />
  );
}

const styles = StyleSheet.create({ flash: { position: "absolute", borderRadius: radius.control } });
