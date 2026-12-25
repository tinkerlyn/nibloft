import { Mark } from "@tiptap/pm/model";
import * as Y from "yjs";
import { noChange, type Plan, type ReadBlock } from "./edits";
import { attributesReason, offsetIsValid, touchesProtected, type Entry, type Inspection, type Segment, type TextRange } from "./projection";
import type { Refusal } from "./ranges";
import { documentSchema as schema, type Attributes, type MarkName } from "./schema";
import { markAttrs } from "./wire";

/**
 * A mark put on the text of a range or taken off it, in one text block or from one to a later one. Blocks without text the
 * web can mark (dividers, images, code) are passed over. A range over several blocks can also start or end at a block that
 * is no text block: at 0 before it, at 1 after it.
 *
 * `toggleMark` is TipTap's command: off where all the text that can have the mark has it with these attributes, or else on,
 * and what the mark had besides stays. `setMark` puts a new one everywhere it isn't there with these attributes already, or
 * with `null` takes it off.
 */
export type MarkEdit =
  | { type: "toggleMark"; range: TextRange; mark: MarkName; attrs?: Attributes }
  | { type: "setMark"; range: TextRange; mark: MarkName; attrs: Attributes | null };

/**
 * Whether the text of a block can have a mark. Code takes none: with a mark in it, the web's editor drops the whole block,
 * for everyone. A block or a mark that the schema does not have counts as one that can.
 */
function takesMark(block: string, mark: string): boolean {
  return !Object.hasOwn(schema.nodes, block) || !Object.hasOwn(schema.marks, mark) || schema.nodes[block]!.allowsMarkType(schema.marks[mark as MarkName]);
}

/** Whether a block the model does not know holds text that the web would mark. */
function holdsMarkable(y: unknown, mark: string): boolean {
  if (!(y instanceof Y.XmlElement)) return y instanceof Y.XmlText && y.length > 0;
  return y.toArray().some((child) => holdsMarkable(child, mark) && (child instanceof Y.XmlElement || takesMark(y.nodeName, mark)));
}

export function planMark(inspection: Inspection, intent: MarkEdit, read: ReadBlock): Plan | Refusal {
  const { from, to } = intent.range;
  const [first, last] = [inspection.entries.get(from.block), inspection.entries.get(to.block)];
  if (!first || !last) return "missing-block";
  const several = first !== last;
  if (!several && first.view.kind === "opaque-block") return "protected-content";
  if (!several && first.view.kind === "text-block" && !takesMark(first.view.name, intent.mark)) return "unsupported-structure";
  const stands = (entry: Entry, offset: number) =>
    entry.view.kind === "text-block" ? offsetIsValid(entry, offset) : several && !entry.children.length && (offset === 0 || offset === 1);
  if (!stands(first, from.offset) || !stands(last, to.offset) || (!several && to.offset < from.offset)) return "invalid-range";
  const blocks = inspection.ordered.slice(inspection.ordered.indexOf(first), inspection.ordered.indexOf(last) + 1);
  if (!blocks.length) return "invalid-range";

  const pieces: MarkedPiece[] = [];
  for (const entry of blocks) {
    const { view } = entry;
    const start = entry === first ? from.offset : 0;
    const end = entry === last ? to.offset : view.kind === "text-block" ? view.length : 1;
    if (several && start === end) continue;
    // Its text neither gets the mark nor counts for whether the mark goes on or off.
    if (view.kind === "text-block" && !takesMark(view.name, intent.mark)) continue;
    if (view.kind === "opaque-block" ? holdsMarkable(entry.y, intent.mark) : touchesProtected(entry, start, end)) {
      return several ? { reason: "protected-content", block: view.ref } : "protected-content";
    }
    if (view.kind !== "text-block") continue;
    read(entry);
    pieces.push(...piecesOf(entry, start, end));
  }
  const patches = patchesOf(pieces, intent);
  if (typeof patches === "string") return patches;
  if (!patches.length) return noChange;
  const selectable = first.view.kind === "text-block" && last.view.kind === "text-block";
  return () => {
    for (const { y, index, length, patch } of patches) y.format(index, length, patch);
    if (selectable) return { anchor: { y: first.y as Y.XmlElement, offset: from.offset }, head: { y: last.y as Y.XmlElement, offset: to.offset } };
  };
}

type MarkedPiece = { segment: Extract<Segment, { kind: "text" }>; start: number; end: number; marks: readonly Mark[] };

/** The stretches of a text block between two offsets that have the same marks throughout. */
function piecesOf(entry: Entry, from: number, to: number): MarkedPiece[] {
  return entry.segments.flatMap((segment) => {
    if (segment.kind !== "text") return [];
    let at = segment.start;
    return segment.pieces.flatMap((piece) => {
      const start = Math.max(at, from);
      at += piece.size;
      const end = Math.min(at, to);
      return start < end ? [{ segment, start, end, marks: piece.marks }] : [];
    });
  });
}

/** The formatting to write, decided over all the pieces together. */
function patchesOf(pieces: readonly MarkedPiece[], intent: MarkEdit) {
  if (!Object.hasOwn(schema.marks, intent.mark)) return "invalid-mark";
  const type = schema.marks[intent.mark];
  const attrs = intent.attrs ?? {};
  if (attributesReason(intent.mark, attrs, type.spec.attrs ?? {})) return "invalid-attribute";
  const matches = (mark: Mark) => mark.type === type && Object.entries(attrs).every(([key, value]) => mark.attrs[key] === value);
  const excludes = (mark: Mark) => mark.type !== type && mark.type.excludes(type);
  // TipTap considers a mark active when it covers the selected text that can carry it.
  const active = pieces.some(({ marks }) => marks.some(matches)) && pieces.every(({ marks }) => marks.some(matches) || marks.some(excludes));
  const remove = intent.type === "setMark" ? !intent.attrs : active;
  return pieces.flatMap(({ segment, start, end, marks }) => {
    if (!remove && marks.some(matches)) return [];
    const existing = intent.type === "toggleMark" ? type.isInSet(marks) : undefined;
    const next = remove ? type.removeFromSet(marks) : type.create({ ...existing?.attrs, ...attrs }).addToSet(marks);
    if (Mark.sameSet(marks, next)) return [];
    const before = markAttrs(marks);
    const after = markAttrs(next);
    const patch = Object.fromEntries(
      [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => before[key] !== after[key]).map((key) => [key, after[key] ?? null]),
    );
    return [{ y: segment.y, index: start - segment.start, length: end - start, patch }];
  });
}
