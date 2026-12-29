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
  height?: number;
  inspectorWidth?: number;
  inspectorHeight?: number;
  compact?: boolean;
  sidebar?: boolean;
  inspector?: boolean;
  keepFocus?: boolean;
};

export type ShortcutEvent = { action: "show" | "hide" | "move"; id: string; targetId?: string };

export const NativeSidebarGrid = requireNativeView<
  ViewProps & {
    configuration: string;
    onGridHeight: (event: { nativeEvent: { height: number } }) => void;
    onShortcut: (event: { nativeEvent: ShortcutEvent }) => void;
  }
>("NibloftShell", "SidebarGridView");

export interface NativeShellHandle {
  updateTimer(json: string): Promise<void>;
  applySidebar(json: string): Promise<void>;
}

export const NativeShell = requireNativeView<
  ViewProps & {
    children?: ReactNode;
    ref?: Ref<NativeShellHandle>;
    configuration: string;
    sceneState: string | null;
    selection: string;
    badges: string;
    /** JSON of `SidebarDownloads` (`src/sidebar/downloads.ts`). */
    downloads: string;
    reminderCount: number;
    onShellEvent: (event: { nativeEvent: ShellEvent }) => void;
  }
>("NibloftShell", "ShellView");

const shell = requireNativeModule<{
  openWindow(account: string): Promise<void>;
  showsSidebarBrand(account: string): boolean;
  setShowsSidebarBrand(account: string, show: boolean): void;
  usesFullWidthSidebarShortcuts(account: string): boolean;
  setFullWidthSidebarShortcuts(account: string, fullWidth: boolean): void;
  collapsedSpaces(account: string): string[];
  setSpaceCollapsed(account: string, space: string, collapsed: boolean): void;
  retainSceneAccounts(accounts: string[]): Promise<void>;
  recentIcons(account: string): string[];
  setRecentIcons(account: string, icons: string[]): void;
  /** JSON of the server's custom icon list, as last read; null when none was saved. */
  customIcons(account: string): string | null;
  setCustomIcons(account: string, json: string | null): void;
  copyLink(url: string): Promise<void>;
  copyText(text: string): Promise<void>;
  smokeWidth(): number;
  textScales(): Partial<Record<"headline" | "subheadline" | "footnote" | "title3", number>>;
}>("NibloftShell");

export const openShellWindow = shell.openWindow;
export const showsSidebarBrand = shell.showsSidebarBrand;
export const setShowsSidebarBrand = shell.setShowsSidebarBrand;
export const usesFullWidthSidebarShortcuts = shell.usesFullWidthSidebarShortcuts;
export const setFullWidthSidebarShortcuts = shell.setFullWidthSidebarShortcuts;
export const collapsedSpaces = shell.collapsedSpaces;
export const setSpaceCollapsed = shell.setSpaceCollapsed;
export const retainSceneAccounts = shell.retainSceneAccounts;
export const recentIcons = shell.recentIcons;
export const setRecentIcons = shell.setRecentIcons;
export const customIcons = shell.customIcons;
export const setCustomIcons = shell.setCustomIcons;
export const copyShellLink = shell.copyLink;
export const copyShellText = shell.copyText;
export const shellTextScales = shell.textScales;
export const smokeShellWidth = shell.smokeWidth;

export const NativeSearchField = requireNativeView<
  ViewProps & {
    prompt: string;
    value?: string;
    autoFocus: boolean;
    /** Shift-Return sends `previous` (Find in a document, where Return, sent as `open`, goes to the next match). */
    shiftReturnPrevious?: boolean;
    onInput: (event: { nativeEvent: { text: string } }) => void;
    onCommand: (event: { nativeEvent: { command: "previous" | "next" | "open" | "close" } }) => void;
  }
>("NibloftShell", "SearchFieldView");

export const NativeTaskKeys = requireNativeView<
  ViewProps & {
    ref?: Ref<{ focus(): Promise<void> }>;
    /** Handle only the arrow keys, leaving Space and Return to the focused view. */
    arrowsOnly?: boolean;
    /** `date` (D) and `assignees` (A) open the selected task's due date and assignee pickers. */
    onTaskKey: (event: { nativeEvent: { key: "previous" | "next" | "toggle" | "open" | "date" | "assignees" } }) => void;
  }
>("NibloftShell", "TaskKeysView");

export const NativeSearchGlyph = requireNativeView<ViewProps & { symbol: string }>("NibloftShell", "SearchGlyphView");

type SheetEvent = { nativeEvent: { command: "close" | "submit" } };
export const NativeSheetContent = requireNativeView<
  ViewProps & {
    children?: ReactNode;
    prefersLargeDetent: boolean;
    acceptsSubmit?: boolean;
    detents?: "mediumLarge" | "large" | "form";
    modalInPresentation?: boolean;
    /** Something in the content is being dragged: the sheet can't be pulled down meanwhile. */
    holdsStill?: boolean;
    onSheetCommand(event: SheetEvent): void;
  }
>("NibloftShell", "SheetContentView");
export const NativeSheetBar = requireNativeView<
  ViewProps & {
    title: string;
    cancel: string;
    primary: string;
    canSubmit: boolean;
    leading?: "cancel" | "close" | "back";
    onSheetCommand(event: SheetEvent): void;
  }
>("NibloftShell", "SheetBarView");

export const NativeDiscussionViewport = requireNativeView<
  ViewProps & {
    children?: ReactNode;
    onKeyboardInset: (event: { nativeEvent: { bottom: number } }) => void;
  }
>("NibloftShell", "DiscussionViewport");

export const NativeReplyKeys = requireNativeView<
  ViewProps & {
    children?: ReactNode;
    onReplyKey: (event: { nativeEvent: { key: "send" | "cancel" | "newline" } }) => void;
  }
>("NibloftShell", "ReplyKeys");

export const NativeShellSymbol = requireNativeView<ViewProps & { name: string; color: string }>("NibloftShell", "Symbol");

export const NativeTabControl = requireNativeView<
  ViewProps & {
    configuration: string;
    onTabAction(event: { nativeEvent: { id: string } }): void;
  }
>("NibloftShell", "TabControl");

export const NativeTabStrip = requireNativeView<
  ViewProps & {
    configuration: string;
    onTabAction(event: { nativeEvent: { tab: string; id: string } }): void;
  }
>("NibloftShell", "TabStrip");
