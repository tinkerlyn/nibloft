export type BlockRef = string;

export interface Point {
  readonly block: BlockRef;
  readonly offset: number;
}

export interface Selection {
  readonly from: Point;
  readonly to: Point;
}

export interface Span {
  readonly from: number;
  readonly to: number;
}

export type Mark =
  | { readonly type: "bold" | "italic" | "underline" | "strike" | "code" }
  | { readonly type: "link"; readonly href: string }
  | { readonly type: "color" | "highlight"; readonly color: string };

export interface Run {
  readonly text: string;
  readonly marks?: readonly Mark[];
}

export type BlockKind = "paragraph" | "heading1" | "heading2" | "heading3" | "bullet" | "ordered" | "task" | "quote" | "divider" | "opaque";

export interface BlockStyle {
  readonly kind: BlockKind;
  readonly depth?: number;
  readonly checked?: boolean;
  readonly number?: number;
  readonly label?: string;
}

export interface Block extends BlockStyle {
  readonly ref: BlockRef;
  readonly runs: readonly Run[];
  readonly protected?: readonly Span[];
}

export interface Snapshot {
  readonly revision: number;
  readonly blocks: readonly Block[];
}

export type Operation =
  | { readonly type: "replaceBlocks"; readonly index: number; readonly count: number; readonly blocks: readonly Block[] }
  | { readonly type: "replaceRuns"; readonly block: BlockRef; readonly range: Span; readonly runs: readonly Run[]; readonly protected?: readonly Span[] }
  | { readonly type: "attributes"; readonly block: BlockRef; readonly range: Span; readonly runs: readonly Run[]; readonly style?: BlockStyle };

export interface Patch {
  readonly base: number;
  readonly revision: number;
  readonly operations: readonly Operation[];
}

export type Edit =
  | { readonly type: "insert"; readonly at: Point; readonly text: string }
  | { readonly type: "delete"; readonly range: Selection }
  | { readonly type: "replace"; readonly range: Selection; readonly text: string }
  | { readonly type: "split" | "joinBackward" | "joinForward" | "indent" | "outdent" | "toggleTask"; readonly at: Point }
  | { readonly type: "toggleMark"; readonly range: Selection; readonly mark: Mark }
  | { readonly type: "undo" | "redo" };

export interface EditIntent {
  readonly revision: number;
  readonly sequence: number;
  readonly edit: Edit;
}

export interface BatchMember {
  readonly sequence: number;
  readonly edit: Edit;
}

/**
 * Every request queued while the previous batch was in flight. Members target the state left by the earlier members,
 * starting from `revision`. Text edits inside one block come first, followed by at most one other edit.
 */
export interface EditBatch {
  readonly revision: number;
  readonly edits: readonly BatchMember[];
}

export interface SelectionIntent {
  readonly revision: number;
  readonly selection: Selection;
}

export interface CompositionEvent {
  readonly phase: "begin" | "update" | "end";
  readonly revision: number;
  readonly target: Selection;
  readonly markedLength: number;
}

export type Refusal = "stale" | "conflict" | "protected" | "invalid-range" | "invalid-text" | "unsupported" | "undo-unavailable";

export type Acknowledgment =
  | { readonly sequence: number; readonly status: "applied"; readonly patch?: Patch; readonly selection?: Selection }
  | { readonly sequence: number; readonly status: "refused"; readonly reason: Refusal };

export type Delivery =
  | { readonly type: "remote"; readonly patch: Patch }
  | { readonly type: "acks"; readonly acks: readonly Acknowledgment[] }
  | { readonly type: "snapshot"; readonly snapshot: Snapshot };

export type InputEvent =
  | ({ readonly type: "edits" } & EditBatch)
  | { readonly type: "selection"; readonly selectionIntent: SelectionIntent }
  | { readonly type: "composition"; readonly event: CompositionEvent }
  | { readonly type: "refused"; readonly reason: Refusal }
  | { readonly type: "resync" }
  | { readonly type: "timing"; readonly sequence: number; readonly milliseconds: number };

export const atom = "\uFFFC";
export const hardBreak = "\u2028";
export const characters = (runs: readonly Run[]) => runs.map((run) => run.text).join("");
export const blockText = (block: Block) => (isAtom(block) ? atom : characters(block.runs));
export const isAtom = (block: Block) => block.kind === "opaque" || block.kind === "divider";
export const at = (point: Point): Selection => ({ from: point, to: point });

