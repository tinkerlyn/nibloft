import { requireNativeView } from "expo";
import type { Ref } from "react";
import type { ViewProps } from "react-native";

export type SharingMenuHandle = { focusMenu(): Promise<void> };
export const SharingMenu = requireNativeView<
  ViewProps & { ref?: Ref<SharingMenuHandle>; configuration: string; onPick: (event: { nativeEvent: { id: string } }) => void }
>("NibloftShell", "SharingMenuButton");
