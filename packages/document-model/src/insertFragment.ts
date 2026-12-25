import { Fragment, Slice, type Node as ProseMirrorNode, type ResolvedPos } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import type { Placement } from "./edits";
import { withoutToggles, type CleanFragment } from "./fragment";
import { isCode } from "./code";
import { offsetIsValid, type Container, type Entry, type Inspection, type TextRange } from "./projection";
import { isUnknown, readPage, removeUnits, textCaret, undoBytes, UNDO_LIMIT, unknownIn, type Refusal } from "./ranges";
import { documentSchema as schema } from "./schema";
import { isTitle } from "./toggle";
import { COPY_LIMIT, nodeWeight } from "./weight";
import { newChildren, newElement, storedMarkAttrs } from "./wire";

/**
 * Puts copied content in place of a range, which can reach over several blocks or be empty. As for a deletion over
 * blocks (`ranges.ts`), what the page looks like after it is the web's own decision: the transaction the web's editor
 * makes of a paste runs on a read-only copy. How it is written is decided here: the blocks the range starts and ends in
 * stay where the web keeps them, with every unit outside the range, and only what is new or has moved is written.
 */
export interface InsertFragment {
  type: "insertFragment";
  range: TextRange;
  /** From `readFragment`: nothing else can be inserted. */
  fragment: CleanFragment;
}

type Element = Y.XmlElement;

/** Blocks nest no deeper in a Document that this package edits (`readBlock`). */
const DEEPEST = 127;

