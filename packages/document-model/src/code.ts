import { Fragment, type Node as ProseMirrorNode, type NodeType } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { liftTarget } from "@tiptap/pm/transform";
import * as Y from "yjs";
import { allows, caret, noChange, type Plan, type ReadBlock } from "./edits";
import { offsetIsValid, type Entry, type Inspection, type TextRange } from "./projection";
import { removeUnits } from "./ranges";
import { documentSchema as schema } from "./schema";
import { newElement } from "./wire";

/**
 * Code blocks. Their text is plain, with a newline character where another line has a hard break. The keys are those of
 * TipTap's code block. Where code becomes part of another line, the web leaves some of its newlines there as characters;
 * here each becomes a hard break, which looks the same and is what the line would hold if it had been typed there.
 */

/** Tab and Shift-Tab in code: two spaces more or less, at the caret or on each line of the selection. */
export type IndentCode = { type: "indentCode"; range: TextRange } | { type: "outdentCode"; range: TextRange };

const INDENT = "  ";

export const isCode = ({ view }: Entry) => view.kind === "text-block" && view.name === "codeBlock";
const textOf = ({ clean }: Entry) => clean!.textContent;

/**
 * What a line holds as a block of another type holds it: code is text only, and the title of a toggle text with marks.
 * Null for one of these and a line with a mention or the like. A line break is a newline in code and a space in a title.
 */
export function contentFor(type: NodeType, { type: from, content }: ProseMirrorNode): Fragment | null {
  if (type === schema.nodes.detailsSummary && from !== type) {
    if (content.content.some((node) => !node.isText && node.type !== schema.nodes.hardBreak)) return null;
    return Fragment.fromArray(content.content.map((node) => schema.text(node.text?.replace(/[\r\n]/g, " ") ?? " ", node.marks)));
  }
  if (!type.spec.code === !from.spec.code) return content;
  if (type.spec.code) {
    let text = "";
    for (const node of content.content) {
      if (!node.isText && node.type !== schema.nodes.hardBreak) return null;
      text += node.text ?? "\n";
    }
    return text ? Fragment.from(schema.text(text)) : Fragment.empty;
  }
  const lines = content.textBetween(0, content.size).split(/\r?\n|\r/);
  return Fragment.fromArray(lines.flatMap((line, index) => [...(index ? [schema.nodes.hardBreak.create()] : []), ...(line ? [schema.text(line)] : [])]));
}

/** Whether Enter leaves the code: at its end, after two empty lines, which go. */
export const leavesCode = (entry: Entry, { offset, stay }: { offset: number; stay?: true }) =>
  isCode(entry) && !stay && offset === textOf(entry).length && textOf(entry).endsWith("\n\n");

/** A new line below the code, in what holds it. `drop`: how many characters go from the end of the code. */
export function exitCode(inspection: Inspection, entry: Entry, drop: 0 | 2): Plan {
  if (!isCode(entry)) return "unsupported-structure";
  const line = schema.nodes.paragraph.create();
  if (!allows(inspection, entry, 1, entry.clean!, line)) return "unsupported-structure";
  const y = newElement(line);
  const { length } = textOf(entry);
  return () => {
    removeUnits(entry, length - drop, length);
    entry.parent.insert(entry.index + 1, [y]);
    return { ...caret(y), editedBlocks: drop ? [entry.y as Y.XmlElement, y] : [y] };
  };
}

export function planIndentCode({ entries }: Inspection, { type, range: { from, to } }: IndentCode, read: ReadBlock): Plan {
  const entry = entries.get(from.block);
  if (!entry || !entries.has(to.block)) return "missing-block";
  if (entry.view.kind === "opaque-block") return "protected-content";
  if (to.block !== from.block || !isCode(entry)) return "unsupported-structure";
  if (!offsetIsValid(entry, from.offset) || !offsetIsValid(entry, to.offset) || to.offset < from.offset) return "invalid-range";
  read(entry);
  const text = textOf(entry);
  const collapsed = from.offset === to.offset;
  // As on the web: the first line of a selection counts from where the selection starts, and one from where the line does.
  const starts = [type === "outdentCode" && collapsed ? text.lastIndexOf("\n", from.offset - 1) + 1 : from.offset];
  if (from.offset === 0) starts[0] = 0;
  for (let at = text.indexOf("\n", from.offset); !collapsed && at >= 0 && at < to.offset; at = text.indexOf("\n", at + 1)) starts.push(at + 1);
  const y = entry.y as Y.XmlElement;
  const end = collapsed ? Infinity : to.offset;
  const changes = starts.map((at) => (type === "indentCode" ? INDENT.length : -/^ {0,2}/.exec(text.slice(at, Math.min(at + INDENT.length, end)))![0].length));
  if (!changes.some(Boolean)) return noChange;
  const sum = changes.reduce((total, change) => total + change, 0);
  return () => {
    for (const [index, at] of [...starts.entries()].reverse()) {
      if (changes[index] > 0) insertText(entry, at);
      else removeUnits(entry, at, at - changes[index]);
    }
    if (collapsed) return caret(y, Math.max(starts[0], from.offset + sum));
    return { anchor: { y, offset: from.offset }, head: { y, offset: to.offset + sum } };
  };
}

/** Puts the indent into the text node around `offset`, or into a new one where the code is empty. */
function insertText({ y, segments }: Entry, offset: number) {
  const part = segments.find((segment) => segment.kind === "text" && segment.end >= offset);
  if (part?.kind === "text") return part.y.insert(offset - part.start, INDENT, {});
  const text = new Y.XmlText();
  text.insert(0, INDENT, {});
  (y as Y.XmlElement).insert(0, [text]);
}

/** Whether Backspace at the start of this block makes a line of text of it: empty code, or code the page starts with. */
export const clearsCode = (entry: Entry, inspection: Inspection) => isCode(entry) && (!textOf(entry) || entry === inspection.roots[0]);

/**
 * TipTap's `clearNodes` at a caret: each block around the line leaves what holds it, from the outside in, then the line
 * does, as a plain paragraph.
 */
export function clearNodes(tr: Transaction): Transaction {
  const { from } = tr.selection;
  tr.doc.nodesBetween(from, from, (node, pos) => {
    const range = tr.doc.resolve(tr.mapping.map(pos)).blockRange(tr.doc.resolve(tr.mapping.map(pos + node.nodeSize)));
    if (!range) return;
    const depth = liftTarget(range);
    if (node.isTextblock) tr.setNodeMarkup(range.start, schema.nodes.paragraph);
    if (depth !== null) tr.lift(range, depth);
  });
  return tr;
}

/** The first block of a page as a plain line. */
export function codeToLine(entry: Entry): Plan {
  const y = newElement(schema.nodes.paragraph.create(null, contentFor(schema.nodes.paragraph, entry.clean!)));
  return () => {
    entry.parent.delete(entry.index, 1);
    entry.parent.insert(entry.index, [y]);
    return caret(y);
  };
}
