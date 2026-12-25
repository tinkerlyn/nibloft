import { Fragment, Mark, type Attrs, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { documentSchema as schema, validAttribute, validUnicode, type Attributes, type BlockName, type InlineAtomName, type MarkName } from "./schema";
import { encodePosition, readMark } from "./wire";

export type Protection = "unknown-node" | "unknown-attribute" | "unknown-mark" | "invalid-attribute" | "invalid-content";
export type BlockRef = string;
export interface TextPoint {
  block: BlockRef;
  offset: number;
}
export interface TextRange {
  from: TextPoint;
  to: TextPoint;
}
export interface ProjectedMark {
  readonly type: MarkName;
  readonly attrs: Attributes;
}

export type TextBlockName = "paragraph" | "heading" | "codeBlock" | "detailsSummary";

export type Inline =
  | {
      readonly kind: "text";
      readonly from: number;
      readonly to: number;
      readonly text: string;
      readonly marks: readonly ProjectedMark[];
      readonly protected?: Protection;
      readonly unknownMarks?: readonly string[];
    }
  | { readonly kind: "hard-break"; readonly from: number; readonly to: number }
  | { readonly kind: "inline-atom"; readonly from: number; readonly to: number; readonly name: InlineAtomName; readonly attrs: Attributes }
  | { readonly kind: "opaque-inline"; readonly from: number; readonly to: number; readonly name: string; readonly reason: Protection };

export type Block =
  | { readonly kind: "opaque-block"; readonly ref: BlockRef; readonly name: string; readonly reason: Protection }
  | {
      readonly kind: "text-block";
      readonly ref: BlockRef;
      readonly name: TextBlockName;
      readonly attrs: Attributes;
      readonly inline: readonly Inline[];
      readonly length: number;
    }
  | { readonly kind: "block"; readonly ref: BlockRef; readonly name: BlockName; readonly attrs: Attributes; readonly children: readonly Block[] };

export interface DocumentProjection {
  readonly revision: number;
  readonly blocks: readonly Block[];
}

export interface BlockLocation {
  readonly ref: BlockRef;
  readonly parent: BlockRef | null;
  readonly index: number;
}

/** Surviving siblings shift together from their previous indices. */
export interface MovedBlockRange {
  readonly parent: BlockRef | null;
  readonly fromIndex: number;
  readonly count: number;
  readonly delta: number;
}

/**
 * One change to a text block's units, applied in order: at `offset` (after the earlier splices of the same block),
 * `removed` units go and `inserted` new ones take their place.
 */
export interface TextSplice {
  readonly offset: number;
  readonly removed: number;
  readonly inserted: number;
}

/** Where a text block that kept its ref changed its units, from the Yjs items of every unit. */
export interface TextChange {
  readonly ref: BlockRef;
  readonly splices: readonly TextSplice[];
}

export interface ProjectionChanges {
  readonly fromRevision: number;
  readonly toRevision: number;
  readonly inserted: readonly BlockLocation[];
  readonly removed: readonly BlockLocation[];
  readonly changed: readonly BlockLocation[];
  readonly moved: readonly MovedBlockRange[];
  /** Text blocks in both revisions whose units changed. A block whose marks alone changed has no entry. */
  readonly text: readonly TextChange[];
}

export type Container = Y.XmlFragment | Y.XmlElement;

type PieceView = Omit<Extract<Inline, { kind: "text" }>, "from" | "to"> | Omit<Extract<Inline, { kind: "opaque-inline" }>, "from" | "to">;
export interface Piece {
  readonly size: number;
  readonly marks: readonly Mark[];
  readonly view: PieceView;
}
export type Segment =
  | {
      readonly kind: "text";
      readonly y: Y.XmlText;
      readonly start: number;
      readonly end: number;
      readonly pieces: readonly Piece[];
      readonly reason?: Protection;
    }
  | {
      readonly kind: "atom";
      readonly y: unknown;
      readonly node?: ProseMirrorNode;
      readonly start: number;
      readonly end: number;
      readonly reason?: Protection;
    };

export interface Entry {
  readonly view: Block;
  readonly y: unknown;
  readonly parent: Container;
  readonly index: number;
  readonly allowed: boolean;
  /** Present only when serializing this entire subtree would preserve everything it represents. */
  readonly clean?: ProseMirrorNode;
  readonly children: readonly Entry[];
  readonly segments: readonly Segment[];
}

export interface Inspection {
  readonly projection: DocumentProjection;
  readonly roots: readonly Entry[];
  readonly entries: ReadonlyMap<BlockRef, Entry>;
  readonly ordered: readonly Entry[];
  readonly parents: ReadonlyMap<Container, Entry>;
  readonly texts: ReadonlyMap<Y.XmlText, { entry: Entry; segment: Extract<Segment, { kind: "text" }> }>;
}

interface ProjectionReuse {
  previous: Inspection;
  dirty: ReadonlySet<unknown>;
}

/** What the caller of the model can show. Without `toggles`, one is a block the model does not know, whole. */
export interface Knows {
  readonly toggles: boolean;
}
export const EVERYTHING: Knows = { toggles: true };

const liveKeys = (type: Y.XmlElement | Y.XmlText) => [...type._map].filter(([, item]) => !item.deleted).map(([key]) => key);
export const refFor = (type: Y.XmlElement) => encodePosition(Y.createRelativePositionFromTypeIndex(type, type.length));

function nameOf(value: unknown): string {
  if (value instanceof Y.XmlElement) return value.nodeName;
  if (value instanceof Y.XmlHook) return value.hookName;
  if (value instanceof Y.XmlText) return "XmlText";
  if (value instanceof Y.Text) return "Y.Text";
  if (value instanceof Y.Map) return "Y.Map";
  if (value instanceof Y.Array) return "Y.Array";
  if (value instanceof Y.XmlFragment) return "Y.XmlFragment";
  if (value instanceof Y.AbstractType) return "Yjs type";
  return value === null ? "null" : typeof value;
}

function readChildren(container: Container, previous?: Inspection): { value: unknown; ref: BlockRef }[] {
  const children: { value: unknown; ref: BlockRef }[] = [];
  for (let item = container._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue;
    const value = item.content instanceof Y.ContentType ? item.content.type : undefined;
    if (value instanceof Y.XmlElement) {
      children.push({ value, ref: previous?.parents.get(value)?.view.ref ?? refFor(value) });
      continue;
    }
    const values: unknown[] = item.content.getContent();
    for (let offset = 0; offset < values.length; offset++) {
      const value = values[offset];
      children.push({ value, ref: encodePosition(new Y.RelativePosition(null, null, Y.createID(item.id.client, item.id.clock + offset))) });
    }
  }
  return children;
}

export function attributesReason(owner: string, attrs: Record<string, unknown>, specs: Attrs, keys = Object.keys(attrs)): Protection | undefined {
  if (keys.some((key) => !Object.hasOwn(specs, key))) return "unknown-attribute";
  if (keys.some((key) => !validAttribute(key, attrs[key], owner))) return "invalid-attribute";
}

function readText(y: Y.XmlText, start: number): Segment & { kind: "text" } {
  // _map and the format list also expose keys that Yjs's plain-object getters cannot represent (such as __proto__).
  let reason: Protection | undefined = liveKeys(y).length ? "unknown-attribute" : undefined;
  for (let item = y._start; item; item = item.right) {
    if (item.deleted || !(item.content instanceof Y.ContentFormat)) continue;
    const { key, value } = item.content;
    if (value === null ? !Object.hasOwn(schema.marks, key) : !readMark(key, value)) reason ??= "unknown-mark";
  }
  const pieces: Piece[] = [];
  for (const delta of y.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
    if (typeof delta.insert !== "string") {
      reason ??= "invalid-content";
      pieces.push({ size: 1, marks: [], view: { kind: "opaque-inline", name: "XmlText embed", reason: "invalid-content" } });
      continue;
    }
    const raw = Object.entries(delta.attributes ?? {});
    const unknownMarks: string[] = [];
    const valid = raw.flatMap(([key, value]) => {
      const mark = readMark(key, value);
      if (mark) return [mark];
      unknownMarks.push(key);
      return [];
    });
    const compatible = valid.reduce<readonly Mark[]>((set, mark) => mark.addToSet(set), []);
    if (valid.length !== raw.length) reason ??= "unknown-mark";
    if (compatible.length !== valid.length || !validUnicode(delta.insert)) reason ??= "invalid-content";
    const marks = Mark.setFrom(valid);
    pieces.push({
      size: delta.insert.length,
      marks,
      view: {
        kind: "text",
        text: delta.insert,
        marks: marks.map((mark) => ({ type: mark.type.name as MarkName, attrs: { ...mark.attrs } })),
        ...(unknownMarks.length && { unknownMarks }),
      },
    });
  }
  if (pieces.reduce((length, piece) => length + piece.size, 0) !== y.length) {
    return {
      kind: "text",
      y,
      start,
      end: start + y.length,
      reason: "invalid-content",
      pieces: [{ size: y.length, marks: [], view: { kind: "opaque-inline", name: "XmlText payload", reason: "invalid-content" } }],
    };
  }
  return { kind: "text", y, start, end: start + y.length, pieces, reason };
}

function forTextBlock(y: Y.XmlElement, initial: Entry, node: ProseMirrorNode): Entry {
  const inline: Inline[] = [];
  const segments: Segment[] = [];
  const children: ProseMirrorNode[] = [];
  let offset = 0;
  for (const { value: child } of readChildren(y)) {
    if (child instanceof Y.XmlText) {
      const segment = readText(child, offset);
      segments.push(segment);
      for (const { size, marks, view } of segment.pieces) {
        inline.push(
          view.kind === "text"
            ? { ...view, from: offset, to: offset + size, ...(segment.reason ? { protected: segment.reason } : {}) }
            : { ...view, from: offset, to: offset + size },
        );
        if (!segment.reason && view.kind === "text" && view.text) children.push(schema.text(view.text, marks));
        offset += size;
      }
      if (segment.reason && segment.start === segment.end)
        inline.push({ kind: "opaque-inline", name: "XmlText", reason: segment.reason, from: offset, to: offset });
      continue;
    }
    const name = nameOf(child);
    const type = Object.hasOwn(schema.nodes, name) ? schema.nodes[name] : undefined;
    let node: ProseMirrorNode | undefined;
    let reason: Protection | undefined;
    if (child instanceof Y.XmlElement && type?.isInline && type.isLeaf && !type.isText) {
      const attrs = child.getAttributes();
      reason = attributesReason(name, attrs, type.spec.attrs ?? {}, liveKeys(child)) ?? (child.length ? "invalid-content" : undefined);
      if (!reason) node = type.create(attrs);
    } else {
      reason = type ? "invalid-content" : "unknown-node";
    }
    segments.push({ kind: "atom", y: child, node, start: offset, end: offset + 1, reason });
    const bounds = { from: offset, to: offset + 1 };
    if (node) {
      children.push(node);
      inline.push(
        name === "hardBreak" ? { kind: "hard-break", ...bounds } : { kind: "inline-atom", ...bounds, name: name as InlineAtomName, attrs: { ...node.attrs } },
      );
    } else {
      inline.push({ kind: "opaque-inline", ...bounds, reason: reason!, name });
    }
    offset++;
  }
  const content = Fragment.fromArray(children);
  return {
    ...initial,
    view: { kind: "text-block", ref: initial.view.ref, name: y.nodeName as TextBlockName, attrs: { ...node.attrs }, inline, length: offset },
    segments,
    clean: segments.some((segment) => segment.reason) || !node.type.validContent(content) ? undefined : node.copy(content),
  };
}

function readBlock(
  { value: y, ref }: ReturnType<typeof readChildren>[number],
  parent: Container,
  index: number,
  permitted: (name: string) => boolean,
  depth = 0,
  reuse?: ProjectionReuse,
  knows = EVERYTHING,
): Entry {
  const name = nameOf(y);
  const known = y instanceof Y.XmlElement && Object.hasOwn(schema.nodes, name) && (knows.toggles || name !== "details");
  const type = known ? schema.nodes[name] : undefined;
  const allowed = !!type && depth < 128 && name !== "doc" && name !== "text" && permitted(name);
  const previous = reuse?.previous.entries.get(ref);
  if (previous && previous.y === y && previous.allowed === allowed && !reuse?.dirty.has(y)) {
    return previous.index === index ? previous : { ...previous, index };
  }
  const reuseView = (view: Block) => (previous && sameView(previous.view, view) ? previous.view : freezeView(view));
  const opaque = (reason: Protection): Entry => ({
    view: reuseView({ kind: "opaque-block", ref, name, reason }),
    y,
    parent,
    index,
    allowed,
    children: [],
    segments: [],
  });
  if (!(y instanceof Y.XmlElement) || !type) return opaque("unknown-node");
  if (!allowed) return opaque("invalid-content");
  const attrs = y.getAttributes();
  const reason = attributesReason(name, attrs, type.spec.attrs ?? {}, liveKeys(y));
  if (reason) return opaque(reason);
  const node = type.create(attrs);
  if (type.isTextblock) {
    const entry = forTextBlock(y, opaque("invalid-content"), node);
    // Code is text only, and the web removes a code block that holds anything else: it is left alone as a whole.
    if (type.spec.code && !entry.clean) return opaque("invalid-content");
    // A toggle's title too, but for its marks.
    if (name === "detailsSummary" && entry.segments.some(({ kind }) => kind === "atom")) return opaque("invalid-content");
    return { ...entry, view: reuseView(entry.view) };
  }
  if (type.isLeaf && y.length) return opaque("invalid-content");

  let match = type.contentMatch;
  const children = readChildren(y, reuse?.previous).map((child, i) => {
    const entry = readBlock(child, y, i, (name) => !!match.matchType(schema.nodes[name]), depth + 1, reuse, knows);
    const candidate = Object.hasOwn(schema.nodes, entry.view.name) ? schema.nodes[entry.view.name] : match.defaultType;
    const matched = candidate && match.matchType(candidate);
    if (matched) match = matched;
    return entry;
  });
  if (!match.validEnd) return opaque("invalid-content");
  // A toggle is its title and what it holds: one the model does not know either of is left alone whole.
  if (name === "details") for (const { view } of children) if (view.kind === "opaque-block") return opaque(view.reason);
  return {
    view: reuseView({ kind: "block", ref, name: name as BlockName, attrs: { ...node.attrs }, children: children.map((child) => child.view) }),
    y,
    parent,
    index,
    allowed,
    children,
    segments: [],
    clean: children.every((child) => child.clean) ? node.copy(Fragment.fromArray(children.map((child) => child.clean!))) : undefined,
  };
}

function freezeView(view: Block): Block {
  if (view.kind !== "opaque-block") Object.freeze(view.attrs);
  if (view.kind === "block") Object.freeze(view.children);
  if (view.kind === "text-block") {
    for (const part of view.inline) {
      if (part.kind === "inline-atom") Object.freeze(part.attrs);
      if (part.kind === "text") {
        for (const mark of part.marks) {
          Object.freeze(mark.attrs);
          Object.freeze(mark);
        }
        Object.freeze(part.marks);
        if (part.unknownMarks) Object.freeze(part.unknownMarks);
      }
      Object.freeze(part);
    }
    Object.freeze(view.inline);
  }
  return Object.freeze(view);
}

function sameAttributes(a: Attributes, b: Attributes) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && Object.is(a[key], b[key]));
}

