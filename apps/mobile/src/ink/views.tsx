import { type NativeInkViewProps, type NativePDFReaderProps, NativePDFInk, NativeSurfaceInk } from "../../modules/study-ink";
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

export function PDFInkView({ localFile, page, find, findFocus, goTo, onFind, onPage, onReaderKey, ...props }: InkProps & NativePDFReaderProps) {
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
    />
  );
}

export function SurfaceInkView({ board, sheet, ...props }: InkProps & { board: boolean; sheet?: string }) {
  return <NativeSurfaceInk {...nativeProps(props)} board={board} sheet={sheet} />;
}
