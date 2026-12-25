import { Fragment, Mark, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, Selection, TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { contentFor, isCode } from "./code";
import type { Placement, RefusalReason } from "./edits";
import { isTitle } from "./toggle";
import { offsetIsValid, type BlockRef, type Container, type Entry, type Inspection, type Piece, type Segment, type TextPoint } from "./projection";
import { documentSchema as schema, validUnicode } from "./schema";
import { newElement, storedMarkAttrs } from "./wire";

/**
 * Deleting or typing over a range that starts in one text block and ends in another. What the page looks like after it
 * is the web's own decision: ProseMirror's transform runs on a read-only copy. How it is written is decided here: the
 * block the range starts in stays and takes the rest of the last one, or, where the web keeps the last one, that stays.
 * Between code and text the rest is written as the other holds it (`contentFor`). Where the web leaves a line below the
 * code, or a toggle's title, that has something those cannot hold, both stay. A toggle that stays keeps its title and
 * the box around what it holds: they lose what the range covers of them.
 */

/** Replaces everything from a point in one text block to a point in a later one by `text`, or deletes it. */
export interface AcrossBlocks {
  type: "replaceAcrossBlocks";
  from: TextPoint;
  to: TextPoint;
  text: string;
}

/**
 * Why an edit over several blocks is refused. `block`: the one in the way. `tooLarge`: undo could not bring back what it
 * would delete, or it would copy more than `COPY_LIMIT`.
 */
export interface Refusal {
  readonly reason: RefusalReason;
  readonly block?: BlockRef;
  readonly tooLarge?: true;
}

/**
 * The most bytes the undo of a deletion across blocks may write, by an upper estimate (`undoBytes`). The iPad's editor
 * refuses an undo step over its `UPDATE_LIMIT`, the same number, and forgets its undo history with it: such a deletion
 * would be final, so it is not made. The app's `ranges.undo.test.ts` holds the two together.
 */
export const UNDO_LIMIT = 96 * 1024;

type Element = Y.XmlElement;
type Step = () => void;

export function planAcrossBlocks(
  fragment: Y.XmlFragment,
  inspection: Inspection,
  { from, to, text }: AcrossBlocks,
  read: (entry: Entry) => void,
  trailingParagraph: boolean,
): (() => Placement | void) | Refusal {
  const first = inspection.entries.get(from.block);
  const last = inspection.entries.get(to.block);
  if (!first || !last) return { reason: "missing-block" };
  for (const entry of [first, last]) if (entry.view.kind === "opaque-block") return { reason: "protected-content", block: entry.view.ref };
  const [start, end] = [inspection.ordered.indexOf(first), inspection.ordered.indexOf(last)];
  if (end <= start || !offsetIsValid(first, from.offset) || !offsetIsValid(last, to.offset)) return { reason: "invalid-range" };
  if (!validUnicode(text)) return { reason: "invalid-text" };
  // The first and the last block whole, as for a join: what is left of them ends up in one block.
  const unknown = inspection.ordered.slice(start, end + 1).find(isUnknown);
  if (unknown) return { reason: "protected-content", block: unknown.view.ref };

  const page = readPage(inspection);
  const range = [page.start(first) + 1 + from.offset, page.start(last) + 1 + to.offset] as const;
  const state = EditorState.create({ doc: page.doc, selection: TextSelection.create(page.doc, ...range) });
  const tr = text ? state.tr.insertText(text) : state.tr.deleteRange(...range);
  if (!tr.docChanged) return { reason: "unsupported-structure" };
  // TipTap's keymap: a page deleted from its first character to its last is left as one plain paragraph, or as the empty
  // toggle it starts with: a title cannot leave its toggle.
  const cleared = !text && !isTitle(first) && Selection.atStart(page.doc).from === range[0] && Selection.atEnd(page.doc).to === range[1];
  const result = cleared ? page.doc.copy(Fragment.from(schema.nodes.paragraph.create())) : tr.doc;
  const caret = cleared ? Selection.atStart(result) : textCaret(tr.selection);

  const chain = (entry: Entry | undefined): Entry[] => (entry ? [entry, ...chain(inspection.parents.get(entry.parent))] : []);
  const [opens, closes] = [new Set(chain(first)), new Set(chain(last))];
  // A block is still itself where its start (of those around the first one) or its end (of those around the last) stayed.
  const staysOpen = (entry: Entry) =>
    opens.has(entry) && (cleared ? entry === first && isPlainRoot(entry, fragment) : !tr.mapping.mapResult(page.start(entry), 1).deletedAfter);
  const staysClosed = (entry: Entry) => closes.has(entry) && !cleared && !tr.mapping.mapResult(page.end(entry), -1).deletedBefore;
  const isToggle = ({ type }: ProseMirrorNode) => type === schema.nodes.details;

  const steps: Step[] = [];
  /** What goes, for the size of its undo: whole blocks, and stretches of the first and the last one. */
  const goes: Y.Item[] = [];
  const stretches: { entry: Entry; from: number; to: number }[] = [];
  /** The blocks the edit changes or makes, for edit tracking: not those it only moves. */
  const edited: Element[] = [];
  let refusal: Refusal | undefined;
  /** Where what the range leaves of the last block is found after the edit: it must be in one place. */
  const restIn = new Set<Entry>();
  const left = last.clean!.content.cut(to.offset);

  const keep = (entry: Entry, node: ProseMirrorNode) => {
    const y = entry.y as Element;
    if (entry.view.name !== node.type.name) return void (refusal ??= { reason: "unsupported-structure" });
    // Of a toggle that stays: its title and the box, whatever the range took of them.
    if (entry !== first && entry !== last && entry.view.kind === "block") {
      if (isToggle(node)) return entry.children.forEach((child, index) => page.node(child) !== node.child(index) && keep(child, node.child(index)));
      return visit(y, entry.children, node);
    }
    const size = entry.view.kind === "text-block" ? entry.view.length : 0;
    // A title the range ends in or goes over, which leaves nothing in it.
    if (entry !== first && !node.content.size && (entry !== last || left.size)) {
      stretches.push({ entry, from: 0, to: size });
      return void steps.push(() => removeUnits(entry, 0, size));
    }
    edited.push(y);
    if (entry === last) {
      restIn.add(last);
      if (!node.content.eq(left)) refusal ??= { reason: "unsupported-structure" };
      stretches.push({ entry, from: 0, to: to.offset });
      return void steps.push(() => removeUnits(entry, 0, to.offset));
    }
    const marks = typedMarks(first, from.offset, last, to.offset);
    const typed = text ? Fragment.from(schema.text(text, marks)) : Fragment.empty;
    const own = entry.clean!.content.cut(0, from.offset).append(typed);
    const alike = isCode(entry) === isCode(last);
    const rest = contentFor(entry.clean!.type, last.clean!.copy(left));
    // The web keeps the newlines of code as characters in a line of text.
    const joined = !!rest && node.content.eq(own.append(isCode(entry) ? rest : left));
    if (joined) restIn.add(first);
    else if (!node.content.eq(own)) refusal ??= { reason: "unsupported-structure" };
    stretches.push({ entry, from: from.offset, to: size });
    steps.push(() => {
      removeUnits(entry, from.offset, size);
      if (cleared) for (const key of Object.keys(y.getAttributes())) y.removeAttribute(key);
      append(entry, from.offset, [...(text ? [{ text, marks }] : []), ...(joined ? (alike ? piecesFrom(last, to.offset) : asPieces(rest)) : [])]);
    });
  };

  /** What makes `node` of a parent whose blocks `entries` are: at most one removal and one insertion in a row, and those blocks kept that the range cuts through. */
  const visit = (parent: Container, entries: readonly Entry[], node: ProseMirrorNode) => {
    let [at, stop, next, until] = [0, entries.length, 0, node.childCount];
    for (; at < stop && next < until && page.node(entries[at]) === node.child(next); at++) next++;
    for (; at < stop && next < until && page.node(entries[stop - 1]) === node.child(until - 1); stop--) until--;
    if (at < stop && next < until && staysOpen(entries[at])) keep(entries[at++], node.child(next++));
    if (at < stop && next < until && staysClosed(entries[stop - 1])) keep(entries[--stop], node.child(--until));
    const gone = entries.slice(at, stop);
    goes.push(...gone.map(({ y }) => (y as Element)._item!));
    const made = node.content.content.slice(next, until);
    for (const child of made) refusal ??= whyNotMade(child);
    if (refusal || (!gone.length && !made.length)) return;
    steps.push(() => {
      if (gone.length) parent.delete(at, gone.length);
      if (!made.length) return;
      parent.insert(at, made.map(newElement));
      made.forEach((child, index) => edited.push(...fillers(child, parent.get(at + index) as Element)));
    });
  };
  /**
   * What the web puts in a new place: blocks after the range that join the first list or item, whole or what the range
   * left of the list or toggle around them, empty lines, and what is left of the last block where a title cannot take
   * it. Blocks are copied, so only those the model knows.
   */
  const whyNotMade = (node: ProseMirrorNode): Refusal | undefined => {
    const moved = page.entry(node);
    if (moved?.clean) return undefined;
    if (moved) return { reason: "protected-content", block: unknownIn(moved) };
    if (isRest(node)) return void restIn.add(last);
    if (node.isTextblock || node.isLeaf) return isFiller(node) || isEmptyTitle(node) ? undefined : { reason: "unsupported-structure" };
    return node.content.content.map(whyNotMade).find((why) => why);
  };
  const isRest = (node: ProseMirrorNode) => isTitle(first) && !!left.size && node.type === last.clean!.type && node.content.eq(left);
  /** The empty lines, and the rest of the last block, among what was put in a new place. */
  const fillers = (node: ProseMirrorNode, y: Element): Element[] => {
    if (page.entry(node)) return [];
    return isFiller(node) || isRest(node) ? [y] : node.content.content.flatMap((child, index) => fillers(child, y.get(index) as Element));
  };

  visit(fragment, inspection.roots, result);
  if (!to.offset && !restIn.size) result.descendants((node) => (node === last.clean ? !restIn.add(last) : !node.isTextblock));
  if (!cleared && to.offset < last.clean!.content.size && restIn.size !== 1) refusal ??= { reason: "unsupported-structure" };
  if (refusal) return refusal;
  if (undoBytes(fragment.doc!, goes, stretches) > UNDO_LIMIT) return { reason: "unsupported-structure", tooLarge: true };
  // Everything the range cuts through, removes or copies lies in these.
  for (let index = chain(first).at(-1)!.index; index <= chain(last).at(-1)!.index; index++) read(inspection.roots[index]);

  // The web looks at what the deletion left, before it clears a page.
  const lastRoot = page.entry(tr.doc.lastChild!)?.view.name ?? tr.doc.lastChild!.type.name;
  if (trailingParagraph && lastRoot !== "paragraph") {
    const line = new Y.XmlElement("paragraph");
    edited.push(line);
    steps.push(() => fragment.insert(fragment.length, [line]));
  }
  return () => {
    for (const step of steps) step();
    // Where both stay, the web selects the gap between them, and after typed text puts the caret behind it.
    if (edited[0] === first.y && restIn.has(last)) {
      const point = { y: first.y as Element, offset: from.offset + text.length };
      return { anchor: point, head: point, editedBlocks: edited };
    }
    if (!caret) return;
    let y: Container = fragment;
    for (let depth = 0; depth < caret.$head.depth; depth++) y = y.get(caret.$head.index(depth)) as Element;
    const point = { y: y as Element, offset: caret.$head.parentOffset };
    return { anchor: point, head: point, editedBlocks: edited };
  };
}

export const isUnknown = ({ view, segments }: Entry) => view.kind === "opaque-block" || segments.some(({ reason }) => reason);
/** What keeps a block from being copied: the first one in it that the model does not fully know, or else itself. */
export const unknownIn = (entry: Entry): BlockRef => (flat(entry).find(isUnknown) ?? entry).view.ref;
const isFiller = (node: ProseMirrorNode) => node.type === schema.nodes.paragraph && !node.content.size;
const isEmptyTitle = (node: ProseMirrorNode) => node.type === schema.nodes.detailsSummary && !node.content.size;
export const flat = (entry: Entry): Entry[] => [entry, ...entry.children.flatMap(flat)];
const isPlainRoot = ({ view, parent }: Entry, fragment: Y.XmlFragment) => view.name === "paragraph" && parent === fragment;

/** The selection an edit left, or the nearest place for a caret where it left a divider selected. */
export function textCaret(selection: Selection): Selection | null {
  if (selection instanceof TextSelection) return selection;
  return Selection.findFrom(selection.$from, 1, true) ?? Selection.findFrom(selection.$from, -1, true);
}

/**
 * The page as a ProseMirror document, with where each block starts and ends in it. A block the model does not fully know
 * has a stand-in, a divider where one may stand: nothing can look into it, and no paragraph is taken to be there.
 */
export function readPage({ roots, parents }: Inspection) {
  const nodes = new Map<Entry, ProseMirrorNode>();
  const entries = new Map<ProseMirrorNode, Entry>();
  const note = (entry: Entry, node: ProseMirrorNode) => {
    nodes.set(entry, node);
    entries.set(node, entry);
    if (entry.clean) for (const child of entry.children) note(child, child.clean!);
    return node;
  };
  const contentOf = (children: readonly Entry[], parent: ProseMirrorNode["type"]): Fragment => {
    let match = parent.contentMatch;
    return Fragment.fromArray(
      children.map((entry) => {
        const { clean, view } = entry;
        const known = Object.hasOwn(schema.nodes, view.name) ? schema.nodes[view.name] : undefined;
        const standIn = [known, schema.nodes.horizontalRule].find((type) => type && match.matchType(type)) ?? match.defaultType!;
        const node = clean ?? (view.kind === "block" ? known!.create(view.attrs, contentOf(entry.children, known!)) : standIn.createAndFill()!);
        match = match.matchType(node.type) ?? match;
        return note(entry, node);
      }),
    );
  };
  const doc = schema.topNodeType.create(null, contentOf(roots, schema.topNodeType));
  const start = ({ parent, index }: Entry): number => {
    const holder = parents.get(parent);
    let at = holder ? start(holder) + 1 : 0;
    for (const sibling of (holder?.children ?? roots).slice(0, index)) at += nodes.get(sibling)!.nodeSize;
    return at;
  };
  return {
    doc,
    start,
    end: (entry: Entry) => start(entry) + nodes.get(entry)!.nodeSize,
    node: (entry: Entry) => nodes.get(entry),
    entry: (node: ProseMirrorNode) => entries.get(node),
  };
}

/** Text with marks as they are stored, or an inline node to copy. */
type Inline = { text: string; marks: readonly Mark[] } | { atom: ProseMirrorNode };

const asPieces = ({ content }: Fragment): Inline[] => content.map((node) => (node.isText ? { text: node.text!, marks: node.marks } : { atom: node }));

/** What a clean text block holds from an offset on. */
function piecesFrom({ segments }: Entry, offset: number): Inline[] {
  return segments.flatMap((part): Inline[] => {
    if (part.kind === "atom") return part.start >= offset ? [{ atom: part.node! }] : [];
    let at = part.start;
    return part.pieces.flatMap(({ size, marks, view }) => {
      const cut = Math.max(0, offset - at);
      at += size;
      return view.kind === "text" && cut < size ? [{ text: view.text.slice(cut), marks }] : [];
    });
  });
}

/** The pieces of text that end and start at an offset, or the one around it. */
function piecesAt(segments: readonly Segment[], offset: number): { before?: Piece; after?: Piece } {
  const around: { before?: Piece; after?: Piece } = {};
  for (const part of segments) {
    if (part.kind === "atom") continue;
    let at = part.start;
    for (const piece of part.pieces) {
      if (at < offset && offset <= at + piece.size) around.before = piece;
      if (at <= offset && offset < at + piece.size) around.after = piece;
      at += piece.size;
    }
  }
  return around;
}

/**
 * The marks of text typed over the range: those of the first character it replaces, as ProseMirror's `marksAcross` has
 * it, in the form the text on its left stores them.
 */
function typedMarks(first: Entry, from: number, last: Entry, to: number): readonly Mark[] {
  const { before, after } = piecesAt(first.segments, from);
  const next = piecesAt(last.segments, to).after;
  return (after?.marks ?? [])
    .filter((mark) => mark.type.spec.inclusive !== false || mark.isInSet(next?.marks ?? []))
    .map((mark) => before?.marks.find((stored) => stored.eq(mark)) ?? mark);
}

/**
 * Removes the units of a stretch of a text block. A text node loses its characters but stays, so that what another
 * device adds to it stays in this block.
 */
export function removeUnits({ y, segments }: Entry, from: number, to: number) {
  for (let index = segments.length - 1; index >= 0; index--) {
    const part = segments[index];
    if (part.start >= to || part.end <= from) continue;
    if (part.kind === "atom") (y as Element).delete(index, 1);
    else {
      const start = Math.max(from, part.start);
      part.y.delete(start - part.start, Math.min(to, part.end) - start);
    }
  }
}

/** Adds content to a text block that was cut off at `offset`, to the text that ends there if some does. */
function append(entry: Entry, offset: number, content: readonly Inline[]) {
  const y = entry.y as Element;
  const cut = entry.segments.find((part) => part.kind === "text" && part.end >= offset);
  let text = cut?.kind === "text" ? cut.y : undefined;
  let next = text ? y.toArray().indexOf(text) + 1 : y.length;
  for (const piece of content) {
    if ("atom" in piece) {
      y.insert(next++, [newElement(piece.atom)]);
      text = undefined;
      continue;
    }
    if (!text) y.insert(next++, [(text = new Y.XmlText())]);
    text.insert(text.length, piece.text, storedMarkAttrs(piece.marks));
  }
}

/**
 * At most how many bytes an undo writes to bring some deleted items back. Yjs writes each of them again, under a new ID
 * and with the IDs of its neighbours. It can join some of them, which is not counted on.
 */
export function undoBytes(doc: Y.Doc, items: readonly Y.Item[], stretches: readonly { entry: Entry; from: number; to: number }[]): number {
  const encoder = new Y.UpdateEncoderV1();
  const furthest = Y.createID(0xffffffff, 2 * Math.max(...[...doc.store.clients.keys()].map((client) => Y.getState(doc.store, client))));
  const write = (item: Y.Item, from = 0, to = item.length) => {
    encoder.writeInfo(0);
    encoder.writeLeftID(furthest);
    encoder.writeRightID(furthest);
    if (item.parentSub !== null) encoder.writeString(item.parentSub);
    if (item.content instanceof Y.ContentString) encoder.writeString(item.content.str.slice(from, to));
    else item.content.write(encoder, 0);
    if (!(item.content instanceof Y.ContentType)) return;
    const { type } = item.content;
    for (let child = type._start; child; child = child.right) if (!child.deleted) write(child);
    for (const attribute of type._map.values()) if (!attribute.deleted) write(attribute);
  };
  for (const item of items) write(item);
  for (const { entry, from, to } of stretches) {
    for (const part of entry.segments) {
      if (part.start >= to || part.end <= from) continue;
      if (part.kind === "atom") write((part.y as Element)._item!);
      else {
        let at = part.start;
        for (let item = part.y._start; item; item = item.right) {
          if (item.deleted) continue;
          const size = item.countable ? item.length : 0;
          // Formatting at an edge of what goes can go with it.
          if (size ? at < to && at + size > from : at >= from && at <= to) write(item, Math.max(0, from - at), Math.min(size, to - at));
          at += size;
        }
      }
    }
    // A page left empty loses the attributes of its paragraph too.
    for (const attribute of (entry.y as Element)._map.values()) if (!attribute.deleted) write(attribute);
  }
  return encoder.toUint8Array().length;
}
