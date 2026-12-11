import { requireNativeModule, requireNativeView } from "expo";
import type { ReactNode, Ref } from "react";
import type { ViewProps } from "react-native";

export type ShellEvent = {
  action: string;
  row?: string;
  dropTarget?: string;
  zone?: string;
  text?: string;
  width?: number;
  sidebarWidth?: number;
  height?: number;
  inspectorWidth?: number;
  inspectorHeight?: number;
  compact?: boolean;
  sidebar?: boolean;
  inspector?: boolean;
  inspectorTabs?: Record<string, string>;
  expanded?: string[];
  collapsed?: string[];
  keepFocus?: boolean;
};

export interface NativeShellHandle {
  applySidebar(json: string): Promise<void>;
}

export const NativeShell = requireNativeView<
  ViewProps & {
    children?: ReactNode;
    ref?: Ref<NativeShellHandle>;
    configuration: string;
    selection: string;
    badges: string;
    timerHeight: number;
    onShellEvent: (event: { nativeEvent: ShellEvent }) => void;
  }
>("NibloftShell");

const shell = requireNativeModule<{
  copyLink(url: string): Promise<void>;
  smokeWidth(): number;
}>("NibloftShell");

export const copyShellLink = shell.copyLink;
export const smokeShellWidth = shell.smokeWidth;
