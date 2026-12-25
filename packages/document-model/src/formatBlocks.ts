import { type NodeType, type Node as ProseMirrorNode, type ResolvedPos } from "@tiptap/pm/model";
import { lift, wrapIn } from "@tiptap/pm/commands";
import { liftListItem, sinkListItem, wrapInList } from "@tiptap/pm/schema-list";
import { EditorState, TextSelection, type Command, type Transaction } from "@tiptap/pm/state";
import { canJoin, liftTarget } from "@tiptap/pm/transform";
import * as Y from "yjs";
import { asOnTheWeb, isItem, isList, noChange, writtenAt, type ListName, type Plan, type ReadBlock } from "./edits";
import { isCode } from "./code";
import { newItems, numbering } from "./listKind";
import { endIsValid, type BlockRef, type Entry, type Inspection, type TextRange } from "./projection";
import { isUnknown, unknownIn, type Refusal } from "./ranges";
import { documentSchema as schema } from "./schema";
import { COPY_LIMIT, nodeWeight } from "./weight";

/**
 * Another type, a list, a quote, a callout or another depth for the lines of a range that ends in a later block than it
 * starts in, as one edit. What the page looks like after it is the web's own decision: its commands run here on a
 * read-only copy of the page, and the difference is written as its binding would write it. The lines the range only touches
 * with an end belong to it, as on the web. As with a mark, the range can start or end beside a block that is no text block; what is
 * selected afterwards starts and ends in its lines.
 *
 * Four things differ. Text (`paragraph`) on lines that are text already takes those of a list out of it, as the iPad does
 * for one line; on the web it does nothing. A callout chosen again is taken off; the web would put another one inside it.
 * And the newlines of code that a list makes text of become line breaks, as everywhere here (`code.ts`); the web leaves them
 * as characters, which look the same. Where no list can be made, because a toggle's title would be in it, nothing changes;
 * the web still takes the lines out of what holds them.
 *
 * `closed`: the closed toggles. An edit that would change what one holds is refused, and names its title.
 */
export type FormatBlocks = { type: "formatBlocks"; range: TextRange; closed?: readonly BlockRef[] } & (
  { format: "paragraph" | ListName | "blockquote" | "callout" | "indent" | "outdent" } | { format: "heading"; level: 1 | 2 | 3 }
);

/**
 * What one edit may copy. Wider than for the edits of one line, whose update is not measured before it is sent: past this no
 * update fits, and whoever applies the edit holds it to its true size.
 */
const FORMAT_LIMIT = 4 * COPY_LIMIT;

