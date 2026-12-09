import { useRef, useState } from "react";
import { readerInkWidths, studyColor } from "../../design/tokens";
import { type InkItem, type InkUpdate } from "../../ink/store";
import { PDFInkView } from "../../ink/views";
import type { SampleStore } from "./store";

export function SamplePDF({ items, store, onError }: { items: readonly InkItem[]; store: SampleStore; onError: () => void }) {
  const [update, setUpdate] = useState<InkUpdate>({ id: "initial", clear: true, edits: [{ items }] });
  const saved = useRef(items);

  return (
    <PDFInkView
      page={0}
      tool={{ mode: "pen", color: studyColor.blue.pen, annotationColor: "blue", width: readerInkWidths.pen[1] }}
      update={update}
      onGestureCommit={(commit) => {
        try {
          saved.current = store.saveInk(commit);
        } catch {
          setUpdate({ id: commit.id, clear: true, edits: [{ items: saved.current }] });
          onError();
        }
      }}
      onError={onError}
      style={{ flex: 1 }}
    />
  );
}