function sameInline(a: Inline, b: Inline): boolean {
  if (a.kind !== b.kind || a.from !== b.from || a.to !== b.to) return false;
  if (a.kind === "text" && b.kind === "text") {
    return (
      a.text === b.text &&
      a.protected === b.protected &&
      a.unknownMarks?.length === b.unknownMarks?.length &&
      (a.unknownMarks?.every((mark, index) => mark === b.unknownMarks?.[index]) ?? true) &&
      a.marks.length === b.marks.length &&
      a.marks.every((mark, index) => mark.type === b.marks[index].type && sameAttributes(mark.attrs, b.marks[index].attrs))
    );
  }
  if (a.kind === "opaque-inline" && b.kind === "opaque-inline") return a.name === b.name && a.reason === b.reason;
  if (a.kind === "inline-atom" && b.kind === "inline-atom") return a.name === b.name && sameAttributes(a.attrs, b.attrs);
  return true;
}

function sameView(a: Block, b: Block): boolean {
  if (a.kind !== b.kind || a.name !== b.name) return false;
  if (a.kind === "opaque-block" || b.kind === "opaque-block") return a.kind === "opaque-block" && b.kind === "opaque-block" && a.reason === b.reason;
  if (!sameAttributes(a.attrs, b.attrs)) return false;
  if (a.kind === "block" && b.kind === "block") {
    return a.children.length === b.children.length && a.children.every((child, index) => child === b.children[index]);
  }
  return (
    a.kind === "text-block" &&
    b.kind === "text-block" &&
    a.length === b.length &&
    a.inline.length === b.inline.length &&
    a.inline.every((part, index) => sameInline(part, b.inline[index]))
  );
}

