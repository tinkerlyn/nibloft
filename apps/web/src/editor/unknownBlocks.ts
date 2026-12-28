import { useSyncExternalStore } from "react";
import { Extension, Node, type JSONContent } from "@tiptap/core";
import { Fragment, type DOMOutputSpec, type Node as PMNode, type NodeType, type Schema } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { initProseMirrorDoc, ySyncPluginKey, type ProsemirrorBinding, type RelativeSelection } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { randomId } from "../lib/browser";
import { ReactNodeViewRenderer } from "./nodeView";
import { UnknownBlockView } from "./UnknownBlockView";

/**
 * Blocks that a page holds and this editor has no code for: those of a plugin that was removed, that can't be read, or
 * that came after this tab was opened, and those of a newer version of Nibloft. Left to itself, the binding between Yjs
 * and the editor deletes them from the page, for everyone. Here each gets a stand-in under its own name, which keeps
 * whatever the block holds and is shown as a placeholder. A person can still move or delete it.
 *
 * Anyone who can edit a page chooses the names in it, and the binding writes a node under the name of its type, so a
 * stand-in can't have another. Hence `mayStandIn`, a required attribute that keeps it from ever being filled in
 * (`unknownNodes`), and a list for each page of its own (`meet`): a page can't change another one.
 */
export interface UnknownBlock {
  name: string;
  /** Within a line of text. */
  inline: boolean;
}

/**
 * Those met in each page, by its id: what one page holds must not change the editor of another. Kept while the tab is
 * open, so that a block that was cut can be pasted back later. An editor can't change its blocks: it is made again when
 * one is added (`useSharedEditor`).
 */
const met = new Map<string, readonly UnknownBlock[]>();
const NONE: readonly UnknownBlock[] = [];
const listeners = new Set<() => void>();
export const unknownBlocksMet = (page: string) => met.get(page) ?? NONE;