/** Text edits inside one block: the members a batch may hold before its last one. */
export function textEditBlock(edit: Edit): BlockRef | undefined {
  if (edit.type === "insert") return edit.at.block;
  if (edit.type !== "delete" && edit.type !== "replace") return;
  return edit.range.from.block === edit.range.to.block ? edit.range.from.block : undefined;
}

export function scalarBoundary(text: string, offset: number): boolean {
  if (!Number.isInteger(offset) || offset < 0 || offset > text.length) return false;
  const previous = text.charCodeAt(offset - 1);
  const next = text.charCodeAt(offset);
  return !(previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff);
}

export function validText(text: string): boolean {
  return !/[\r\n\uFFFC]/u.test(text) && !/[\uD800-\uDFFF]/u.test(text);
}

export function sliceRuns(runs: readonly Run[], from: number, to: number): Run[] {
  let offset = 0;
  return runs.flatMap((run) => {
    const start = Math.max(0, from - offset);
    const end = Math.min(run.text.length, to - offset);
    offset += run.text.length;
    return start < end ? [{ ...run, text: run.text.slice(start, end) }] : [];
  });
}

export function applyPatch(snapshot: Snapshot, patch: Patch): Snapshot {
  if (patch.base !== snapshot.revision || patch.revision !== patch.base + 1) throw new RangeError("Display revision gap");
  const blocks = [...snapshot.blocks];
  for (const op of patch.operations) {
    if (op.type === "replaceBlocks") {
      if (!Number.isInteger(op.index) || !Number.isInteger(op.count) || op.index < 0 || op.count < 0 || op.index + op.count > blocks.length)
        throw new RangeError("Invalid block splice");
      blocks.splice(op.index, op.count, ...op.blocks);
      continue;
    }
    const index = blocks.findIndex((block) => block.ref === op.block);
    const block = blocks[index];
    if (!block) throw new RangeError("Missing display block");
    const text = blockText(block);
    const { from, to } = op.range;
    if (from > to || !scalarBoundary(text, from) || !scalarBoundary(text, to)) throw new RangeError("Invalid UTF-16 range");
    if (op.type === "attributes" && text.slice(from, to) !== characters(op.runs)) throw new RangeError("Attributes changed characters");
    if (isAtom(block)) {
      if (op.type !== "attributes" || (op.style && op.style.kind !== block.kind)) throw new RangeError("Invalid atom update");
      blocks[index] = op.style ? withStyle(block, op.style) : block;
      continue;
    }
    if (op.type === "attributes" && op.style && isAtom({ ...block, ...op.style })) throw new RangeError("Atom requires a block splice");
    if (op.runs.some((run) => !validText(run.text))) throw new RangeError("Invalid display text");
    blocks[index] = {
      ...(op.type === "attributes" && op.style ? withStyle(block, op.style) : block),
      ...(op.type === "replaceRuns" ? { protected: op.protected } : {}),
      runs: [...sliceRuns(block.runs, 0, from), ...op.runs, ...sliceRuns(block.runs, to, text.length)],
    };
  }
  if (!blocks.length || new Set(blocks.map((block) => block.ref)).size !== blocks.length) throw new RangeError("Invalid block refs");
  return { revision: patch.revision, blocks };
}

function withStyle(block: Block, { kind, depth, checked, number, label }: BlockStyle): Block {
  return { ...block, kind, depth, checked, number, label };
}

/** Map an anchor through a text splice. Affinity resolves an insertion at the anchor. */
export function mapOffset(offset: number, range: Span, inserted: number, affinity: "before" | "after"): number {
  if (offset < range.from || (offset === range.from && affinity === "before")) return offset;
  if (offset >= range.to) return offset + inserted - (range.to - range.from);
  return range.from + (affinity === "after" ? inserted : 0);
}

/** Pending explicit replacements refuse interior edits. Composition can retain the candidate as an insertion. */
export function rebaseRange(target: Span, change: Span, inserted: number, composing = false): Span | null {
  const overlap = change.from < target.to && target.from < change.to;
  if (overlap && !composing) return null;
  const from = mapOffset(target.from, change, inserted, "after");
  const to = overlap || target.from === target.to ? from : mapOffset(target.to, change, inserted, "before");
  return { from, to };
}
