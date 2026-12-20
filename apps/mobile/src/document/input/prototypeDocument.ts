import * as Y from "yjs";
import { bindDocument, DOCUMENT_FIELD, type DocumentBinding } from "../../reuse/document";
import { bytesToBase64 } from "../../reuse/surface";
import { createEditingContext, type EditingContext } from "../edit/context";
import { DocumentController } from "../edit/controller";
import { blockText, isAtom, scalarBoundary, validText, type Block, type Delivery, type Point, type Snapshot, type Span } from "./protocol";

/** Document content as the web's editor stores it: TipTap's JSON. */
export interface ContentNode {
  readonly type: string;
  readonly attrs?: Readonly<Record<string, string | number | boolean | null>>;
  readonly content?: readonly ContentNode[];
  readonly text?: string;
  readonly marks?: readonly { readonly type: string; readonly attrs?: Readonly<Record<string, string | number | boolean | null>> }[];
}

/** Attributes the web's mark extensions store with their defaults. */
const markDefaults: Record<string, Record<string, string | null>> = {
  link: { target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null, icon: null },
};

/**
 * Writes content into a Yjs body the way the web's collaboration binding stores it: an element per node with its
 * non-null attributes, one text type per run of adjacent text nodes, and each mark as a format attribute named after
 * the mark. Only for marks that exclude themselves, which the web stores under their plain name. This plays the web
 * peer for the prototype and the tests; the app never writes a body this way.
 */
export function writeContent(parent: Y.XmlFragment | Y.XmlElement, nodes: readonly ContentNode[]) {
  const children: (Y.XmlElement | Y.XmlText)[] = [];
  const runs = new Map<Y.XmlText, [string, Record<string, unknown>][]>();
  const nested = new Map<Y.XmlElement, readonly ContentNode[]>();
  let text: Y.XmlText | null = null;
  for (const node of nodes) {
    if (node.type === "text") {
      if (!text) {
        children.push((text = new Y.XmlText()));
        runs.set(text, []);
      }
      const attributes = Object.fromEntries((node.marks ?? []).map((mark) => [mark.type, { ...markDefaults[mark.type], ...mark.attrs }]));
      runs.get(text)!.push([node.text ?? "", attributes]);
      continue;
    }
    text = null;
    const element = new Y.XmlElement(node.type);
    for (const [key, value] of Object.entries(node.attrs ?? {})) if (value !== null) element.setAttribute(key, value as string);
    if (node.content?.length) nested.set(element, node.content);
    children.push(element);
  }
  // Children are written once their parent is in the document, so nothing reads a type that is not.
  if (children.length) parent.insert(parent.length, children);
  for (const [type, list] of runs) {
    let offset = 0;
    for (const [value, attributes] of list) {
      type.insert(offset, value, attributes);
      offset += value.length;
    }
  }
  for (const [element, inner] of nested) writeContent(element, inner);
}

/** Shorthands for the prototype's content. `id` is the web's `blockId`, which the checks use to find a block again. */
export const content = {
  text: (text: string, ...marks: (string | { type: string; attrs?: Record<string, string | null> })[]): ContentNode => ({
    type: "text",
    text,
    ...(marks.length ? { marks: marks.map((mark) => (typeof mark === "string" ? { type: mark } : mark)) } : {}),
  }),
  paragraph: (id: string | null, ...inline: (ContentNode | string)[]): ContentNode => ({
    type: "paragraph",
    ...(id ? { attrs: { blockId: id } } : {}),
    content: inline.map((part) => (typeof part === "string" ? content.text(part) : part)).filter((part) => part.type !== "text" || part.text),
  }),
  heading: (id: string, level: 1 | 2 | 3, text: string): ContentNode => ({ type: "heading", attrs: { blockId: id, level }, content: [content.text(text)] }),
  node: (type: string, attrs: ContentNode["attrs"] = {}, ...children: ContentNode[]): ContentNode => ({
    type,
    attrs,
    ...(children.length ? { content: children } : {}),
  }),
};

const SYNC = Symbol("Prototype sync");
const REMOTE = Symbol("Prototype remote peer");

/**
 * The prototype's Document: an in-memory Yjs document edited through the real model and controller, kept in sync with a
 * second in-memory peer whose edits arrive as Yjs updates, as a collaborator's would.
 */
export class PrototypeDocument {
  readonly peer = new Y.Doc();
  readonly context: EditingContext;
  readonly controller: DocumentController;
  private readonly peerBinding: DocumentBinding;
  private readonly found = new Map<string, Y.XmlElement>();
  private held: Uint8Array[] | undefined;
  private readonly release: (() => void)[] = [];