function meet(page: string, found: UnknownBlock[]) {
  const before = unknownBlocksMet(page);
  const added = found.filter(({ name }) => !before.some((block) => block.name === name));
  if (added.length) met.set(page, [...before, ...added]);
  return !!added.length;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useUnknownBlocks = (page: string) => useSyncExternalStore(subscribe, () => unknownBlocksMet(page));

/** More kinds than any page has. Each makes the schema larger. */
const MOST = 100;

/**
 * Whether a block can have a stand-in under its name: a plain word that means nothing to the editor yet. In a schema a
 * name can also stand for a group ("inline", in what a paragraph holds), clash with formatting ("bold") or come before
 * all others (digits), and Tiptap keeps extensions (`taken`) and what draws them by name.
 */
function mayStandIn(name: string, schema: Schema, taken: ReadonlySet<string>): boolean {
  return (
    /^[a-z][\w-]{0,99}$/i.test(name) &&
    !(name in {}) &&
    !schema.nodes[name] &&
    !schema.marks[name] &&
    !taken.has(name) &&
    !Object.values(schema.nodes).some(({ spec }) => spec.group?.split(" ").includes(name))
  );
}

type YNode = ReturnType<Y.XmlFragment["toArray"]>[number];

/** Whether what a block holds is a line of text. `parent` is undefined, or a stand-in, where only the content can tell. */
const isLine = (parent: NodeType | undefined, names: (string | null)[], schema: Schema) =>
  parent && !parent.spec.unknown ? parent.inlineContent : names.some((name) => name === null || !!schema.nodes[name]?.isInline);

/** How deep and how large (values, and characters of text) what a block says of itself may be. The server takes 5 MB. */
const DEEPEST = 50;
const LARGEST = 5_000_000;

/**
 * Whether a value is what JSON can say, and not too much of it: a stand-in compares, copies and writes back what it
 * can't know. A client can also store shared types here, which lead back to the whole document.
 */
function isPlain(value: unknown): boolean {
  let size = 0;
  const check = (value: unknown, depth: number): boolean => {
    size += typeof value === "string" ? value.length + 1 : 1;
    if (size > LARGEST || depth > DEEPEST) return false;
    if (value === null || value === undefined || typeof value === "string" || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    // A copy would have null in its place there. Elsewhere it is the same as nothing.
    if (Array.isArray(value)) return value.every((item) => item !== undefined && check(item, depth + 1));
    if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
    return Object.entries(value).every(([key, item]) => ((size += key.length), check(item, depth + 1)));
  };
  return check(value, 0);
}
const holdsType = (attrs: object) => Object.values(attrs).some((value) => value instanceof Y.AbstractType);

/** The kinds of block in a page that the schema doesn't know, and whether one says something of itself that can't be kept. */
function unknownIn(top: YNode[], schema: Schema) {
  const found = new Map<string, UnknownBlock & { plain: boolean }>();
  const walk = (nodes: YNode[], parent: NodeType | undefined) => {
    const names = nodes.map((node) => (node instanceof Y.XmlElement ? node.nodeName : null));
    const inline = isLine(parent, names, schema);
    nodes.forEach((node, i) => {
      const name = names[i]!;
      if (!(node instanceof Y.XmlElement)) return;
      if (!schema.nodes[name]) {
        const block = found.get(name) ?? { name, inline, plain: true };
        block.plain &&= isPlain(node.getAttributes());
        found.set(name, block);
      }
      walk(node.toArray(), schema.nodes[name]);
    });
  };
  walk(top, schema.topNodeType);
  return [...found.values()];
}

/** What an editor knows without stand-ins: its schema and the names of its extensions. */
export interface Known {
  schema: Schema;
  taken: ReadonlySet<string>;
}

/** Notes the blocks that can have a stand-in. `all`: that is every one of them. */
function meetIn(page: string, top: YNode[], { schema, taken }: Known) {
  const found = unknownIn(top, schema);
  const able = found.filter(({ name, plain }) => plain && mayStandIn(name, schema, taken)).map(({ name, inline }) => ({ name, inline }));
  const fits = new Set([...unknownBlocksMet(page), ...able].map(({ name }) => name)).size <= MOST;
  return { found: found.length, all: fits && able.length === found.length, added: fits && meet(page, able) };
}

/**
 * Looks through a page before its editor is made, so that one that is already there needs no second editor. Tells nobody:
 * it runs while a component is being drawn, and changes nothing when it runs again.
 */
export function lookThrough(page: string, doc: Y.Doc, known: Known) {
  try {
    meetIn(page, doc.getXmlFragment("default").toArray(), known);
  } catch {
    // Too deep to look through. The editor finds out the same, and leaves the page alone (keepUnknown).
  }
}

/** Copies made in this tab are trusted to be what they say; HTML from elsewhere isn't. */
let copyMark: string | undefined;
const copiedHere = () => (copyMark ??= randomId());

/** The HTML of a placeholder, with all that the block holds. */
function placeholder(name: string, inline: boolean, { blockId: _, ...attrs }: Record<string, unknown>, content?: JSONContent[]): DOMOutputSpec {
  // As with every block, a copy doesn't carry the id that links point at.
  return [
    inline ? "span" : "div",
    {
      "data-unknown-block": name,
      "data-copied": copiedHere(),
      "data-block": JSON.stringify({ attrs, content } satisfies Copied),
      // Read by an editor that knows the plugin.
      ...(name.startsWith("plugin_") && typeof attrs.data === "string" ? { "data-plugin-block": name, "data-data": attrs.data } : {}),
    },
  ];
}

interface Copied {
  attrs: Record<string, unknown>;
  content?: JSONContent[];
}
function copied(el: HTMLElement): Copied {
  try {
    return JSON.parse(el.dataset.block ?? "") as Copied;
  } catch {
    return { attrs: {} };
  }
}

/** What the stand-ins and the placeholders of a page that isn't edited have in common. */
const standIn = (name: string, inline: boolean) =>
  Node.create<{ live: boolean }>({
    name,
    group: inline ? "inline" : "block",
    inline,
    atom: true,
    isolating: true,
    draggable: true,
    selectable: true,
    addNodeView: () => {
      const draw = ReactNodeViewRenderer(UnknownBlockView, inline ? { as: "span" } : undefined);
      // Without a place for its content, which would be drawn there and could be picked and changed.
      return (props) => Object.defineProperty(draw(props), "contentDOM", { value: null });
    },
  });

/** The stand-ins in a page being edited, whose plugins may come back. */
export function unknownNodes(blocks: readonly UnknownBlock[]) {
  return blocks.map(({ name, inline }) =>
    standIn(name, inline).extend({
      // Never edited, and what it holds is taken as it comes: see acceptAnything.
      content: "block*",
      // Never set. What needs an attribute is never made to fill a place, as the first kind of block otherwise is.
      addAttributes: () => ({ standIn: { isRequired: true } }),
      parseHTML: () => [
        {
          tag: `[data-unknown-block][data-copied="${copiedHere()}"]`,
          getAttrs: (el) => ((el as HTMLElement).dataset.unknownBlock === name ? copied(el as HTMLElement).attrs : false),
          getContent: (el, schema) => schema.nodeFromJSON({ type: name, content: copied(el as HTMLElement).content }).content,
        },
        // Copied where the plugin is there.
        {
          tag: "div[data-plugin-block]",
          getAttrs: (el) => ((el as HTMLElement).dataset.pluginBlock === name ? { data: (el as HTMLElement).dataset.data ?? "{}" } : false),
        },
      ],
      renderHTML: ({ node }) => placeholder(name, inline, node.attrs, (node.toJSON() as JSONContent).content),
      extendNodeSchema: (extension) => (extension.name === name ? { unknown: true } : {}),
      addOptions: () => ({ live: true }),
    }),
  );
}

/** The placeholders in a page that isn't edited, always the same two: nothing is written back, so names stay data. */
export const placeholderNodes = [false, true].map((inline) =>
  standIn(inline ? "unknownInline" : "unknownBlock", inline).extend({
    addAttributes: () => ({ name: { isRequired: true }, attrs: { default: {} }, content: { default: undefined } }),
    renderHTML: ({ node: { attrs } }) => placeholder(attrs.name as string, inline, attrs.attrs as Copied["attrs"], attrs.content as Copied["content"]),
    addOptions: () => ({ live: false }),
  }),
);

/** Content to show without editing, for a schema with `placeholderNodes`: it takes nothing unknown, and would show none of it. */
export function withPlaceholders(content: JSONContent, schema: Schema): JSONContent {
  const walk = (parent: JSONContent, type: NodeType | undefined): JSONContent => {
    if (!parent.content) return parent;
    const inline = isLine(
      type,
      parent.content.map((node) => (node.type === "text" ? null : (node.type ?? ""))),
      schema,
    );
    return {
      ...parent,
      content: parent.content.map((node) => {
        const own = schema.nodes[node.type ?? ""];
        // A page can hold a block that calls itself one of the placeholders.
        if (!own || own.name === "unknownBlock" || own.name === "unknownInline")
          return { type: inline ? "unknownInline" : "unknownBlock", attrs: { name: node.type ?? "", attrs: node.attrs ?? {}, content: node.content } };
        // Unknown formatting has no placeholder: its text is shown without it.
        return walk(node.marks ? { ...node, marks: node.marks.filter((mark) => schema.marks[mark.type]) } : node, own);
      }),
    };
  };
  return walk(content, schema.topNodeType);
}

/**
 * A stand-in keeps every attribute and any content: what they are can't be known. A block with a shared type for an
 * attribute is refused, whichever it is: comparing or drawing it would never end.
 */
export function acceptAnything(schema: Schema) {
  for (const type of Object.values(schema.nodes)) {
    const refuse = () => {
      throw new RangeError(`An attribute of ${type.name} can't be read`);
    };
    if (type.spec.unknown) {
      Object.assign(type, {
        computeAttrs: (attrs: PMNode["attrs"] | null) => (isPlain({ ...attrs }) ? { blockId: null, ...attrs } : refuse()),
        checkAttrs: () => {},
        validContent: () => true,
        checkContent: () => {},
      });
    } else {
      const { computeAttrs } = type as unknown as { computeAttrs: (attrs: PMNode["attrs"] | null) => PMNode["attrs"] };
      Object.assign(type, { computeAttrs: (attrs: PMNode["attrs"] | null) => (attrs && holdsType(attrs) ? refuse() : computeAttrs.call(type, attrs)) });
    }
  }
}

export const AcceptUnknownBlocks = Extension.create({
  name: "acceptUnknownBlocks",
  onBeforeCreate() {
    acceptAnything(this.editor.schema);
  },
});

/**
 * What the schema doesn't know and has no stand-in for: text with formatting or an object, all of which the binding would
 * delete, and attributes that can't be read.
 */
function holdsUnreadable(nodes: YNode[], schema: Schema): boolean {
  return nodes.some((node) => {
    if (node instanceof Y.XmlElement) {
      const attrs = node.getAttributes();
      return holdsType(attrs) || (!!schema.nodes[node.nodeName]?.spec.unknown && !isPlain(attrs)) || holdsUnreadable(node.toArray(), schema);
    }
    if (!(node instanceof Y.XmlText)) return true;
    // A mark that can overlap itself is stored as "name--hash".
    return (node.toDelta() as { insert: unknown; attributes?: object }[]).some(
      ({ insert, attributes }) => typeof insert !== "string" || Object.keys(attributes ?? {}).some((mark) => !schema.marks[mark.replace(/--[\w+/=]{8}$/, "")]),
    );
  });
}

/** All that the blocks with a stand-in hold, to compare. Pieces of text side by side count as one, as the binding joins them. */
function heldByStandIns(top: YNode[], schema: Schema): string[] {
  const read = (nodes: YNode[]) => {
    const out: unknown[] = [];
    for (const node of nodes) {
      if (node instanceof Y.XmlElement)
        out.push([node.nodeName, Object.entries(node.getAttributes()).sort(([a], [b]) => (a < b ? -1 : 1)), read(node.toArray())]);
      else
        for (const { insert, attributes } of (node as Y.XmlText).toDelta() as { insert: string; attributes?: object }[]) {
          const marks = JSON.stringify(Object.entries(attributes ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
          const last = out.at(-1) as { text: string; marks: string } | undefined;
          if (last && last.marks === marks) last.text += insert;
          else out.push({ text: insert, marks });
        }
    }
    return out;
  };
  return top.flatMap((node) => {
    if (!(node instanceof Y.XmlElement)) return [];
    return schema.nodes[node.nodeName]?.spec.unknown ? [JSON.stringify(read([node]))] : heldByStandIns(node.toArray(), schema);
  });
}

/** Whether the binding's own way with content that doesn't fit would cost the page something unknown: tried on a copy. */
function wouldLoseUnknown(fragment: Y.XmlFragment, schema: Schema): boolean {
  if (holdsUnreadable(fragment.toArray(), schema)) return true;
  const before = heldByStandIns(fragment.toArray(), schema);
  if (!before.length) return false;
  const copy = new Y.Doc();
  try {
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(fragment.doc!));
    const tried = copy.getXmlFragment("default");
    const { doc } = initProseMirrorDoc(tried, schema);
    return JSON.stringify(heldByStandIns(tried.toArray(), schema)) !== JSON.stringify(before) || !doc.type.validContent(doc.content);
  } finally {
    copy.destroy();
  }
}

/** Whether HTML being pasted has a block that this editor will leave out. */
export function losesBlock(html: string, schema: Schema): boolean {
  if (!/data-(unknown|plugin)-block/.test(html)) return false;
  const blocks = new DOMParser().parseFromString(html, "text/html").querySelectorAll<HTMLElement>("[data-unknown-block], [data-plugin-block]");
  return [...blocks].some(({ dataset }) => {
    const here = dataset.copied === copiedHere() && schema.nodes[dataset.unknownBlock ?? ""]?.spec.unknown;
    return !here && !schema.nodes[dataset.pluginBlock ?? ""];
  });
}

/** The parts of the binding used here that its types keep private. unknownBlocks.test.ts fails when they change. */
type Binding = Omit<ProsemirrorBinding, "reportInvalidContent" | "deferTextMerge"> & {
  reportInvalidContent?: unknown;
  deferTextMerge?: unknown;
  projectionError: Error | null;
  createDocumentContent: () => unknown;
};

/** Where the cursor was before a change that the editor could not show: an editor that takes no typing loses it. */
const cursorBefore = new WeakMap<object, RelativeSelection & { focused: boolean }>();
export const cursorBeforePause = (binding: ProsemirrorBinding) => (binding.invalidContentError ? cursorBefore.get(binding) : undefined);

export interface KeepUnknown {
  /** The page's id. */
  page: string;
  onStuck?: (stuck: boolean) => void;
  /** Something being pasted has no place here. */
  onLost?: () => void;
  /** The names of the editor's extensions. */
  taken?: ReadonlySet<string>;
}

/**
 * Keeps the binding from deleting what the editor doesn't know. With `onInvalidContent` set, the binding leaves content
 * that doesn't fit in the page and takes no typing. That is right for an unknown block, for the moment until the editor
 * is made again with its stand-in (`meet`), and for what can't have one (`onStuck`): unknown formatting, or a block whose
 * name or attributes can't be used. Anything else that doesn't fit is ordinary (a list left empty by two people, a page
 * emptied by undo): the binding then tidies up as it always does.
 * Must come before the sync plugin, which draws the page as soon as its view is made.
 */
export function keepUnknown({ page, onStuck = () => {}, onLost = () => {}, taken = new Set() }: KeepUnknown): Plugin {
  return new Plugin({
    props: {
      transformPastedHTML(html, view) {
        if (losesBlock(html, view.state.schema)) onLost();
        return html;
      },
    },
    view: (view) => {
      const { state } = view;
      const sync = ySyncPluginKey.getState(state);
      if (!sync) return {};
      const { schema } = state;
      const binding = sync.binding as unknown as Binding;
      const { reportInvalidContent, deferTextMerge, createDocumentContent } = binding;
      let stuck = false;
      const setStuck = (value: boolean) => {
        if (stuck !== value) onStuck((stuck = value));
      };
      const create = () => {
        const content = createDocumentContent.call(binding);
        if (!binding.projectionError) {
          setStuck(false);
          return content;
        }
        const { found, all, added } = meetIn(page, binding.type.toArray(), { schema, taken });
        if (found || wouldLoseUnknown(binding.type, schema)) {
          const cursor = binding.beforeTransactionSelection;
          if (cursor) cursorBefore.set(binding, { ...cursor, focused: view.hasFocus() });
          // Those that can have a stand-in are still shown beside one that can't.
          setStuck(!found || !all);
          if (added) for (const listener of listeners) listener();
          return content;
        }
        setStuck(false);
        Object.assign(binding, { reportInvalidContent: undefined, deferTextMerge: undefined });
        try {
          return createDocumentContent.call(binding);
        } finally {
          Object.assign(binding, { reportInvalidContent, deferTextMerge });
        }
      };
      binding.createDocumentContent = () => {
        try {
          return create();
        } catch (error) {
          // Nothing an editor writes: text outside of any block, or blocks in one another without end.
          binding.projectionError = error instanceof Error ? error : new Error(String(error));
          setStuck(true);
          return Fragment.empty;
        }
      };
      return { destroy: () => setStuck(false) };
    },
  });
}
