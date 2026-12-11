import { useRef, type ReactNode } from "react";
import { ScrollView, StyleSheet, type ScrollViewInstance, type StyleProp, type ViewStyle } from "react-native";
import { useScrollPosition } from "./useScrollPosition";

type Props = {
  label: string;
  initialOffset: number;
  saveOffset(offset: number): void;
  contentStyle: StyleProp<ViewStyle>;
  children: ReactNode;
};

export function PaneScroll({ label, initialOffset, saveOffset, contentStyle, children }: Props) {
  const scroll = useRef<ScrollViewInstance>(null);
  const position = useScrollPosition(initialOffset, (y) => scroll.current?.scrollTo({ y, animated: false }), saveOffset);
  return (
    <ScrollView ref={scroll} style={styles.scroll} contentContainerStyle={contentStyle} accessibilityLabel={label} scrollEventThrottle={64} {...position}>
      {children}
    </ScrollView>
  );
}

const styles = StyleSheet.create({ scroll: { flex: 1 } });
