import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { NativeMenuButton, NativePopoverAnchor } from "../../../modules/popover";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPreferences, useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, optionChip, radius, space, typography } from "../../design/tokens";
import { plainPluginValue } from "../../plugins/registry";
import { canMoveBetweenGroups, formatCalc, type DatabaseProperty } from "../../reuse/database";
import { cellFormat, cellValue, formatCell, markLabel } from "../cells/core/value";
import { rowMenu } from "../rowActions";
import type { RendererProps } from "../table/TableView";
import type { WindowRow } from "../table/window";
import { GalleryIcon, GalleryPreview } from "./GalleryPreview";
import { galleryGap, galleryGrid, galleryInset, galleryLines, galleryProperties, galleryRange, showValue, type GalleryLine } from "./layout";

export function GalleryView(props: RendererProps) {
  const [width, setWidth] = useState(0);
  return (
    <View style={styles.pane} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      {width > 0 && <GalleryList key={JSON.stringify([props.info.schema.databaseId, props.info.view?.id])} {...props} width={width} />}
    </View>
  );
}

function GalleryList({ width, info, source, rows, onRange, anchor, rowActions, groupFold, scale }: RendererProps & { width: number }) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const config = info.view!.config;
  const grid = galleryGrid(width, scale, config);
  const properties = useMemo(() => galleryProperties(info.schema.properties, config), [info.schema.properties, config]);
  const group = info.schema.properties.find((prop) => prop.id === config.groupBy);
  const createInGroup = !!group && canMoveBetweenGroups(group.type);
  const create = !!rowActions.create;
  const lines = useMemo(() => galleryLines(source, grid.columns, create, createInGroup), [source, grid.columns, create, createInGroup]);
  // Dropping an offscreen SQLite row must not shrink the list above the scroll position.
  const heights = useMemo(() => new WeakMap<GalleryLine, number>(), [grid.cardWidth, grid.previewHeight, scale]);
  const list = useRef<FlatList<GalleryLine>>(null);
  const [visible, setVisible] = useState<{ first: number; last: number; columns: number }>();
  const position = useRef({ first: 0, last: 5, slot: 0, columns: grid.columns });
  const appliedAnchor = useRef(anchor);
  const target = useRef<{ index: number; slot: number; span: number; height: number; distance: number } | undefined>(undefined);

  // The actual viewport can be far from the requested one while VirtualizedList
  // grows its measured tail. Keep SQLite focused on the destination throughout.
  function requestRows() {
    const current = position.current;
    const first = target.current?.index ?? Math.max(0, Math.min(lines.length - 1, current.first));
    const last = Math.min(lines.length - 1, first + (target.current?.span ?? current.last - current.first));
    onRange(galleryRange(lines, first, last), target.current?.slot ?? lines[first]?.start ?? 0);
  }

  useLayoutEffect(() => {
    const current = position.current;
    const moved = anchor && anchor !== appliedAnchor.current;
    appliedAnchor.current = anchor;
    if (!info.count) {
      target.current = undefined;
      setVisible(undefined);
      position.current = { first: 0, last: 5, slot: 0, columns: grid.columns };
    } else if (moved || current.columns !== grid.columns) {
      const slot = moved ? anchor.to : (target.current?.slot ?? current.slot);
      const index = lines.findIndex((line) => line.start <= slot && line.end > slot);
      position.current = { ...current, columns: grid.columns };
      target.current = index < 0 ? undefined : { index, slot, span: current.last - current.first, height: 0, distance: Infinity };
      if (index >= 0) list.current?.scrollToIndex({ index, animated: false });
    } else if (target.current) {
      const { index, slot } = target.current;
      const line = lines[index];
      if (!line || slot < line.start || slot >= line.end) target.current = undefined;
    }
    requestRows();
  }, [lines, grid.columns, anchor, onRange, info.count]);

  const ink = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };
  const frame = { width: grid.cardWidth, minHeight: grid.previewHeight + 56, borderColor: colors.separator[scheme] };
  return (
    <FlatList
      ref={list}
      style={styles.pane}
      contentContainerStyle={styles.content}
      data={lines}
      windowSize={5}
      keyExtractor={(line) => grid.columns + (line.header?.kind ?? (line.start === line.end ? "new" : "cards")) + line.start}
      onScrollToIndexFailed={({ index, averageItemLength }) => {
        if (target.current?.index === index) list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false });
      }}
      onScrollBeginDrag={() => {
        if (!target.current) return;
        target.current = undefined;
        setVisible(position.current);
        requestRows();
      }}
      onContentSizeChange={(_, height) => {
        const pending = target.current;
        if (!pending || height <= pending.height) return;
        pending.height = height;
        list.current?.scrollToIndex({ index: pending.index, animated: false });
      }}
      onViewableItemsChanged={({ viewableItems }) => {
        const first = viewableItems[0]?.index;
        const last = viewableItems.at(-1)?.index;
        if (first == null || last == null || !lines[first] || !lines[last]) {
          setVisible(undefined);
          return;
        }
        position.current = { first, last, slot: lines[first].start, columns: grid.columns };
        const pending = target.current;
        if (pending && first !== pending.index) {
          // A measured cell can land partway down the viewport after an estimate.
          // Retry only on progress, and accept a bottom-clamped final screen.
          const distance = viewableItems.some(({ index }) => index === pending.index) ? 0 : Math.abs(first - pending.index);
          if (distance < pending.distance) {
            pending.distance = distance;
            list.current?.scrollToIndex({ index: pending.index, animated: false });
          }
          if (last !== lines.length - 1 || first > pending.index) return;
        }
        target.current = undefined;
        setVisible(position.current);
        requestRows();
      }}
      renderItem={({ item: line, index }) => {
        const { header, start, end } = line;
        if (header?.kind === "group") {
          const { folded, group: section } = header;
          const option = group?.config.options?.find(({ id }) => id === section.key);
          const chip = option && optionChip[option.color ?? "gray"];
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: !folded }}
              accessibilityLabel={t("table.group", { name: section.label }) + ", " + section.count}
              onPress={() => groupFold(section.key, !folded)}
              style={styles.group}
            >
              <NativeShellSymbol name={folded ? "chevron.right" : "chevron.down"} color={secondary.color} style={styles.chevron} />
              <Text
                numberOfLines={1}
                style={[styles.title, ink, chip && { color: chip.label[scheme], backgroundColor: chip.fill[scheme] }, chip && styles.chip]}
              >
                {section.label}
              </Text>
              <Text style={secondary}>{section.count}</Text>
            </Pressable>
          );
        }
        if (header?.kind === "summary") {
          const format = cellFormat(locale, dateOrder, { people: {}, related: {}, rollupTargets: info.rollupTargets });
          return (
            <View style={styles.summary}>
              {properties.map((prop) => {
                const summary = info.summaries[prop.id];
                const fn = config.calculations?.[prop.id];
                if (!summary || !fn) return null;
                const value = summary.value ? formatCalc(summary.value, info.rollupTargets[prop.id] ?? prop, format) : "—";
                return (
                  <Text key={prop.id} style={secondary} accessibilityHint={summary.partial ? t("mobileDatabase.partial") : undefined}>
                    {prop.name} {summary.partial ? "≈ " : ""}
                    {t(`calc.short.${fn}`)} {value}
                  </Text>
                );
              })}
            </View>
          );
        }
        const cards = Array.from({ length: end - start }, (_, offset) => rows.get(start + offset));
        const loading = cards.some((item) => !item);
        return (
          <View
            style={[styles.line, loading && { minHeight: heights.get(line) }]}
            onLayout={loading ? undefined : ({ nativeEvent }) => heights.set(line, nativeEvent.layout.height)}
          >
            {cards.map((item, offset) => {
              return item ? (
                <GalleryCard
                  visible={visible?.columns === grid.columns && index >= visible.first && index <= visible.last}
                  key={item.row.row.id}
                  {...{ info, item, rowActions, grid, group: line.group, properties }}
                />
              ) : (
                <View key={"placeholder:" + offset} style={[styles.card, frame, { backgroundColor: colors.fillSecondary[scheme] }]} />
              );
            })}
            {line.add && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("view.newPage")}
                onPress={() => rowActions.create?.(line.group)}
                style={({ pressed }) => [styles.card, styles.add, frame, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
              >
                <NativeShellSymbol name="plus" color={secondary.color} style={styles.plus} />
                <Text style={[styles.title, secondary]}>{t("view.newPage")}</Text>
              </Pressable>
            )}
          </View>
        );
      }}
    />
  );
}

