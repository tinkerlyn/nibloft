import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { Keyboard, ScrollView, StyleSheet, TextInput, useWindowDimensions, View, type ViewInstance } from "react-native";
import { NativeDiscussionViewport } from "../../../modules/shell";
import { layout as tokens, space, typeScale } from "../../design/tokens";
import type { DocumentControl } from "../../document/edit/DocumentEditor";
import { useNewestPlace } from "../../document/passages";
import type { Place } from "../../document/places";
import type { LayoutTab, PresentationLayout } from "../../reuse/presentation";
import { usePageInset } from "../../shell/GutterFrame";
import { useScroller, type Scroller } from "../../tabs/scroller";
import type { KnownTab } from "../presentation/lastTab";
import { openTab, tabParts, type ItemContents, type ItemPart } from "./contents";
import { scrollToShow, SeenContext, type SeenPage } from "./seen";
import { TabStrip } from "./TabStrip";

/** Where a part stands. `side`: beside the main column. `text`: on the tab with the text, where what is empty needn't say so. */
/** `waits`: the text above it is still being loaded, so that is not yet where it will stand. */
export type PartPlace = { side: boolean; text: boolean; waits?: boolean };

export type TextProps = { visible: boolean; scroller: Scroller; control: Ref<DocumentControl>; onTyping: (typing: boolean) => void; onReady: () => void };
/**
 * The text of the page. "editor": it scrolls by itself, in a place as high as the page leaves. "reader": as long as it is, in
 * the page. "canvas": a file, notebook or whiteboard, which takes all gestures and stands outside of what scrolls.
 */
export type ItemText = {
  kind: "editor" | "reader" | "canvas";
  /** It is loaded, and says with `onReady` when it is there as long as it is. */
  loads?: boolean;
  draw: (props: TextProps) => ReactNode;
};

type Props = {
  pageId: string;
  layout: PresentationLayout;
  contents: ItemContents;
  /** The tab last chosen on the pages of this database. */
  lastTab?: KnownTab;
  /** Where in the text the page was opened. */
  place?: Place;
  header: ReactNode;
  draw: (part: ItemPart, place: PartPlace) => ReactNode;
  text?: ItemText;
  /** Something other than the text is typed in: a property, a comment. */
  busy: boolean;
  /** A person chose a tab: what they had open on the old one is put away, and the new one remembered. */
  onChoose: (tab: LayoutTab) => void;
  onTouchEnd?: () => void;
  children?: ReactNode;
};

/** The side column and what stays for the main one beside it, in points: about what the web asks for (54rem with its gutters). */
const SIDE = 272;
const GAP = space[8];
const WIDE = 720;
/** The text gets a page of its own height when less than this is left of it under the rest of its tab. */
const LEAST_TEXT = 320;
/** The same while somebody types, above the keyboard. */
const LEAST_TYPING = 180;
/** Above the header. A cover takes it back. */
export const itemPageTop = space[3];

/**
 * The page of an item: its header, the tabs, and the sections of the open one, in the main column and beside it, as on the web
 * (`PagePage` and `LayoutSlots` there).
 *
 * The text has one place, always the same child here, whatever the layout or the tab: the editor would lose the cursor and what
 * can be undone if it were mounted anew. On another tab it is hidden where it is, at the size it had, so that nothing in it is
 * measured again. New arrangements must keep to that.
 */
