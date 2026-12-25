import { Fragment, Mark, type Node as ProseMirrorNode, type ResolvedPos } from "@tiptap/pm/model";
import { joinBackward, lift, liftEmptyBlock } from "@tiptap/pm/commands";
import { EditorState, NodeSelection, TextSelection, type Transaction } from "@tiptap/pm/state";
import { simpleDiff } from "lib0/diff";
import * as Y from "yjs";
import {
  attributesReason,
  offsetIsValid,
  touchesProtected,
  type BlockRef,
  type Entry,
  type Inspection,
  type Segment,
  type TextBlockName,
  type TextRange,
} from "./projection";
import { planInsertInline, type InsertInline } from "./inlines";
import { planInsertFragment, type InsertFragment } from "./insertFragment";
import { changeListKind } from "./listKind";
import { planMark, type MarkEdit } from "./marks";
import { planAcrossBlocks, type AcrossBlocks, type Refusal } from "./ranges";
import { documentSchema as schema, validUnicode, type Attribute, type Attributes, type BlockName } from "./schema";
import { decodePosition, markAttrs, newElement, newChildren, storedMarkAttrs, writeAttributes } from "./wire";
import { planCallout } from "./callout";
import { clearNodes, planFormatBlocks, type FormatBlocks } from "./formatBlocks";
import { planMoveBlock, type MoveBlock } from "./moveBlock";
import { pairByLines, type Pairing } from "./pairing";
import { clearsCode, codeToLine, contentFor, exitCode, isCode, leavesCode, planIndentCode, type IndentCode } from "./code";
import { planToggle, type ToggleEdit } from "./toggle";
import type { EditMeaning } from "./written";

export type EditIntent =
  | { type: "replaceText"; range: TextRange; text: string }
  | AcrossBlocks
  | InsertInline
  | InsertFragment
  | MoveBlock
  | MarkEdit
  | FormatBlocks
  | {
      type: "insertBlock";
      blockType: Extract<BlockName, "paragraph" | "heading" | "blockquote" | "bulletList" | "orderedList" | "taskList" | "horizontalRule">;
      before?: BlockRef;
      attrs?: Attributes;
    }
  /** `also`: other attributes of the block, written in the same transaction, or not at all. */
  | { type: "setBlockAttribute"; block: BlockRef; key: string; value: Attribute; also?: Attributes }
  | { type: "setBlockType"; block: BlockRef; blockType: TextBlockName; level?: 1 | 2 | 3 }
  /**
   * Enter. With `stay`, as for a blank line of a pasted text, an empty line in a quote or callout is split and not taken
   * out. In code it makes a new line of the same block, and leaves the block at its end after two empty ones. In a
   * toggle's title it makes a line in what the toggle holds if that is among `open`, the open ones, or else below it.
   */
  | { type: "splitBlock"; block: BlockRef; offset: number; stay?: true; open?: readonly BlockRef[] }
  | { type: "insertHardBreak"; block: BlockRef; offset: number }
  | IndentCode
  /** Shift-Enter in code: a new line below the block. */
  | { type: "exitCode"; block: BlockRef }
  | { type: "joinBlocks"; block: BlockRef; next: BlockRef }
  | { type: "indentListItem" | "outdentListItem"; block: BlockRef }
  | { type: "insertListItem"; list: BlockRef; before?: BlockRef; attrs?: Attributes }
  | { type: "convertToList"; block: BlockRef; listType: ListName }
  | { type: "wrapInQuote" | "liftFromQuote"; block: BlockRef }
  | { type: "wrapInCallout" | "liftFromCallout"; block: BlockRef }
  | ToggleEdit
  | { type: "deleteBlock"; block: BlockRef }
  /** `open`: the open toggles. From an empty line below one the caret goes to the last text that shows. */
  | { type: "backspaceAtBlockStart"; block: BlockRef; open?: readonly BlockRef[] };

export type RefusalReason =
  | "stale-projection"
  | "active-transaction"
  | "missing-block"
  | "protected-content"
  /** What a closed toggle holds, which nobody sees, would change. */
  | "hidden-content"
  | "invalid-range"
  | "invalid-text"
  | "invalid-attribute"
  | "invalid-mark"
  | "unsupported-structure";
type Cursor = { y: Y.XmlElement; offset: number };
export interface Placement {
  anchor?: Cursor;
  head?: Cursor;
  editedBlocks?: readonly Y.XmlElement[];
  /** What the edit means for the units, where only its plan knows (`meaningOf` otherwise). */
  meaning?: EditMeaning;
  /** The text that `insertFragment` put in. */
  text?: string;
}
export type Plan = (() => Placement | void) | RefusalReason;
export type ReadBlock = (entry: Entry, scope?: "attributes" | "subtree") => void;

export const caret = (y: Y.XmlElement, offset = 0): Placement => ({ anchor: { y, offset }, head: { y, offset } });
const splitCaret = (left: Y.XmlElement, right: Y.XmlElement): Placement => ({ ...caret(right), editedBlocks: [left, right] });
function withCaret(plan: Plan, y: Y.XmlElement, offset: number): Plan {
  if (typeof plan === "string" || plan === noChange) return plan;
  return () => {
    plan();
    return caret(y, offset);
  };
}
export const noChange = () => {};
const listNames = ["bulletList", "orderedList", "taskList"] as const;
export type ListName = (typeof listNames)[number];
export const isList = (name: string): name is ListName => (listNames as readonly string[]).includes(name);
export const isItem = (name: string) => name === "listItem" || name === "taskItem";
/** Quotes and callouts: the same content, and the same keys at their edges on the web. */
const isQuote = (name: string | undefined) => name === "blockquote" || name === "callout";
const prose = (attrs: Record<string, unknown>, keep: readonly string[]) =>
  Object.fromEntries(keep.filter((key) => Object.hasOwn(attrs, key)).map((key) => [key, attrs[key]]));
type TextSegment = Extract<Segment, { kind: "text" }>;

function segmentContent(segment: Segment): Fragment {
  if (segment.kind === "atom") return Fragment.from(segment.node);
  return Fragment.fromArray(segment.pieces.flatMap(({ view, marks }) => (view.kind === "text" && view.text ? [schema.text(view.text, marks)] : [])));
}

function inheritedMarks(segment: TextSegment, offset: number, replacing: boolean): readonly Mark[] {
  let at = 0;
  for (const [i, piece] of segment.pieces.entries()) {
    const end = at + piece.size;
    if ((replacing && offset < end) || (offset > at && offset < end)) return piece.marks;
    if (!replacing && (offset === end || offset === 0)) {
      const next = offset === 0 ? undefined : segment.pieces[i + 1];
      return piece.marks.filter((mark) => mark.type.spec.inclusive !== false || mark.isInSet(next?.marks ?? []));
    }
    at = end;
  }
  return [];
}

/** `mark` with every attribute: of text from another text node, the edit makes a copy (`markAttrs` in wire.ts). */
const inFull = (mark: Mark) => mark.type.create(mark.attrs);

/**
 * `marks` as the text at `offset` stores them, the text on its left first. Neighbouring runs can have equal marks that are
 * stored differently (`storedAttrs` in wire.ts), and a ProseMirror node joins such runs under the first one's marks.
 */
function storedAt(segment: TextSegment, offset: number, marks: readonly Mark[]): readonly Mark[] {
  let end = 0;
  const near = segment.pieces.filter((piece) => {
    end += piece.size;
    return end - piece.size <= offset && offset <= end;
  });
  return marks.map((mark) => near.flatMap((piece) => piece.marks).find((stored) => stored.eq(mark)) ?? inFull(mark));
}

function replace(entry: Entry, from: number, to: number, text: string): Plan {
  if (!validUnicode(text)) return "invalid-text";
  if (from === to && !text) return noChange;
  const segments = entry.segments;
  const crossed = segments.filter((part) => part.start < to && part.end > from);
  if (crossed.some((part) => part.kind === "atom")) return replaceAcrossAtoms(entry, from, to, text);
  const target = crossed[0] ?? segments.find((part) => part.kind === "text" && !part.reason && part.start <= from && from <= part.end);
  if (target?.kind === "text") {
    const offset = from - target.start;
    const resolved = entry.clean?.resolve(from);
    const marks = resolved
      ? to === from
        ? resolved.marks()
        : (resolved.marksAcross(entry.clean!.resolve(to)) ?? [])
      : inheritedMarks(target, offset, to !== from);
    if (entry.clean && from < to && segments.some((part) => part.kind === "atom")) {
      return reconcileReplacement(entry, entry.clean, from, to, text, marks);
    }
    return () => {
      for (const part of crossed)
        if (part.kind === "text") {
          const start = Math.max(from, part.start);
          part.y.delete(start - part.start, Math.min(to, part.end) - start);
        }
      if (text) target.y.insert(offset, text, storedMarkAttrs(storedAt(target, offset, marks)));
    };
  }
  if (!text) return noChange;
  const next = segments.findIndex((part) => part.start >= from);
  const at = next < 0 ? segments.length : next;
  const adjacent = [segments[at - 1], segments[at]];
  if (adjacent.some((part) => part?.kind === "text" && part.reason)) return "protected-content";
  const child = new Y.XmlText();
  child.insert(0, text, {});
  return () => (entry.y as Y.XmlElement).insert(at, [child]);
}

