import type { Node as PMNode } from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import * as Y from "yjs";
import * as current from "../../../../packages/document-model/src/index";
import { deleteKey, enter, schema, webPeer, ySyncPluginKey, type FakeView } from "../documentModelHarness";

/*
 * An iPad and a browser, or two iPads, on one page with links, however those are stored. The iPad is the document model
 * with its move tracker, as the app reads and writes a page; the browser is the web's own schema, keys and y-tiptap.
 */

/** The document model's module: this checkout's, or another commit's to compare with. */
export type Model = typeof current;
export { current };

export const HREF = "https://example.com/a";
export const NEW = "https://example.com/new";
const REL = "noopener noreferrer nofollow";
export type Link = Record<string, unknown>;
/** What the editor writes with a link; an old link has only some of it. */
export const inFull = (link: Link): Link => ({ href: "", target: "_blank", rel: REL, class: null, title: null, icon: null, ...link });
export const OLD: Record<string, Link> = {
  four: { href: HREF, target: "_blank", rel: REL, class: null },
  address: { href: HREF },
  titled: { href: HREF, title: "T" },
  untargeted: { href: HREF, target: null, rel: null },
};

export type Part = string | [string, Record<string, unknown>] | { latex: string };
/** Lines of text, text with marks and equations; each text node written in one go, as the server does. */
export function pageOf(lines: Part[][]) {
  const doc = new Y.Doc();
  doc.clientID = 1;
  for (const line of lines) {
    const paragraph = new Y.XmlElement("paragraph");
    doc.getXmlFragment("default").push([paragraph]);
    let text: Y.XmlText | undefined;
    for (const part of line) {
      if (typeof part === "object" && !Array.isArray(part)) {
        const atom = new Y.XmlElement("mathInline");
        paragraph.push([atom]);
        atom.setAttribute("latex", part.latex);
        text = undefined;
        continue;
      }
      if (!text) paragraph.push([(text = new Y.XmlText())]);
      const [content, marks] = Array.isArray(part) ? part : [part, {}];
      text.insert(text.length, content, marks);
    }
  }
  return doc;
}
export function copyOf(source: Y.Doc, clientID: number, gc = true) {
  const doc = new Y.Doc({ gc });
  doc.clientID = clientID;
  doc.getXmlFragment("default");
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
  return doc;
}
const send = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

export type Range = { from: number; to: number };
/** What both kinds of device do with a line, by its number and offsets in its text. An edit that is refused does nothing. */
export interface Device {
  readonly doc: Y.Doc;
  readonly undo: Y.UndoManager;
  lines(): number;
  text(line: number): string;
  /** The first linked stretch of a line. */
  link(line: number): Range | null;
  type(line: number, at: number, text: string, to?: number): unknown;
  enter(line: number, at: number): unknown;
  hardBreak(line: number, at: number): unknown;
  /** Joins `line` with the one after it. */
  join(line: number): unknown;
  /** Makes a paragraph a heading, and a heading a paragraph. */
  heading(line: number): unknown;
  list(line: number): unknown;
  bold(line: number, range: Range): unknown;
  unlink(line: number, range: Range): unknown;
  relink(line: number, range: Range, href: string): unknown;
  retitle(line: number, range: Range): unknown;
  paste(line: number, at: number, text: string, href: string): unknown;
  exchange(server: Y.Doc): void;
}