export function ItemPage({ pageId, layout, contents, lastTab, place, header, draw, text, busy, onChoose, onTouchEnd, children }: Props) {
  const inset = usePageInset();
  const { fontScale } = useWindowDimensions();
  const scroller = useScroller();
  const pane = useRef<ViewInstance>(null);
  const [view, setView] = useState({ width: 0, height: 0 });
  // Known before the page is first drawn: what stands beside the main column would jump there else.
  useLayoutEffect(() => {
    pane.current?.measureInWindow((_x, _y, width, height) => width > 0 && setView((was) => (was.width ? was : { width, height })));
  }, []);
  // Its sections ask again where they stand.
  const movers = useRef(new Set<() => void>());
  const moved = () => {
    for (const listener of [...movers.current]) listener();
  };
  const [ready, setReady] = useState(false);
  // Where the text begins in the page: its column's top and its own in there.
  const [top, setTop] = useState({ body: 0, text: 0 });
  const [sideHeight, setSideHeight] = useState(0);

  const at = useNewestPlace(pageId, place);
  const [open, setOpen] = useState<{ tab?: KnownTab; turn: number }>(() => ({ tab: at && openTab({ layout, contents, writing: true }).home, turn: 0 }));
  const [typing, setTyping] = useState(false);
  const { home, tab, tabs } = openTab({ layout, contents, chosen: open.tab, lastTab, writing: typing });
  const visible = tab.id === home.id;
  const editor = text?.kind === "editor";
  const canvas = text?.kind === "canvas";
  const fills = editor && visible;

  // What is open stays open, whatever the page is changed to; also where somebody writes, once they are done.
  useEffect(() => {
    if (open.tab?.id !== tab.id || open.tab.name !== tab.name) setOpen(({ turn }) => ({ tab: { id: tab.id, name: tab.name }, turn }));
  }, [open.tab, tab.id, tab.name]);

  const control = useRef<DocumentControl>(null);
  /** The text was left while it was being typed in: typing goes on with its tab. */
  const typed = useRef(false);
  /** Set from leaving the text until its tab is shown again: what the text still says of itself is late. */
  const left = useRef(false);
  const onTyping = (now: boolean) => {
    if (!left.current) setTyping(now);
  };
  const onReady = useCallback(() => setReady(true), []);
  const choose = async (next: LayoutTab) => {
    onChoose(next);
    if (fills && next.id !== home.id) {
      // Before it is hidden, so that the next keys don't go into a text nobody sees.
      left.current = true;
      if (await control.current?.leave()) typed.current = true;
      setTyping(false);
    }
    setOpen(({ turn }) => ({ tab: { id: next.id, name: next.name }, turn: turn + 1 }));
  };
  const turned = useRef(open.turn);
  useEffect(() => {
    const chosen = turned.current !== open.turn;
    turned.current = open.turn;
    if (!visible) {
      // Also when the page was rearranged by somebody else.
      if (!left.current) void control.current?.leave();
      left.current = true;
      setTyping(false);
      return;
    }
    left.current = false;
    // Not when the tab opens because theirs is gone or a place in the text was asked for: no keyboard comes up unasked.
    if (typed.current && chosen) control.current?.comeBack();
    typed.current = false;
  }, [visible, open.turn]);

  // Each tab is scrolled to where it was left. The first time the tabs stay where they are, or come to the top if they were scrolled past.
  const offset = useRef(0);
  const offsets = useRef(new Map<string, number>());
  const wanted = useRef<number>(undefined);
  const stripTop = useRef(0);
  const contentHeight = useRef(0);
  const scrollTo = (y: number, animated = false) => scroller.view.current?.scrollTo({ y, animated });
  const shown = useRef({ layout: layout.id, tab: tab.id });
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = { layout: layout.id, tab: tab.id };
    // Another layout has other tabs: the page stays scrolled as it is.
    if (before.tab === tab.id || before.layout !== layout.id) return;
    offsets.current.set(before.tab, offset.current);
    wanted.current = offsets.current.get(tab.id) ?? Math.min(offset.current, stripTop.current);
    scrollTo(wanted.current);
  }, [layout.id, tab.id]);

  // How much of the page's bottom the on-screen keyboard covers.
  const [covered, setCovered] = useState(0);
  const shownHeight = useRef(0);
  shownHeight.current = view.height - covered;
  /** The field of a comment that is written on the page. */
  const written = useRef<ViewInstance>(undefined);
  const show = (view: ViewInstance) =>
    pane.current?.measureInWindow((_x, top) =>
      view.measureInWindow((_x, y, _width, height) => {
        if (!height) return;
        const by = scrollToShow({ y: y - top, height, shown: shownHeight.current, margin: space[3] });
        if (by) scrollTo(Math.max(0, offset.current + by), true);
      }),
    );
  const showWritten = () => {
    if (written.current) show(written.current);
  };
  const [seenPage] = useState<SeenPage>(() => ({
    pane,
    onMove(listener) {
      movers.current.add(listener);
      return () => void movers.current.delete(listener);
    },
    keepInSight(field) {
      written.current = field;
      show(field);
    },
    letGo(field) {
      if (written.current === field) written.current = undefined;
    },
    show,
  }));
  // The page is told how much is covered only after the keyboard has begun to come.
  useEffect(() => {
    if (covered) showWritten();
  }, [covered]);
  // UIKit's line of React Native's own fields is above the keyboard by now, but not the whole field.
  useEffect(() => {
    const shown = Keyboard.addListener("keyboardDidShow", () => {
      showWritten();
      const field = TextInput.State.currentlyFocusedInput();
      pane.current?.measureInWindow((_x, top) =>
        field?.measureInWindow((_x, y, _width, height) => {
          const hidden = y - top + height + space[3] - shownHeight.current;
          if (hidden > 0 && hidden < height + space[8]) scroller.view.current?.scrollTo({ y: offset.current + hidden, animated: true });
        }),
      );
    });
    return () => shown.remove();
  }, [scroller]);
  const above = top.body + top.text;
  const room = view.height - above;
  const wide = view.width - 2 * inset >= WIDE && fontScale < typeScale.accessibility;
  const parts = tabParts(tab, visible, contents, { fills, wide });
  // The main column is as wide on each tab if one of them has something beside it: the title and the text would jump else.
  const keepSide = wide && tabs.some((one) => tabParts(one, one.id === home.id, contents, { fills: editor, wide }).side.length > 0);

  let height = Math.min(view.height, Math.max(room >= LEAST_TEXT ? room : view.height, keepSide && parts.side.length ? sideHeight - top.text : 0));
  // Too little would be left to type in, or it would be out of sight: the page scrolls until there is nothing but the text.
  const alone = fills && typing && view.height > 0 && (above + height > view.height + 1 || room - covered < LEAST_TYPING);
  if (alone) height = view.height;
  const lastHeight = useRef(0);
  if (fills && height > 0) lastHeight.current = height;

  const from = useRef<number>(undefined);
  const scrolledTo = useRef(0);
  useEffect(() => {
    if (alone) {
      from.current ??= offset.current;
      scrolledTo.current = above;
      return scrollTo(above, true);
    }
    // Back, unless they moved the page meanwhile or left the tab.
    if (from.current !== undefined && visible && Math.abs(offset.current - scrolledTo.current) < 2) scrollTo(from.current, true);
    from.current = undefined;
  }, [alone, above, visible]);

  // A place in the text was asked for: its tab opens, and the page scrolls to the text, which finds the place itself.
  const asked = at && JSON.stringify(at);
  const latest = useRef({ home, above });
  latest.current = { home, above };
  useEffect(() => {
    if (!asked) return;
    const { home, above } = latest.current;
    setOpen(({ turn }) => ({ tab: { id: home.id, name: home.name }, turn }));
    if (!editor) return;
    const frame = requestAnimationFrame(() => {
      wanted.current = latest.current.above;
      scrollTo(above);
    });
    return () => cancelAnimationFrame(frame);
  }, [asked, editor]);

  const drawn = (some: readonly ItemPart[], place: PartPlace) => {
    // The same section by its kind: another layout has other ids, and what is open or typed in one stays.
    const seen: Record<string, number> = {};
    return some.map((part) => {
      const count = (seen[part.kind] = (seen[part.kind] ?? 0) + 1);
      return <Fragment key={`${part.kind} ${count}`}>{draw(part, place)}</Fragment>;
    });
  };
  const main: PartPlace = { side: false, text: visible };
  const slot = text && text.kind !== "canvas" && (
    <View
      key="text"
      style={visible ? (editor ? { height } : undefined) : editor ? [styles.hidden, { height: lastHeight.current || view.height }] : styles.none}
      pointerEvents={visible ? "auto" : "none"}
      accessibilityElementsHidden={!visible}
      onLayout={({ nativeEvent }) => {
        const { y } = nativeEvent.layout;
        if (visible) setTop((was) => (was.text === y ? was : { ...was, text: y }));
      }}
    >
      {text.draw({ visible, scroller, control, onTyping, onReady })}
    </View>
  );
  return (
    <SeenContext.Provider value={seenPage}>
      <View
        ref={pane}
        style={styles.flex}
        onLayout={({ nativeEvent: { layout } }) => {
          setView((was) => (was.width === layout.width && was.height === layout.height ? was : layout));
          moved();
        }}
      >
        <NativeDiscussionViewport style={styles.keyboard} pointerEvents="none" onKeyboardInset={({ nativeEvent }) => setCovered(nativeEvent.bottom)} />
        <ScrollView
          ref={scroller.view}
          style={canvas && visible ? styles.aboveCanvas : styles.flex}
          contentContainerStyle={{ ...tokens.page, ...styles.content, ...(fills && styles.untilText), ...(inset && { paddingHorizontal: inset }) }}
          keyboardShouldPersistTaps="handled"
          // The editor keeps its own cursor in sight, and this would scroll the page under it.
          automaticallyAdjustKeyboardInsets={!fills || busy}
          scrollEventThrottle={16}
          onLayout={({ nativeEvent }) => {
            scroller.height = nativeEvent.layout.height;
          }}
          onContentSizeChange={(_width, content) => {
            contentHeight.current = content;
            moved();
            // An answer to a thread above it came, for one.
            showWritten();
            if (wanted.current === undefined) return;
            const y = wanted.current;
            if (content - scroller.height >= y) wanted.current = undefined;
            scrollTo(y);
          }}
          onScroll={({ nativeEvent }) => {
            offset.current = nativeEvent.contentOffset.y;
            moved();
          }}
          onScrollBeginDrag={() => {
            wanted.current = undefined;
            from.current = undefined;
            // They look elsewhere: the page stays there until the next letter.
            written.current = undefined;
            scroller.dragged();
          }}
          onTouchEnd={onTouchEnd}
        >
          {header}
          {tabs.length > 1 && (
            <TabStrip
              layout={layout}
              tabs={tabs}
              open={tab}
              choose={(next) => void choose(next)}
              onLayout={({ nativeEvent }) => {
                stripTop.current = nativeEvent.layout.y;
              }}
            />
          )}
          <View
            key="body"
            style={[styles.body, keepSide && styles.columns]}
            onLayout={({ nativeEvent }) => {
              const { y } = nativeEvent.layout;
              setTop((was) => (was.body === y ? was : { ...was, body: y }));
            }}
          >
            <View key="main" style={keepSide && { width: view.width - 2 * inset - SIDE - GAP }}>
              <View key="above" style={styles.parts}>
                {drawn(parts.above, main)}
              </View>
              {slot}
              {!!parts.below.length && (
                <View key="below" style={[styles.parts, styles.below]}>
                  {drawn(parts.below, { ...main, waits: visible && !!text?.loads && !ready })}
                </View>
              )}
            </View>
            {keepSide && (
              <View key="side" style={styles.side}>
                <View style={styles.parts} onLayout={({ nativeEvent }) => setSideHeight(nativeEvent.layout.height)}>
                  {drawn(parts.side, { side: true, text: visible })}
                </View>
              </View>
            )}
          </View>
          {children}
        </ScrollView>
        {canvas && (
          <View
            key="canvas"
            style={visible ? styles.flex : styles.hiddenCanvas}
            pointerEvents={visible ? "auto" : "none"}
            accessibilityElementsHidden={!visible}
          >
            {text.draw({ visible, scroller, control, onTyping, onReady })}
          </View>
        )}
      </View>
    </SeenContext.Provider>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minHeight: 0 },
  keyboard: StyleSheet.absoluteFill,
  aboveCanvas: { flexGrow: 0, maxHeight: "40%" },
  content: { paddingTop: itemPageTop, paddingBottom: space[8] },
  untilText: { paddingBottom: 0 },
  body: { minWidth: 0, paddingTop: space[2] },
  columns: { flexDirection: "row", columnGap: GAP },
  side: { width: SIDE },
  parts: { gap: space[1] },
  below: { paddingTop: space[4] },
  none: { display: "none" },
  hidden: { position: "absolute", left: 0, right: 0, top: 0, opacity: 0 },
  hiddenCanvas: { ...StyleSheet.absoluteFill, opacity: 0 },
});