function sameEntry(a: Entry, b: Entry): boolean {
  if (a.y !== b.y || !!a.clean !== !!b.clean) return false;
  if (a.view.kind === "block" && b.view.kind === "block") {
    return (
      a.view.name === b.view.name &&
      sameAttributes(a.view.attrs, b.view.attrs) &&
      a.children.length === b.children.length &&
      a.children.every((child, index) => sameEntry(child, b.children[index]))
    );
  }
  return (
    sameView(a.view, b.view) &&
    a.segments.length === b.segments.length &&
    a.segments.every((segment, index) => {
      const live = b.segments[index];
      return segment.y === live.y && segment.reason === live.reason && segment.start === live.start && segment.end === live.end;
    })
  );
}

/** Re-read the data a plan will use even if Yjs did not journal a change. */
export function entryIsCurrent(entry: Entry, scope: "attributes" | "subtree", knows = EVERYTHING): boolean {
  if (scope === "attributes") {
    if (!(entry.y instanceof Y.XmlElement) || entry.view.kind === "opaque-block") return false;
    const type = schema.nodes[entry.view.name];
    const attrs = entry.y.getAttributes();
    return !attributesReason(type.name, attrs, type.spec.attrs ?? {}, liveKeys(entry.y)) && sameAttributes(entry.view.attrs, type.create(attrs).attrs);
  }
  return sameEntry(
    entry,
    readBlock({ value: entry.y, ref: entry.view.ref }, entry.parent, entry.index, () => entry.allowed, 0, undefined, knows),
  );
}