export class IPad implements Device {
  readonly doc;
  readonly model;
  readonly undo;
  private readonly tracker;
  constructor(source: Y.Doc, clientID: number, version: Model = current) {
    this.doc = copyOf(source, clientID, false);
    this.tracker = new version.MoveTracker(this.doc);
    this.model = version.bindDocument(this.doc.getXmlFragment("default"));
    this.undo = new Y.UndoManager(this.doc.getXmlFragment("default"), { trackedOrigins: new Set([version.DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  }
  private blocks = () => this.model.project().blocks.filter((block) => block.kind === "text-block");
  private at = (line: number, from: number, to = from) => {
    const block = this.blocks()[line]!.ref;
    return { from: { block, offset: from }, to: { block, offset: to } };
  };
  private apply = (intent: current.EditIntent) => this.model.apply(intent, this.model.project().revision).ok;
  lines = () => this.blocks().length;
  text = (line: number) => {
    const { inline } = this.blocks()[line]!;
    return inline.map((part) => (part.kind === "text" ? part.text : "\ufffc")).join("");
  };
  link(line: number) {
    let range: Range | null = null;
    for (const part of this.blocks()[line]!.inline)
      if (part.kind === "text" && part.marks.some(({ type }) => type === "link")) {
        range ??= { from: part.from, to: part.from };
        if (range.to === part.from) range.to = part.to;
      }
    return range;
  }
  type = (line: number, at: number, text: string, to = at) => this.apply({ type: "replaceText", range: this.at(line, at, to), text });
  enter = (line: number, at: number) => this.apply({ type: "splitBlock", ...this.at(line, at).from });
  hardBreak = (line: number, at: number) => this.apply({ type: "insertHardBreak", ...this.at(line, at).from });
  join = (line: number) => this.apply({ type: "joinBlocks", block: this.blocks()[line]!.ref, next: this.blocks()[line + 1]!.ref });
  heading = (line: number) => {
    const { ref, name } = this.blocks()[line]!;
    return this.apply({ type: "setBlockType", block: ref, ...(name === "heading" ? { blockType: "paragraph" } : { blockType: "heading", level: 1 }) });
  };
  list = (line: number) => this.apply({ type: "convertToList", block: this.blocks()[line]!.ref, listType: "bulletList" });
  bold = (line: number, { from, to }: Range) => this.apply({ type: "toggleMark", range: this.at(line, from, to), mark: "bold" });
  private mark = (line: number, { from, to }: Range, attrs?: Record<string, string>) =>
    this.apply({ type: "toggleMark", range: this.at(line, from, to), mark: "link", attrs });
  unlink = (line: number, range: Range) => this.mark(line, range);
  relink = (line: number, range: Range, href: string) => this.mark(line, range, { href });
  retitle = (line: number, range: Range) => this.mark(line, range, { title: "New title" });
  paste = (line: number, at: number, text: string, href: string) => this.type(line, at, text) && this.relink(line, { from: at, to: at + text.length }, href);
  exchange(server: Y.Doc) {
    send(server, this.doc);
    this.tracker.repair(Y.snapshot(server));
    send(this.doc, server);
  }
}

export class Browser implements Device {
  readonly doc;
  readonly undo;
  private readonly view: FakeView;
  constructor(source: Y.Doc, clientID: number) {
    this.doc = copyOf(source, clientID);
    this.view = webPeer(this.doc);
    this.undo = new Y.UndoManager(this.doc.getXmlFragment("default"), { trackedOrigins: new Set([ySyncPluginKey]), captureTimeout: 0 });
  }
  private blocks() {
    const found: { start: number; node: PMNode }[] = [];
    this.view.state.doc.descendants((node, position) => {
      if (node.isTextblock) found.push({ start: position + 1, node });
      return !node.isTextblock;
    });
    return found;
  }
  private do(edit: (tr: Transaction) => unknown) {
    const { tr } = this.view.state;
    edit(tr);
    this.view.dispatch(tr);
  }
  private in = (line: number, { from, to }: Range) => {
    const { start } = this.blocks()[line]!;
    return [start + from, start + to] as const;
  };
  lines = () => this.blocks().length;
  text(line: number) {
    const { node } = this.blocks()[line]!;
    return node.textBetween(0, node.content.size, "", "\ufffc");
  }
  link(line: number) {
    let range: Range | null = null as Range | null;
    this.blocks()[line]!.node.forEach((node, offset) => {
      if (!node.isText || !node.marks.some(({ type }) => type.name === "link")) return;
      range ??= { from: offset, to: offset };
      if (range.to === offset) range.to = offset + node.nodeSize;
    });
    return range;
  }
  type = (line: number, at: number, text: string, to = at) => {
    const [from, end] = this.in(line, { from: at, to });
    this.do((tr) => tr.insertText(text, from, end));
  };
  enter(line: number, at: number) {
    const tr = enter(this.view.state, this.in(line, { from: at, to: at })[0]);
    if (tr) this.view.dispatch(tr);
  }
  hardBreak = (line: number, at: number) => this.do((tr) => tr.insert(this.in(line, { from: at, to: at })[0], schema.nodes.hardBreak!.create()));
  join = (line: number) => deleteKey(this.view, "Backspace", this.blocks()[line + 1]!.start);
  heading(line: number) {
    const { start, node } = this.blocks()[line]!;
    this.do((tr) => tr.setBlockType(start, start, node.type.name === "heading" ? schema.nodes.paragraph! : schema.nodes.heading!, { ...node.attrs, level: 1 }));
  }
  // The harness has no list command: only an iPad makes lists.
  list = () => {};
  bold = (line: number, range: Range) => {
    const [from, to] = this.in(line, range);
    const { bold } = schema.marks;
    this.do((tr) => (tr.doc.rangeHasMark(from, to, bold!) ? tr.removeMark(from, to, bold) : tr.addMark(from, to, bold!.create())));
  };
  unlink = (line: number, range: Range) => this.do((tr) => tr.removeMark(...this.in(line, range), schema.marks.link));
  private mark = (line: number, range: Range, attrs: Link) => {
    const [from, to] = this.in(line, range);
    this.do((tr) => tr.removeMark(from, to, schema.marks.link).addMark(from, to, schema.marks.link!.create(attrs)));
  };
  relink = (line: number, range: Range, href: string) => this.mark(line, range, { href });
  retitle = (line: number, range: Range) => {
    const { marks } = this.view.state.doc.nodeAt(this.in(line, range)[0])!;
    this.mark(line, range, { ...marks.find(({ type }) => type.name === "link")!.attrs, title: "New title" });
  };
  paste = (line: number, at: number, text: string, href: string) =>
    this.do((tr) => tr.insert(this.in(line, { from: at, to: at })[0], schema.text(text, [schema.marks.link!.create({ href })])));
  exchange(server: Y.Doc) {
    send(this.doc, server);
    send(server, this.doc);
  }
}

/** A character of the page as a reader sees it: the character and its link, "" without one; lines end with "\n". */
export type Seen = [character: string, link: string][];
export function read(doc: Y.Doc): Seen {
  const seen: Seen = [];
  const inline = (block: Y.XmlElement) => {
    for (const child of block.toArray()) {
      if (!(child instanceof Y.XmlText)) {
        seen.push(["\u25a1", ""]);
        continue;
      }
      for (const { insert, attributes } of child.toDelta() as { insert: string; attributes?: { link?: Link } }[]) {
        const { href, target, rel, title, icon } = attributes?.link ? inFull(attributes.link) : {};
        const link = attributes?.link
          ? [href, target === "_blank" ? "" : `target=${target}`, rel === REL ? "" : `rel=${rel}`, title ?? "", icon ?? ""].join(" ")
          : "";
        for (const character of insert) seen.push([character, link.trimEnd()]);
      }
    }
    seen.push(["\n", ""]);
  };
  const walk = (parent: Y.XmlFragment | Y.XmlElement) => {
    for (const child of parent.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName !== "paragraph" && child.nodeName !== "heading") walk(child);
      else {
        if (child.nodeName === "heading") seen.push(["#", ""], [" ", ""]);
        inline(child);
      }
    }
  };
  walk(doc.getXmlFragment("default"));
  return seen;
}
/** The page's lines, linked text in brackets, for messages and expectations. */
export function show(seen: Seen) {
  let text = "";
  let open = "";
  for (const [character, link] of seen) {
    if (link !== open) text += `${open ? "]" : ""}${link ? "[" : ""}`;
    open = link;
    text += character;
  }
  return text.split("\n").slice(0, -1);
}
/** The links of the page as they are stored, one for each stretch of text. */
export const storedLinks = (doc: Y.Doc) => {
  const walk = (type: unknown): Link[] =>
    type instanceof Y.XmlText
      ? (type.toDelta() as { attributes?: { link?: Link } }[]).flatMap(({ attributes }) => (attributes?.link ? [attributes.link] : []))
      : (type as Y.XmlElement).toArray().flatMap(walk);
  return walk(doc.getXmlFragment("default"));
};
/** Everybody has everything, and sees the same. */
export function settle(server: Y.Doc, devices: Device[]) {
  for (let round = 0; round < 4; round++) for (const device of devices) device.exchange(server);
  const seen = JSON.stringify(read(server));
  for (const { doc } of devices) if (JSON.stringify(read(doc)) !== seen) throw new Error("The devices end differently");
}
