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
      readonly name: "paragraph" | "heading";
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

/** Where a text block that kept its ref changed its units, from the Yjs identity of every unit. */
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
  /**
   * A text block's units by Yjs identity: runs of `[client, clock, length]`, one unit per UTF-16 code unit of text and
   * one per inline element, in offset order. Units keep their identity through formatting and splitting, so comparing
   * two revisions names exactly where units went and came.
   */
  readonly units?: readonly number[];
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

function readChildren(container: Container, previous?: Inspection): { value: unknown; ref: BlockRef; id: Y.ID }[] {
  const children: { value: unknown; ref: BlockRef; id: Y.ID }[] = [];
  for (let item = container._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue;
    const value = item.content instanceof Y.ContentType ? item.content.type : undefined;
    if (value instanceof Y.XmlElement) {
      children.push({ value, ref: previous?.parents.get(value)?.view.ref ?? refFor(value), id: item.id });
      continue;
    }
    const values: unknown[] = item.content.getContent();
    for (let offset = 0; offset < values.length; offset++) {
      const value = values[offset];
      const id = Y.createID(item.id.client, item.id.clock + offset);
      children.push({ value, ref: encodePosition(new Y.RelativePosition(null, null, id)), id });
    }
  }
  return children;
}

/** Appends a run of units, merging it into the previous run when it continues it. */
function pushUnits(units: number[], client: number, clock: number, length: number) {
  const last = units.length - 3;
  if (last >= 0 && units[last] === client && units[last + 1] + units[last + 2] === clock) units[last + 2] += length;
  else units.push(client, clock, length);
}

