import type { Mark, Node as PMNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { originalNodes, removedNodes } from "../../../mobile/test/runtime/documentStructureFixtures";
import { blocksInOrder, clone, normalizedWire, schema } from "../documentModelHarness";

export const frag = (doc: Y.Doc) => doc.getXmlFragment("default");

export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  const next = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
  const int = (n: number) => next() % n;
  return { int, pick: <T>(xs: readonly T[]) => xs[int(xs.length)], chance: (p: number) => next() % 1000 < p * 1000 };
}
export type R = ReturnType<typeof rng>;

const CHUNKS = ["a", "b", "c", "x", "é", "\u{1F600}", "\u{1D4B3}", "ß", "zz"];
const ATOMS: (() => [string, Record<string, unknown>])[] = [
  () => ["linkChip", { href: "u1", title: "" }],
  () => ["linkChip", { href: "u2", title: "t" }],
  () => ["mathInline", { latex: "x" }],
  () => ["mathInline", { latex: "y" }],
  () => ["pageLink", { pageId: "p", title: "P" }],
  () => ["pageLink", { pageId: "q", title: "Q" }],
  () => ["dateMention", { id: "d", date: "2026-01-01" }],
  () => ["userMention", { id: "m", userId: "u", name: "U" }],
  () => ["userMention", { id: "g", groupId: "g", name: "G" }],
  () => ["hardBreak", {}],
];

function marks(r: R): Mark[] {
  if (r.chance(0.45)) return [];
  if (r.chance(0.12)) return [schema.marks.code.create()];
  const out: Mark[] = [];
  if (r.chance(0.5)) out.push(schema.marks.bold.create());
  if (r.chance(0.4)) out.push(schema.marks.italic.create());
  if (r.chance(0.3)) out.push(schema.marks.link.create({ href: r.pick(["h1", "h2"]) }));
  return out;
}

/** A random inline sequence; the describe() string is a compact human label. */
export function inline(r: R): { nodes: PMNode[]; label: string } {
  const nodes: PMNode[] = [];
  const label: string[] = [];
  const style = r.int(10);
  const length = style === 0 ? 1 + r.int(3) : 1 + r.int(8);
  let last: PMNode | undefined;
  for (let i = 0; i < length; i++) {
    const wantAtom = style === 0 ? true : r.chance(0.5);
    if (!wantAtom) {
      let text = "";
      const chunks = 1 + r.int(r.chance(0.3) ? 1 : 4);
      for (let k = 0; k < chunks; k++) text += r.pick(CHUNKS);
      const m = marks(r);
      const node = schema.text(text, m);
      nodes.push(node);
      label.push(JSON.stringify(text) + (m.length ? `[${m.map((x) => x.type.name + (x.attrs.href ? `=${x.attrs.href}` : "")).join(",")}]` : ""));
      last = node;
    } else {
      const repeat = last && !last.isText && r.chance(0.35);
      const [name, attrs] = repeat ? [last!.type.name, last!.attrs] : r.pick(ATOMS)();
      const node = schema.node(name, attrs);
      nodes.push(node);
      label.push(
        `<${name}${
          Object.values(attrs).filter(Boolean).length
            ? ":" +
              Object.values(attrs)
                .filter((v) => v !== null && v !== "")
                .join("/")
            : ""
        }>`,
      );
      last = node;
    }
  }
  return { nodes, label: label.join(" ") };
}

export type Context = { name: string; build: (target: PMNode) => PMNode[]; targetIndex: number };
const p = (text = "") => schema.node("paragraph", null, text ? [schema.text(text)] : []);
const pa = () => schema.node("paragraph", null, [schema.text("s"), schema.node("mathInline", { latex: "s" }), schema.text("t")]);
const quote = (...c: PMNode[]) => schema.node("blockquote", null, c);
const ul = (...c: PMNode[]) => schema.node("bulletList", null, c);
const ol = (...c: PMNode[]) => schema.node("orderedList", null, c);
const li = (...c: PMNode[]) => schema.node("listItem", null, c);
const tl = (...c: PMNode[]) => schema.node("taskList", null, c);
const ti = (...c: PMNode[]) => schema.node("taskItem", { checked: true }, c);

