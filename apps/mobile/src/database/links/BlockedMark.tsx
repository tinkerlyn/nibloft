import { StyleSheet } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import type { ViewRow } from "../model";
import { colors } from "../../design/tokens";

/** Before the title of an item, while one that it waits for isn't done. The item's own label says which (`blockedText`). */
export function BlockedMark({ row }: { row: Pick<ViewRow, "blockers"> }) {
  const { scheme } = useAccountPresentation();
  if (!row.blockers) return null;
  return <NativeShellSymbol name="nosign" color={colors.blocked[scheme]} style={styles.mark} />;
}

const styles = StyleSheet.create({ mark: { width: 16, height: 16 } });
