import { type EventEmitter, requireNativeModule, requireNativeView } from "expo";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

export type NativeInkViewProps = ViewProps & {
  tool: string;
  update?: string;
  navigating?: boolean;
  scriptIndex?: number;
  /** JSON of the floating palette: `{ kind: "notebook" | "whiteboard" | "file", labels, editable }`. It then drives the tool. */
  palette?: string;
  dark?: boolean;
  /** Commits made while the view leaves the screen arrive as the module's `onDetachedCommit` with this channel. */
  channel?: string;
  /** The pane is focused: the view may take the tool picker and the undo target. */
  focused?: boolean;
  onCommit: (event: NativeSyntheticEvent<{ json: string }>) => void;
  onInkError: (event: NativeSyntheticEvent<{ message: string }>) => void;
  onReady?: () => void;
};

export const NativePDFInk = requireNativeView<NativeInkViewProps & { localFile?: string; page: number }>("StudyInk", "PDFInk");
export const NativeSurfaceInk = requireNativeView<NativeInkViewProps & { board: boolean; sheet?: string }>("StudyInk", "SurfaceInk");

type StudyInkEvents = {
  /** A commit the view made while leaving the screen, when its own events no longer reach JavaScript. */
  onDetachedCommit(event: { channel: string; json: string }): void;
};

export const studyInk = requireNativeModule<
  EventEmitter<StudyInkEvents> & {
    clockMs(): number;
    checkRequested(): boolean;
    runNativeChecks(): Promise<string>;
    persistProbe(json: string): Promise<void>;
    writeCheckResult(json: string): Promise<void>;
  }
>("StudyInk");