export function planFormatBlocks(
  fragment: Y.XmlFragment,
  inspection: Inspection,
  intent: FormatBlocks,
  read: ReadBlock,
  trailingParagraph: boolean,
): Plan | Refusal {
  const { from, to } = intent.range;
  const [first, last] = [inspection.entries.get(from.block), inspection.entries.get(to.block)];
  if (!first || !last) return "missing-block";
  const [start, end] = [inspection.ordered.indexOf(first), inspection.ordered.indexOf(last)];
  if (end <= start || !endIsValid(first, from.offset) || !endIsValid(last, to.offset)) return "invalid-range";
  const touches = (entry: Entry, offset: number) => Number(entry.view.kind !== "text-block" && offset === (entry === first ? 1 : 0));
  const covered = inspection.ordered.slice(start + touches(first, from.offset), end + 1 - touches(last, to.offset));
  const lines = covered.filter(({ view }) => view.kind === "text-block");
  const [top, bottom] = [lines[0], lines.at(-1)];

  const type = intent.format === "paragraph" || intent.format === "heading" ? schema.nodes[intent.format] : undefined;
  const level = intent.format === "heading" ? intent.level : undefined;
  if (level !== undefined && ![1, 2, 3].includes(level)) return "invalid-attribute";
  const inPlace = type && lines.filter((entry) => !isCode(entry) && standsAs(inspection, entry, type));
  const becomes = inPlace?.filter(
    ({ view }) => view.kind === "text-block" && (view.name !== type!.name || (level !== undefined && view.attrs.level !== level)),
  );
  // The web's button changes what can change where it stands, and only if there is nothing of the kind takes lines out of
  // their lists.
  const listed = intent.format === "paragraph" && !becomes!.length && lines.some((entry) => !entry.index && isItem(holderOf(inspection, entry)));
  const stay = !!inPlace?.length && !listed;
  const inTheWay = covered.find(
    (entry) => isUnknown(entry) && (!stay || becomes!.includes(entry) || (entry.view.kind === "opaque-block" && holdsLines(entry.y))),
  );
  if (inTheWay) return { reason: "protected-content", block: inTheWay.view.ref };
  if (!top || !bottom) return "unsupported-structure";
  if (stay && !becomes!.length) return noChange;

  let made: Transaction | undefined;
  let before: ProseMirrorNode | undefined;
  let copied = 0;
  let beside: Entry | undefined;
  let hidden: Entry | undefined;
  const plan = asOnTheWeb(
    fragment,
    inspection,
    top,
    read,
    trailingParagraph,
    (doc, _pos, _node, startOf) => {
      before = doc;
      const foot = startOf(bottom);
      const selection = TextSelection.create(
        doc,
        startOf(top) + 1 + (top === first ? from.offset : 0),
        foot + 1 + (bottom === last ? to.offset : doc.nodeAt(foot)!.content.size),
      );
      const state = EditorState.create({ doc, selection });
      if (stay) {
        made = state.tr;
        for (const entry of becomes!) made.setNodeMarkup(startOf(entry), type, attrsFor(type!, entry.clean!, level));
      } else if (listed) made = clearNodes(state.tr, ({ type }) => isItem(type.name) || isList(type.name));
      else made = COMMANDS[intent.format](state, level);
      if (!made?.docChanged) return undefined;
      breakLines(made, doc);
      const changed = changedToggles(doc, made.doc);
      hidden = intent.closed?.map((ref) => inspection.entries.get(ref)).find((toggle) => toggle && changed.has(startOf(toggle)));
      return hidden ? undefined : made;
    },
    { linesStay: true, copied: (node) => (copied += nodeWeight(node)), inTheWay: (entry) => (beside = entry) },
  );
  if (hidden) return { reason: "hidden-content", block: hidden.children[0].view.ref };
  // Something beside the lines that would have to be written anew with them.
  if (beside) return { reason: "protected-content", block: unknownIn(beside) };
  if (typeof plan === "string") return plan;
  if (copied > FORMAT_LIMIT) return { reason: "unsupported-structure", tooLarge: true };
  const changed = changedLines(before!, made!.doc);
  return () => {
    const placement = plan();
    return { ...placement, editedBlocks: changed.flatMap((pos) => writtenAt(fragment, made!.doc.resolve(pos + 1)) ?? []) };
  };
}

const holderOf = (inspection: Inspection, entry: Entry) => inspection.parents.get(entry.parent)?.view.name ?? "";

/** Whether a block of a type can stand where the line does: a list item starts with a paragraph, a toggle with its title. */
function standsAs(inspection: Inspection, entry: Entry, type: NodeType): boolean {
  const holder = holderOf(inspection, entry);
  return holder !== "details" && (type.name === "paragraph" || !isItem(holder) || entry.index > 0);
}

/** Whether a block the model does not know holds lines of text that the web would give another type. */
function holdsLines(y: unknown): boolean {
  return y instanceof Y.XmlElement && (y.nodeName === "paragraph" || y.nodeName === "heading" || y.toArray().some(holdsLines));
}

/** What the new type has of the line's attributes: its colour, its alignment and the links to it. */
function attrsFor(type: NodeType, { attrs }: ProseMirrorNode, level?: number) {
  const kept = Object.keys(type.spec.attrs ?? {}).filter((name) => name in attrs);
  return { ...Object.fromEntries(kept.map((name) => [name, attrs[name]])), ...(level !== undefined && { level }) };
}