function replaceAcrossAtoms(entry: Entry, from: number, to: number, text: string): Plan {
  const first = entry.segments.findIndex((part) => part.end > from || (part.kind === "text" && !part.reason && part.end === from));
  let last = entry.segments.length - 1;
  while (entry.segments[last].start > to || (entry.segments[last].start === to && (entry.segments[last].kind === "atom" || entry.segments[last].reason)))
    last--;
  const head = entry.segments[first];
  const tail = entry.segments[last];
  const selected = entry.segments.slice(first, last + 1);
  if (selected.some((part) => part.reason)) return "protected-content";
  const prose =
    entry.clean ??
    schema.nodes.paragraph.create(
      null,
      selected.reduce((content, part) => content.append(segmentContent(part)), Fragment.empty),
    );
  const start = entry.clean ? 0 : head.start;
  const marks = prose.resolve(from - start).marksAcross(prose.resolve(to - start)) ?? [];
  const ending = tail.kind === "text" ? segmentContent(tail).cut(to - tail.start) : Fragment.empty;
  const replacement = text ? Fragment.from(schema.text(text, marks)).append(ending) : ending;
  const keepsTail = tail.kind === "text" && !text && to === tail.start;
  const adjacentText = [entry.segments[first - 1], entry.segments[last + 1]].filter((part) => part?.kind === "text");
  if (adjacentText.some((part) => part.reason) && (head.kind === "text" || keepsTail || replacement.size > 0 || adjacentText.length === 2)) {
    return "protected-content";
  }
  if (entry.clean) return reconcileReplacement(entry, entry.clean, from, to, text, marks);
  // The full reconciler can reuse either side of the edit. In a partially
  // opaque block, keep the already checked local splice so it cannot touch
  // protected children outside the selection.
  const y = entry.y as Y.XmlElement;
  if (head.kind === "text") {
    return () => {
      if (head.end > from) head.y.delete(from - head.start, head.end - from);
      replacement.forEach((node, offset) => {
        const typed = !!text && offset === 0;
        head.y.insert(head.y.length, node.text!, typed ? storedMarkAttrs(storedAt(head, from - head.start, node.marks)) : markAttrs(node.marks));
      });
      if (last > first) y.delete(first + 1, last - first);
    };
  }
  if (keepsTail) {
    return () => y.delete(first, last - first);
  }
  const created = newChildren(prose.copy(replacement));
  return () => {
    y.delete(first, last - first + 1);
    if (created.length) y.insert(first, created);
  };
}

function reconcileReplacement(entry: Entry, prose: ProseMirrorNode, from: number, to: number, text: string, marks: readonly Mark[]) {
  const insert = text ? Fragment.from(schema.text(text, marks)) : Fragment.empty;
  const content = prose.content.cut(0, from).append(insert).append(prose.content.cut(to));
  return reconcileInline(entry, prose.copy(content));
}

function hardBreak(entry: Entry, offset: number): Plan {
  if (!offsetIsValid(entry, offset)) return "invalid-range";
  if (!entry.clean) return "protected-content";
  const y = entry.y as Y.XmlElement;
  const line = new Y.XmlElement("hardBreak");
  const index = entry.segments.findIndex((part) => part.end > offset);
  const segment = entry.segments[index];
  if (segment?.kind !== "text" || segment.start === offset) {
    return () => y.insert(index < 0 ? y.length : index, [line]);
  }
  const tail = newChildren(entry.clean.copy(entry.clean.content.cut(offset, segment.end)));
  return () => {
    segment.y.delete(offset - segment.start, segment.end - offset);
    y.insert(index + 1, [line, ...tail]);
  };
}

function replaceText(snapshot: Inspection, intent: Extract<EditIntent, { type: "replaceText" }>, read: ReadBlock): Plan {
  const from = snapshot.entries.get(intent.range.from.block);
  const to = snapshot.entries.get(intent.range.to.block);
  if (!from || !to) return "missing-block";
  if (from.view.kind === "opaque-block" || to.view.kind === "opaque-block") return "protected-content";
  const start = intent.range.from.offset;
  const end = intent.range.to.offset;
  if (from.view.kind !== "text-block" || to.view.kind !== "text-block" || !offsetIsValid(from, start) || !offsetIsValid(to, end)) return "invalid-range";
  if (from !== to) {
    const first = snapshot.ordered.indexOf(from);
    const last = snapshot.ordered.indexOf(to);
    if (last < first) return "invalid-range";
    if (
      touchesProtected(from, start, from.view.length) ||
      touchesProtected(to, 0, end) ||
      snapshot.ordered.slice(first + 1, last).some((entry) => entry.view.kind === "opaque-block" || entry.segments.some((part) => part.reason))
    )
      return "protected-content";
    return "unsupported-structure";
  }
  if (end < start) return "invalid-range";
  if (touchesProtected(from, start, end)) return "protected-content";
  read(from);
  return withCaret(replace(from, start, end, intent.text), from.y as Y.XmlElement, start + intent.text.length);
}

export function allows(snapshot: Inspection, entry: Entry, remove: number, ...insert: ProseMirrorNode[]) {
  const parent = snapshot.parents.get(entry.parent);
  if (!parent) return insert.every((node) => !!schema.topNodeType.contentMatch.matchType(node.type));
  return parent.clean?.canReplace(entry.index, entry.index + remove, Fragment.fromArray(insert)) ?? false;
}

function setAttribute(entry: Entry, key: string, value: Attribute): Plan {
  const y = entry.y as Y.XmlElement;
  const spec = schema.nodes[entry.view.name].spec.attrs ?? {};
  if (attributesReason(entry.view.name, { [key]: value }, spec)) return "invalid-attribute";
  if (value === null) return y.getAttribute(key) === undefined ? noChange : () => y.removeAttribute(key);
  return y.getAttribute(key) === value ? noChange : () => y.setAttribute(key, value as string);
}

/** All of them, or none if one is refused. */
function setAttributes(entry: Entry, attrs: Attributes): Plan {
  const changes: (() => void)[] = [];
  for (const [key, value] of Object.entries(attrs)) {
    const plan = setAttribute(entry, key, value);
    if (typeof plan === "string") return plan;
    if (plan !== noChange) changes.push(plan);
  }
  return changes.length ? () => changes.forEach((change) => change()) : noChange;
}

function setBlockType(snapshot: Inspection, entry: Entry, type: TextBlockName, level?: number): Plan {
  if (entry.view.kind !== "text-block") return "unsupported-structure";
  if (!entry.clean) return "protected-content";
  if (!["paragraph", "heading", "codeBlock"].includes(type)) return "unsupported-structure";
  if (entry.view.name === type) return type === "heading" && level !== undefined ? setAttribute(entry, "level", level) : noChange;
  const target = schema.nodes[type];
  const attrs = prose(entry.clean.attrs, Object.keys(target.spec.attrs ?? {}));
  if (type === "heading" && level !== undefined) attrs.level = level;
  if (attributesReason(type, attrs, target.spec.attrs ?? {})) return "invalid-attribute";
  const content = contentFor(target, entry.clean);
  if (!content) return "unsupported-structure";
  const node = target.create(attrs, content);
  if (!allows(snapshot, entry, 1, node)) return "unsupported-structure";
  const y = newElement(node);
  return () => {
    entry.parent.delete(entry.index, 1);
    entry.parent.insert(entry.index, [y]);
    return caret(y);
  };
}

function truncate(entry: Entry, offset: number) {
  const y = entry.y as Y.XmlElement;
  const boundary = entry.segments.findIndex((part) => (part.kind === "text" ? part.end >= offset : part.start >= offset));
  if (boundary < 0) return;
  const segment = entry.segments[boundary];
  const keep = segment.kind === "text" && (segment.start < offset || entry.segments.length === 1);
  if (keep && segment.kind === "text" && segment.end > offset) segment.y.delete(offset - segment.start, segment.end - offset);
  const drop = boundary + Number(keep);
  // A later text node loses its characters but stays: typing another device adds to it stays in this paragraph.
  for (let index = y.length - 1; index >= drop; index--) {
    const child = y.get(index);
    if (child instanceof Y.XmlText) {
      if (child.length) child.delete(0, child.length);
    } else y.delete(index, 1);
  }
}

/**
 * Removes the first `offset` units of a paragraph without atoms, the mirror of `truncate`: a text node before the
 * caret loses its characters but stays, so that what another device adds to it (y-tiptap writes its typing into the
 * paragraph's first text node) stays in this paragraph.
 */
function trimStart(entry: Entry, offset: number) {
  for (let index = entry.segments.length - 1; index >= 0; index--) {
    const part = entry.segments[index];
    if (part.kind !== "text" || part.start >= offset) continue;
    part.y.delete(0, Math.min(part.end, offset) - part.start);
  }
}

