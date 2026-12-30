import { memo } from "react";
import { Pressable, StyleSheet, Text, View, type GestureResponderEvent } from "react-native";
import { NativeMenuButton } from "../../../modules/popover";
import { useAccountPreferences, useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, radius, space, typography } from "../../design/tokens";
import type { DatabaseProperty } from "../../reuse/database";
import { cardLabel, cardValues, type CardValue } from "../cards/values";
import { cellFormat } from "../cells/core/value";
import { GalleryIcon } from "../gallery/GalleryPreview";
import { Lifted } from "../drag/useDrag";
import { BlockedMark } from "../links/BlockedMark";
import { blockedNote } from "../links/kinds";
import type { ViewInfo } from "../model";
import { rowMenu, type RowActions, type RowMenuItem } from "../rowActions";
import type { WindowRow } from "../table/window";

export type CardMove = {
  /** Why the card can't move, or nothing when it can. */
  disabled?: string;
  /** The "Move to…" sheet. */
  choose: () => void;
  /** Direct moves for VoiceOver: to the neighbouring columns. */
  quick: readonly { label: string; run: () => void }[];
  /** Touch and hold to drag: called with where the card was grabbed. */
  lift?: (event: GestureResponderEvent) => void;
  /** The touch ended without a drag. */
  release?: () => void;
};

/** A card's title, icon and values: on the board and on the card being dragged. */
export function CardFace({ title, item, values, scale }: { title: string; item: WindowRow; values: readonly CardValue[]; scale: number }) {
  const { scheme } = useAccountPresentation();
  const lines = scale >= 1.6 ? 2 : 1;
  const { row } = item.row;
  return (
    <View style={styles.body}>
      <View style={styles.heading}>
        <BlockedMark row={item.row} />
        {(!!row.icon || (!!row.pageType && row.pageType !== "document")) && <GalleryIcon row={row} size={16} />}
        <Text numberOfLines={3} style={[styles.title, { color: colors.labelPrimary[scheme] }]}>
          {title}
        </Text>
      </View>
      {values.map(({ prop, text, chip, sign, mark }) => (
        <Text
          key={prop.id}
          numberOfLines={lines}
          style={[
            styles.value,
            { color: colors.labelSecondary[scheme] },
            chip && styles.chip,
            chip && { color: chip.label[scheme], backgroundColor: chip.fill[scheme] },
          ]}
        >
          {mark && "≈ "}
          {sign}
          {text || mark || prop.name}
        </Text>
      ))}
    </View>
  );
}

export const BoardCard = memo(function BoardCard({
  info,
  item,
  properties,
  rowActions,
  group,
  move,
  lifted,
  scale,
}: {
  info: ViewInfo;
  item: WindowRow;
  properties: readonly DatabaseProperty[];
  rowActions: RowActions;
  group?: string;
  move: CardMove;
  lifted: boolean;
  scale: number;
}) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const { row } = item.row;
  const title = row.title || t("common.untitled");
  const format = cellFormat(locale, dateOrder, { people: item.people, related: item.related, rollupTargets: info.rollupTargets });
  const values = cardValues(item, properties, format, account, t);
  const extra: RowMenuItem[] = [
    {
      id: "move",
      title: t("mobileBoard.moveTo"),
      symbol: "arrow.right.square",
      group: "edit",
      disabled: !!move.disabled,
      subtitle: move.disabled,
      run: move.choose,
    },
  ];
  const menu = rowMenu(t, info, item.row, rowActions, group, undefined, { omit: ["below"], extra });
  const actions = [...menu.actions, ...(move.disabled ? [] : move.quick)];
  return (
    <View style={[styles.card, { borderColor: colors.separator[scheme], opacity: lifted ? 0.4 : 1 }]}>
      {lifted && <Lifted release={move.release} />}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={cardLabel(t("table.openRow", { title }), values, blockedNote(item.row, t))}
        accessibilityHint={move.disabled ? undefined : t("mobileBoard.moveHint")}
        accessibilityActions={actions.map(({ label }, index) => ({ name: String(index), label }))}
        onAccessibilityAction={({ nativeEvent }) => actions[Number(nativeEvent.actionName)]?.run()}
        onPress={() => rowActions.open(row.id)}
        onLongPress={move.lift}
        onPressOut={move.release}
        delayLongPress={350}
        style={({ pressed }) => [styles.face, { backgroundColor: (pressed ? colors.fillPressed : colors.background)[scheme] }]}
      >
        <CardFace title={title} item={item} values={values} scale={scale} />
      </Pressable>
      <NativeMenuButton
        menu={menu.menu}
        symbol="ellipsis"
        label={t("mobileDatabase.rowActions") + ", " + title}
        color={colors.labelSecondary[scheme]}
        onMenuAction={({ nativeEvent }) => menu.run(nativeEvent.id)}
        style={styles.actions}
      />
    </View>
  );
});

/** Where a card's list keeps room while the card is read from the device's database. */
export function CardPlaceholder({ height }: { height: number }) {
  const { scheme } = useAccountPresentation();
  return <View style={[styles.card, styles.placeholder, { height, borderColor: colors.separator[scheme], backgroundColor: colors.fillSecondary[scheme] }]} />;
}

export const cardStyles = StyleSheet.create({
  ghost: {
    borderRadius: radius.card,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
  },
});

const styles = StyleSheet.create({
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.card, overflow: "hidden" },
  placeholder: { borderStyle: "dashed" },
  face: { flexGrow: 1 },
  body: { paddingHorizontal: space[3], paddingBottom: space[3], gap: space[1], minHeight: hitTarget.min },
  heading: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: hitTarget.min,
    paddingRight: hitTarget.min - space[2],
    gap: space[1],
    paddingVertical: space[2],
  },
  title: { fontSize: typography.cardBody.size, fontWeight: "600", flexShrink: 1 },
  value: { fontSize: typography.cardMeta.size, lineHeight: typography.chip.lineHeight },
  chip: { alignSelf: "flex-start", maxWidth: "100%", paddingHorizontal: space[1], borderRadius: radius.chip, overflow: "hidden" },
  actions: { position: "absolute", top: 0, right: 0, width: hitTarget.min, height: hitTarget.min },
});
