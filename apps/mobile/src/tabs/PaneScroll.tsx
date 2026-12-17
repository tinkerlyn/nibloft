import { useRef, type ReactNode } from "react";
import { ScrollView, StyleSheet, type ScrollViewInstance } from "react-native";
import { layout, space } from "../design/tokens";
import { usePageInsetStyle } from "../shell/GutterFrame";
import { useScrollPosition } from "./useScrollPosition";

type Props = {
  label: string;
  initialOffset: number;
  saveOffset(offset: number): void;
  children: ReactNode;
};

export function PaneScroll({ label, initialOffset, saveOffset, children }: Props) {
  const scroll = useRef<ScrollViewInstance>(null);
  const inset = usePageInsetStyle();
  const position = useScrollPosition(initialOffset, (y) => scroll.current?.scrollTo({ y, animated: false }), saveOffset);
  return (
    <ScrollView ref={scroll} style={styles.scroll} contentContainerStyle={{ ...paneContentStyle, ...inset }} accessibilityLabel={label} scrollEventThrottle={64} {...position}>
      {children}
    </ScrollView>
  );
}

export const paneContentStyle = { ...layout.page, paddingTop: space[5], gap: space[2] };
const styles = StyleSheet.create({ scroll: { flex: 1 } });
