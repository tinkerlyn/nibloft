import { requireNativeView } from "expo";
import type { ReactNode, Ref } from "react";
import type { ViewProps } from "react-native";
import type { GridKey } from "./keyboard";

export type GridKeysHandle = { activateGrid(): Promise<void> };
export const DatabaseKeys = requireNativeView<
  ViewProps & {
    children?: ReactNode;
    ref?: Ref<GridKeysHandle>;
    editing: boolean;
    onGridKey: (event: { nativeEvent: { key: GridKey } }) => void;
  }
>("NibloftShell", "DatabaseKeysView");
