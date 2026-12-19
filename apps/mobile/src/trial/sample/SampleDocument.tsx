import { useRef, useState } from "react";
import { DocumentInput, type DocumentInputHandle } from "../../document/input/DocumentInput";
import { FixtureDocument } from "../../document/input/fixtureModel";
import type { Block, InputEvent } from "../../document/input/protocol";
import { t } from "../../reuse/i18n";
import type { SampleStore } from "./store";

export function SampleDocument({ blocks, store, onError }: { blocks: readonly Block[] | null; store: SampleStore; onError: () => void }) {
  const bundle = [{ ref: "body", kind: "paragraph", runs: [{ text: t("mobileSample.noteText") }] }] satisfies Block[];
  const [model] = useState(() => new FixtureDocument(blocks ?? bundle));
  const [initial] = useState(() => model.project());
  const view = useRef<DocumentInputHandle>(null);

  function onEvent(event: InputEvent) {
    if (event.type === "resync") {
      void view.current?.deliver({ type: "snapshot", snapshot: model.project() });
      return;
    }
    if (event.type !== "edits") return;

    const before = model.project();
    const acks = model.applyBatch(event);
    if (acks.some((ack) => ack.status === "applied" && ack.patch)) {
      try {
        store.saveNote(model.project().blocks);
      } catch {
        // A failed write must never be acknowledged as a saved edit.
        model.restore(before);
        void view.current?.deliver({ type: "acks", acks: event.edits.map(({ sequence }) => ({ sequence, status: "refused", reason: "conflict" })) });
        onError();
        return;
      }
    }
    void view.current?.deliver({ type: "acks", acks });
  }

  return <DocumentInput ref={view} initial={initial} onEvent={onEvent} style={{ flex: 1 }} />;
}
