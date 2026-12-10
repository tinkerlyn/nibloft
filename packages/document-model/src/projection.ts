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
  /** Present only when serializing this entire subtree would preserve everything it represents. */
  readonly clean?: ProseMirrorNode;
  readonly children: readonly Entry[];
  readonly segments: readonly Segment[];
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

function readChildren(container: Container): { value: unknown; ref: BlockRef }[] {
  const children: { value: unknown; ref: BlockRef }[] = [];
  for (let item = container._start; item; item = item.right) {
    if (item.deleted || !item.countable) continue;
    item.content.getContent().forEach((value: unknown, offset: number) => {
      children.push({
        value,
        ref:
          value instanceof Y.XmlElement
            ? refFor(value)
            : encodePosition(new Y.RelativePosition(null, null, Y.createID(item.id.client, item.id.clock + offset))),
      });
    });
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
    const valid = raw.map(([key, value]) => readMark(key, value)).filter((mark): mark is Mark => !!mark);
    const compatible = valid.reduce<readonly Mark[]>((set, mark) => mark.addToSet(set), []);
    if (valid.length !== raw.length) reason ??= "unknown-mark";
    if (compatible.length !== valid.length || !validUnicode(delta.insert)) reason ??= "invalid-content";
    const marks = Mark.setFrom(valid);
    pieces.push({
      size: delta.insert.length,
      marks,
      view: { kind: "text", text: delta.insert, marks: marks.map((mark) => ({ type: mark.type.name as MarkName, attrs: { ...mark.attrs } })) },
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
    view: { kind: "text-block", ref: initial.view.ref, name: y.nodeName as "paragraph" | "heading", attrs: { ...node.attrs }, inline, length: offset },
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
): Entry {
  const name = nameOf(y);
  const opaque = (reason: Protection): Entry => ({
    view: { kind: "opaque-block", ref, name, reason },
    y,
    parent,
    index,
    children: [],
    segments: [],
  });
  if (!(y instanceof Y.XmlElement) || !Object.hasOwn(schema.nodes, name)) return opaque("unknown-node");
  if (depth >= 128 || name === "doc" || name === "text" || !permitted(name)) return opaque("invalid-content");
  const type = schema.nodes[name];
  const attrs = y.getAttributes();
  const reason = attributesReason(name, attrs, type.spec.attrs ?? {}, liveKeys(y));
  if (reason) return opaque(reason);
  const node = type.create(attrs);
  if (type.isTextblock) return forTextBlock(y, opaque("invalid-content"), node);
  if (type.isLeaf && y.length) return opaque("invalid-content");

  let match = type.contentMatch;
  const children = readChildren(y).map((child, i) => {
    const entry = readBlock(child, y, i, (name) => !!match.matchType(schema.nodes[name]), depth + 1);
    const candidate = Object.hasOwn(schema.nodes, entry.view.name) ? schema.nodes[entry.view.name] : match.defaultType;
    const matched = candidate && match.matchType(candidate);
    if (matched) match = matched;
    return entry;
  });
  if (!match.validEnd) return opaque("invalid-content");
  return {
    view: { kind: "block", ref, name: name as BlockName, attrs: { ...node.attrs }, children: children.map((child) => child.view) },
    y,
    parent,
    index,
    children,
    segments: [],
    clean: children.every((child) => child.clean) ? node.copy(Fragment.fromArray(children.map((child) => child.clean!))) : undefined,
  };
}

export function inspect(fragment: Y.XmlFragment, revision: number) {
  const roots = readChildren(fragment).map((child, index) =>
    readBlock(child, fragment, index, (name) => !!schema.topNodeType.contentMatch.matchType(schema.nodes[name])),
  );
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
  const projection: DocumentProjection = { revision, blocks: roots.map((entry) => entry.view) };
  return { projection, roots, entries, ordered, parents, texts };
}

export type Inspection = ReturnType<typeof inspect>;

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