/** Two unchanged siblings with at least one shifted sibling anchor y-tiptap's reconciliation.
 * It updates the first candidate in that gap, before using child-count equality to choose a side.
 */
function hasShiftedSiblingAnchors(siblings: readonly Entry[], index: number, removed = 1) {
  return siblings.length >= removed + 2 && index + removed < siblings.length;
}

function inlineGroups(content: Fragment) {
  const groups: Fragment[] = [];
  content.forEach((node) => {
    const last = groups.at(-1);
    if (node.isText && last?.firstChild?.isText) groups[groups.length - 1] = last.append(Fragment.from(node));
    else groups.push(Fragment.from(node));
  });
  return groups;
}

function prefersRight(leftEntry: Entry, rightEntry: Entry, left: Fragment, right: Fragment) {
  const score = (entry: Entry, content: Fragment) => {
    const groups = inlineGroups(content);
    let matchedAtom = false;
    const matches = (segment: Segment, group: Fragment) => {
      if (segment.kind === "atom" && segment.node === group.firstChild) matchedAtom = true;
      return segmentContent(segment).eq(group);
    };
    const limit = Math.min(entry.segments.length, groups.length);
    let prefix = 0;
    let suffix = 0;
    while (prefix < limit && matches(entry.segments[prefix], groups[prefix])) prefix++;
    while (prefix + suffix < limit && matches(entry.segments[entry.segments.length - 1 - suffix], groups[groups.length - 1 - suffix])) suffix++;
    return { matches: prefix + suffix, matchedAtom };
  };
  const a = score(leftEntry, left);
  const b = score(rightEntry, right);
  return a.matchedAtom === b.matchedAtom ? b.matches > a.matches : b.matchedAtom;
}

function matchingInlineChildren(segments: Entry["segments"], groups: readonly Fragment[]) {
  const result = Array<number | undefined>(groups.length).fill(undefined);
  const compatible = (segment: Segment, group: Fragment) =>
    segment.kind === "text" ? group.firstChild!.isText : segment.node?.type === group.firstChild!.type;
  const equal = (from: number, to: number) => segmentContent(segments[from]).eq(groups[to]);
  const indices = new Map(groups.map((group, index) => [group.firstChild, index]));
  const anchors = segments.flatMap((segment, from) => {
    const to = segment.kind === "atom" ? indices.get(segment.node ?? null) : undefined;
    return to === undefined ? [] : [{ from, to }];
  });
  // Native inline splices and splits keep the mapped atoms in their original order.
  if (anchors.length >= 2 && anchors.some(({ from, to }) => from !== to)) {
    let from = 0;
    let to = 0;
    for (const anchor of [...anchors, { from: segments.length, to: groups.length }]) {
      for (; from < anchor.from && to < anchor.to; from++, to++) {
        if (compatible(segments[from], groups[to])) result[to] = from;
      }
      if (anchor.to < groups.length) result[anchor.to] = anchor.from;
      from = anchor.from + 1;
      to = anchor.to + 1;
    }
    return result;
  }
  // With fewer mapped anchors the binding matches the two edges, leaving
  // one candidate for reconciliation from the left. That candidate may be
  // the original leading text, even when its old characters are on the left.
  let from = 0;
  let to = 0;
  const limit = Math.min(segments.length, groups.length);
  while (from < limit && equal(from, to)) result[to++] = from++;
  let oldEnd = segments.length - 1;
  let newEnd = groups.length - 1;
  while (Math.min(oldEnd - from, newEnd - to) > 0 && equal(oldEnd, newEnd)) result[newEnd--] = oldEnd--;
  while (from <= oldEnd && to <= newEnd) {
    if (compatible(segments[from], groups[to])) {
      result[to++] = from++;
    } else if (segments[oldEnd].kind === "atom" && compatible(segments[oldEnd], groups[newEnd])) {
      result[newEnd--] = oldEnd--;
    } else {
      from++;
      to++;
    }
  }
  return result;
}

/** The marks of `node`, `start` into the text that `diff` makes of the segment's: the text that stays has them as it stores them. */
function storedRuns(segment: TextSegment, diff: ReturnType<typeof simpleDiff>, start: number, node: ProseMirrorNode) {
  const runs: { size: number; marks: readonly Mark[] }[] = [];
  const add = (from: number, to: number, marks: readonly Mark[]) => {
    const size = Math.min(to, start + node.nodeSize) - Math.max(from, start);
    if (size > 0) runs.push({ size, marks });
  };
  const inserted = diff.index + diff.insert.length;
  const stays = (from: number, to: number, shift: number) => {
    let at = 0;
    for (const piece of segment.pieces) {
      const first = Math.max(at, from) + shift;
      at += piece.size;
      const last = Math.min(at, to) + shift;
      // Most pieces are not in this node: a line can have thousands of each, and an edit reads every pair.
      if (first >= last || last <= start || first >= start + node.nodeSize) continue;
      const own = node.marks.map((mark) => piece.marks.find((stored) => stored.eq(mark)) ?? inFull(mark));
      add(first, last, own);
    }
  };
  stays(0, diff.index, 0);
  add(diff.index, inserted, storedAt(segment, diff.index, node.marks));
  stays(diff.index + diff.remove, segment.y.length, inserted - diff.index - diff.remove);
  return runs;
}

function reconcileInline(entry: Entry, updated: ProseMirrorNode) {
  const groups = inlineGroups(updated.content);
  const [sole] = entry.segments;
  if (!groups.length && entry.segments.length === 1 && sole.kind === "text") return () => sole.y.delete(0, sole.y.length);
  const selected = matchingInlineChildren(entry.segments, groups);
  const retained = new Set(selected);
  const y = entry.y as Y.XmlElement;
  const writes = groups.map((group, to) => {
    const from = selected[to];
    if (from === undefined) {
      const child = newChildren(updated.copy(group));
      return () => y.insert(to, child);
    }
    const segment = entry.segments[from];
    const previous = segmentContent(segment);
    if (previous.eq(group)) return noChange;
    if (segment.kind === "atom") return () => writeAttributes(segment.y as Y.XmlElement, group.firstChild!);

    const attrs: Record<string, null> = {};
    for (let item = segment.y._start; item; item = item.right) {
      if (!item.deleted && item.content instanceof Y.ContentFormat) attrs[item.content.key] = null;
    }
    const diff = simpleDiff(previous.textBetween(0, previous.size), group.textBetween(0, group.size));
    const delta: { retain: number; attributes: Record<string, unknown> }[] = [];
    group.forEach((node, start) => {
      for (const { size, marks } of storedRuns(segment, diff, start, node)) delta.push({ retain: size, attributes: { ...attrs, ...storedMarkAttrs(marks) } });
    });
    return () => {
      if (diff.remove) segment.y.delete(diff.index, diff.remove);
      if (diff.insert) segment.y.insert(diff.index, diff.insert);
      segment.y.applyDelta(delta);
    };
  });
  return () => {
    for (let from = entry.segments.length - 1; from >= 0; from--) if (!retained.has(from)) y.delete(from, 1);
    for (const write of writes) write();
  };
}

function rewriteSplitSuffix(entry: Entry, right: ProseMirrorNode, offset: number) {
  return offset === 0 ? noChange : reconcileInline(entry, right);
}

function split(snapshot: Inspection, entry: Entry, offset: number, read: ReadBlock): Plan {
  if (!offsetIsValid(entry, offset) || entry.view.kind !== "text-block") return "invalid-range";
  if (!entry.clean) return "protected-content";
  const holder = snapshot.parents.get(entry.parent);
  if (holder && isItem(holder.view.name)) {
    const plan = splitItem(snapshot, holder, entry, offset, read);
    if (plan !== "unsupported-structure") return plan;
  }
  const original = entry.clean;
  const atEnd = offset === entry.view.length;
  const left = !atEnd && offset === 0 && entry.view.name === "heading" ? schema.nodes.paragraph.create() : original.copy(original.content.cut(0, offset));
  const rightType = atEnd ? schema.nodes.paragraph : original.type;
  // TipTap only applies keepOnSplit filtering when it supplies an explicit right-side type.
  const right = rightType.create(atEnd ? prose(original.attrs, ["textAlign"]) : original.attrs, original.content.cut(offset));
  if (!allows(snapshot, entry, 1, left, right)) return "unsupported-structure";
  const siblings = holder?.children ?? snapshot.roots;
  // The half that stays keeps its items, and so a comment anchored in it and typing another device adds to it: the
  // longer one, when the web's own choice does not decide (an atom split between mapped siblings).
  const atoms = entry.segments.some((part) => part.kind === "atom");
  const keepRight =
    !atEnd &&
    (offset === 0 ||
      (atoms && !hasShiftedSiblingAnchors(siblings, entry.index) && prefersRight(entry, entry, left.content, right.content)) ||
      (!atoms && entry.view.length - offset > offset));
  if (keepRight) {
    const prefix = newElement(left);
    const rewrite = atoms ? rewriteSplitSuffix(entry, right, offset) : () => trimStart(entry, offset);
    return () => {
      rewrite();
      entry.parent.insert(entry.index, [prefix]);
      return splitCaret(prefix, entry.y as Y.XmlElement);
    };
  }
  const tail = newElement(right);
  return () => {
    truncate(entry, offset);
    entry.parent.insert(entry.index + 1, [tail]);
    return splitCaret(entry.y as Y.XmlElement, tail);
  };
}

