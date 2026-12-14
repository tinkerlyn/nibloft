import { StyleSheet } from "react-native";
import { NativeSheetBar } from "../../../modules/shell";
import { useAccountPresentation } from "./AccountProvider";

/** A UIKit navigation bar for a settings screen: the system back button and the title, centred. */
export function SettingsHeader({ title, goBack }: { title: string; goBack: () => void }) {
  const { t } = useAccountPresentation();
  return (
    <NativeSheetBar
      style={styles.bar}
      title={title}
      cancel={t("common.back")}
      leading="back"
      primary=""
      canSubmit={false}
      onSheetCommand={({ nativeEvent }) => nativeEvent.command === "close" && goBack()}
    />
  );
}

const styles = StyleSheet.create({ bar: { height: 50 } });
