import { requireNativeModule, requireNativeView } from "expo";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

export const timerNative = requireNativeModule<{
  playTimerChime(): void;
  addListener(event: "timerClockChanged" | "timerActivity", listener: () => void): { remove(): void };
}>("NibloftCore");

export const TimerControls = requireNativeView<
  ViewProps & {
    modes: string[];
    index: number;
    editable: boolean;
    modeLabel: string;
    menuTitle: string;
    onMode(event: NativeSyntheticEvent<{ index: number }>): void;
  }
>("NibloftCore", "TimerControlsView");

export const TimerSymbol = requireNativeView<ViewProps & { symbol: string; color: string }>("NibloftCore", "TimerSymbolView");
export const TimerSheetBar = requireNativeView<ViewProps & { title: string; done: string; onDone(): void }>("NibloftCore", "TimerSheetBar");
