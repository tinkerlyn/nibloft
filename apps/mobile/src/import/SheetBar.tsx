import { requireNativeView } from "expo";
import type { ViewProps } from "react-native";

export const ImportSheetBar = requireNativeView<
  ViewProps & {
    title: string;
    closeLabel: string;
    primaryLabel: string;
    primaryEnabled: boolean;
    onClose(): void;
    onPrimary(): void;
  }
>("ConnectionKeychain", "ImportSheetBar");
