import * as Y from "yjs";
import { bindDocument, DOCUMENT_FIELD } from "../../src/reuse/document";
import { bytesToBase64 } from "../../src/reuse/surface";
import { createEditingContext } from "../../src/document/edit/context";
import { DocumentController, HARD_BREAK_WORK, pasteWorkLimit } from "../../src/document/edit/controller";
import { longDocument, longDocumentMiddle } from "../../src/document/input/longDocument";
import { writeContent } from "../../src/document/input/prototypeDocument";
import type { Acknowledgment, Edit } from "../../src/document/input/protocol";
import { check } from "./documentFixtures";
import { defineCorpus } from "./suite";

const warmups = 15;
const samples = 60;

function find(parent: Y.XmlFragment | Y.XmlElement, name: string): Y.XmlElement | undefined {
  for (const child of parent.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    if (child.getAttribute("blockId") === name) return child;
    const inner = find(child, name);
    if (inner) return inner;
  }
}

const refOf = (element: Y.XmlElement) => bytesToBase64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(element, element.length)));

function stats(elapsed: number[]) {
  const sorted = [...elapsed].sort((a, b) => a - b);
  const percentile = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return { samples: sorted.length, p50Ms: Math.round(percentile(0.5) * 1000) / 1000, p95Ms: Math.round(percentile(0.95) * 1000) / 1000 };
}

/**
 * The controller in the middle of a 5,000-item list, as the prototype's long Document: the time from a batch arriving
 * to its acknowledgments being sent, and from a collaborator's update arriving to its patch being sent.
 */
function measure(keys: number, remote = false) {
  const peer = new Y.Doc();
  peer.clientID = 31;
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), longDocument());
  const doc = new Y.Doc();
  doc.clientID = 32;
  const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
  const context = createEditingContext(fragment);
  let sent = 0;
  const controller = new DocumentController(context, { send: () => sent++, schedule: () => () => {} });
  const peerBinding = remote ? bindDocument(peer.getXmlFragment(DOCUMENT_FIELD)) : undefined;
  try {
    const element = find(fragment, longDocumentMiddle);
    check(element, "The long Document has no middle item");
    const ref = refOf(element);
    const blocks = controller.blocks().length;
    let offset = (
      controller
        .entry(ref)!
        .block.runs.map((run) => run.text)
        .join("") as string
    ).length;
    const elapsed: number[] = [];
    for (let index = 0; index < warmups + samples; index++) {
      if (peerBinding) {
        const update = (() => {
          const updates: Uint8Array[] = [];
          const collect = (bytes: Uint8Array) => updates.push(bytes);
          peer.on("update", collect);
          const result = peerBinding.apply(
            { type: "replaceText", range: { from: { block: ref, offset: 0 }, to: { block: ref, offset: 0 } }, text: "r" },
            peerBinding.project().revision,
          );
          peer.off("update", collect);
          check(result.ok, "The peer refused its edit");
          return updates[0];
        })();
        const before = sent;
        const start = performance.now();
        Y.applyUpdate(doc, update, "remote");
        const ms = performance.now() - start;
        check(sent > before, "The remote edit sent no patch");
        if (index >= warmups) elapsed.push(ms);
        continue;
      }
      const edits: { sequence: number; edit: Edit }[] = Array.from({ length: keys }, (_, key) => ({
        sequence: index * keys + key,
        edit: { type: "insert", at: { block: ref, offset: offset + key }, text: "x" },
      }));
      const start = performance.now();
      const acks: Acknowledgment[] = controller.applyBatch({ revision: controller.revision, edits });
      const ms = performance.now() - start;
      check(
        acks.every((ack) => ack.status === "applied"),
        "The benchmark batch was refused",
      );
      offset += keys;
      if (index >= warmups) elapsed.push(ms);
    }
    return { blocks, keysPerBatch: remote ? 0 : keys, warmups, ...stats(elapsed) };
  } finally {
    peerBinding?.destroy();
    controller.destroy();
    context.destroy();
    doc.destroy();
    peer.destroy();
  }
}

/** A controller over the long Document with `items` items: about 500 blocks for 416 items, 6,000 for 5,000. */
function session(items: number) {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), longDocument(items));
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const context = createEditingContext(fragment);
  const controller = new DocumentController(context, { send: () => {}, schedule: () => () => {} });
  const middle = () => {
    const element = find(context.fragment, `item-${Math.ceil(items / 2)}`);
    check(element, "The Document has no middle item");
    return refOf(element);
  };
  return {
    context,
    controller,
    middle,
    edit(edit: Edit) {
      const [ack] = controller.applyBatch({ revision: controller.revision, edits: [{ sequence: 0, edit }] });
      return ack;
    },
    destroy() {
      controller.destroy();
      const current = context.doc;
      context.destroy();
      current.destroy();
    },
  };
}

