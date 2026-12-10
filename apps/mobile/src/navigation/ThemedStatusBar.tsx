import { useLayoutEffect, type ReactNode } from "react";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useAccountPresentation } from "../account/preferences/AccountProvider";

export function ThemedStatusBar({ children }: { children: ReactNode }) {
  const { scheme } = useAccountPresentation();
  const navigation = useNavigation<NativeStackNavigationProp<Record<string, undefined>>>();
  useLayoutEffect(() => {
    navigation.setOptions({ statusBarStyle: scheme === "dark" ? "light" : "dark" });
  }, [navigation, scheme]);
  return children;
}