export function inspect(fragment: Y.XmlFragment, revision: number, reuse?: ProjectionReuse, knows = EVERYTHING): Inspection {
  const readRoot = (child: ReturnType<typeof readChildren>[number], index: number) => {
    const previous = reuse?.previous.entries.get(child.ref);
    // At the root, a sibling change cannot affect the schema permissions.
    if (previous && previous.y === child.value && !reuse?.dirty.has(child.value)) {
      return previous.index === index ? previous : { ...previous, index };
    }
    return readBlock(child, fragment, index, (name) => !!schema.topNodeType.contentMatch.matchType(schema.nodes[name]), 0, reuse, knows);
  };
  const roots =
    reuse && !reuse.dirty.has(fragment)
      ? reuse.previous.roots.map((entry) => (reuse.dirty.has(entry.y) ? readRoot({ value: entry.y, ref: entry.view.ref }, entry.index) : entry))
      : readChildren(fragment, reuse?.previous).map(readRoot);
  const entries = new Map<BlockRef, Entry>();
  const parents = new Map<Container, Entry>();
  const texts = new Map<Y.XmlText, { entry: Entry; segment: Extract<Segment, { kind: "text" }> }>();
  const ordered: Entry[] = [];
  function collect(entry: Entry) {
    entries.set(entry.view.ref, entry);
    ordered.push(entry);
    if (entry.y instanceof Y.XmlElement) parents.set(entry.y, entry);
    for (const segment of entry.segments) if (segment.kind === "text") texts.set(segment.y, { entry, segment });
    entry.children.forEach(collect);
  }
  roots.forEach(collect);
  const projection: DocumentProjection = Object.freeze({ revision, blocks: Object.freeze(roots.map((entry) => entry.view)) });
  return { projection, roots, entries, ordered, parents, texts };
}

