import { requireNativeModule, requireNativeView } from "expo";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

export type NativeInkViewProps = ViewProps & {
  tool: string;
  update?: string;
  navigating?: boolean;
  scriptIndex?: number;
  onCommit: (event: NativeSyntheticEvent<{ json: string }>) => void;
  onInkError: (event: NativeSyntheticEvent<{ message: string }>) => void;
  onReady?: () => void;
};

export const NativePDFInk = requireNativeView<NativeInkViewProps & { localFile?: string; page: number }>("StudyInk", "PDFInk");
export const NativeSurfaceInk = requireNativeView<NativeInkViewProps & { board: boolean }>("StudyInk", "SurfaceInk");

export const studyInk = requireNativeModule<{
  clockMs(): number;
  checkRequested(): boolean;
  runNativeChecks(): Promise<string>;
  persistProbe(json: string): Promise<void>;
  writeCheckResult(json: string): Promise<void>;
}>("StudyInk");
