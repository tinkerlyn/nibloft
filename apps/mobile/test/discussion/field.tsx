import { createElement, useImperativeHandle, useRef, useState, type ComponentType, type Ref } from "react";
import { applyPatch, blockText, plainText, type Delivery, type Edit, type InputEvent, type Selection, type Snapshot } from "../../src/document/input/protocol";

/** The native field of a comment, as far as the protocol goes: it holds what it was told and nothing else. */
export class Field {
  shown: Snapshot;
  caret: Selection;
  undo = [false, false];
  readonly told: Delivery[] = [];
  private sequence = 0;

  constructor(
    snapshot: Snapshot,
    private readonly send: (event: InputEvent) => void,
  ) {
    this.shown = snapshot;
    this.caret = this.end;
  }

  private get end(): Selection {
    const last = this.shown.blocks.at(-1)!;
    const end = { block: last.ref, offset: blockText(last).length };
    return { from: end, to: end };
  }

  deliver(delivery: Delivery) {
    this.told.push(delivery);
    if (delivery.type === "snapshot") {
      this.shown = delivery.snapshot;
      this.caret = this.end;
    }
    if (delivery.type === "remote") {
      const { block, offset } = this.caret.to;
      const length = () => {
        const line = this.shown.blocks.find(({ ref }) => ref === block);
        return line ? blockText(line).length : 0;
      };
      const behind = length() - offset;
      this.shown = applyPatch(this.shown, delivery.patch);
      // What changes by itself is before the caret, which moves with the text: a key that becomes a link.
      const caret = { block, offset: Math.max(0, length() - behind) };
      this.caret = this.shown.blocks.some(({ ref }) => ref === block) ? { from: caret, to: caret } : this.end;
    }
    if (delivery.type === "state") this.undo = [delivery.canUndo, delivery.canRedo];
    if (delivery.type === "acks")
      for (const ack of delivery.acks) {
        if (ack.status !== "applied") {
          if (ack.reason !== "stale") this.send({ type: "refused", reason: ack.reason });
          continue;
        }
        if (ack.patch) this.shown = applyPatch(this.shown, ack.patch);
        if (ack.selection) this.caret = ack.selection;
      }
  }

  ask(...edits: Edit[]) {
    this.send({ type: "edits", revision: this.shown.revision, edits: edits.map((edit) => ({ sequence: ++this.sequence, edit })) });
    return this.told.findLast((delivery) => delivery.type === "acks")!.acks;
  }
  type(text: string) {
    for (const letter of text) {
      const { from, to } = this.caret;
      if (letter === "\n") this.ask({ type: "split", at: from });
      else if (from.block === to.block && from.offset === to.offset) this.ask({ type: "insert", at: from, text: letter });
      else this.ask({ type: "replace", range: this.caret, text: letter });
    }
  }
  back() {
    const { from } = this.caret;
    const pair = /[\udc00-\udfff]/.test(blockText(this.shown.blocks.find(({ ref }) => ref === from.block)!)[from.offset - 1] ?? "");
    if (from.offset) this.ask({ type: "delete", range: { from: { ...from, offset: from.offset - (pair ? 2 : 1) }, to: from } });
    else this.ask({ type: "joinBackward", at: from });
  }
  /** Selects from one place to another, by line and letter. */
  select(line: number, offset: number, toLine = line, to = offset) {
    const [a, b] = [this.shown.blocks[line]!, this.shown.blocks[toLine]!];
    this.caret = { from: { block: a.ref, offset }, to: { block: b.ref, offset: to } };
    this.tellSelection();
  }
  tellSelection(focused = true) {
    this.send({ type: "selection", selectionIntent: { revision: this.shown.revision, selection: this.caret, focused } });
  }
  tell(event: InputEvent) {
    this.send(event);
  }
  /** What the bar and the button ask the view for. */
  command(command: string) {
    if (command === "submit") this.send({ type: "submit" });
    else if (command === "bold" || command === "italic" || command === "code") this.ask({ type: "toggleMark", range: this.caret, mark: { type: command } });
    else if (command === "bullet" || command === "ordered" || command === "quote" || command === "codeBlock")
      this.ask({ type: "formatBlocks", range: this.caret, format: command });
    else throw new Error(`The stand-in has no "${command}"`);
  }
  get text() {
    return this.shown.blocks.map(
      (block) => `${block.quote ? "| " : ""}${block.marker ? `${block.marker} ` : ""}${block.kind === "codeBlock" ? "# " : ""}${plainText([block])}`,
    );
  }
}

type Props = { ref?: Ref<unknown>; snapshot: string; labels: string; onInputEvent(event: { nativeEvent: { json: string } }): void };
export type DrawnField = { field: Field; accessibilityLabel: string; placeholder: string };

/** For `vi.mock("../../modules/document-input")`: `Drawn` is what the test records, with the `Field` and its names. */
export function documentInput(Drawn: ComponentType<any>, focus: () => void) {
  function NativeDocumentInput({ ref, ...props }: Props) {
    const latest = useRef(props);
    latest.current = props;
    const [field] = useState(
      () => new Field(JSON.parse(props.snapshot), (event) => latest.current.onInputEvent({ nativeEvent: { json: JSON.stringify(event) } })),
    );
    useImperativeHandle(
      ref,
      () => ({
        deliver: async (json: string) => field.deliver(JSON.parse(json)),
        command: async (command: string) => field.command(command),
        insertInline: async () => undefined,
        setListOpen: async () => undefined,
        leave: async () => false,
        comeBack: async () => focus(),
      }),
      [field],
    );
    const { body, placeholder } = JSON.parse(props.labels) as Record<string, string>;
    return createElement(Drawn, { ...props, field, accessibilityLabel: body, placeholder });
  }
  return { NativeDocumentInput };
}
