import { requireNativeModule, requireNativeView } from "expo";
import type { Ref } from "react";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

export interface NativeDocumentInputHandle {
  deliver(json: string): Promise<void>;
  command(command: string): Promise<void>;
  show(refs: readonly string[]): Promise<void>;
  insertInline(id: number, inline: string): Promise<void>;
  setListOpen(open: boolean): Promise<void>;
  leave(): Promise<boolean>;
  comeBack(): Promise<void>;
  checkStep(json: string): Promise<string>;
}

interface NativeDocumentInputProps extends ViewProps {
  ref?: Ref<NativeDocumentInputHandle>;
  snapshot: string;
  appearance: string;
  labels: string;
  readOnly: boolean;
  comment?: boolean;
  /** Whether files can be pasted into it (`pasteFiles`). */
  files?: boolean;
  initialScrollOffset: number;
  onInputEvent(event: NativeSyntheticEvent<{ json: string }>): void;
}

export const NativeDocumentInput = requireNativeView<NativeDocumentInputProps>("NibloftDocumentInput");
export const documentInputModule = requireNativeModule<{
  checkRequested(): boolean;
  writeCheckResult(json: string): Promise<void>;
}>("NibloftDocumentInput");