function timed(count: number, run: (index: number) => void) {
  const elapsed: number[] = [];
  for (let index = 0; index < count + 3; index++) {
    const start = performance.now();
    run(index);
    if (index >= 3) elapsed.push(performance.now() - start);
  }
  return stats(elapsed);
}

/**
 * A paste in the middle of the Document of `lines` lines, or of one line with `breaks` hard breaks, given the paste
 * budget's limit of pieces for the Document's size at that moment (each paste adds blocks, so the limit can fall).
 */
function paste(items: number, shape: (limit: number) => { lines: number; breaks?: number }) {
  const editing = session(items);
  try {
    const blocks = editing.controller.blocks().length;
    const pieces: number[] = [];
    const result = timed(9, () => {
      const { lines, breaks = 0 } = shape(pasteWorkLimit(editing.controller.blocks().length));
      pieces.push(lines + breaks);
      const text = breaks
        ? Array.from({ length: breaks + 1 }, (_, n) => `piece ${n}`).join("\u2028")
        : Array.from({ length: lines }, (_, n) => `line ${n}`).join("\n");
      const ack = editing.edit({ type: "paste", range: { from: { block: editing.middle(), offset: 3 }, to: { block: editing.middle(), offset: 3 } }, text });
      check(ack.status === "applied", `The paste was refused: ${JSON.stringify(ack)}`);
    });
    return { blocks, firstPieces: pieces[0], lastPieces: pieces[pieces.length - 1], ...result };
  } finally {
    editing.destroy();
  }
}

/** An undo step of one typed character, with the context's check or straight through Yjs. */
function undo(items: number, checked: boolean) {
  const editing = session(items);
  try {
    const blocks = editing.controller.blocks().length;
    const result = timed(15, () => {
      check(editing.edit({ type: "insert", at: { block: editing.middle(), offset: 3 }, text: "u" }).status === "applied", "Typing was refused");
      editing.context.undoManager.stopCapturing();
      if (checked) check(editing.context.step("undo").status === "applied", "The undo step was refused");
      else check(editing.context.undoManager.undo() !== null, "Yjs had nothing to undo");
    });
    return { blocks, checked, ...result };
  } finally {
    editing.destroy();
  }
}

/** Rebuilding the editing document as a refused undo step or paste does. */
function rebuild(items: number) {
  const editing = session(items);
  try {
    const blocks = editing.controller.blocks().length;
    const context = editing.context as unknown as { restore(transactions: readonly Y.Transaction[]): void };
    const result = timed(5, () => context.restore([]));
    return { blocks, ...result };
  } finally {
    editing.destroy();
  }
}

/** What the paste's former dry run cost before its first intent: a copy of the document, bound and projected. */
function scratchCopy(items: number) {
  const editing = session(items);
  try {
    const blocks = editing.controller.blocks().length;
    const result = timed(5, () => {
      const copy = new Y.Doc();
      const fragment = copy.getXmlFragment(DOCUMENT_FIELD);
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(editing.context.doc));
      const binding = bindDocument(fragment);
      binding.project();
      binding.destroy();
      copy.destroy();
    });
    return { blocks, ...result };
  } finally {
    editing.destroy();
  }
}

export const documentEditorBenchmarkCases = defineCorpus("Document editor performance", (_, fact) => {
  fact("controller keystroke in the middle of a 5,000-item list", () => measure(1));
  fact("controller nine-key batch in the middle of a 5,000-item list", () => measure(9));
  fact("controller remote keystroke in the middle of a 5,000-item list", () => measure(1, true));
  for (const items of [416, 5_000]) {
    fact(`paste of two lines, ${items} items`, () => paste(items, () => ({ lines: 2 })));
    // Two lines, or one line with one hard break, always fit.
    fact(`paste of as many lines as the budget allows, ${items} items`, () => paste(items, (limit) => ({ lines: Math.max(2, limit) })));
    fact(`paste of one line with as many hard breaks as the budget allows, ${items} items`, () =>
      paste(items, (limit) => ({ lines: 1, breaks: Math.max(1, Math.floor((limit - 1) / HARD_BREAK_WORK)) })),
    );
    fact(`undo step with its check, ${items} items`, () => undo(items, true));
    fact(`undo step straight through Yjs, ${items} items`, () => undo(items, false));
    fact(`rebuild after a refused step, ${items} items`, () => rebuild(items));
    fact(`scratch copy of the former paste dry run, ${items} items`, () => scratchCopy(items));
  }
});