  constructor(body: readonly ContentNode[], send: (delivery: Delivery) => void) {
    // The web peer writes the content; this device loads it as an update, as it would from the server.
    const doc = new Y.Doc();
    const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
    const peerFragment = this.peer.getXmlFragment(DOCUMENT_FIELD);
    this.peer.transact(() => writeContent(peerFragment, body), REMOTE);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(this.peer), REMOTE);
    // The peer's edits reach this device at once. This device's edits reach the peer just before the peer edits, so
    // that typing here is not slowed by keeping a second projection current; the peer gets only released updates.
    const fromPeer = (update: Uint8Array, origin: unknown) => {
      if (origin === SYNC) return;
      if (this.held) this.held.push(update);
      else Y.applyUpdate(this.doc, update, REMOTE);
    };
    this.peer.on("update", fromPeer);
    this.release.push(() => this.peer.off("update", fromPeer));
    this.context = createEditingContext(fragment);
    // A refused undo step rebuilds the editing document; the one it replaced is no longer used.
    this.release.push(this.context.onReplace((previous) => previous.destroy()));
    this.peerBinding = bindDocument(peerFragment);
    this.controller = new DocumentController(this.context, { send });
  }

  /** The editing document: the context's current one. */
  get doc() {
    return this.context.doc;
  }

  get readOnly() {
    return this.controller.readOnly;
  }

  set readOnly(value: boolean) {
    this.controller.readOnly = value;
  }

  /** The display the view should show. */
  project(): Snapshot {
    return { revision: this.controller.revision, blocks: this.controller.blocks() };
  }

  /** The display ref of the first block whose `blockId` is `name`; a display ref names itself. */
  ref(name: string): string | undefined {
    if (this.controller.entry(name)) return name;
    let element = this.found.get(name);
    if (!element || element._item?.deleted || element.getAttribute("blockId") !== name || !attached(element, this.doc)) {
      element = find(this.doc.getXmlFragment(DOCUMENT_FIELD), name);
      if (element) this.found.set(name, element);
      else this.found.delete(name);
    }
    return element && bytesToBase64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(element, element.length)));
  }

  block(name: string): Block | undefined {
    const ref = this.ref(name);
    return ref === undefined ? undefined : this.controller.entry(ref)?.block;
  }

  /** The display block after the named one. */
  after(name: string): Block | undefined {
    const ref = this.ref(name);
    return ref === undefined ? undefined : this.controller.neighbor(ref, 1)?.block;
  }

  /** A collaborator replaces text in the named block, or in a display block by ref; the change arrives as an update. */
  remoteText(name: string, range: Span, text: string): boolean {
    const ref = this.ref(name) ?? name;
    const block = this.controller.entry(ref)?.block;
    if (!block || isAtom(block) || !validText(text)) return false;
    this.syncPeer();
    // Refs name the same element on every peer.
    const result = this.peerBinding.apply(
      { type: "replaceText", range: { from: { block: ref, offset: range.from }, to: { block: ref, offset: range.to } }, text },
      this.peerBinding.project().revision,
    );
    return result.ok;
  }

  /**
   * A collaborator's edit made now and delivered later, when the returned function runs: the update a collaborator's
   * device would send, so that delivering it costs this device only what applying a received update costs.
   */
  prepareRemote(name: string, range: Span, text: string): () => void {
    const held: Uint8Array[] = [];
    this.held = held;
    let made: boolean;
    try {
      made = this.remoteText(name, range, text);
    } finally {
      this.held = undefined;
    }
    if (!made) throw new Error("The peer's model refused the prepared remote edit");
    return () => {
      for (const update of held.splice(0)) Y.applyUpdate(this.doc, update, REMOTE);
    };
  }

  /** Brings the peer up to date with what this device released. */
  syncPeer() {
    Y.applyUpdate(this.peer, this.context.encodeReleased(Y.encodeStateVector(this.peer)), SYNC);
  }

  /** The Debug buttons' collaborator: a short insertion before, inside or after the block holding the caret. */
  scriptedRemote(point: Point | undefined, where: "before" | "inside" | "after") {
    const blocks = this.controller.blocks();
    const current = Math.max(
      0,
      blocks.findIndex((block) => block.ref === point?.block),
    );
    const reference = point?.block === blocks[current]?.ref ? point : undefined;
    const nearby = where === "before" ? blocks.slice(0, current).reverse() : blocks.slice(current + 1);
    const candidates = (where === "inside" ? [blocks[current]] : nearby).filter((block) => block && !isAtom(block) && !block.protected?.length);
    for (const target of candidates.slice(0, 20)) {
      const text = blockText(target);
      let offset = where === "before" ? 0 : where === "after" ? text.length : Math.min(reference?.offset ?? 0, text.length);
      if (!scalarBoundary(text, offset)) offset--;
      if (this.remoteText(target.ref, { from: offset, to: offset }, "⟦remote⟧")) return true;
    }
    return false;
  }

  destroy() {
    this.controller.destroy();
    this.peerBinding.destroy();
    for (const release of this.release.splice(0)) release();
    const doc = this.doc;
    this.context.destroy();
    doc.destroy();
    this.peer.destroy();
  }
}

function attached(element: Y.XmlElement, doc: Y.Doc) {
  let type: Y.AbstractType<unknown> | null = element as unknown as Y.AbstractType<unknown>;
  while (type?._item) {
    if (type._item.deleted) return false;
    type = type._item.parent as Y.AbstractType<unknown> | null;
  }
  return type === (doc.getXmlFragment(DOCUMENT_FIELD) as unknown);
}

function find(parent: Y.XmlFragment | Y.XmlElement, name: string): Y.XmlElement | undefined {
  for (const child of parent.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    if (child.getAttribute("blockId") === name) return child;
    const inner = find(child, name);
    if (inner) return inner;
  }
}