/** The nodes of a kind in a page, and where each starts. No edit here adds a text block or a toggle, or takes one away. */
function nodesOf(doc: ProseMirrorNode, matches: (node: ProseMirrorNode) => boolean) {
  const found: { node: ProseMirrorNode; pos: number }[] = [];
  doc.descendants((node, pos) => {
    if (matches(node)) found.push({ node, pos });
    return !node.isTextblock;
  });
  return found;
}
const linesOf = (doc: ProseMirrorNode) => nodesOf(doc, (node) => node.isTextblock);

/** Where the toggles start that hold something else after an edit. */
function changedToggles(before: ProseMirrorNode, after: ProseMirrorNode): ReadonlySet<number> {
  const [old, now] = [before, after].map((doc) => nodesOf(doc, ({ type }) => type === schema.nodes.details));
  return new Set(old.flatMap(({ node, pos }, index) => (node.eq(now[index].node) ? [] : [pos])));
}

/** Where the lines start that have another type, other attributes or other content after an edit. */
function changedLines(before: ProseMirrorNode, after: ProseMirrorNode): number[] {
  const old = linesOf(before);
  return linesOf(after).flatMap(({ node, pos }, index) => (old[index] && old[index].node !== node && !old[index].node.eq(node) ? [pos] : []));
}

/** Makes line breaks of the newlines of what was code before an edit and is text after it. */
function breakLines(tr: Transaction, before: ProseMirrorNode) {
  const old = linesOf(before);
  for (const [index, { node, pos }] of [...linesOf(tr.doc).entries()].reverse()) {
    if (!old[index].node.type.spec.code || node.type.spec.code) continue;
    const newlines = [...node.textBetween(0, node.content.size, "", "\uFFFC").matchAll(/\r\n?|\n/g)];
    for (const { index: at, 0: found } of newlines.reverse()) {
      tr.replaceWith(pos + 1 + at, pos + 1 + at + found.length, schema.nodes.hardBreak.create());
    }
  }
}

const run = (command: Command, state: EditorState) => {
  let made: Transaction | undefined;
  command(state, (tr) => (made = tr));
  return made;
};
const stateOf = ({ doc, selection }: Transaction) => EditorState.create({ doc, selection });
/** The items a key moves: those of the innermost list that holds all of the selection. */
const itemType = ({ selection: { $from, $to } }: EditorState) =>
  $from.blockRange($to, ({ firstChild }) => isItem(firstChild?.type.name ?? ""))?.parent.firstChild!.type ?? schema.nodes.listItem;

const COMMANDS: Record<FormatBlocks["format"], (state: EditorState, level?: number) => Transaction | undefined> = {
  paragraph: (state) => setNode(state, schema.nodes.paragraph),
  heading: (state, level) => setNode(state, schema.nodes.heading, { level }),
  bulletList: (state) => toggleList(state, "bulletList"),
  orderedList: (state) => toggleList(state, "orderedList"),
  taskList: (state) => toggleList(state, "taskList"),
  blockquote: (state) => run(allWithin(state, schema.nodes.blockquote) ? lift : wrapIn(schema.nodes.blockquote), state),
  callout: (state) => {
    const around = state.selection.$from.blockRange(state.selection.$to)?.parent;
    return run(around?.type === schema.nodes.callout ? lift : wrapIn(schema.nodes.callout), state);
  },
  indent: (state) => run(sinkListItem(itemType(state)), state),
  outdent: (state) => run(liftListItem(itemType(state)), state),
};

/** TipTap's `setNode` where no line can change in place: code as text, or lines of lists as headings. */
function setNode(state: EditorState, type: NodeType, attrs: Record<string, unknown> = {}): Transaction {
  const { $from, $to } = state.selection;
  let applies = false;
  state.doc.nodesBetween($from.pos, $to.pos, (node, pos) => {
    if (applies || !node.isTextblock) return !applies;
    const $pos = state.doc.resolve(pos);
    applies = node.type === type || $pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, type);
    return false;
  });
  const tr = applies ? state.tr : clearNodes(state.tr);
  return tr.setBlockType(tr.selection.from, tr.selection.to, type, attrs);
}

