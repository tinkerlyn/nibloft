import { useLayoutEffect, useRef, type ComponentRef, type ReactNode, type Ref } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { recycledRowKey, viewportRange, type Anchor, type Range, type WindowRow, type Slot, type makeLayout } from "./window";

type Props = {
  source: ReturnType<typeof makeLayout>;
  rows: ReadonlyMap<number, WindowRow>;
  range: Range;
  rowHeight: number;
  width: number;
  onRange: (range: Range, anchorIndex?: number) => void;
  anchor?: Anchor;
  editingRowId?: string;
  scrollRef?: Ref<ComponentRef<typeof ScrollView>>;
  onOffset?: (offset: number) => void;
  render: (index: number, slot: Slot, row?: WindowRow) => ReactNode;
  scrollEnabled?: boolean;
  /** A row that is dragged: it stays where it is drawn, also once the window has left it. */
  held?: { index: number; item: WindowRow };
};

// Keep a ring of native row containers. The scroll view only owns their positions and a spacer.
// Views leaving the window are reused at its other end. Row editors are keyed separately by row ID.
export function RecyclingRows({
  source,
  rows,
  range,
  rowHeight,
  width,
  onRange,
  anchor,
  editingRowId,
  scrollRef,
  onOffset,
  render,
  scrollEnabled,
  held,
}: Props) {
  const offset = useRef(0);
  const height = useRef(0);
  const localScroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const appliedAnchor = useRef<typeof anchor>(undefined);
  useLayoutEffect(() => {
    if (!anchor || appliedAnchor.current === anchor) return;
    appliedAnchor.current = anchor;
    const [top, bottom] = [anchor.to * rowHeight, (anchor.to + 1) * rowHeight];
    const y = anchor.show
      ? Math.max(Math.min(offset.current, top), height.current && bottom - height.current)
      : Math.max(0, offset.current + (anchor.to - anchor.from) * rowHeight);
    if (anchor.show && y === offset.current) return;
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
  if (held && !slots.includes(held.index) && held.index < source.count) slots.push(held.index);
  /** The held row keeps the container it was in; the one that would now get it has its own meanwhile. */
  const keyOf = (index: number) => {
    const key = recycledRowKey(index, pool, rows.get(index)?.row.row.id, editingRowId);
    return held && index !== held.index && key === held.index % pool ? "beside" : key;
  };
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
      scrollEnabled={scrollEnabled}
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
          <View key={keyOf(index)} style={[styles.row, { top: index * rowHeight, height: rowHeight }]}>
            {render(index, source.slotAt(index)!, rows.get(index) ?? (held?.index === index ? held.item : undefined))}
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