function splitItem(snapshot: Inspection, item: Entry, text: Entry, offset: number, read: ReadBlock): Plan {
  if (!item.clean || !text.clean) return "protected-content";
  const original = text.clean;
  const list = snapshot.parents.get(item.parent);
  if (!list || !isList(list.view.name)) return "unsupported-structure";
  const atEnd = offset === original.content.size;
  // TipTap's depth-two canSplit check uses the current heading type before
  // supplying the paragraph default. A heading cannot start the new item.
  if (atEnd && text.index > 0 && text.view.name === "heading") return "unsupported-structure";
  if (original.content.size === 0 && text.index === item.children.length - 1) {
    const holder = snapshot.parents.get(list.parent);
    const nestedLast = holder?.view.name === item.view.name && item.index === list.children.length - 1;
    return nestedLast ? changeIndent(snapshot, item, false, read, text) : liftEmptyListBlock(snapshot, list, item, text, read);
  }
  read(item);
  const atStart = text.index === 0 && offset === 0;
  const itemType = item.clean.type;
  const rightType = atEnd ? schema.nodes.paragraph : original.type;
  const right = rightType.create(atEnd ? prose(original.attrs, ["textAlign"]) : original.attrs, original.content.cut(offset));
  const following = item.children.slice(text.index + 1);
  const content = Fragment.fromArray([right, ...following.map((child) => child.clean!)]);
  if (!itemType.validContent(content)) return "unsupported-structure";
  const before = item.children.slice(0, text.index);
  const oldItem = item.y as Y.XmlElement;
  const oldText = text.y as Y.XmlElement;
  const left = original.copy(original.content.cut(0, offset));
  const leftItem = itemType.createChecked(atStart ? null : item.clean.attrs, [...before.map((child) => child.clean!), left]);
  const rightItem = itemType.createChecked(atStart ? item.clean.attrs : null, content);
  const leftMatches = before.length + Number(atEnd);
  const rightMatches = following.length + Number(offset === 0 && !atEnd);
  // A mapped trailing child wins over a merely equal split paragraph. With
  // mapped children on both sides, the web prefers the side with more matches.
  const keepRight =
    (atStart && !atEnd) ||
    (!hasShiftedSiblingAnchors(list.children, item.index) && following.length > 0 && (before.length === 0 || rightMatches > leftMatches));

  if (keepRight) {
    const prefix = newElement(leftItem);
    const replacement = right.type === original.type ? null : newElement(right);
    const rewrite = replacement ? noChange : rewriteSplitSuffix(text, right, offset);
    return () => {
      // The trailing children stay under their original Y parent, even
      // though that parent now represents the right item in the document.
      if (replacement) {
        oldItem.delete(0, text.index + 1);
        oldItem.insert(0, [replacement]);
      } else {
        rewrite();
        writeAttributes(oldText, right);
        if (text.index) oldItem.delete(0, text.index);
      }
      writeAttributes(oldItem, rightItem);
      item.parent.insert(item.index, [prefix]);
      return splitCaret(prefix.get(before.length) as Y.XmlElement, replacement ?? oldText);
    };
  }
  const tail = newElement(rightItem);
  return () => {
    truncate(text, offset);
    if (following.length) oldItem.delete(text.index + 1, following.length);
    if (atStart) writeAttributes(oldItem, leftItem);
    item.parent.insert(item.index + 1, [tail]);
    return splitCaret(oldText, tail.get(0) as Y.XmlElement);
  };
}

/** The base Enter key lifts just the empty block when TipTap's list-item split declines it. */
function liftEmptyListBlock(snapshot: Inspection, list: Entry, item: Entry, text: Entry, read: ReadBlock): Plan {
  const following = list.children.slice(item.index + 1);
  const keepItem = text.index > 0;
  const keepPrefix = item.index > 0 || keepItem;
  if (keepPrefix && following.some((child) => !child.clean)) return "protected-content";
  if (keepPrefix) following.forEach((child) => read(child));
  if (!keepItem) read(item);
  const prefix = keepPrefix && list.clean ? [list.clean] : [];
  const suffix =
    following.length && list.view.kind === "block" && (keepPrefix || list.clean)
      ? schema.nodes[list.view.name].createChecked(
          list.view.attrs,
          following.map((child) => child.clean!),
        )
      : null;
  const parent = snapshot.parents.get(list.parent);
  if (parent) {
    if (!parent.clean) return "protected-content";
    if (!allows(snapshot, list, 1, ...prefix, text.clean!, ...(suffix ? [suffix] : []))) return "unsupported-structure";
  }

  const empty = newElement(text.clean!);
  const tail = keepPrefix && suffix ? newElement(suffix) : null;
  const source = list.y as Y.XmlElement;
  return () => {
    if (keepPrefix) {
      if (keepItem) (item.y as Y.XmlElement).delete(text.index, 1);
      const start = item.index + Number(keepItem);
      if (source.length > start) source.delete(start, source.length - start);
      list.parent.insert(list.index + 1, tail ? [empty, tail] : [empty]);
    } else {
      if (following.length) source.delete(0, 1);
      else list.parent.delete(list.index, 1);
      list.parent.insert(list.index, [empty]);
    }
    return caret(empty);
  };
}

function join(snapshot: Inspection, entry: Entry, next: Entry, read: ReadBlock): Plan {
  if (next.view.kind === "opaque-block" || !entry.clean || !next.clean) return "protected-content";
  if (entry.parent !== next.parent || entry.index + 1 !== next.index || entry.view.kind !== "text-block" || next.view.kind !== "text-block")
    return "unsupported-structure";
  read(entry);
  read(next);
  if (entry.clean.content.size === 0 && entry.clean.type.compatibleContent(next.clean.type) && allows(snapshot, entry, 1)) {
    return () => {
      entry.parent.delete(entry.index, 1);
      return caret(next.y as Y.XmlElement);
    };
  }
  const added = contentFor(entry.clean.type, next.clean);
  if (!added) return "unsupported-structure";
  const merged = entry.clean.copy(entry.clean.content.append(added));
  if (!allows(snapshot, entry, 2, merged)) return "unsupported-structure";
  const siblings = snapshot.parents.get(entry.parent)?.children ?? snapshot.roots;
  const hasAtom = [entry, next].some(({ segments }) => segments.some((part) => part.kind === "atom"));
  if (
    hasAtom &&
    merged.type === next.clean.type &&
    !hasShiftedSiblingAnchors(siblings, entry.index, 2) &&
    prefersRight(entry, next, merged.content, merged.content)
  ) {
    const offset = entry.view.length;
    return () => {
      prependTextBlock(next, entry, merged);
      entry.parent.delete(entry.index, 1);
      return caret(next.y as Y.XmlElement, offset);
    };
  }
  return appendTextBlock(entry, added, () => entry.parent.delete(next.index, 1));
}

function lastListItem(list: Entry): Entry {
  const item = list.children.at(-1) ?? list;
  const nested = [...item.children].reverse().find((child) => isList(child.view.name) && child.view.kind === "block");
  return nested ? lastListItem(nested) : item;
}

/** The block that Backspace at the start of one right after a list adds its text to. What follows a nested list in its item comes after it. */
export function lastInListAbove(inspection: Inspection, entry: Entry): Entry | undefined {
  const above = (inspection.parents.get(entry.parent)?.children ?? inspection.roots)[entry.index - 1];
  return above && isList(above.view.name) ? lastListItem(above).children.at(-1) : undefined;
}

function appendTextBlock(entry: Entry, added: Fragment, remove: () => void): Plan {
  const y = entry.y as Y.XmlElement;
  const last = entry.segments.at(-1);
  const toAppend: ProseMirrorNode[] = [];
  let consumed = 0;
  if (last?.kind === "text") {
    for (const child of added.content) {
      if (!child.isText) break;
      toAppend.push(child);
      consumed += child.nodeSize;
    }
  }
  const tail = newChildren(entry.clean!.copy(added.cut(consumed)));
  return () => {
    if (last?.kind === "text") for (const node of toAppend) last.y.insert(last.y.length, node.text!, markAttrs(node.marks));
    if (tail.length) y.insert(y.length, tail);
    remove();
    return caret(y, entry.clean!.content.size);
  };
}

