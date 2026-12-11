import { requireNativeView } from "expo";
import type { ReactNode, Ref } from "react";
import type { ViewProps } from "react-native";

export const SharingHost = requireNativeView<ViewProps & { children?: ReactNode; formHeight: number; onClose: () => void }>("NibloftShell", "SharingSheetHost");
export const SharingTitleBar = requireNativeView<ViewProps & { title: string; closeLabel: string; onClose: () => void }>("NibloftShell", "SharingTitleBar");

export type SharingMenuHandle = { focusMenu(): Promise<void> };
export const SharingMenu = requireNativeView<
  ViewProps & { ref?: Ref<SharingMenuHandle>; configuration: string; onPick: (event: { nativeEvent: { id: string } }) => void }
>("NibloftShell", "SharingMenuButton");