export function planInsertFragment(
  fragment: Y.XmlFragment,
  inspection: Inspection,
  { range: { from, to }, fragment: copied }: InsertFragment,
  read: (entry: Entry) => void,
  trailingParagraph: boolean,
  toggles: boolean,
): (() => Placement) | Refusal {
  const first = inspection.entries.get(from.block);
  const last = inspection.entries.get(to.block);
  if (!first || !last) return { reason: "missing-block" };
  for (const entry of [first, last]) if (entry.view.kind === "opaque-block") return { reason: "protected-content", block: entry.view.ref };
  const [start, end] = [inspection.ordered.indexOf(first), inspection.ordered.indexOf(last)];
  if (!offsetIsValid(first, from.offset) || !offsetIsValid(last, to.offset)) return { reason: "invalid-range" };
  if (end < start || (first === last && to.offset < from.offset)) return { reason: "invalid-range" };
  // As on the web, only plain text goes into code: that is `replaceText`.
  if (isCode(first)) return { reason: "unsupported-structure" };
  const unknown = inspection.ordered.slice(start, end + 1).find(isUnknown);
  if (unknown) return { reason: "protected-content", block: unknown.view.ref };

  // The web's paste (prosemirror-view's `doPaste`): one whole node goes in as a node, anything else as a slice.
  const page = readPage(inspection);
  const range = [page.start(first) + 1 + from.offset, page.start(last) + 1 + to.offset] as const;
  const state = EditorState.create({ doc: page.doc, selection: TextSelection.create(page.doc, ...range) });
  const slice = goingOn(toggles ? copied.slice : withoutToggles(copied.slice), state.selection.$from);
  const single = !slice.openStart && !slice.openEnd && slice.content.childCount === 1 ? slice.content.firstChild : null;
  const tr = single ? state.tr.replaceSelectionWith(single, false) : state.tr.replaceSelection(slice);
  const changed = tr.doc.content.content.filter((root) => !page.entry(root));
  if (!tr.docChanged || changed.some((root) => depthOf(root) > DEEPEST || !isValid(root))) return { reason: "unsupported-structure" };

  /** The units before and after the range, which stay as they are; all others of the result are the fragment's. */
  const before = unitsBefore(inspection, start) + from.offset;
  const after = unitsIn(page.doc) - unitsBefore(inspection, end) - to.offset;
  const total = unitsIn(tr.doc);
  const put = shownIn(slice.content);
  // All of what was copied is put in, or none of it.
  const { shows } = shownIn(tr.doc.content);
  if (total !== before + put.shows.length + after || put.shows.some((unit, index) => shows[before + index] !== unit)) {
    return { reason: "unsupported-structure" };
  }

  const chain = (entry: Entry | undefined): Entry[] => (entry ? [entry, ...chain(inspection.parents.get(entry.parent))] : []);
  const [opens, closes] = [new Set(chain(first)), new Set(chain(last))];
  // Of one line that the content cuts in two, the longer part stays where it is, as for Enter.
  const endStays = first === last && lengthOf(first) - to.offset > from.offset;

  const steps: (() => void)[] = [];
  /** What goes, for the size of its undo, and what is written, for the size of the update. */
  const goes: Y.Item[] = [];
  const stretches: { entry: Entry; from: number; to: number }[] = [];
  let weight = 0;
  /** All that is written, each line that goes into one of the page's as a paragraph. */
  const puts: ProseMirrorNode[] = [];
  /** The lines the edit changes or makes, for edit tracking: not those it only moves. */
  const edited: Element[] = [];
  /** The IDs that links to a block name: each stays with one block. */
  const ids = new Set<unknown>();
  let refusal: Refusal | undefined;

  /** `at`, `unit`: where the node starts in the result, by position and by units. */
  const keep = (entry: Entry, node: ProseMirrorNode, at: number, unit: number) => {
    const y = entry.y as Element;
    ids.add(entry.view.kind !== "opaque-block" && entry.view.attrs.blockId);
    steps.push(() => writeLook(y, node));
    if (entry.view.name === "details") return keepToggle(entry, node, at + 1, unit);
    if (entry.view.kind !== "text-block") return visit(y, entry.children, node, at + 1, unit);
    const size = lengthOf(entry);
    const prefix = entry === first && unit === before - from.offset ? from.offset : 0;
    // Several lines cannot go into a title: what is left of it goes on behind them, and its toggle keeps an empty one.
    const left = isTitle(entry) && !node.content.size ? 0 : size - to.offset;
    const suffix = entry === last && total - unit - node.content.size === after - (size - to.offset) ? left : 0;
    const [content, inner] = [entry.clean!.content, node.content.size - suffix];
    if (prefix > inner || !node.content.cut(0, prefix).eq(content.cut(0, prefix)) || !node.content.cut(inner).eq(content.cut(size - suffix))) {
      return void (refusal ??= { reason: "unsupported-structure" });
    }
    const added = inLine(node.copy(node.content.cut(prefix, inner)));
    if (prefix === size - suffix && !added.size) return;
    edited.push(y);
    stretches.push({ entry, from: prefix, to: size - suffix });
    weight += added.content.reduce((sum, child) => sum + nodeWeight(child), 0);
    puts.push(schema.nodes.paragraph.create(null, added));
    steps.push(() => replaceUnits(entry, prefix, size - suffix, added));
  };

  /** A toggle that stays keeps its title and its box: another one that someone else's edit leaves beside them is its end. */
  const keepToggle = ({ children }: Entry, node: ProseMirrorNode, at: number, unit: number) =>
    node.forEach((child, offset, index) => {
      if (page.node(children[index]!) !== child) keep(children[index]!, child, at + offset, index ? unit + unitsIn(node.child(0)) : unit);
    });

  /** What makes `node` of a parent whose blocks `entries` are: at most one removal and one insertion in a row, and the blocks kept that the range cuts through. */
  const visit = (parent: Container, entries: readonly Entry[], node: ProseMirrorNode, start: number, unit: number) => {
    let [at, stop, next, until] = [0, entries.length, 0, node.childCount];
    for (; at < stop && next < until && page.node(entries[at]) === node.child(next); at++) next++;
    for (; at < stop && next < until && page.node(entries[stop - 1]) === node.child(until - 1); stop--) until--;
    const place = (index: number) => {
      const passed = node.content.content.slice(0, index);
      return [passed.reduce((sum, child) => sum + child.nodeSize, start), passed.reduce((sum, child) => sum + unitsIn(child), unit)] as const;
    };
    const keepFirst = () => {
      if (at >= stop || next >= until || !opens.has(entries[at]) || entries[at].view.name !== node.child(next).type.name) return;
      const { pos, deletedAfter } = tr.mapping.mapResult(page.start(entries[at]), 1);
      const [position, units] = place(next);
      if (!deletedAfter && pos === position) keep(entries[at++], node.child(next++), position, units);
    };
    const keepLast = () => {
      if (at >= stop || next >= until || !closes.has(entries[stop - 1]) || entries[stop - 1].view.name !== node.child(until - 1).type.name) return;
      const { pos, deletedBefore } = tr.mapping.mapResult(page.end(entries[stop - 1]), -1);
      const [position, units] = place(until - 1);
      if (!deletedBefore && pos === position + node.child(until - 1).nodeSize) keep(entries[--stop], node.child(--until), position, units);
    };
    for (const step of endStays ? [keepLast, keepFirst] : [keepFirst, keepLast]) step();
    const gone = entries.slice(at, stop);
    for (const { y } of gone) goes.push((y as Element)._item!);
    const made = node.content.content.slice(next, until);
    for (const child of made) {
      refusal ??= whyNotMade(child);
      puts.push(written(child));
      weight += nodeWeight(puts.at(-1)!);
    }
    if (refusal || (!gone.length && !made.length)) return;
    steps.push(() => {
      if (gone.length) parent.delete(at, gone.length);
      if (!made.length) return;
      parent.insert(at, made.map(own).map(written).map(newElement));
      made.forEach((child, index) => edited.push(...newLines(child, parent.get(at + index) as Element)));
    });
  };
  /** Blocks of the page can be written again in a new place: only those the model fully knows. */
  const whyNotMade = (node: ProseMirrorNode): Refusal | undefined => {
    const moved = page.entry(node);
    if (moved) return moved.clean ? undefined : { reason: "protected-content", block: unknownIn(moved) };
    return node.isTextblock ? undefined : node.content.content.map(whyNotMade).find((why) => why);
  };
  /** A block to write, without the ID of one that stays, or was written before: the web leaves both parts of a block with it. */
  const own = (node: ProseMirrorNode): ProseMirrorNode => {
    const { blockId } = node.attrs;
    const taken = !!blockId && ids.has(blockId);
    if (blockId) ids.add(blockId);
    if (!taken && page.entry(node)) return node;
    const content = node.isTextblock || node.isLeaf ? node.content : node.content.content.map(own);
    return node.type.create(taken ? { ...node.attrs, blockId: null } : node.attrs, content);
  };
  /** A block as it is written: only the page's own can have newline characters in a line, as the web left them there. */
  const written = (node: ProseMirrorNode): ProseMirrorNode => {
    if (page.entry(node) || node.isLeaf) return node;
    return node.copy(node.isTextblock ? inLine(node) : Fragment.fromArray(node.content.content.map(written)));
  };
  /** The lines among what was put in a new place that are not the page's own, moved as they were. */
  const newLines = (node: ProseMirrorNode, y: Element): Element[] => {
    if (page.entry(node)) return [];
    return node.isTextblock ? [y] : node.content.content.flatMap((child, index) => newLines(child, y.get(index) as Element));
  };

  visit(fragment, inspection.roots, tr.doc, 0, 0);
  if (refusal) return refusal;
  if (weight > COPY_LIMIT || undoBytes(fragment.doc!, goes, stretches) > UNDO_LIMIT || updateBytes(puts) > UNDO_LIMIT) {
    return { reason: "unsupported-structure", tooLarge: true };
  }
  // Everything the edit changes, removes or writes again lies in these.
  for (let index = chain(first).at(-1)!.index; index <= chain(last).at(-1)!.index; index++) read(inspection.roots[index]);

  let line: Element | undefined;
  const lastRoot = tr.doc.lastChild!;
  if (trailingParagraph && (page.entry(lastRoot)?.view.name ?? lastRoot.type.name) !== "paragraph") {
    edited.push((line = new Y.XmlElement("paragraph")));
    steps.push(() => fragment.insert(fragment.length, [line!]));
  }
  const caret = textCaret(tr.selection);
  const at = (entry: Entry, offset: number) => ({ block: entry.y as Y.AbstractType<unknown>, offset });
  const meaning = { kind: "across" as const, from: at(first, from.offset), to: at(last, to.offset), shows: put.shows };
  return () => {
    for (const step of steps) step();
    let point = line && { y: line, offset: 0 };
    if (caret) {
      let y: Container = fragment;
      for (let depth = 0; depth < caret.$head.depth; depth++) y = y.get(caret.$head.index(depth)) as Element;
      point = { y: y as Element, offset: caret.$head.parentOffset };
    }
    return { anchor: point, head: point, editedBlocks: edited, meaning, text: put.text };
  };
}