function GalleryCard({
  info,
  item,
  rowActions,
  grid,
  visible,
  group,
  properties,
}: Pick<RendererProps, "info" | "rowActions"> & {
  item: WindowRow;
  visible: boolean;
  grid: ReturnType<typeof galleryGrid>;
  group?: string;
  properties: DatabaseProperty[];
}) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const { row } = item.row;
  const title = row.title || t("common.untitled");
  const menu = rowMenu(t, info, item.row, rowActions, group);
  const format = cellFormat(locale, dateOrder, { people: item.people, related: item.related, rollupTargets: info.rollupTargets });
  const values = properties
    .filter((prop) => showValue(item.row, prop))
    .map((prop) => {
      const value = cellValue(item.row, prop);
      const mark = item.row.marks[prop.id];
      const text = prop.type === "plugin" ? plainPluginValue(value) : formatCell(prop, value, format, account);
      const option = (prop.type === "select" || prop.type === "status") && prop.config.options?.find(({ id }) => id === value);
      const chip = option && optionChip[option.color ?? "gray"];
      return { prop, text, chip, mark: mark && t(markLabel(mark)) };
    });
  const label = [t("table.openRow", { title }), ...values.map(({ prop, text, mark }) => [prop.name, text, mark].filter(Boolean).join(", "))].join(", ");
  return (
    <NativePopoverAnchor
      open={false}
      menu={menu.menu}
      onMenuAction={({ nativeEvent }) => menu.run(nativeEvent.id)}
      style={[styles.card, { width: grid.cardWidth, borderColor: colors.separator[scheme] }]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityActions={menu.actions.map(({ label }, index) => ({ name: String(index), label }))}
        onAccessibilityAction={({ nativeEvent }) => menu.actions[Number(nativeEvent.actionName)]?.run()}
        onPress={() => rowActions.open(row.id)}
        style={({ pressed }) => [styles.face, { backgroundColor: (pressed ? colors.fillPressed : colors.background)[scheme] }]}
      >
        {grid.previewHeight > 0 && <GalleryPreview visible={visible} row={row} width={grid.cardWidth - 2 * StyleSheet.hairlineWidth} />}
        <View style={[styles.body, { paddingHorizontal: info.view?.config.cardSize === "small" ? space[2] : space[3] }]}>
          <View style={styles.heading}>
            {(!!row.icon || (!!row.pageType && row.pageType !== "document")) && <GalleryIcon row={row} size={16} />}
            <Text numberOfLines={2} style={[styles.title, { color: colors.labelPrimary[scheme] }]}>
              {title}
            </Text>
          </View>
          {values.map(({ prop, text, chip, mark }) => (
            <Text
              key={prop.id}
              numberOfLines={1}
              style={[
                styles.value,
                { color: colors.labelSecondary[scheme] },
                chip && styles.chip,
                chip && { alignSelf: "flex-start", color: chip.label[scheme], backgroundColor: chip.fill[scheme] },
              ]}
            >
              {mark && "≈ "}
              {text || mark || prop.name}
            </Text>
          ))}
        </View>
      </Pressable>
      <NativeMenuButton
        menu={menu.menu}
        symbol="ellipsis"
        label={t("mobileDatabase.rowActions") + ", " + title}
        color={colors.labelSecondary[scheme]}
        onMenuAction={({ nativeEvent }) => menu.run(nativeEvent.id)}
        style={[styles.actions, { top: grid.previewHeight }]}
      />
    </NativePopoverAnchor>
  );
}

