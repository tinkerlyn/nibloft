import { useState } from "react";
import { Alert, StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { Toast } from "../design/feedback";
import { PageAction } from "../design/PageAction";
import { colors, space, typography } from "../design/tokens";
import type { DatabaseProperty, ViewConfig } from "../reuse/database";
import { failureKey } from "./refusals";
import { sortNames } from "./ordering";

/** What a view is sorted by, where rows look as if they could be put in order, and the way out for those who may change the view. */
export function OrderNote({
  sorts,
  configure,
  inset = 0,
}: {
  sorts: readonly DatabaseProperty[];
  configure?: (patch: ViewConfig) => Promise<void>;
  inset?: number;
}) {
  const { scheme, t } = useAccountPresentation();
  if (!sorts.length) return null;
  return (
    <View style={[styles.note, { paddingHorizontal: inset }]}>
      <Text style={[styles.text, { color: colors.labelSecondary[scheme] }]}>{t("order.sortedBy", { names: sortNames(sorts) })}</Text>
      {configure && (
        <PageAction
          scheme={scheme}
          label={t("order.byHand")}
          title={t("order.byHand")}
          onPress={() => void configure({ sorts: [] }).catch((error: unknown) => Alert.alert(t(failureKey(error))))}
        />
      )}
    </View>
  );
}

/** After a drop in a view that is sorted: it changed the group at most. */
export function useSortedDrop(sorts: readonly DatabaseProperty[]) {
  const { scheme, t } = useAccountPresentation();
  const [drops, setDrops] = useState(0);
  const toast = drops > 0 && sorts.length > 0 && <Toast key={drops} scheme={scheme} message={t("order.sortedDrop", { names: sortNames(sorts) })} />;
  return [toast, () => setDrops((count) => count + 1)] as const;
}

const styles = StyleSheet.create({
  note: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space[2] },
  text: { fontSize: typography.cardBody.size, flexShrink: 1 },
});
