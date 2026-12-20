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

/** What a File page's Find has found so far (src/ink/navigation/find.ts). */
export type NativeFindEvent = { token: number; total: number; done: boolean; capped: boolean; hasText: boolean; start?: number };
export type NativeReaderKey = "find" | "next" | "previous" | "close";

export type NativePDFReaderProps = {
  localFile?: string;
  page: number;
  /** JSON `{ token, query }`: a new token starts a search; empty (or absent) closes Find and removes its marks. */
  find?: string;
  /** JSON `{ token, index }`: the current match, marked and scrolled into view. */
  findFocus?: string;
  /** JSON `{ token, page, x?, y? }`: go to an outline entry, once per token. */
  goTo?: string;
  onFind?: (event: NativeSyntheticEvent<NativeFindEvent>) => void;
  /** The page on screen changed (from 0). */
  onPage?: (event: NativeSyntheticEvent<{ page: number }>) => void;
  /** A hardware key while the PDF has the keyboard focus. */
  onReaderKey?: (event: NativeSyntheticEvent<{ key: NativeReaderKey }>) => void;
  /** JSON of the stored highlights, underlines and strike-throughs to draw (src/ink/marks/TextMarks.tsx). Not Find's marks. */
  marks?: string;
  /** Select text mode: a finger selects text and taps marks, only the Pencil draws. */
  selecting?: boolean;
  /** A new value clears the text selection, once. */
  selectionReset?: number;
  /** Text selected (`selection`: JSON of src/ink/marks/anchor.ts `NativeSelection`, `rect` in the view), or cleared. */
  onSelection?: (event: NativeSyntheticEvent<{ selection?: string; rect?: NativeFrame; cleared?: boolean }>) => void;
  /** A stored mark tapped in Select text mode, or activated with VoiceOver. */
  onMarkTap?: (event: NativeSyntheticEvent<{ id: string; rect: NativeFrame }>) => void;
};

export type NativeFrame = { x: number; y: number; width: number; height: number };

export const NativePDFInk = requireNativeView<NativeInkViewProps & NativePDFReaderProps>("StudyInk", "PDFInk");
/** Texts, notes and shapes of a Notebook sheet or a Whiteboard and Text mode (InkTextLayer.swift, src/ink/objects/useTextTool.tsx). */
export type NativeSurfaceTextProps = {
  /** JSON `{ version, items, style, labels }`: the scope's items in drawing order (src/ink/objects/text.ts `nativeTexts`). */
  texts?: string;
  /** Text mode: a finger places, selects, moves, resizes and edits texts, notes and shapes; only the Pencil draws. */
  textMode?: boolean;
  /** What a finger on an empty spot makes in Text mode: "text", "sticky", or "shape:rect" (ellipse, line, arrow). */
  textTool?: string;
  /** Whether texts can be changed at all (VoiceOver's actions included): Whiteboards only for now. */
  textsEditable?: boolean;
  /** JSON `{ token, id?, rev?, select?, edit?, restore? }`: the answer to a gesture. */
  textReply?: string;
  /** A text gesture to journal: JSON of `TextIntent` with a `token`. */
  onTextEdit?: (event: NativeSyntheticEvent<{ json: string }>) => void;
  /** The selected text and where it is in the view, or none. */
  onTextSelection?: (event: NativeSyntheticEvent<{ id?: string; rect?: NativeFrame }>) => void;
};

export const NativeSurfaceInk = requireNativeView<NativeInkViewProps & NativeSurfaceTextProps & { board: boolean; sheet?: string }>("StudyInk", "SurfaceInk");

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
    /** JSON of the local PDF's outline (`NativeOutlineNode[]`, src/ink/navigation/outline.ts), read off the main thread. */
    pdfOutline(localFile: string): Promise<string>;
  }
>("StudyInk");