const styles = StyleSheet.create({
  pane: { flex: 1, minWidth: 0 },
  content: { paddingHorizontal: galleryInset, paddingVertical: galleryGap },
  line: { flexDirection: "row", gap: galleryGap, marginBottom: galleryGap },
  group: { flexDirection: "row", alignItems: "center", gap: space[2], minHeight: hitTarget.min },
  chevron: { width: 12, height: 14 },
  summary: { flexDirection: "row", flexWrap: "wrap", gap: space[3] },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.card, overflow: "hidden" },
  face: { flexGrow: 1 },
  add: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space[1], padding: space[2] },
  plus: { width: 15, height: 15 },
  body: { paddingBottom: space[3], gap: space[1], minHeight: 56 },
  heading: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: hitTarget.min,
    paddingRight: hitTarget.min - space[2],
    gap: space[1],
    paddingVertical: space[2],
  },
  title: { fontSize: typography.cardBody.size, fontWeight: "600", flexShrink: 1 },
  actions: { position: "absolute", right: 0, width: hitTarget.min, height: hitTarget.min },
  value: { fontSize: typography.cardMeta.size, lineHeight: typography.chip.lineHeight },
  chip: { maxWidth: "100%", paddingHorizontal: space[1], borderRadius: radius.chip, overflow: "hidden" },
});
