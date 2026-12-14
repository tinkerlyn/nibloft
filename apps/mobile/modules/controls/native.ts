import { requireNativeView } from "expo";
import type { Ref } from "react";
import type { ViewProps } from "react-native";

export type IntrinsicSizeEvent = { nativeEvent: { width: number; height: number } };
type Sized = ViewProps & { onIntrinsicSize(event: IntrinsicSizeEvent): void };

export const NativeSegmentedControl = requireNativeView<
  Sized & { labels: string[]; selectedIndex: number; enabled: boolean; label?: string; onChange(event: { nativeEvent: { index: number } }): void }
>("NibloftControls", "SegmentedControl");

export type MenuButtonHandle = { focus(): Promise<void> };
export const NativeMenuButton = requireNativeView<
  Sized & { ref?: Ref<MenuButtonHandle>; configuration: string; onPick(event: { nativeEvent: { id: string } }): void }
>("NibloftControls", "MenuButton");

export const NativeStepper = requireNativeView<
  Sized & {
    value: number;
    minimumValue: number;
    maximumValue: number;
    stepValue: number;
    wraps: boolean;
    enabled: boolean;
    label?: string;
    valueText?: string;
    onChange(event: { nativeEvent: { value: number } }): void;
  }
>("NibloftControls", "Stepper");

export type SearchFieldHandle = { focus(): Promise<void>; blur(): Promise<void> };
export type SearchKeyCommand = "previous" | "next" | "close";
export const NativeSearchField = requireNativeView<
  Sized & {
    ref?: Ref<SearchFieldHandle>;
    placeholder: string;
    value: string;
    autoFocus: boolean;
    returnKey?: "search" | "done" | "go";
    label?: string;
    onChangeText(event: { nativeEvent: { text: string } }): void;
    onSubmit(event: { nativeEvent: { text: string } }): void;
    onKeyCommand(event: { nativeEvent: { command: SearchKeyCommand } }): void;
    onFocusChange(event: { nativeEvent: { focused: boolean } }): void;
  }
>("NibloftControls", "SearchField");