function prependTextBlock(entry: Entry, previous: Entry, merged: ProseMirrorNode) {
  const y = entry.y as Y.XmlElement;
  const first = entry.segments[0];
  const content = previous.clean!.content;
  let prefixSize = content.size;
  if (first?.kind === "text") {
    for (let index = content.childCount - 1; index >= 0; index--) {
      const node = content.child(index);
      if (!node.isText) break;
      first.y.insert(0, node.text!, markAttrs(node.marks));
      prefixSize -= node.nodeSize;
    }
  }
  const prefix = newChildren(merged.copy(content.cut(0, prefixSize)));
  if (prefix.length) y.insert(0, prefix);
  writeAttributes(y, merged);
}

function changeIndent(snapshot: Inspection, entry: Entry, indent: boolean, read: ReadBlock, emptyTail?: Entry): Plan {
  if (!entry.clean) return "protected-content";
  const list = snapshot.parents.get(entry.parent);
  if (!list || !isList(list.view.name)) return "unsupported-structure";
  read(entry);
  const listType = schema.nodes[list.view.name];
  const source = list.y as Y.XmlElement;
  if (indent) {
    const prior = list.children[entry.index - 1];
    if (!prior) return "unsupported-structure";
    if (prior.view.kind === "opaque-block") return "protected-content";
    const existing = prior.children.at(-1);
    const nested = existing?.view.name === list.view.name ? existing : undefined;
    if (nested?.view.kind === "opaque-block") return "protected-content";
    const destination = (nested?.y ?? prior.y) as Y.XmlElement;
    const moved = newElement(nested ? entry.clean : listType.createChecked(null, entry.clean));
    return () => {
      destination.insert(destination.length, [moved]);
      source.delete(entry.index, 1);
      return firstCaret(moved);
    };
  }

  const holder = snapshot.parents.get(list.parent);
  const outer = holder && snapshot.parents.get(holder.parent);
  const following = list.children.slice(entry.index + 1);
  if (holder && outer && (holder.view.name === "listItem" || holder.view.name === "taskItem")) {
    if (!isList(outer.view.name) || !schema.nodes[outer.view.name].contentMatch.matchType(entry.clean.type)) return "unsupported-structure";
    const holderTail = holder.children.slice(list.index + 1);
    if ([...following, ...holderTail].some((child) => !child.clean)) return "protected-content";
    following.forEach((child) => read(child));
    holderTail.forEach((child) => read(child));
    const holderType = schema.nodes[holder.view.name];
    const suffix = Fragment.fromArray(holderTail.map((child) => child.clean!));
    if (holderTail.length && !holderType.validContent(suffix)) return "unsupported-structure";
    const after = holderTail.length && holder.view.kind === "block" ? newElement(holderType.createChecked(holder.view.attrs, suffix)) : null;
    const nestedTail = following.length
      ? listType.createChecked(
          list.view.kind === "block" ? list.view.attrs : null,
          following.map((child) => child.clean!),
        )
      : null;
    const last = entry.clean.lastChild;
    const lifted = emptyTail
      ? entry.clean.type.createChecked(null, schema.nodes.paragraph.create(prose(emptyTail.clean!.attrs, ["textAlign"])))
      : !nestedTail
        ? entry.clean
        : last?.type === listType
          ? entry.clean.copy(
              entry.clean.content.cut(0, entry.clean.content.size - last.nodeSize).append(Fragment.from(last.copy(last.content.append(nestedTail.content)))),
            )
          : entry.clean.copy(entry.clean.content.append(Fragment.from(nestedTail)));
    const moved = newElement(lifted);
    return () => {
      holder.parent.insert(holder.index + 1, after ? [moved, after] : [moved]);
      if (holderTail.length) list.parent.delete(list.index + 1, holderTail.length);
      if (emptyTail && emptyTail.index > 0) (entry.y as Y.XmlElement).delete(emptyTail.index, 1);
      else if (entry.index === 0) list.parent.delete(list.index, 1);
      else source.delete(entry.index, following.length + 1);
      return firstCaret(moved);
    };
  }

  if (holder?.view.name === "listItem" || holder?.view.name === "taskItem") return "unsupported-structure";
  const lifted: ProseMirrorNode[] = [];
  entry.clean.forEach((node) => lifted.push(node));
  if (entry.index === 0) {
    const moved = lifted.map(newElement);
    if (holder) {
      // The surviving list retains its original place after the lifted children.
      const tailTypes = following.length && list.clean ? [list.clean] : [];
      if (following.length && !list.clean) return "protected-content";
      if (!holder.clean?.canReplace(list.index, list.index + 1, Fragment.fromArray([...lifted, ...tailTypes]))) return "unsupported-structure";
    }
    return () => {
      if (following.length) source.delete(0, 1);
      else list.parent.delete(list.index, 1);
      list.parent.insert(list.index, moved);
      return firstCaret(moved[0]);
    };
  }
  const siblings = holder?.children ?? snapshot.roots;
  if (following.length > entry.index && !hasShiftedSiblingAnchors(siblings, list.index)) {
    const preceding = list.children.slice(0, entry.index);
    if (preceding.some((child) => !child.clean)) return "protected-content";
    preceding.forEach((child) => read(child));
    const attrs = list.view.kind === "block" ? list.view.attrs : null;
    const prefix = listType.createChecked(
      attrs,
      preceding.map((child) => child.clean!),
    );
    if (holder && (!list.clean || !holder.clean?.canReplace(list.index, list.index + 1, Fragment.fromArray([prefix, ...lifted, list.clean]))))
      return "unsupported-structure";
    const before = newElement(prefix);
    const moved = lifted.map(newElement);
    return () => {
      source.delete(0, entry.index + 1);
      list.parent.insert(list.index, [before, ...moved]);
      return firstCaret(moved[0]);
    };
  }
  if (following.some((child) => !child.clean)) return "protected-content";
  following.forEach((child) => read(child));
  const trailing = following.length
    ? listType.createChecked(
        list.view.kind === "block" ? list.view.attrs : null,
        following.map((child) => child.clean!),
      )
    : null;
  if (trailing) lifted.push(trailing);
  if (holder && !holder.clean?.canReplace(list.index, list.index + 1, Fragment.fromArray(lifted))) return "unsupported-structure";
  const moved = lifted.map(newElement);
  return () => {
    source.delete(entry.index, following.length + 1);
    list.parent.insert(list.index + 1, moved);
    return firstCaret(moved[0]);
  };
}

export function firstCaret(y: Y.XmlElement): Placement | undefined {
  if (schema.nodes[y.nodeName]?.isTextblock) return caret(y);
  for (const child of y.toArray()) {
    if (child instanceof Y.XmlElement) {
      const first = firstCaret(child);
      if (first) return first;
    }
  }
}

function insertListItem(inspection: Inspection, intent: Extract<EditIntent, { type: "insertListItem" }>, read: ReadBlock): Plan {
  const list = inspection.entries.get(intent.list);
  if (!list) return "missing-block";
  if (list.view.kind === "opaque-block") return "protected-content";
  if (!isList(list.view.name)) return "unsupported-structure";
  const before = intent.before === undefined ? undefined : inspection.entries.get(intent.before);
  if (intent.before !== undefined && !before) return "missing-block";
  if (before && before.parent !== list.y) return "unsupported-structure";
  const itemType = schema.nodes[list.view.name === "taskList" ? "taskItem" : "listItem"];
  if (attributesReason(itemType.name, intent.attrs ?? {}, itemType.spec.attrs ?? {})) return "invalid-attribute";
  const item = newElement(itemType.createAndFill(intent.attrs)!);
  const y = list.y as Y.XmlElement;
  read(list, "attributes");
  return () => {
    y.insert(before?.index ?? y.length, [item]);
    return firstCaret(item);
  };
}

/**
 * Wraps a paragraph in a list. As TipTap's `toggleList` does, the item joins the list right before it, or else the
 * list right after it, when that list is of the same kind; only a list between two such lists stays apart from the
 * one after it (the web joins all three, which would recreate that list's items).
 */
function convertToList(inspection: Inspection, entry: Entry, name: ListName, read: ReadBlock): Plan {
  if (!entry.clean) return "protected-content";
  if (entry.view.kind !== "text-block" || !isList(name)) return "unsupported-structure";
  // As on the web, code loses the ID a link to it has.
  const paragraph = schema.nodes.paragraph.create(isCode(entry) ? null : entry.clean.attrs, contentFor(schema.nodes.paragraph, entry.clean));
  const itemType = schema.nodes[name === "taskList" ? "taskItem" : "listItem"];
  const item = itemType.createChecked(null, paragraph);
  const list = schema.nodes[name].createChecked(null, item);
  if (!allows(inspection, entry, 1, list)) return "unsupported-structure";
  const siblings = inspection.parents.get(entry.parent)?.children ?? inspection.roots;
  const position = siblings.indexOf(entry);
  const sameKind = (neighbor: Entry | undefined) =>
    neighbor && neighbor.view.kind === "block" && neighbor.view.name === name && neighbor.parent === entry.parent ? neighbor : undefined;
  const before = position > 0 ? sameKind(siblings[position - 1]) : undefined;
  const after = before ? undefined : sameKind(siblings[position + 1]);
  const join = before ?? after;
  if (join) {
    read(join, "attributes");
    const y = newElement(item);
    const target = join.y as Y.XmlElement;
    return () => {
      entry.parent.delete(entry.index, 1);
      target.insert(before ? target.length : 0, [y]);
      return firstCaret(y);
    };
  }
  const y = newElement(list);
  return () => {
    entry.parent.delete(entry.index, 1);
    entry.parent.insert(entry.index, [y]);
    return firstCaret(y);
  };
}

