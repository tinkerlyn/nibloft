import { createContext, useRef, useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, type LayoutChangeEvent, type ScrollViewInstance } from "react-native";
import { layout, space } from "../design/tokens";
import { usePageInsetStyle } from "../shell/GutterFrame";
import { useScrollPosition } from "./useScrollPosition";

type Props = {
  label: string;
  initialOffset: number;
  saveOffset(offset: number): void;
  children: ReactNode;
};

/**
 * The height of the pane's scroll view, once measured: content that fills the rest of the pane below what precedes it
 * (the Document editor under the page's cover and title) sizes itself from it, so the pane does not scroll around it.
 */
export const PaneHeightContext = createContext<number | undefined>(undefined);

export function PaneScroll({ label, initialOffset, saveOffset, children }: Props) {
  const scroll = useRef<ScrollViewInstance>(null);
  const inset = usePageInsetStyle();
  const [height, setHeight] = useState<number>();
  const position = useScrollPosition(initialOffset, (y) => scroll.current?.scrollTo({ y, animated: false }), saveOffset);
  const onLayout = (event: LayoutChangeEvent) => {
    setHeight(event.nativeEvent.layout.height);
    position.onLayout(event);
  };
  return (
    <ScrollView
      ref={scroll}
      style={styles.scroll}
      contentContainerStyle={{ ...paneContentStyle, ...inset }}
      accessibilityLabel={label}
      scrollEventThrottle={64}
      {...position}
      onLayout={onLayout}
    >
      <PaneHeightContext.Provider value={height}>{children}</PaneHeightContext.Provider>
    </ScrollView>
  );
}

export const paneContentStyle = { ...layout.page, paddingTop: space[5], gap: space[2] };
const styles = StyleSheet.create({ scroll: { flex: 1 } });