/**
 * Copied content without the quotes, callouts and lists around all of it that its place is in too: it goes on in those.
 * Here the web differs. At the start of a line it makes another one inside the first, and so a quote's lines that were
 * cut and pasted back are a quote in the quote.
 */
function goingOn(slice: Slice, $from: ResolvedPos): Slice {
  const place = Array.from({ length: Math.max(0, $from.depth - 1) }, (_, index) => $from.node(index + 1));
  const around: ProseMirrorNode[] = [];
  const inside = [slice.content];
  for (let { content } = slice; around.length < Math.min(slice.openStart, slice.openEnd); { content } = around.at(-1)!) {
    if (content.childCount !== 1 || content.firstChild!.isTextblock) break;
    around.push(content.firstChild!);
    inside.push(content.firstChild!.content);
  }
  for (let count = around.length; count; count--) {
    const next = inside[count]!.firstChild;
    const goesOn = (at: number) =>
      around.slice(0, count).every((node, index) => alike(node, place[at + index])) && (at + count === place.length || next?.type === place[at + count]!.type);
    if (place.some((_, at) => at + count <= place.length && goesOn(at))) return new Slice(inside[count]!, slice.openStart - count, slice.openEnd - count);
  }
  return slice;
}
/** One of a kind, and for a box around lines one that looks the same. */
const alike = (node: ProseMirrorNode, other: ProseMirrorNode | undefined) =>
  node.type === other?.type && (!/^(blockquote|callout)$/.test(node.type.name) || ["emoji", "color"].every((name) => node.attrs[name] === other.attrs[name]));

