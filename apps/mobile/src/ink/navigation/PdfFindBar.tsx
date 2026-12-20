import { useEffect, useRef, type Dispatch } from "react";
import { AccessibilityInfo, StyleSheet, Text, View, useWindowDimensions, type LayoutChangeEvent } from "react-native";
import { NativeSearchField } from "../../../modules/shell";
import { PageAction } from "../../design/PageAction";
import { colors, hitTarget, radius, space, typography, type Scheme } from "../../design/tokens";
import type { Translate } from "../../sidebar/model";
import { countLabel, findStatus, type FindAction, type FindState, type FindStatus } from "./find";

/** What VoiceOver reads for the count, and announces when it settles. */
export function statusText(status: FindStatus, t: Translate): string {
  switch (status.kind) {
    case "idle":
      return "";
    case "searching":
      return t("reader.findSearching");
    case "noText":
      return t("reader.findNoText");
    case "none":
      return t("reader.findNone");
    case "matches":
      if (status.index < 0) return t("reader.findSearching");
      return status.capped
        ? `${t("reader.findPosition", { index: status.index + 1, total: status.total })}. ${t("reader.findMore", { count: status.total })}`
        : t("reader.findPosition", { index: status.index + 1, total: status.total });
  }
}

/**
 * The find bar of a File page, as in the browser's reader: the words, "3 / 27", previous, next and close. Return and
 * Shift-Return (and the arrow keys) step through the matches, Escape closes it.
 */
export function PdfFindBar({
  state,
  dispatch,
  focusKey,
  scheme,
  t,
  onLayout,
}: {
  state: FindState;
  dispatch: Dispatch<FindAction>;
  focusKey: number;
  scheme: Scheme;
  t: Translate;
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  const { fontScale } = useWindowDimensions();
  const status = findStatus(state);
  const spoken = statusText(status, t);
  const visible = status.kind === "matches" ? countLabel(status) : status.kind === "searching" ? "…" : spoken;
  const settled = status.kind === "noText" || status.kind === "none" || (status.kind === "matches" && status.index >= 0);
  const announced = useRef("");
  useEffect(() => {
    if (!settled || !spoken || announced.current === spoken) return;
    announced.current = spoken;
    AccessibilityInfo.announceForAccessibility(spoken);
  }, [settled, spoken]);
  const stepping = status.kind === "matches";
  return (
    <View accessibilityRole="search" onLayout={onLayout} style={[styles.bar, { backgroundColor: colors.background[scheme], borderColor: colors.separator[scheme] }]}>
      <View style={styles.field}>
        <NativeSearchField
          key={focusKey}
          style={{ minHeight: Math.max(hitTarget.min, 28 * fontScale) }}
          prompt={t("reader.findPlaceholder")}
          value={state.query}
          autoFocus
          shiftReturnPrevious
          onInput={({ nativeEvent }) => dispatch({ type: "query", query: nativeEvent.text })}
          onCommand={({ nativeEvent }) => {
            const { command } = nativeEvent;
            dispatch({ type: command === "close" ? "close" : command === "previous" ? "previous" : "next" });
          }}
        />
      </View>
      <View style={styles.controls}>
        {visible !== "" && (
          <Text accessibilityLabel={spoken} dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.count, { color: colors.labelSecondary[scheme] }]}>
            {visible}
          </Text>
        )}
        <PageAction scheme={scheme} symbol="chevron.up" label={t("reader.findPrevious")} disabled={!stepping} onPress={() => dispatch({ type: "previous" })} />
        <PageAction scheme={scheme} symbol="chevron.down" label={t("reader.findNext")} disabled={!stepping} onPress={() => dispatch({ type: "next" })} />
        <PageAction scheme={scheme} symbol="xmark" label={t("common.close")} onPress={() => dispatch({ type: "close" })} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    alignSelf: "stretch",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space[1],
    paddingHorizontal: space[2],
    paddingVertical: space[1],
    borderRadius: radius.row + 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  field: { flexGrow: 1, flexShrink: 1, flexBasis: 220, minWidth: 160 },
  controls: { flexDirection: "row", alignItems: "center", flexShrink: 1, flexWrap: "wrap", justifyContent: "flex-end", marginLeft: "auto" },
  count: { fontSize: typography.cardMeta.size, fontVariant: ["tabular-nums"], paddingHorizontal: space[1], flexShrink: 1, textAlign: "center" },
});