/** TipTap's `isNodeActive`: blocks of a type cover as much as is selected. */
function allWithin({ doc, selection: { from, to } }: EditorState, type: NodeType): boolean {
  let size = 0;
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type === type) size += Math.min(to, pos + node.nodeSize) - Math.max(from, pos);
  });
  return size >= to - from;
}

function listAround($pos: ResolvedPos, matches: (type: NodeType) => boolean) {
  for (let { depth } = $pos; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (matches(node.type)) return { node, depth, pos: $pos.before(depth) };
  }
}

/** TipTap's `toggleList`. The kind it is already takes the lines out; in a list of another kind, the whole list changes. */
function toggleList(state: EditorState, name: ListName): Transaction | undefined {
  const type = schema.nodes[name];
  const { selection } = state;
  const range = selection.$from.blockRange(selection.$to);
  const list = listAround(selection.$from, ({ name }) => isList(name));
  if (list && range?.depth && range.depth - list.depth <= 1) {
    if (list.node.type === type) return run(liftListItem(type.contentMatch.defaultType!), state);
    const { tr } = state;
    if (type.validContent(list.node.content)) tr.setNodeMarkup(list.pos, type);
    else {
      tr.replaceWith(list.pos, list.pos + list.node.nodeSize, type.create(null, newItems(list.node, type)));
      // The new items have the lines where the old ones had them.
      tr.setSelection(TextSelection.create(tr.doc, selection.anchor, selection.head));
    }
    return joinList(tr, type);
  }
  const wrapped = run(wrapInList(type), state) ?? run(wrapInList(type), stateOf(clearNodes(state.tr)));
  return wrapped && joinList(wrapped, type);
}

/** Joins the list the selection starts in to those of its kind right before and right after it. */
function joinList(tr: Transaction, type: NodeType): Transaction {
  const list = () => listAround(tr.selection.$from, (around) => around === type)!;
  const joins = (beside: ProseMirrorNode | null, pos: number) =>
    beside?.type === type && numbering(beside.attrs.type) === numbering(list().node.attrs.type) && canJoin(tr.doc, pos);
  const start = list().pos;
  if (joins(tr.doc.resolve(start).nodeBefore, start)) tr.join(start);
  const { pos, node } = list();
  const end = pos + node.nodeSize;
  return joins(tr.doc.nodeAt(end), end) ? tr.join(end) : tr;
}

/**
 * TipTap's `clearNodes`: the lines of the selection leave everything that holds them and become plain text. A line can go
 * only once those around it are gone, so it goes over them until nothing moves. With `from`, they leave only such blocks and
 * keep the type and attributes they have.
 */
export function clearNodes(tr: Transaction, from?: (holder: ProseMirrorNode) => boolean): Transaction {
  for (let before: ProseMirrorNode | undefined; before !== tr.doc && !before?.eq(tr.doc);) {
    before = tr.doc;
    const done = tr.mapping.maps.length;
    before.nodesBetween(tr.selection.from, tr.selection.to, (node, pos) => {
      if (node.isText) return;
      const mapping = tr.mapping.slice(done);
      const range = tr.doc.resolve(mapping.map(pos)).blockRange(tr.doc.resolve(mapping.map(pos + node.nodeSize)));
      if (!range || (from && !from(range.parent))) return;
      const depth = liftTarget(range);
      // Plain text, but for the title of a toggle: nothing else can stand there.
      const plain = range.parent.contentMatchAt(range.startIndex).defaultType!;
      if (!from && node.isTextblock && !tr.doc.nodeAt(range.start)!.hasMarkup(plain)) tr.setNodeMarkup(range.start, plain);
      if (depth !== null) tr.lift(range, depth);
    });
  }
  return tr;
}