/** What the transactions behind one change set did: read in their cleanup, before Yjs collects what they deleted. */
export interface TransactionWindow {
  /** The state vector before the first of them. */
  readonly before: ReadonlyMap<number, number>;
  /** What they deleted, per client: clock ranges in order, apart from each other. */
  readonly deleted: ReadonlyMap<number, readonly { readonly clock: number; readonly len: number }[]>;
}

/**
 * The window of `transactions`, oldest first; undefined if there are none. Their delete sets are copied, never changed:
 * a transaction that an observer queued during the cleanup has not sorted its own yet, and `Y.isDeleted` assumes it.
 */
export function transactionWindow(transactions: readonly Y.Transaction[]): TransactionWindow | undefined {
  if (!transactions.length) return undefined;
  const ranges = new Map<number, { clock: number; len: number }[]>();
  for (const transaction of transactions) {
    transaction.deleteSet.clients.forEach((list, client) => {
      let copy = ranges.get(client);
      if (!copy) ranges.set(client, (copy = []));
      for (const { clock, len } of list) copy.push({ clock, len });
    });
  }
  const deleted = new Map<number, readonly { readonly clock: number; readonly len: number }[]>();
  ranges.forEach((list, client) => {
    list.sort((a, b) => a.clock - b.clock);
    const merged: { clock: number; len: number }[] = [];
    for (const range of list) {
      const last = merged.at(-1);
      if (last && range.clock <= last.clock + last.len) last.len = Math.max(last.len, range.clock + range.len - last.clock);
      else merged.push(range);
    }
    deleted.set(client, merged);
  });
  return { before: transactions[0].beforeState, deleted };
}

