import * as Y from "yjs";
import { bindDocument, DOCUMENT_FIELD } from "../../src/reuse/document";
import { bytesToBase64 } from "../../src/reuse/surface";
import { createEditingContext } from "../../src/document/edit/context";
import { DocumentController, PASTE_LINE_LIMIT, pasteEstimate, pasteFits, type PasteSize } from "../../src/document/edit/controller";
import { longDocument, longDocumentMiddle } from "../../src/document/input/longDocument";
import { writeContent } from "../../src/document/input/prototypeDocument";
import { blockText, type Acknowledgment, type Delivery, type Edit, type Selection } from "../../src/document/input/protocol";
import { check } from "./documentFixtures";
import { defineCorpus } from "./suite";

const warmups = 15;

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
function measure(keys: number, remote = false, samples = 60) {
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

/** A controller over the long Document with `items` items: 53 display blocks for 42 items, 502 for 416, 6,015 for 5,000. */
function session(items: number) {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), longDocument(items));
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const context = createEditingContext(fragment);
  let sent: Delivery | undefined;
  const controller = new DocumentController(context, { send: (delivery) => (sent = delivery), schedule: () => () => {} });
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
    copy(range: Selection) {
      controller.receive({ type: "copy", id: 1, revision: controller.revision, range });
      check(sent?.type === "copied" && !sent.stale, "The copy was not answered");
      return { fragment: sent.fragment, html: sent.html };
    },
    destroy() {
      controller.destroy();
      const current = context.doc;
      context.destroy();
      current.destroy();
    },
  };
}

type Session = ReturnType<typeof session>;

/** Times `run`, or takes the time it returns when only part of it counts. */
function timed(warmups: number, count: number, run: (index: number) => number | void) {
  const elapsed: number[] = [];
  for (let index = 0; index < warmups + count; index++) {
    const start = performance.now();
    const ms = run(index);
    if (index >= warmups) elapsed.push(typeof ms === "number" ? ms : performance.now() - start);
  }
  return { ...stats(elapsed), maxMs: Math.round(Math.max(...elapsed) * 1000) / 1000 };
}

/** The model blocks of the Document, and of the root block holding the middle item, as the paste budget counts them. */
function pasteSize(editing: Session): PasteSize {
  type Block = ReturnType<typeof editing.context.binding.project>["blocks"][number];
  const ref = editing.middle();
  const count = (block: Block): number => 1 + (block.kind === "block" ? block.children.reduce((total, child) => total + count(child), 0) : 0);
  const holds = (block: Block): boolean => block.ref === ref || (block.kind === "block" && block.children.some(holds));
  const roots = editing.context.binding.project().blocks;
  const root = roots.find(holds);
  return {
    blocks: roots.reduce((total, block) => total + count(block), 0),
    rootBlocks: root ? count(root) : 0,
    topLevel: root?.ref === ref ? roots.length : 0,
  };
}

/**
 * The largest paste the budget accepts in the middle of the Document, of lines or of one line with hard breaks, timed
 * from the edit arriving to its acknowledgment; an undo step takes each one back, untimed, so the Document keeps its size.
 */
function largestPaste(editing: Session, size: PasteSize, shape: "lines" | "breaks") {
  const fits = (count: number) => (shape === "lines" ? pasteFits(size, new Array<number>(count).fill(0), 1) : pasteFits(size, [count], 1));
  let count = shape === "lines" ? 2 : 1;
  while ((shape === "breaks" || count < PASTE_LINE_LIMIT) && fits(count + 1)) count++;
  const text =
    shape === "lines"
      ? Array.from({ length: count }, (_, n) => `line ${n}`).join("\n")
      : Array.from({ length: count + 1 }, (_, n) => `piece ${n}`).join("\u2028");
  const estimateMs = Math.round(shape === "lines" ? pasteEstimate(size, new Array<number>(count).fill(0), 1) : pasteEstimate(size, [count], 1));
  const time = timed(1, 3, () => {
    const at = { block: editing.middle(), offset: 3 };
    const start = performance.now();
    const ack = editing.edit({ type: "paste", range: { from: at, to: at }, text });
    const ms = performance.now() - start;
    check(ack.status === "applied", `The paste was refused: ${JSON.stringify(ack)}`);
    editing.context.undoManager.stopCapturing();
    check(editing.context.step("undo").status === "applied", "The paste's undo step was refused");
    return ms;
  });
  return { [shape]: count, estimateMs, ...time };
}

