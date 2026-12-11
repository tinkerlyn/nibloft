import { useLayoutEffect, useRef, type ComponentRef, type ReactNode, type Ref } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { recycledRowKey, viewportRange, type Range, type WindowRow, type Slot, type makeLayout } from "./window";

type Props = {
  source: ReturnType<typeof makeLayout>;
  rows: ReadonlyMap<number, WindowRow>;
  range: Range;
  rowHeight: number;
  width: number;
  onRange: (range: Range, anchorIndex?: number) => void;
  anchor?: { from: number; to: number };
  editingRowId?: string;
  scrollRef?: Ref<ComponentRef<typeof ScrollView>>;
  onOffset?: (offset: number) => void;
  render: (index: number, slot: Slot, row?: WindowRow) => ReactNode;
};

// Keep a ring of native row containers. The scroll view only owns their positions and a spacer.
// Views leaving the window are reused at its other end. Row editors are keyed separately by row ID.
export function RecyclingRows({ source, rows, range, rowHeight, width, onRange, anchor, editingRowId, scrollRef, onOffset, render }: Props) {
  const offset = useRef(0);
  const height = useRef(0);
  const localScroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const appliedAnchor = useRef<typeof anchor>(undefined);
  useLayoutEffect(() => {
    if (!anchor || appliedAnchor.current === anchor) return;
    appliedAnchor.current = anchor;
    const y = Math.max(0, offset.current + (anchor.to - anchor.from) * rowHeight);
    offset.current = y;
    onOffset?.(y);
    localScroll.current?.scrollTo({ y, animated: false });
  }, [anchor, rowHeight, onOffset]);
  useLayoutEffect(() => {
    if (height.current) onRange(viewportRange(offset.current, height.current, rowHeight), Math.max(0, Math.floor(offset.current / rowHeight)));
  }, [onRange, rowHeight]);
  const pool = range.end - range.start;
  const count = Math.max(0, Math.min(range.end, source.count) - range.start);
  const slots = Array.from({ length: count }, (_, i) => range.start + i);
  return (
    <ScrollView
      ref={(view) => {
        localScroll.current = view;
        if (typeof scrollRef === "function") scrollRef(view);
        else if (scrollRef) scrollRef.current = view;
      }}
      style={styles.scroll}
      showsVerticalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      scrollEventThrottle={16}
      onLayout={({ nativeEvent }) => {
        height.current = nativeEvent.layout.height;
        onRange(viewportRange(offset.current, height.current, rowHeight), Math.max(0, Math.floor(offset.current / rowHeight)));
      }}
      onScroll={({ nativeEvent }) => {
        const y = nativeEvent.contentOffset.y;
        offset.current = y;
        onOffset?.(y);
        onRange(viewportRange(y, height.current, rowHeight), Math.max(0, Math.floor(y / rowHeight)));
      }}
    >
      <View style={{ width, height: source.count * rowHeight }}>
        {slots.map((index) => (
          <View
            key={recycledRowKey(index, pool, rows.get(index)?.row.row.id, editingRowId)}
            style={[styles.row, { top: index * rowHeight, height: rowHeight }]}
          >
            {render(index, source.slotAt(index)!, rows.get(index))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { position: "absolute", left: 0, right: 0 },
  scroll: { flex: 1 },
});
