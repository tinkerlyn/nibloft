import { requireNativeView } from "expo";
import type { ViewProps } from "react-native";

export const OperatorTokenShield = requireNativeView<ViewProps>("ConnectionKeychain", "OperatorTokenShieldView");