/**
 * What a text block holds: outside code, each line break is a node of its own, and takes as much room as the character. In
 * the title of a toggle it is a space.
 */
const inLine = (node: ProseMirrorNode): Fragment => {
  if (isPlain(node)) return node.content;
  const title = node.type === schema.nodes.detailsSummary;
  return Fragment.fromArray(node.content.content.flatMap((child) => (!child.isText ? [child] : title ? [spaced(child)] : breaksIn(child))));
};
const spaced = ({ text, marks }: ProseMirrorNode) => schema.text(text!.replaceAll("\n", " "), marks);
const isPlain = (node: ProseMirrorNode) => !!node.type.spec.code || !node.textContent.includes("\n");
function breaksIn(node: ProseMirrorNode): ProseMirrorNode[] {
  const lines = node.text!.split("\n");
  return lines.flatMap((line, index) => [...(index ? [schema.nodes.hardBreak.create()] : []), ...(line ? [schema.text(line, node.marks)] : [])]);
}
const isInlineNode = (node: ProseMirrorNode) => !node.isText;
const lengthOf = ({ view }: Entry) => (view.kind === "text-block" ? view.length : 0);
/** Characters and inline nodes, as offsets count them, in all the lines of a node. */
const unitsIn = (node: ProseMirrorNode): number => {
  if (node.isTextblock) return node.content.size;
  let units = 0;
  node.forEach((child) => void (units += unitsIn(child)));
  return units;
};
const unitsBefore = ({ ordered }: Inspection, index: number) => ordered.slice(0, index).reduce((sum, entry) => sum + (entry.clean ? lengthOf(entry) : 0), 0);
const depthOf = (node: ProseMirrorNode): number => node.content.content.reduce((depth, child) => Math.max(depth, 1 + depthOf(child)), 0);

function isValid(node: ProseMirrorNode): boolean {
  try {
    node.check();
    return true;
  } catch {
    return false;
  }
}

