import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { NativeSearchGlyph } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { EmptyState as SharedEmptyState, Skeleton as SharedSkeleton } from "../design/feedback";
import { hitTarget, radius, space, syncStatus, typography } from "../design/tokens";

export function EmptyState({ title, glyph }: { title: string; glyph: string }) {
  const { scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  const size = 44 * Math.min(fontScale, 2);
  return (
    <ScrollView style={styles.emptyScroll} contentContainerStyle={styles.empty} keyboardShouldPersistTaps="handled">
      <SharedEmptyState title={title} scheme={scheme} glyph={<NativeSearchGlyph symbol={glyph} style={{ width: size, height: size }} />} />
    </ScrollView>
  );
}

export function Banner({ message, glyph }: { message: string; glyph: string }) {
  const { scheme } = useAccountPresentation();
  return (
    <View accessibilityRole="alert" style={[styles.banner, { backgroundColor: syncStatus.offline.background[scheme] }]}>
      <NativeSearchGlyph symbol={glyph} style={styles.glyph} />
      <Text style={{ flex: 1, color: syncStatus.offline.label[scheme], fontSize: typography.button.size }}>{message}</Text>
    </View>
  );
}

export function Skeleton() {
  const { scheme, t } = useAccountPresentation();
  return (
    <View accessible={false} aria-hidden style={styles.bars}>
      {[0.75, 0.6, 0.7].map((width) => (
        <SharedSkeleton key={width} scheme={scheme} label={t("common.loading")} style={{ width: `${width * 100}%`, height: space[2] }} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  emptyScroll: { flex: 1 },
  empty: { flexGrow: 1, justifyContent: "center", padding: space[2] },
  banner: { flexDirection: "row", alignItems: "center", gap: space[2], minHeight: hitTarget.min, padding: space[2], borderRadius: radius.control },
  glyph: { width: 18, height: 18 },
  bars: { gap: space[4], padding: space[4] },
});