/** Whether one of the window's transactions deleted the unit at `id`. */
function deletedIn(window: TransactionWindow, id: Y.ID) {
  const ranges = window.deleted.get(id.client);
  if (!ranges) return false;
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const { clock, len } = ranges[middle];
    if (id.clock < clock) high = middle - 1;
    else if (id.clock >= clock + len) low = middle + 1;
    else return true;
  }
  return false;
}

/** Whether a unit's item was in the document before the window: it existed then and was not deleted yet. */
function liveBefore(item: Y.Item, window: TransactionWindow) {
  if (item.id.clock >= (window.before.get(item.id.client) ?? 0)) return false;
  return !item.deleted || deletedIn(window, item.id);
}

/**
 * Where a text block gained or lost units over the window: one unit per UTF-16 code unit of text and per inline
 * element. Yjs keeps the items the window's transactions deleted in their place until their cleanup ends, and never
 * reorders the items that survive, so one pass over the block's own items, in order, tells each unit apart: there
 * before the window, there now, or both. The cost follows the block, whatever the size of the Document.
 */
function blockSplices(y: Y.XmlElement, window: TransactionWindow): TextSplice[] {
  const splices: TextSplice[] = [];
  // Units of the new text passed so far, and the removals and insertions since the last unit kept.
  let offset = 0;
  let removed = 0;
  let inserted = 0;
  const unit = (item: Y.Item, parentWas: boolean, is: boolean) => {
    // The item's units from before the window: its clocks the state vector then already held.
    const before = window.before.get(item.id.client) ?? 0;
    const old = parentWas && (!item.deleted || deletedIn(window, item.id)) ? Math.min(item.length, Math.max(0, before - item.id.clock)) : 0;
    if (!is) {
      removed += old;
      return;
    }
    if (old) {
      if (removed || inserted) splices.push({ offset: offset - inserted, removed, inserted });
      removed = 0;
      inserted = 0;
      offset += old;
    }
    inserted += item.length - old;
    offset += item.length - old;
  };
  for (let item = y._start; item; item = item.right) {
    if (!item.countable) continue;
    const { content } = item;
    if (content instanceof Y.ContentType && content.type instanceof Y.XmlText) {
      const was = liveBefore(item, window);
      const is = !item.deleted;
      if (!was && !is) continue;
      for (let part = content.type._start; part; part = part.right) if (part.countable) unit(part, was, is && !part.deleted);
      continue;
    }
    unit(item, true, !item.deleted);
  }
  if (removed || inserted) splices.push({ offset: offset - inserted, removed, inserted });
  return splices;
}