export const contexts: Context[] = [
  { name: "alone", build: (t) => [t], targetIndex: 0 },
  { name: "lead", build: (t) => [p("lead"), t], targetIndex: 1 },
  { name: "tail", build: (t) => [t, p("tail")], targetIndex: 0 },
  { name: "both", build: (t) => [pa(), t, p("tail")], targetIndex: 1 },
  { name: "quote-only", build: (t) => [quote(t)], targetIndex: 0 },
  { name: "quote-first", build: (t) => [quote(t, p("q"))], targetIndex: 0 },
  { name: "quote-last", build: (t) => [p("x"), quote(p("q"), t)], targetIndex: 2 },
  { name: "quote-mid", build: (t) => [quote(p("q"), t, pa())], targetIndex: 1 },
  { name: "item-only", build: (t) => [ul(li(t))], targetIndex: 0 },
  { name: "item-first", build: (t) => [ul(li(t), li(p("n")))], targetIndex: 0 },
  { name: "item-last", build: (t) => [ul(li(p("n")), li(t))], targetIndex: 1 },
  { name: "item-mid", build: (t) => [ol(li(p("n")), li(t), li(pa()))], targetIndex: 1 },
  { name: "item-with-child", build: (t) => [ul(li(t, p("child")))], targetIndex: 0 },
  { name: "item-with-sublist", build: (t) => [ul(li(t, ul(li(p("sub")))))], targetIndex: 0 },
  { name: "item-second-para", build: (t) => [ul(li(p("head"), t))], targetIndex: 1 },
  { name: "task-only", build: (t) => [tl(ti(t))], targetIndex: 0 },
  { name: "task-mid", build: (t) => [tl(ti(p("a")), ti(t), ti(p("c")))], targetIndex: 1 },
];

export type BlockKind = { name: string; make: (content: PMNode[]) => PMNode };
export const blockKinds: BlockKind[] = [
  { name: "paragraph", make: (c) => schema.node("paragraph", null, c) },
  { name: "heading2", make: (c) => schema.node("heading", { level: 2 }, c) },
  { name: "para-attrs", make: (c) => schema.node("paragraph", { textAlign: "center", blockId: "blk1", editedBy: "u9", editedByName: "N", editedAt: 7 }, c) },
  { name: "heading-attrs", make: (c) => schema.node("heading", { level: 1, textAlign: "right", blockId: "blk2" }, c) },
];

/** PM document position just inside the n-th textblock. */
export function textblockStart(doc: PMNode, n: number) {
  let found = -1;
  let i = 0;
  doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (node.isTextblock) {
      if (i++ === n) found = pos + 1;
      return false;
    }
    return true;
  });
  return found;
}

export function nativeTextblocks(blocks: Parameters<typeof blocksInOrder>[0]) {
  return blocksInOrder(blocks).filter((b) => b.kind === "text-block");
}

export function insideSurrogate(text: string, offset: number) {
  const c = text.charCodeAt(offset);
  const prev = text.charCodeAt(offset - 1);
  return c >= 0xdc00 && c <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff;
}

/** Flat UTF-16 view of a textblock: atoms are U+FFFC. */
export function flatText(node: PMNode) {
  let s = "";
  node.forEach((child) => (s += child.isText ? child.text : "￼"));
  return s;
}

/** The Y element of the n-th textblock in document order. */
export function yTextblock(doc: Y.Doc, n: number): Y.XmlElement {
  const out: Y.XmlElement[] = [];
  const walk = (el: Y.XmlFragment) =>
    el.toArray().forEach((child) => {
      if (!(child instanceof Y.XmlElement)) return;
      if (child.nodeName === "paragraph" || child.nodeName === "heading") out.push(child);
      else walk(child);
    });
  walk(frag(doc));
  return out[n];
}

let markerSeq = 0;
const nextMarker = () => `①${String.fromCharCode(0x2500 + (markerSeq++ % 0x7f))}`;
const ATOM_KEY: Record<string, string> = { linkChip: "title", mathInline: "latex", pageLink: "title", dateMention: "date", userMention: "name" };