/** Puts a quote of its own around a text block, as TipTap's `setBlockquote` does: the block keeps its type and attributes. */
function wrapInQuote(inspection: Inspection, entry: Entry): Plan {
  if (!entry.clean) return "protected-content";
  if (entry.view.kind !== "text-block") return "unsupported-structure";
  const quote = schema.nodes.blockquote.create(null, entry.clean);
  if (!allows(inspection, entry, 1, quote)) return "unsupported-structure";
  const y = newElement(quote);
  return () => {
    entry.parent.delete(entry.index, 1);
    entry.parent.insert(entry.index, [y]);
    return firstCaret(y);
  };
}

function deleteBlock(fragment: Y.XmlFragment, inspection: Inspection, entry: Entry, read: ReadBlock): Plan {
  if (!entry.clean) return "protected-content";
  if (entry.view.name === "paragraph" && entry.parent === fragment && fragment.length === 1) {
    const empty = schema.nodes.paragraph.create();
    const y = entry.y as Y.XmlElement;
    return () => {
      // The web fills the document with an empty paragraph and keeps the
      // existing element and its text type when it is the only child.
      truncate(entry, 0);
      writeAttributes(y, empty);
      return caret(y);
    };
  }
  // A wrapper that requires this sole child must go with it. Never widen across any sibling. As on the web, a toggle stays.
  let target = entry;
  const allOfToggle = ({ parent }: Entry) => {
    const holder = inspection.parents.get(parent);
    return holder?.view.name === "detailsContent" && holder.children.length === 1;
  };
  for (let parent = inspection.parents.get(target.parent); parent && !allows(inspection, target, 1); parent = inspection.parents.get(target.parent)) {
    if (allOfToggle(target)) break;
    if (!parent.clean) return "protected-content";
    if (parent.children.length !== 1) return "unsupported-structure";
    target = parent;
  }
  const empty = (target.parent === fragment && fragment.length === 1) || allOfToggle(target) ? new Y.XmlElement("paragraph") : null;
  const index = inspection.ordered.indexOf(target);
  const count = (node: Entry): number => 1 + node.children.reduce((sum, child) => sum + count(child), 0);
  const stop = index + count(target);
  const next = inspection.ordered.slice(stop).find((candidate) => candidate.view.kind === "text-block");
  const prior = inspection.ordered
    .slice(0, index)
    .reverse()
    .find((candidate) => candidate.view.kind === "text-block");
  read(target);
  if (!next && prior) read(prior);
  return () => {
    target.parent.delete(target.index, 1);
    if (empty) {
      target.parent.insert(0, [empty]);
      return caret(empty);
    }
    if (next) return caret(next.y as Y.XmlElement);
    if (prior?.view.kind === "text-block") return caret(prior.y as Y.XmlElement, prior.view.length);
  };
}

/** Whether Enter takes this line out of its quote or callout instead of splitting it: an empty one right inside it. */
export function leavesQuote(inspection: Inspection, entry: Entry, { offset, stay }: Extract<EditIntent, { type: "splitBlock" }>): boolean {
  const empty = entry.view.kind === "text-block" && entry.view.length === 0 && offset === 0;
  return empty && !stay && !isCode(entry) && isQuote(inspection.parents.get(entry.parent)?.view.name);
}

function quoteEdit(
  fragment: Y.XmlFragment,
  inspection: Inspection,
  entry: Entry,
  type: "deleteBlock" | "backspaceAtBlockStart" | "splitBlock" | "liftFromQuote",
  read: ReadBlock,
  trailingParagraph: boolean,
): Plan | undefined {
  const holder = inspection.parents.get(entry.parent);
  const previous = (holder?.children ?? inspection.roots)[entry.index - 1];
  const inside = type !== "backspaceAtBlockStart" || entry.index === 0;
  let quote = type === "deleteBlock" && isQuote(entry.view.name) ? entry : inside ? holder : previous;
  // A line of a list in the quote counts too. The web's toggle takes such a line out of its list first, and so does this.
  if (type === "liftFromQuote") while (quote && quote.view.name !== "blockquote") quote = inspection.parents.get(quote.parent);
  if (!quote || !isQuote(quote.view.name)) return;
  // Taking the last line out leaves the lines above it alone, so they may hold content this version does not know.
  const lifts = type === "splitBlock" || type === "liftFromQuote";
  const leavesRest = lifts && quote === holder && entry.index > 0 && entry.index === quote.children.length - 1;
  if (!entry.clean || (!quote.clean && !leavesRest)) return "protected-content";
  read(quote, quote.clean ? "subtree" : "attributes");
  if (type === "backspaceAtBlockStart" && entry.index === 0) {
    let first = entry;
    for (let parent = holder; parent && first.index === 0; parent = inspection.parents.get(first.parent)) first = parent;
    const siblings = inspection.parents.get(first.parent)?.children ?? inspection.roots;
    const before = siblings[first.index - 1];
    if (before && !before.clean) return "protected-content";
  }
  return asOnTheWeb(fragment, inspection, entry, read, trailingParagraph, (doc, pos, node) => {
    const selection = type === "deleteBlock" ? NodeSelection.create(doc, pos) : TextSelection.create(doc, pos + 1);
    const state = EditorState.create({ doc, selection });
    if (type === "deleteBlock") return state.tr.delete(pos, pos + node.nodeSize);
    let tr: Transaction | undefined;
    const command = type === "splitBlock" ? liftEmptyBlock : type === "liftFromQuote" ? lift : joinBackward;
    command(state, (result) => {
      tr = result;
    });
    return tr;
  });
}

/** The text block that `$pos` is in, once the page has been written as the document `$pos` is in. */
export function writtenAt(fragment: Y.XmlFragment, $pos: ResolvedPos): Y.XmlElement | undefined {
  if (!$pos.parent.isTextblock) return;
  let y: Y.XmlFragment = fragment;
  for (let depth = 0; depth < $pos.depth; depth++) {
    const child = y.get($pos.index(depth));
    if (!(child instanceof Y.XmlElement)) return;
    y = child;
  }
  return y as Y.XmlElement;
}

/**
 * What `command` makes of the page, given the block and where it and any other one starts, written with as little as the web
 * would write. `copied` is called with each block that is written anew, `inTheWay` with the first one that cannot be. `linesStay`:
 * the command adds and removes no line, and each one stays in its own element where it can (`pairing.ts`).
 */
export function asOnTheWeb(
  fragment: Y.XmlFragment,
  inspection: Inspection,
  entry: Entry,
  read: ReadBlock,
  trailingParagraph: boolean,
  command: (doc: ProseMirrorNode, pos: number, node: ProseMirrorNode, startOf: (entry: Entry) => number) => Transaction | undefined,
  { linesStay, ...told }: { linesStay?: boolean } & Pick<Writing, "copied" | "inTheWay"> = {},
): Plan {
  // Use the web's transform on a read-only document. Keep unknown siblings
  // as placeholders, so the transform cannot copy or remove their content.
  const protectedNodes = new Map<ProseMirrorNode, Entry>();
  function content(entries: readonly Entry[], parent: ProseMirrorNode): Fragment {
    let match = parent.type.contentMatch;
    return Fragment.fromArray(
      entries.map((child) => {
        let node = child.clean;
        if (!node && child.view.kind === "block") {
          const wrapper = schema.nodes[child.view.name].create(child.view.attrs);
          node = wrapper.copy(content(child.children, wrapper));
        }
        if (!node) {
          // One without lines for a block of an unknown type, as a list item cannot start with it.
          const actual = Object.hasOwn(schema.nodes, child.view.name) ? schema.nodes[child.view.name] : schema.nodes.horizontalRule;
          const fallback = match.matchType(actual) ? actual : match.defaultType!;
          node = fallback.createAndFill()!;
          // A placeholder must have its own identity.
          node = fallback.create(node.attrs, node.content);
          protectedNodes.set(node, child);
        }
        match = match.matchType(node.type) ?? match;
        return node;
      }),
    );
  }
  const root = schema.topNodeType.create();
  const doc = root.copy(content(inspection.roots, root));
  const find = (entry: Entry): { node: ProseMirrorNode; pos: number } => {
    const holder = inspection.parents.get(entry.parent);
    const around = holder ? find(holder) : { node: doc, pos: -1 };
    let pos = around.pos + 1;
    for (let i = 0; i < entry.index; i++) pos += around.node.child(i).nodeSize;
    return { node: around.node.child(entry.index), pos };
  };
  const { node, pos } = find(entry);
  const tr = command(doc, pos, node, (other) => find(other).pos);
  if (!tr) return "unsupported-structure";
  // An unchanged tail may be a paragraph-shaped placeholder for another
  // block type. Append outside reconciliation so padding never displaces it.
  const unchangedTail = doc.lastChild === tr.doc.lastChild;
  const tailName = unchangedTail ? inspection.roots.at(-1)?.view.name : tr.doc.lastChild?.type.name;
  const padTail = trailingParagraph && tailName !== "paragraph";
  if (padTail && !unchangedTail) {
    tr.insert(tr.doc.content.size, schema.nodes.paragraph.create());
  }

  const pairing = linesStay ? pairByLines(doc, tr.doc, protectedNodes) : undefined;
  const plan = planQuoteChildren(fragment, inspection.roots, doc, tr.doc, { protectedNodes, read, pairing, ...told });
  if (!plan) return "protected-content";
  return () => {
    plan();
    if (padTail && unchangedTail) fragment.insert(fragment.length, [new Y.XmlElement("paragraph")]);
    const { $anchor, $head } = tr.selection;
    const [anchor, head] = [$anchor, $head].map(($pos) => writtenAt(fragment, $pos));
    if (anchor && head) return { anchor: { y: anchor, offset: $anchor.parentOffset }, head: { y: head, offset: $head.parentOffset } };
  };
}