/**
 * What was copied with its structure, from the middle of the Document on: the longest copy, and the longest paste of one
 * there, timed as `largestPaste` is and by each form. `blocks`: how many of the display's blocks it holds.
 */
function largestCopies(editing: Session) {
  const { length } = editing.controller.blocks();
  const first = editing.controller.blocks().findIndex(({ ref }) => ref === editing.middle());
  // An undo step can bring a block back as another one.
  const range = (count: number): Selection => {
    const covered = editing.controller.blocks().slice(first, first + count);
    const last = covered.at(-1)!;
    return { from: { block: covered[0]!.ref, offset: 0 }, to: { block: last.ref, offset: blockText(last).length } };
  };
  /** The most blocks, of those there are, that `fits` takes. */
  const most = (fits: (count: number) => boolean) => {
    let [low, high] = [1, length - first];
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(middle)) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const paste = (count: number, form: "fragment" | "html") => {
    const at = { block: editing.middle(), offset: 3 };
    const copied = editing.copy(range(count))[form];
    const start = performance.now();
    // Its text would be refused: what is applied is the content itself.
    const ack = editing.edit({ type: "paste", range: { from: at, to: at }, text: "\ufffc", [form]: copied });
    const ms = performance.now() - start;
    if (ack.status !== "applied") return undefined;
    editing.context.undoManager.stopCapturing();
    check(editing.context.step("undo").status === "applied", "The paste's undo step was refused");
    return ms;
  };
  const copied = most((count) => editing.copy(range(count)).fragment !== undefined);
  const pasted = most((count) => paste(count, "fragment") !== undefined);
  return {
    copy: { blocks: copied, ...timed(1, 3, () => check(editing.copy(range(copied)).html, "Nothing was copied")) },
    paste: { blocks: pasted, ...timed(1, 3, () => paste(pasted, "fragment") ?? check(false, "The paste was refused")) },
    pasteHtml: { blocks: pasted, ...timed(1, 3, () => paste(pasted, "html") ?? check(false, "The paste of the HTML was refused")) },
  };
}

/** An undo step of one typed character, with the context's check or straight through Yjs. */
function undo(editing: Session, checked: boolean) {
  return timed(2, 8, () => {
    check(editing.edit({ type: "insert", at: { block: editing.middle(), offset: 3 }, text: "u" }).status === "applied", "Typing was refused");
    editing.context.undoManager.stopCapturing();
    if (checked) check(editing.context.step("undo").status === "applied", "The undo step was refused");
    else check(editing.context.undoManager.undo() !== null, "Yjs had nothing to undo");
  });
}

/** Rebuilding the editing document as a refused undo step or paste does. */
function rebuild(editing: Session, samples: number) {
  const context = editing.context as unknown as { restore(transactions: readonly Y.Transaction[]): void };
  return timed(1, samples, () => context.restore([]));
}

/** The editing costs at one size, on one session: building one over 6,000 blocks takes seconds in Hermes. */
function costs(items: number) {
  const editing = session(items);
  try {
    const size = pasteSize(editing);
    return {
      displayBlocks: editing.controller.blocks().length,
      modelBlocks: size.blocks,
      rootBlocks: size.rootBlocks,
      largestLinesPaste: largestPaste(editing, size, "lines"),
      largestBreaksPaste: largestPaste(editing, size, "breaks"),
      largestCopies: largestCopies(editing),
      undoWithCheck: undo(editing, true),
      undoStraight: undo(editing, false),
      rebuild: rebuild(editing, items > 1_000 ? 2 : 4),
    };
  } finally {
    editing.destroy();
  }
}

export const documentEditorBenchmarkCases = defineCorpus("Document editor performance", (_, fact) => {
  fact("controller keystroke in the middle of a 5,000-item list", () => measure(1));
  fact("controller nine-key batch in the middle of a 5,000-item list", () => measure(9, false, 30));
  fact("controller remote keystroke in the middle of a 5,000-item list", () => measure(1, true, 30));
  for (const [items, blocks] of [
    [42, 50],
    [416, 500],
    [5_000, 6_000],
  ] as const) {
    fact(`largest accepted pastes, undo and rebuild, about ${blocks} blocks`, () => costs(items));
  }
});
