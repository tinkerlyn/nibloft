import { useCallback, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { Sheet } from "../../design/Sheet";
import { colors, hitTarget, radius, space, typography, type Scheme } from "../../design/tokens";
import type { Translate } from "../../sidebar/model";
import { isOpen, visibleRows, type OutlineRow } from "./outline";

/** Indentation stops growing past this level, so that deep outlines still leave room for their titles. */
const MAX_INDENT_LEVEL = 6;

/** What VoiceOver reads after an entry's title: its level, its page and whether it is the current section. */
export function rowValue(row: OutlineRow, current: boolean, t: Translate) {
  return [
    t("reader.outlineLevel", { level: row.level }),
    ...(row.page !== null ? [t("reader.pageN", { page: row.page + 1 })] : []),
    ...(current ? [t("reader.outlineCurrent")] : []),
  ].join(", ");
}

/**
 * The PDF's outline in the app's sheet, like the browser reader's Outline panel: nested entries, the top level open,
 * the current section marked and scrolled to. A tap goes there and closes the sheet.
 */
export function PdfOutlineSheet({
  rows,
  current,
  scheme,
  t,
  onGo,
  onClose,
}: {
  rows: readonly OutlineRow[];
  current: string | null;
  scheme: Scheme;
  t: Translate;
  onGo(row: OutlineRow): void;
  onClose(): void;
}) {
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const shown = useMemo(() => visibleRows(rows, toggled, current), [rows, toggled, current]);
  const list = useRef<FlatList<OutlineRow>>(null);
  const scrolled = useRef(false);
  const toggle = useCallback(
    (key: string) =>
      setToggled((previous) => {
        const next = new Set(previous);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [],
  );
  // The current section in view when the sheet opens.
  const reveal = useCallback(() => {
    if (scrolled.current) return;
    scrolled.current = true;
    const index = shown.findIndex((row) => row.key === current);
    if (index > 0) list.current?.scrollToIndex({ index, viewPosition: 0.3, animated: false });
  }, [shown, current]);

  return (
    <Sheet scheme={scheme} title={t("reader.outline")} cancelLabel={t("common.close")} leading="close" detents="mediumLarge" scroll={false} onCancel={onClose}>
      <FlatList
        ref={list}
        data={shown}
        keyExtractor={(row) => row.key}
        contentContainerStyle={styles.content}
        onLayout={reveal}
        initialNumToRender={40}
        onScrollToIndexFailed={({ index, averageItemLength }) => {
          list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
          setTimeout(() => list.current?.scrollToIndex({ index, viewPosition: 0.3, animated: false }), 50);
        }}
        renderItem={({ item }) => (
          <OutlineEntry
            row={item}
            current={item.key === current}
            open={item.hasChildren && isOpen(item, rows, toggled, current)}
            scheme={scheme}
            t={t}
            onGo={onGo}
            onToggle={toggle}
          />
        )}
      />
    </Sheet>
  );
}

function OutlineEntry({
  row,
  current,
  open,
  scheme,
  t,
  onGo,
  onToggle,
}: {
  row: OutlineRow;
  current: boolean;
  open: boolean;
  scheme: Scheme;
  t: Translate;
  onGo(row: OutlineRow): void;
  onToggle(key: string): void;
}) {
  const goesNowhere = row.page === null;
  const indent = space[4] * (Math.min(row.level, MAX_INDENT_LEVEL) - 1);
  const label = (goesNowhere ? colors.labelTertiary : current ? colors.labelPrimary : colors.labelSecondary)[scheme];
  return (
    <View style={[styles.row, { paddingLeft: indent }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={row.title || t("reader.pageN", { page: (row.page ?? 0) + 1 })}
        accessibilityValue={{ text: rowValue(row, current, t) }}
        accessibilityState={{ selected: current, disabled: goesNowhere }}
        disabled={goesNowhere}
        onPress={() => onGo(row)}
        style={({ pressed }) => [styles.entry, { backgroundColor: pressed ? colors.fillPressed[scheme] : current ? colors.fillSelected[scheme] : undefined }]}
      >
        <Text
          dynamicTypeRamp={typography.treeTitle.textStyle}
          style={[styles.title, { color: label, fontWeight: current ? "600" : row.level === 1 ? "500" : "400" }]}
        >
          {row.title}
        </Text>
        {row.page !== null && (
          <Text accessible={false} dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.page, { color: colors.labelTertiary[scheme] }]}>
            {row.page + 1}
          </Text>
        )}
      </Pressable>
      {row.hasChildren ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${open ? t("reader.collapse") : t("reader.expand")}: ${row.title}`}
          accessibilityState={{ expanded: open }}
          onPress={() => onToggle(row.key)}
          style={({ pressed }) => [styles.disclosure, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
        >
          <NativeShellSymbol name={open ? "chevron.down" : "chevron.right"} color={colors.labelTertiary[scheme]} style={styles.chevron} />
        </Pressable>
      ) : (
        <View style={styles.disclosure} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: space[3], paddingVertical: space[2] },
  row: { flexDirection: "row", alignItems: "center" },
  entry: {
    flex: 1,
    minHeight: hitTarget.min,
    flexDirection: "row",
    alignItems: "center",
    gap: space[2],
    paddingHorizontal: space[2],
    paddingVertical: space[1],
    borderRadius: radius.row,
  },
  title: { flex: 1, fontSize: typography.treeTitle.size },
  page: { fontSize: typography.cardMeta.size, fontVariant: ["tabular-nums"] },
  disclosure: { width: hitTarget.min, minHeight: hitTarget.min, alignItems: "center", justifyContent: "center", borderRadius: radius.row },
  chevron: { width: 14, height: 14 },
});