function hiddenInQuote(fragment: Y.XmlFragment, inspection: Inspection, ref: BlockRef) {
  const position = decodePosition(ref);
  const id = position?.type;
  const store = fragment.doc?.store;
  if (!id || position.item || !store || id.clock >= Y.getState(store, id.client)) return false;
  const item = Y.getItem(store, id);
  if (item.deleted || !(item.content instanceof Y.ContentType) || !(item.content.type instanceof Y.XmlElement)) return false;
  for (let parent = item.content.type.parent; parent instanceof Y.XmlElement; parent = parent.parent) {
    if (isQuote(parent.nodeName) && inspection.parents.get(parent)?.view.kind === "opaque-block") return true;
  }
  return false;
}

interface Writing {
  /** What stands in for the blocks the model does not know, which stay where they are. */
  protectedNodes: ReadonlyMap<ProseMirrorNode, Entry>;
  read: ReadBlock;
  /** How to pair the old blocks with the new ones, if not as the web's binding does. */
  pairing?: Pairing;
  copied?: (node: ProseMirrorNode) => void;
  inTheWay?: (entry: Entry) => void;
}

function planQuoteChildren(
  parent: Y.XmlFragment,
  entries: readonly Entry[],
  before: ProseMirrorNode,
  after: ProseMirrorNode,
  writing: Writing,
): (() => void) | null {
  const { protectedNodes, read, pairing, copied, inTheWay } = writing;
  const refuse = (entry: Entry) => {
    inTheWay?.(entry);
    return null;
  };
  const selected = pairing?.between(before, after) ?? matchQuoteChildren(entries, before, after);
  const retained = new Set(selected.map((match) => match?.from));
  const writes: (() => void)[] = [];
  for (let from = entries.length - 1; from >= 0; from--) {
    if (retained.has(from)) continue;
    if (!entries[from].clean) return refuse(entries[from]);
    read(entries[from]);
    writes.push(() => parent.delete(from, 1));
  }
  for (const [to, match] of selected.entries()) {
    const node = after.child(to);
    if (!match) {
      // The transform does not duplicate nodes. The removal and update
      // checks already require every bare placeholder to keep its old item.
      let protectedChild = protectedNodes.get(node);
      node.descendants((child) => {
        protectedChild ??= protectedNodes.get(child);
        return !protectedChild;
      });
      if (protectedChild) return refuse(protectedChild);
      copied?.(node);
      const y = newElement(node);
      writes.push(() => parent.insert(to, [y]));
      continue;
    }
    if (!match.update) continue;
    const old = before.child(match.from);
    const entry = entries[match.from];
    if (entry.view.kind === "opaque-block" || (node.isTextblock && !entry.clean)) return refuse(entry);
    const y = entry.y as Y.XmlElement;
    read(entry, node.isTextblock ? "subtree" : "attributes");
    const update = node.isTextblock ? reconcileInline(entry, node) : planQuoteChildren(y, entry.children, old, node, writing);
    if (!update) return null;
    writes.push(() => {
      writeAttributes(y, node);
      update();
    });
  }
  return () => writes.forEach((write) => write());
}

/** Use y-tiptap's sibling matching, with an identity fallback for a lone, unchanged survivor. */
function matchQuoteChildren(entries: readonly Entry[], before: ProseMirrorNode, after: ProseMirrorNode) {
  const selected = Array<{ from: number; update: boolean } | undefined>(after.childCount).fill(undefined);
  const indices = new Map<ProseMirrorNode, number>();
  after.forEach((node, _, index) => indices.set(node, index));
  const anchors = entries.flatMap((_, from) => {
    const to = indices.get(before.child(from));
    return to === undefined ? [] : [{ from, to }];
  });
  const compatible = (from: number, to: number) => entries[from].view.name === after.child(to).type.name;
  if (anchors.length >= 2 && anchors.some(({ from, to }) => from !== to)) {
    const select = (from: number, to: number) => {
      const entry = entries[from];
      const node = after.child(to);
      const untouchedOpaque = !entry.clean && before.child(from) === node;
      selected[to] = { from, update: !untouchedOpaque && !equalQuoteBlock(entry, node) };
    };
    let from = 0;
    let to = 0;
    for (const anchor of [...anchors, { from: entries.length, to: after.childCount }]) {
      for (; from < anchor.from && to < anchor.to; from++, to++) if (compatible(from, to)) select(from, to);
      if (anchor.to < after.childCount) select(anchor.from, anchor.to);
      from = anchor.from + 1;
      to = anchor.to + 1;
    }
    return selected;
  }

  const equal = (from: number, to: number) => {
    const old = before.child(from);
    const next = after.child(to);
    return old === next || equalQuoteBlock(entries[from], next);
  };
  let left = 0;
  while (left < Math.min(entries.length, after.childCount) && equal(left, left)) {
    selected[left] = { from: left, update: false };
    left++;
  }
  let oldEnd = entries.length - 1;
  let newEnd = after.childCount - 1;
  while (left < Math.min(oldEnd, newEnd) && equal(oldEnd, newEnd)) selected[newEnd--] = { from: oldEnd--, update: false };
  while (left <= oldEnd && left <= newEnd) {
    const matchLeft = compatible(left, left);
    const matchRight = compatible(oldEnd, newEnd);
    const preferRight = matchLeft && matchRight && prefersQuoteRight(entries[left], after.child(left), entries[oldEnd], after.child(newEnd));
    if (matchRight && (!matchLeft || preferRight)) selected[newEnd--] = { from: oldEnd--, update: true };
    else {
      if (matchLeft) selected[left] = { from: left, update: true };
      left++;
    }
  }
  // The suffix scan can miss the only survivor of a deletion. Its identity
  // proves it needs no write, even if its placeholder differs from the Y node.
  // Keep the web's reconciliation when it already retains a known item.
  const survivor = anchors[0];
  if (after.childCount === 1 && survivor && (!selected[0] || !entries[survivor.from].clean)) {
    selected[0] = { from: survivor.from, update: false };
  }
  return selected;
}

function equalWireAttrs(actual: Record<string, unknown>, expected: Record<string, unknown>) {
  const keys = Object.keys(expected).filter((key) => expected[key] !== null);
  return keys.length === Object.values(actual).filter((value) => value !== null).length && keys.every((key) => actual[key] === expected[key]);
}

function equalQuoteInline(segment: Segment, group: Fragment) {
  const first = group.firstChild!;
  if (segment.kind === "atom") {
    return (
      segment.node === first ||
      (segment.node?.type === first.type && segment.y instanceof Y.XmlElement && equalWireAttrs(segment.y.getAttributes(), first.attrs))
    );
  }
  if (!first.isText) return false;
  const runs = segment.y.toDelta() as { insert: string; attributes?: Record<string, Record<string, unknown>> }[];
  return (
    runs.length === group.childCount &&
    runs.every(({ insert, attributes }, index) => {
      const node = group.child(index);
      const marks = Object.entries(attributes ?? {});
      return (
        insert === node.text &&
        marks.length === node.marks.length &&
        marks.every(([key, attrs]) => {
          const mark = node.marks.find((mark) => mark.type.name === key.replace(/--[A-Za-z0-9+/]{8}$/, ""));
          return mark && equalWireAttrs(attrs, mark.attrs);
        })
      );
    })
  );
}

function equalQuoteBlock(entry: Entry, node: ProseMirrorNode): boolean {
  if (entry.clean?.type !== node.type || !equalWireAttrs((entry.y as Y.XmlElement).getAttributes(), node.attrs)) return false;
  if (node.isTextblock) {
    const groups = inlineGroups(node.content);
    return entry.segments.length === groups.length && entry.segments.every((segment, index) => equalQuoteInline(segment, groups[index]));
  }
  return (
    entry.children.length === node.childCount &&
    entry.children.every((child, index) => {
      const next = node.child(index);
      return child.clean === next || equalQuoteBlock(child, next);
    })
  );
}