/** The bytes of an update that writes these blocks: their marks and attributes can take more than their weight says. */
function updateBytes(blocks: readonly ProseMirrorNode[]): number {
  const doc = new Y.Doc();
  // An ID as long as any.
  doc.clientID = 0xffffffff;
  doc.getXmlFragment("").insert(0, blocks.map(newElement));
  return Y.encodeStateAsUpdate(doc).length;
}

/** What content shows: unit by unit, as `writtenBy` names them, and as text with a line for each block. */
function shownIn(content: Fragment): { shows: string[]; text: string } {
  const shows: string[] = [];
  const lines: string[] = [];
  const visit = (nodes: Fragment) => {
    if (!nodes.firstChild?.isInline) return nodes.forEach((node) => (node.isTextblock ? visitLine(node.content) : visit(node.content)));
    visitLine(nodes);
  };
  const visitLine = (nodes: Fragment) => {
    let line = "";
    nodes.forEach((node) => {
      const text = node.isText ? node.text! : node.type === schema.nodes.hardBreak ? "\n" : undefined;
      // One by one: a page's text can be longer than the arguments a call takes.
      if (text === undefined) shows.push(`<${node.type.name}>`);
      else for (let unit = 0; unit < text.length; unit++) shows.push(text[unit]!);
      line += text?.replaceAll("\n", "\u2028") ?? "\uFFFC";
    });
    lines.push(line);
  };
  visit(content);
  return { shows, text: lines.join("\n") };
}

/** The attributes of a kept block that the edit changed: its look, and never who wrote it or what links to it. */
function writeLook(y: Y.XmlElement, node: ProseMirrorNode) {
  const element = y as Y.XmlElement<Record<string, string | number | boolean>>;
  for (const [key, value] of Object.entries(node.attrs)) {
    if (key === "blockId" || key.startsWith("edited") || (element.getAttribute(key) ?? node.type.spec.attrs![key]!.default) === value) continue;
    if (value === null) element.removeAttribute(key);
    else element.setAttribute(key, value);
  }
}

/**
 * Puts inline content in place of a stretch of a clean text block. The texts around it keep their characters; only one
 * that an inline node is put into is cut there, and what follows in it is written again after the node, as the web does.
 */
function replaceUnits(entry: Entry, from: number, to: number, content: Fragment) {
  const y = entry.y as Element;
  const { segments } = entry;
  const left = segments.findIndex((part) => part.kind === "text" && part.start < from && from <= part.end);
  const holder = segments[left];
  let put = content.content;
  const nodes = put.some(isInlineNode);
  if (nodes && holder && holder.end > to) {
    put = [...put, ...entry.clean!.content.cut(to, holder.end).content];
    to = holder.end;
  }
  const next = segments.findIndex((part) => part.start >= from);
  const index = left < 0 ? (next < 0 ? segments.length : next) : left + 1;
  // The text that what follows is in, or else one that is left empty: new text at its start needs none of its own.
  let right = segments.findIndex((part, position) => position >= index && part.end > to);
  if (right < 0) right = segments.length;
  while (right >= index && segments[right]?.kind !== "text") right--;
  removeUnits(entry, from, to);

  const [firstNode, lastNode] = [put.map(isInlineNode).indexOf(true), put.map(isInlineNode).lastIndexOf(true)];
  const [lead, tail] = nodes ? [put.slice(0, firstNode), put.slice(lastNode + 1)] : left < 0 ? [[], put] : [put, []];
  if (left >= 0) insertText(holder!.y as Y.XmlText, from - holder!.start, lead);
  if (right >= index) insertText(segments[right]!.y as Y.XmlText, 0, tail);
  const rest = [...(left < 0 ? lead : []), ...(nodes ? put.slice(firstNode, lastNode + 1) : []), ...(right < index ? tail : [])];
  if (rest.length) y.insert(index, newChildren(Fragment.fromArray(rest), storedMarkAttrs));
}

function insertText(y: Y.XmlText, offset: number, content: readonly ProseMirrorNode[]) {
  for (const node of content) {
    y.insert(offset, node.text!, storedMarkAttrs(node.marks));
    offset += node.nodeSize;
  }
}
