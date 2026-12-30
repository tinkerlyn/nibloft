import { createContext, useContext, useState, type ReactNode } from "react";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import { pageGutter } from "../design/tokens";

const InsetContext = createContext(0);

/**
 * The gutter a page applies between its content and the edges of its pane: the sidebar, the inspector, the screen edge
 * or the other pane of Open Beside. It is 0 outside a `GutterFrame` (the inspector, sheets), which supply their own insets.
 */
export const usePageInset = () => useContext(InsetContext);

/** The padding style of a page's content, or nothing outside a frame. */
export function usePageInsetStyle() {
  const inset = usePageInset();
  return inset ? { paddingHorizontal: inset } : undefined;
}

/**
 * The frame of every page in a pane: Document, database and its views, row page, Home, Tasks, Reminders, Library,
 * Graph, Search, and the title of File, Notebook and Whiteboard pages. It measures its pane and gives the pages one
 * gutter (`layout.pageGutter`, by the pane's width), so that nothing touches the pane's edges, also on a full-width page.
 * A page applies it to its content with `usePageInset`, and a scroll view applies it as content padding, so the
 * scroll bar stays at the pane's edge. An ink canvas that fills the pane ignores it.
 */
export function GutterFrame({ children }: { children: ReactNode }) {
  const window = useWindowDimensions();
  const [width, setWidth] = useState(0);
  return (
    <View style={styles.frame} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      <InsetContext.Provider value={pageGutter(width || window.width)}>{children}</InsetContext.Provider>
    </View>
  );
}

/** For a page's content that shows in the gutter of another page already: it adds none of its own. */
export function GutterFree({ children }: { children: ReactNode }) {
  return <InsetContext.Provider value={0}>{children}</InsetContext.Provider>;
}

/** Applies the gutter to a header or text outside a scroll view. */
export function GutterInset({ children }: { children: ReactNode }) {
  return <View style={usePageInsetStyle()}>{children}</View>;
}

/**
 * A banner that runs to the pane's edges, as the web's page cover does, inside content that applies the gutter: it takes
 * the gutter back with a negative margin. Outside a frame it is a plain View.
 */
export function GutterBleed({ children }: { children: ReactNode }) {
  const inset = usePageInset();
  return <View style={inset ? { marginHorizontal: -inset } : undefined}>{children}</View>;
}

const styles = StyleSheet.create({ frame: { flex: 1, minWidth: 0 } });