function prefersQuoteRight(left: Entry, leftNode: ProseMirrorNode, right: Entry, rightNode: ProseMirrorNode) {
  const score = (entry: Entry, node: ProseMirrorNode) => {
    const groups = node.isTextblock ? inlineGroups(node.content) : null;
    const oldCount = groups ? entry.segments.length : entry.children.length;
    const newCount = groups?.length ?? node.childCount;
    let mapped = false;
    const equal = (from: number, to: number) => {
      if (groups) {
        const segment = entry.segments[from];
        if (segment.kind === "atom" && segment.node === groups[to].firstChild) mapped = true;
        return equalQuoteInline(segment, groups[to]);
      }
      const child = entry.children[from];
      const next = node.child(to);
      if (child.clean === next) {
        mapped = true;
        return true;
      }
      return equalQuoteBlock(child, next);
    };
    const limit = Math.min(oldCount, newCount);
    let start = 0;
    let end = 0;
    while (start < limit && equal(start, start)) start++;
    while (start + end < limit && equal(oldCount - end - 1, newCount - end - 1)) end++;
    return { mapped, count: start + end };
  };
  const a = score(left, leftNode);
  const b = score(right, rightNode);
  return a.mapped === b.mapped ? b.count > a.count : b.mapped;
}

/** Backspace in empty code, or in code at the start of the page: a line of text, out of all that holds it. */
function clearCode(fragment: Y.XmlFragment, inspection: Inspection, entry: Entry, read: ReadBlock, trailingParagraph: boolean): Plan {
  if (entry.view.kind === "text-block" && entry.view.length) return codeToLine(entry);
  const plan = asOnTheWeb(fragment, inspection, entry, read, trailingParagraph, (doc, pos) =>
    clearNodes(EditorState.create({ doc, selection: TextSelection.create(doc, pos + 1) }).tr),
  );
  if (typeof plan === "string") return plan;
  return () => {
    const placed = plan();
    // What stood after the line can be a copy, and nobody edited that.
    return placed?.anchor && { ...placed, editedBlocks: [placed.anchor.y] };
  };
}

function newline(entry: Entry, offset: number): Plan {
  if (!offsetIsValid(entry, offset)) return "invalid-range";
  return withCaret(replace(entry, offset, offset, "\n"), entry.y as Y.XmlElement, offset + 1);
}

function moveBelow(above: Entry, entry: Entry): Plan {
  const y = newElement(entry.clean!);
  return () => {
    entry.parent.delete(entry.index, 1);
    above.parent.insert(above.index + 1, [y]);
    return caret(y);
  };
}

export function planEdit(fragment: Y.XmlFragment, inspection: Inspection, intent: EditIntent, read: ReadBlock, trailingParagraph = false): Plan | Refusal {
  if (intent.type === "insertInline") return planInsertInline(inspection, intent, read);
  if (intent.type === "toggleMark" || intent.type === "setMark") return planMark(inspection, intent, read);
  if (intent.type === "replaceText") return replaceText(inspection, intent, read);
  if (intent.type === "indentCode" || intent.type === "outdentCode") return planIndentCode(inspection, intent, read);
  if (intent.type === "insertFragment") return planInsertFragment(fragment, inspection, intent, read, trailingParagraph);
  if (intent.type === "replaceAcrossBlocks") return planAcrossBlocks(fragment, inspection, intent, read, trailingParagraph);
  if (intent.type === "formatBlocks") return planFormatBlocks(fragment, inspection, intent, read, trailingParagraph);
  if (intent.type === "moveBlock") return planMoveBlock(fragment, inspection, intent, read, trailingParagraph);
  if (intent.type === "insertListItem") return insertListItem(inspection, intent, read);
  if (intent.type === "insertBlock") {
    const before = intent.before === undefined ? undefined : inspection.entries.get(intent.before);
    if (intent.before !== undefined && !before) return "missing-block";
    if (before && before.parent !== fragment) return "unsupported-structure";
    const type = Object.hasOwn(schema.nodes, intent.blockType) ? schema.nodes[intent.blockType] : undefined;
    if (!type || !schema.topNodeType.contentMatch.matchType(type)) return "unsupported-structure";
    if (attributesReason(type.name, intent.attrs ?? {}, type.spec.attrs ?? {})) return "invalid-attribute";
    const node = type.createAndFill(intent.attrs);
    if (!node) return "unsupported-structure";
    const y = newElement(node);
    return () => {
      fragment.insert(before?.index ?? fragment.length, [y]);
      return firstCaret(y);
    };
  }
  const entry = inspection.entries.get(intent.block);
  if (!entry) {
    const quoteCommand = intent.type === "deleteBlock" || intent.type === "backspaceAtBlockStart";
    return quoteCommand && hiddenInQuote(fragment, inspection, intent.block) ? "protected-content" : "missing-block";
  }
  if (entry.view.kind === "opaque-block") return "protected-content";
  read(entry, intent.type === "setBlockAttribute" && entry.view.kind === "block" ? "attributes" : "subtree");
  const atToggle = planToggle(fragment, inspection, entry, intent, read, trailingParagraph);
  if (atToggle || intent.type === "wrapInToggle" || intent.type === "unwrapToggle") return atToggle ?? "unsupported-structure";
  switch (intent.type) {
    case "setBlockAttribute":
      return setAttributes(entry, { ...intent.also, [intent.key]: intent.value });
    case "setBlockType":
      return setBlockType(inspection, entry, intent.blockType, intent.level);
    case "exitCode":
      return exitCode(inspection, entry, 0);
    case "splitBlock":
      if (leavesCode(entry, intent)) return exitCode(inspection, entry, 2);
      if (isCode(entry)) return newline(entry, intent.offset);
      if (leavesQuote(inspection, entry, intent)) return quoteEdit(fragment, inspection, entry, intent.type, read, trailingParagraph)!;
      return split(inspection, entry, intent.offset, read);
    case "insertHardBreak":
      if (isCode(entry)) return newline(entry, intent.offset);
      return withCaret(hardBreak(entry, intent.offset), entry.y as Y.XmlElement, intent.offset + 1);
    case "joinBlocks": {
      const next = inspection.entries.get(intent.next);
      return next ? join(inspection, entry, next, read) : "missing-block";
    }
    case "deleteBlock":
      return quoteEdit(fragment, inspection, entry, intent.type, read, trailingParagraph) ?? deleteBlock(fragment, inspection, entry, read);
    case "backspaceAtBlockStart": {
      if (entry.view.kind !== "text-block") return "unsupported-structure";
      if (clearsCode(entry, inspection)) return clearCode(fragment, inspection, entry, read, trailingParagraph);
      const quotePlan = quoteEdit(fragment, inspection, entry, intent.type, read, trailingParagraph);
      if (quotePlan !== undefined) return quotePlan;
      const holder = inspection.parents.get(entry.parent);
      if (holder && isItem(holder.view.name) && entry.index === 0) return changeIndent(inspection, holder, false, read);
      const siblings = holder?.children ?? inspection.roots;
      const previous = siblings[entry.index - 1];
      if (!previous) return "unsupported-structure";
      if (previous.view.kind === "opaque-block") return "protected-content";
      if (isList(previous.view.name)) {
        const tail = lastInListAbove(inspection, entry);
        if (!tail) return "unsupported-structure";
        if (!entry.clean || !tail.clean) return "protected-content";
        if (tail.view.kind !== "text-block" || !allows(inspection, entry, 1)) return "unsupported-structure";
        read(tail);
        // As on the web, a line of text after code is no part of it.
        if (isCode(tail) && !isCode(entry)) return moveBelow(tail, entry);
        const added = contentFor(tail.clean.type, entry.clean);
        return added ? appendTextBlock(tail, added, () => entry.parent.delete(entry.index, 1)) : "unsupported-structure";
      }
      return join(inspection, previous, entry, read);
    }
    case "convertToList":
      if (entry.view.name === intent.listType) return noChange;
      if (isList(entry.view.name) && isList(intent.listType)) return changeListKind(inspection, entry, intent.listType, read);
      return convertToList(inspection, entry, intent.listType, read);
    case "wrapInQuote":
      return wrapInQuote(inspection, entry);
    case "wrapInCallout":
    case "liftFromCallout":
      return planCallout(fragment, inspection, entry, intent.type, read, trailingParagraph);
    case "liftFromQuote":
      if (entry.view.kind !== "text-block") return "unsupported-structure";
      return quoteEdit(fragment, inspection, entry, intent.type, read, trailingParagraph) ?? "unsupported-structure";
    case "indentListItem":
      return changeIndent(inspection, entry, true, read);
    case "outdentListItem":
      return changeIndent(inspection, entry, false, read);
  }
}