/** The units of an XmlText: every countable live item, in order; their lengths sum to the text's length. */
function textUnits(y: Y.XmlText, units: number[]) {
  for (let item = y._start; item; item = item.right) {
    if (!item.deleted && item.countable) pushUnits(units, item.id.client, item.id.clock, item.length);
  }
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
  const units: number[] = [];
  let offset = 0;
  for (const { value: child, id } of readChildren(y)) {
    if (child instanceof Y.XmlText) {
      textUnits(child, units);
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
    pushUnits(units, id.client, id.clock, 1);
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
    view: { kind: "text-block", ref: initial.view.ref, name: y.nodeName as "paragraph" | "heading", attrs: { ...node.attrs }, inline, length: offset },
    segments,
    units,
    clean: segments.some((segment) => segment.reason) || !node.type.validContent(content) ? undefined : node.copy(content),
  };
}

function readBlock(
  { value: y, ref }: { value: unknown; ref: BlockRef },
  parent: Container,
  index: number,
  permitted: (name: string) => boolean,
  depth = 0,
  reuse?: ProjectionReuse,
): Entry {
  const name = nameOf(y);
  const type = y instanceof Y.XmlElement && Object.hasOwn(schema.nodes, name) ? schema.nodes[name] : undefined;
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
    return { ...entry, view: reuseView(entry.view) };
  }
  if (type.isLeaf && y.length) return opaque("invalid-content");

  let match = type.contentMatch;
  const children = readChildren(y, reuse?.previous).map((child, i) => {
    const entry = readBlock(child, y, i, (name) => !!match.matchType(schema.nodes[name]), depth + 1, reuse);
    const candidate = Object.hasOwn(schema.nodes, entry.view.name) ? schema.nodes[entry.view.name] : match.defaultType;
    const matched = candidate && match.matchType(candidate);
    if (matched) match = matched;
    return entry;
  });
  if (!match.validEnd) return opaque("invalid-content");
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
export function entryIsCurrent(entry: Entry, scope: "attributes" | "subtree"): boolean {
  if (scope === "attributes") {
    if (!(entry.y instanceof Y.XmlElement) || entry.view.kind === "opaque-block") return false;
    const type = schema.nodes[entry.view.name];
    const attrs = entry.y.getAttributes();
    return !attributesReason(type.name, attrs, type.spec.attrs ?? {}, liveKeys(entry.y)) && sameAttributes(entry.view.attrs, type.create(attrs).attrs);
  }
  return sameEntry(
    entry,
    readBlock({ value: entry.y, ref: entry.view.ref }, entry.parent, entry.index, () => entry.allowed),
  );
}

export function inspect(fragment: Y.XmlFragment, revision: number, reuse?: ProjectionReuse): Inspection {
  const readRoot = (child: { value: unknown; ref: BlockRef }, index: number) => {
    const previous = reuse?.previous.entries.get(child.ref);
    // At the root, a sibling change cannot affect the schema permissions.
    if (previous && previous.y === child.value && !reuse?.dirty.has(child.value)) {
      return previous.index === index ? previous : { ...previous, index };
    }
    return readBlock(child, fragment, index, (name) => !!schema.topNodeType.contentMatch.matchType(schema.nodes[name]), 0, reuse);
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

export function projectionChanges(before: Inspection, after: Inspection): ProjectionChanges {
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
        if (previous.units && entry.units && previous.units !== entry.units) {
          const splices = unitSplices(previous.units, entry.units);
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

/** Each client's runs of a unit list, sorted by clock, with where each run starts in the list. */
function unitIndex(units: readonly number[]) {
  const index = new Map<number, number[]>();
  for (let i = 0; i < units.length; i += 3) {
    let runs = index.get(units[i]);
    if (!runs) index.set(units[i], (runs = []));
    runs.push(units[i + 1], units[i + 2]);
  }
  for (const [client, runs] of index) {
    const pairs: [number, number][] = [];
    for (let i = 0; i < runs.length; i += 2) pairs.push([runs[i], runs[i + 1]]);
    pairs.sort((a, b) => a[0] - b[0]);
    index.set(client, pairs.flat());
  }
  return index;
}

/**
 * How many units from (client, clock) on, at most `length`, are present (or absent) in an index: the length of the
 * stretch that shares the first unit's presence.
 */
function presence(index: ReadonlyMap<number, readonly number[]>, client: number, clock: number, length: number): { present: boolean; length: number } {
  const runs = index.get(client);
  if (!runs) return { present: false, length };
  // The last run starting at or before the clock.
  let low = 0;
  let high = runs.length / 2 - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (runs[middle * 2] <= clock) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  if (found >= 0 && clock < runs[found * 2] + runs[found * 2 + 1]) {
    return { present: true, length: Math.min(length, runs[found * 2] + runs[found * 2 + 1] - clock) };
  }
  const next = found + 1 < runs.length / 2 ? runs[(found + 1) * 2] : Number.POSITIVE_INFINITY;
  return { present: false, length: Math.min(length, next - clock) };
}

/**
 * The splices that turn one unit list into another. Yjs never reorders surviving items, so units present in both
 * lists appear in the same order in each; every other unit was removed or inserted between two surviving ones.
 */
export function unitSplices(before: readonly number[], after: readonly number[]): TextSplice[] {
  const inAfter = unitIndex(after);
  const inBefore = unitIndex(before);
  const splices: TextSplice[] = [];
  let removed = 0;
  let inserted = 0;
  let offset = 0;
  const flush = () => {
    if (removed || inserted) splices.push({ offset: offset - inserted, removed, inserted });
    removed = 0;
    inserted = 0;
  };
  // Cursors: run index (in steps of 3) and units consumed within that run.
  let i = 0;
  let iUsed = 0;
  let j = 0;
  let jUsed = 0;
  while (i < before.length || j < after.length) {
    const a = i < before.length ? { client: before[i], clock: before[i + 1] + iUsed, length: before[i + 2] - iUsed } : undefined;
    const b = j < after.length ? { client: after[j], clock: after[j + 1] + jUsed, length: after[j + 2] - jUsed } : undefined;
    let step: number;
    if (a && b && a.client === b.client && a.clock === b.clock) {
      flush();
      step = Math.min(a.length, b.length);
      offset += step;
      iUsed += step;
      jUsed += step;
    } else {
      const gone = a ? presence(inAfter, a.client, a.clock, a.length) : undefined;
      if (a && gone && !gone.present) {
        step = gone.length;
        removed += step;
        iUsed += step;
      } else {
        const came = b ? presence(inBefore, b.client, b.clock, b.length) : undefined;
        if (!b || !came || came.present) {
          // Both units survive yet differ: their order changed, which Yjs does not do. Report one replacement.
          const rest = (units: readonly number[], from: number, used: number) => {
            let total = -used;
            for (let k = from; k < units.length; k += 3) total += units[k + 2];
            return total;
          };
          removed += rest(before, i, iUsed);
          inserted += rest(after, j, jUsed);
          offset += rest(after, j, jUsed);
          i = before.length;
          j = after.length;
          break;
        }
        step = came.length;
        inserted += step;
        offset += step;
        jUsed += step;
      }
    }
    if (i < before.length && iUsed === before[i + 2]) {
      i += 3;
      iUsed = 0;
    }
    if (j < after.length && jUsed === after[j + 2]) {
      j += 3;
      jUsed = 0;
    }
  }
  flush();
  return splices;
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