/**
 * What changed between two inspections. With the window of the transactions between them, read during their cleanup,
 * it also names where each text block that kept its ref gained or lost units.
 */
export function projectionChanges(before: Inspection, after: Inspection, window?: TransactionWindow): ProjectionChanges {
  const inserted: BlockLocation[] = [];
  const removed: BlockLocation[] = [];
  const changed: BlockLocation[] = [];
  type Move = { -readonly [Key in keyof MovedBlockRange]: MovedBlockRange[Key] };
  const moved: Move[] = [];
  const lastMove = new Map<BlockRef | null, Move>();
  const location = (entry: Entry, inspection: Inspection): BlockLocation => ({
    ref: entry.view.ref,
    parent: inspection.parents.get(entry.parent)?.view.ref ?? null,
    index: entry.index,
  });
  const text: TextChange[] = [];
  for (const entry of after.ordered) {
    const previous = before.entries.get(entry.view.ref);
    if (!previous) inserted.push(location(entry, after));
    else {
      if (previous.view !== entry.view) {
        changed.push(location(entry, after));
        if (window && entry.view.kind === "text-block" && previous.view.kind === "text-block" && entry.y === previous.y && entry.y instanceof Y.XmlElement) {
          const splices = blockSplices(entry.y, window);
          if (splices.length) text.push({ ref: entry.view.ref, splices });
        }
      }
      if (previous.index !== entry.index) {
        // A Yjs child keeps its parent for the lifetime of its item. Edits
        // that relocate it across parents appear as a removal and insertion.
        const parent = before.parents.get(previous.parent)?.view.ref ?? null;
        const delta = entry.index - previous.index;
        const last = lastMove.get(parent);
        if (last && last.delta === delta && last.fromIndex + last.count === previous.index) last.count++;
        else {
          const move = { parent, fromIndex: previous.index, count: 1, delta };
          moved.push(move);
          lastMove.set(parent, move);
        }
      }
    }
  }
  for (const entry of before.ordered) {
    if (!after.entries.has(entry.view.ref)) removed.push(location(entry, before));
  }
  return { fromRevision: before.projection.revision, toRevision: after.projection.revision, inserted, removed, changed, moved, text };
}

/** An end of a range over several blocks: in a text block, or before (0) or after (1) a block that holds no others. */
export function endIsValid(entry: Entry, offset: number): boolean {
  return entry.view.kind === "text-block" ? offsetIsValid(entry, offset) : !entry.children.length && (offset === 0 || offset === 1);
}

export function offsetIsValid(entry: Entry, offset: number): boolean {
  if (entry.view.kind !== "text-block" || !Number.isInteger(offset) || offset < 0 || offset > entry.view.length) return false;
  const segment = entry.segments.find((part) => part.kind === "text" && part.start < offset && offset < part.end);
  if (segment?.kind !== "text") return true;
  // Delta runs can change inside one surrogate pair. Check the combined visible string at the boundary.
  const text = segment.pieces.map(({ view }) => (view.kind === "text" ? view.text : "\ufffc")).join("");
  const value = text.charCodeAt(offset - segment.start);
  const previous = text.charCodeAt(offset - segment.start - 1);
  return !(value >= 0xdc00 && value <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff);
}

export function touchesProtected(entry: Entry, from: number, to: number): boolean {
  return entry.segments.some(
    ({ reason, start, end }) =>
      reason &&
      (from === to
        ? (from > start && from < end) || (start === end && from === start)
        : (from < end && to > start) || (start === end && from <= start && to >= end)),
  );
}
