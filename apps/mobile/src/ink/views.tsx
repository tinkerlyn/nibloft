import type { ComponentProps } from "react";
import { NativePopoverAnchor } from "../../modules/popover";
import { type NativeInkViewProps, type NativePDFReaderProps, type NativeSurfaceTextProps, NativePDFInk, NativeSurfaceInk } from "../../modules/study-ink";
import { type StudyColor } from "../design/tokens";
import { type InkCommit, type InkUpdate } from "./store";

export type StudyTool = {
  mode: "pen" | "highlighter" | "eraser" | "pixelEraser";
  color: string;
  annotationColor: StudyColor;
  width: number;
};

type InkProps = Omit<NativeInkViewProps, "tool" | "update" | "onCommit" | "onInkError"> & {
  tool: StudyTool;
  /** One update, or every update the view has not received yet, in order. */
  update?: InkUpdate | readonly InkUpdate[];
  onGestureCommit: (commit: InkCommit) => void;
  onError: (message: string) => void;
};

function nativeProps({ tool, update, onGestureCommit, onError, ...props }: InkProps): NativeInkViewProps {
  return {
    ...props,
    tool: JSON.stringify(tool),
    update: update ? JSON.stringify(update) : undefined,
    onCommit: (event) => {
      try {
        onGestureCommit(JSON.parse(event.nativeEvent.json) as InkCommit);
      } catch (error) {
        onError(error instanceof Error ? error.message : String(error));
      }
    },
    onInkError: (event) => onError(event.nativeEvent.message),
  };
}

export function PDFInkView({
  localFile,
  page,
  find,
  findFocus,
  goTo,
  onFind,
  onPage,
  onReaderKey,
  marks,
  selecting,
  selectionReset,
  onSelection,
  onMarkTap,
  ...props
}: InkProps & NativePDFReaderProps) {
  return (
    <NativePDFInk
      {...nativeProps(props)}
      localFile={localFile}
      page={page}
      find={find}
      findFocus={findFocus}
      goTo={goTo}
      onFind={onFind}
      onPage={onPage}
      onReaderKey={onReaderKey}
      marks={marks}
      selecting={selecting}
      selectionReset={selectionReset}
      onSelection={onSelection}
      onMarkTap={onMarkTap}
    />
  );
}

export function SurfaceInkView({
  board,
  sheet,
  texts,
  textMode,
  textTool,
  textsEditable,
  textReply,
  onTextEdit,
  onTextSelection,
  ...props
}: InkProps & NativeSurfaceTextProps & { board: boolean; sheet?: string }) {
  return (
    <NativeSurfaceInk
      {...nativeProps(props)}
      board={board}
      sheet={sheet}
      texts={texts}
      textMode={textMode}
      textTool={textTool}
      textsEditable={textsEditable}
      textReply={textReply}
      onTextEdit={onTextEdit}
      onTextSelection={onTextSelection}
    />
  );
}

/** The app's list popover, pointing at a text mark or the text selected in a File page's PDF (./marks/TextMarks.tsx). */
export function MarkPopoverAnchor(props: ComponentProps<typeof NativePopoverAnchor>) {
  return <NativePopoverAnchor {...props} />;
}
