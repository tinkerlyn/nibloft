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
  copyText(text: string): Promise<void>;
  smokeWidth(): number;
  textScales(): Partial<Record<"headline" | "subheadline" | "footnote" | "title3", number>>;
}>("NibloftShell");

export const copyShellLink = shell.copyLink;
export const copyShellText = shell.copyText;
export const shellTextScales = shell.textScales;
export const smokeShellWidth = shell.smokeWidth;

export const NativeSearchField = requireNativeView<
  ViewProps & {
    prompt: string;
    autoFocus: boolean;
    onInput: (event: { nativeEvent: { text: string } }) => void;
    onCommand: (event: { nativeEvent: { command: "previous" | "next" | "open" | "close" } }) => void;
  }
>("NibloftShell", "SearchFieldView");

export const NativeTaskKeys = requireNativeView<
  ViewProps & {
    ref?: Ref<{ focus(): Promise<void> }>;
    onTaskKey: (event: { nativeEvent: { key: "previous" | "next" | "toggle" | "open" } }) => void;
  }
>("NibloftShell", "TaskKeysView");

export const NativeSearchGlyph = requireNativeView<ViewProps & { symbol: string }>("NibloftShell", "SearchGlyphView");

type SheetEvent = { nativeEvent: { command: "close" | "submit" } };
export const NativeSheetContent = requireNativeView<
  ViewProps & { children?: ReactNode; prefersLargeDetent: boolean; acceptsSubmit?: boolean; onSheetCommand(event: SheetEvent): void }
>("NibloftShell", "SheetContentView");
export const NativeSheetBar = requireNativeView<
  ViewProps & { title: string; cancel: string; primary: string; canSubmit: boolean; onSheetCommand(event: SheetEvent): void }
>("NibloftShell", "SheetBarView");

export const NativeReplyKeys = requireNativeView<
  ViewProps & {
    children?: ReactNode;
    onReplyKey: (event: { nativeEvent: { key: "send" | "cancel" | "newline" } }) => void;
  }
>("NibloftShell", "ReplyKeys");

export const NativeShellSymbol = requireNativeView<ViewProps & { name: string; color: string }>("NibloftShell", "Symbol");
