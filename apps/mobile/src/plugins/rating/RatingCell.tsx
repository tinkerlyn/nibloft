import { useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View, useWindowDimensions, type GestureResponderEvent } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, space, typography } from "../../design/tokens";
import type { CellValue } from "../../reuse/database";
import { ratingEdits, type RatingCommit } from "./save";
import { ratingMaximum, ratingTapGuard, readRating, starAt, type RatingEdit } from "./value";

type Props = {
  label: string;
  hint?: string;
  value: CellValue;
  selected?: boolean;
  onFocus?: () => void;
  commit?: RatingCommit;
};

const stars = Array.from({ length: ratingMaximum }, (_, i) => i + 1);

export function RatingCell({ label, hint, value, selected, onFocus, commit }: Props) {
  const { scheme, t } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const [preview, setPreview] = useState<number>();
  const gesture = useRef<{ x: number; left: number; dragged: boolean; initial: CellValue }>(undefined);
  const [acceptTap] = useState(ratingTapGuard);
  const [editRating] = useState(ratingEdits);
  const rating = readRating(value);
  const shown = preview ?? rating;
  const compact = width > 0 && width < fontScale * typography.contentBody.size * ratingMaximum;
  const valueLabel = t("mobilePlugins.ratingValue", { value: rating, maximum: ratingMaximum });
  const spoken =
    rating === 0
      ? t("mobilePlugins.ratingMinimum", { rating: valueLabel })
      : rating === ratingMaximum
        ? t("mobilePlugins.ratingMaximum", { rating: valueLabel })
        : valueLabel;

  function change(initial: CellValue, edit: RatingEdit) {
    if (commit) void editRating(initial, edit, commit, t);
  }

  function begin({ nativeEvent: { pageX, locationX } }: GestureResponderEvent) {
    gesture.current = { x: pageX, left: pageX - locationX, dragged: false, initial: value };
    if (!compact) setPreview(starAt(locationX, width));
  }

  function position({ nativeEvent: { pageX } }: GestureResponderEvent) {
    const tracking = gesture.current;
    if (!tracking) return;
    if (Math.abs(pageX - tracking.x) >= 6) tracking.dragged = true;
    return { position: starAt(pageX - tracking.left, width), dragged: tracking.dragged, initial: tracking.initial };
  }

  function reset() {
    gesture.current = undefined;
    setPreview(undefined);
  }

  const appearance = selected && { backgroundColor: colors.fillSelected[scheme], borderColor: colors.tint[scheme], borderWidth: 1 };
  const display = (
    <View pointerEvents="none" style={styles.track} aria-hidden>
      {compact ? (
        <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.glyph, { color: colors.labelPrimary[scheme] }]}>
          ⭐ {shown}/{ratingMaximum}
        </Text>
      ) : (
        stars.map((star) => (
          <Text key={star} style={[styles.glyph, styles.star, { opacity: star <= shown ? 1 : 0.25 }]}>
            ⭐
          </Text>
        ))
      )}
    </View>
  );
  if (!commit)
    return (
      <Pressable
        style={[styles.cell, appearance]}
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
        onPress={onFocus}
        accessibilityRole="text"
        accessibilityLabel={label}
        accessibilityValue={{ text: spoken }}
        accessibilityHint={hint}
        accessibilityState={{ selected }}
      >
        {display}
      </Pressable>
    );
  return (
    <View
      accessible
      style={[styles.cell, appearance]}
      accessibilityRole="adjustable"
      accessibilityLabel={label}
      accessibilityValue={{ text: spoken, min: 0, max: ratingMaximum, now: Math.floor(rating) }}
      accessibilityHint={compact ? t("mobilePlugins.ratingCycle") : undefined}
      accessibilityState={{ selected }}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={({ nativeEvent: { actionName } }) => {
        if (actionName === "increment" || actionName === "decrement") change(value, { step: actionName === "increment" ? 1 : -1 });
      }}
      onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      onStartShouldSetResponder={() => width > 0}
      onResponderGrant={begin}
      onResponderMove={(event) => {
        const target = position(event);
        if (!compact && target?.dragged) setPreview(target.position);
      }}
      onResponderTerminationRequest={() => !gesture.current?.dragged}
      onResponderTerminate={reset}
      onResponderRelease={(event) => {
        const target = position(event);
        reset();
        if (!target) return;
        onFocus?.();
        if (compact) {
          if (!target.dragged && acceptTap(0, performance.now())) change(target.initial, { cycle: true });
          return;
        }
        if (!target.dragged && !acceptTap(target.position, performance.now())) return;
        change(target.initial, target.dragged ? { drag: target.position } : { tap: target.position });
      }}
    >
      {display}
    </View>
  );
}

const styles = StyleSheet.create({
  cell: { flex: 1, justifyContent: "center", overflow: "hidden" },
  track: { flexDirection: "row", alignItems: "center", justifyContent: "center" },
  glyph: { fontSize: typography.contentBody.size, textAlign: "center", paddingVertical: space[1] },
  star: { flex: 1 },
});