/** One concurrent peer edit in the target paragraph's original Y items. Returns a marker that is visible in toString() iff the edit survived. */
export function peerEditOne(peer: Y.Doc, n: number, r: R, kind: number): { marker: string; what: string } | null {
  const el = yTextblock(peer, n);
  const children = el.toArray();
  const texts = children.map((c, i) => [c, i] as const).filter(([c]) => c instanceof Y.XmlText) as [Y.XmlText, number][];
  const atoms = children.map((c, i) => [c, i] as const).filter(([c]) => c instanceof Y.XmlElement && ATOM_KEY[(c as Y.XmlElement).nodeName]) as [
    Y.XmlElement,
    number,
  ][];
  const marker = nextMarker();
  if (kind === 0 && texts.length) {
    const [t, i] = r.pick(texts);
    const str = (t.toDelta() as { insert: string }[]).map((d) => d.insert).join("");
    let at = r.int(str.length + 1);
    if (insideSurrogate(str, at)) at--;
    t.insert(at, marker);
    return { marker, what: `type ${JSON.stringify(marker)} into child ${i} at ${at}` };
  }
  if (kind === 1 && atoms.length) {
    const [a, i] = r.pick(atoms);
    a.setAttribute(ATOM_KEY[a.nodeName], marker);
    return { marker, what: `set ${a.nodeName}.${ATOM_KEY[a.nodeName]} on child ${i}` };
  }
  if (kind === 2 && texts.length) {
    const [t, i] = r.pick(texts);
    const len = t.length;
    if (!len) return null;
    let from = r.int(len);
    let to = from + 1 + r.int(len - from);
    const str = (t.toDelta() as { insert: string }[]).map((d) => d.insert).join("");
    if (insideSurrogate(str, from)) from--;
    if (insideSurrogate(str, to)) to++;
    t.format(from, to - from, { link: { href: marker, target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null, icon: null } });
    return { marker, what: `link-format child ${i} [${from},${to})` };
  }
  return null;
}

/** Peer edits every original text run and atom of the target (like the PR's peerEdit), returning all markers. */
export function peerEditAll(peer: Y.Doc, n: number, r: R) {
  const el = yTextblock(peer, n);
  const markers: string[] = [];
  peer.transact(() => {
    el.toArray().forEach((c) => {
      const marker = nextMarker();
      if (c instanceof Y.XmlText) {
        const str = (c.toDelta() as { insert: string }[]).map((d) => d.insert).join("");
        let at = r.int(str.length + 1);
        if (insideSurrogate(str, at)) at--;
        c.insert(at, marker);
        markers.push(marker);
      } else if (c instanceof Y.XmlElement && ATOM_KEY[c.nodeName]) {
        c.setAttribute(ATOM_KEY[c.nodeName], marker);
        markers.push(marker);
      }
    });
  });
  return markers;
}

export function surviving(base: Y.Doc, editor: Y.Doc, peer: Y.Doc, markers: readonly string[]) {
  const vector = Y.encodeStateVector(base);
  const deltas = [Y.encodeStateAsUpdate(editor, vector), Y.encodeStateAsUpdate(peer, vector)];
  const out = [deltas, deltas.slice().reverse()].map((order) => {
    const merged = clone(base, 40);
    try {
      for (const u of order) Y.applyUpdate(merged, u);
      const content = frag(merged).toString();
      return markers.filter((m) => content.includes(m));
    } finally {
      merged.destroy();
    }
  });
  return { forward: out[0], reverse: out[1] };
}

export { originalNodes, removedNodes, normalizedWire };

/** Compare original clocks, including characters inside a Yjs string struct. */
export function deletedItemClocks(base: Y.Doc, edited: Y.Doc) {
  const removed: string[] = [];
  for (const [client, structs] of base.store.clients) {
    for (const item of structs) {
      if (item.deleted) continue;
      for (let offset = 0; offset < item.length; offset++) {
        const clock = item.id.clock + offset;
        if (Y.getItem(edited.store, Y.createID(client, clock)).deleted) removed.push(`${client}:${clock}`);
      }
    }
  }
  return removed;
}

/** Key-order-insensitive JSON. */
export function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
