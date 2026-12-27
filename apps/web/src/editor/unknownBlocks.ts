import { useSyncExternalStore } from "react";
import { Extension, Node, type JSONContent } from "@tiptap/core";
import type { DOMOutputSpec, Node as PMNode, NodeType, Schema } from "@tiptap/pm/model";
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
 * (`unknownNodes`), and a list for each document of its own (`meet`): a page can't change another one.
 */
export interface UnknownBlock {
  name: string;
  /** Within a line of text. */
  inline: boolean;
}

/**
 * Those met in each document: what one page holds must not change the editor of another. An editor can't change its
 * blocks: it is made again when one is added (usePluginSchema). Not React state: a page that is there at once is drawn,
 * and its blocks met, while its component is still rendering, and useEditor would miss that change.
 */
const met = new WeakMap<Y.Doc, readonly UnknownBlock[]>();
const NONE: readonly UnknownBlock[] = [];
const listeners = new Set<() => void>();
export const unknownBlocksMet = (doc: Y.Doc) => met.get(doc) ?? NONE;

function meet(doc: Y.Doc, found: UnknownBlock[]) {
  const before = unknownBlocksMet(doc);
  const added = found.filter(({ name }) => !before.some((block) => block.name === name));
  if (!added.length) return;
  met.set(doc, [...before, ...added]);
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useUnknownBlocks = (doc: Y.Doc) => useSyncExternalStore(subscribe, () => unknownBlocksMet(doc));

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

/** The kinds of block in a page that the schema doesn't know. */
function unknownIn(top: YNode[], schema: Schema): UnknownBlock[] {
  const found = new Map<string, UnknownBlock>();
  const walk = (nodes: YNode[], parent: NodeType | undefined) => {
    const names = nodes.map((node) => (node instanceof Y.XmlElement ? node.nodeName : null));
    const inline = isLine(parent, names, schema);
    nodes.forEach((node, i) => {
      const name = names[i]!;
      if (!(node instanceof Y.XmlElement)) return;
      if (!schema.nodes[name] && !found.has(name)) found.set(name, { name, inline });
      walk(node.toArray(), schema.nodes[name]);
    });
  };
  walk(top, schema.topNodeType);
  return [...found.values()];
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
        if (!own) return { type: inline ? "unknownInline" : "unknownBlock", attrs: { name: node.type ?? "", attrs: node.attrs ?? {}, content: node.content } };
        // Unknown formatting has no placeholder: its text is shown without it.
        return walk(node.marks ? { ...node, marks: node.marks.filter((mark) => schema.marks[mark.type]) } : node, own);
      }),
    };
  };
  return walk(content, schema.topNodeType);
}

/** A stand-in keeps every attribute and any content: what they are can't be known. */
export function acceptAnything(schema: Schema) {
  for (const type of Object.values(schema.nodes)) {
    if (!type.spec.unknown) continue;
    Object.assign(type, {
      computeAttrs: (attrs: PMNode["attrs"] | null) => ({ blockId: null, ...attrs }),
      checkAttrs: () => {},
      validContent: () => true,
      checkContent: () => {},
    });
  }
}

export const AcceptUnknownBlocks = Extension.create({
  name: "acceptUnknownBlocks",
  onBeforeCreate() {
    acceptAnything(this.editor.schema);
  },
});

/** Text with formatting or an object that the schema doesn't know: the binding would delete all of it. */
function holdsUnknownText(nodes: YNode[], schema: Schema): boolean {
  return nodes.some((node) => {
    if (node instanceof Y.XmlElement) return holdsUnknownText(node.toArray(), schema);
    if (!(node instanceof Y.XmlText)) return false;
    // A mark that can overlap itself is stored as "name--hash".
    return (node.toDelta() as { insert: unknown; attributes?: object }[]).some(
      ({ insert, attributes }) => typeof insert !== "string" || Object.keys(attributes ?? {}).some((mark) => !schema.marks[mark.replace(/--[\w+/=]{8}$/, "")]),
    );
  });
}

const countStandIns = (nodes: YNode[], schema: Schema): number =>
  nodes.reduce(
    (sum, node) => (node instanceof Y.XmlElement ? sum + (schema.nodes[node.nodeName]?.spec.unknown ? 1 : 0) + countStandIns(node.toArray(), schema) : sum),
    0,
  );

/** Whether the binding's own way with content that doesn't fit would cost the page something unknown: tried on a copy. */
function wouldLoseUnknown(fragment: Y.XmlFragment, schema: Schema): boolean {
  if (holdsUnknownText(fragment.toArray(), schema)) return true;
  const before = countStandIns(fragment.toArray(), schema);
  if (!before) return false;
  const copy = new Y.Doc();
  try {
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(fragment.doc!));
    const tried = copy.getXmlFragment("default");
    const { doc } = initProseMirrorDoc(tried, schema);
    return countStandIns(tried.toArray(), schema) < before || !doc.type.validContent(doc.content);
  } finally {
    copy.destroy();
  }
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
  onStuck?: (stuck: boolean) => void;
  /** The names of the editor's extensions. */
  taken?: ReadonlySet<string>;
}

/**
 * Keeps the binding from deleting what the editor doesn't know. With `onInvalidContent` set, the binding leaves content
 * that doesn't fit in the page and takes no typing. That is right for an unknown block, for the moment until the editor
 * is made again with its stand-in (`meet`), and for what can't have one (`onStuck`): unknown formatting, or a block whose
 * name can't be used. Anything else that doesn't
 * fit is ordinary (a list left empty by two people, a page emptied by undo): the binding then tidies up as it always does.
 * Must come before the sync plugin, which draws the page as soon as its view is made.
 */
export function keepUnknown({ onStuck = () => {}, taken = new Set() }: KeepUnknown = {}): Plugin {
  return new Plugin({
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
      binding.createDocumentContent = () => {
        const content = createDocumentContent.call(binding);
        if (!binding.projectionError) {
          setStuck(false);
          return content;
        }
        const found = unknownIn(binding.type.toArray(), schema);
        if (found.length || wouldLoseUnknown(binding.type, schema)) {
          const cursor = binding.beforeTransactionSelection;
          if (cursor) cursorBefore.set(binding, { ...cursor, focused: view.hasFocus() });
          const able = found.filter(({ name }) => mayStandIn(name, schema, taken));
          // Those that can are still shown as placeholders beside one that can't.
          const fits = able.length + Object.values(schema.nodes).filter(({ spec }) => spec.unknown).length <= MOST;
          setStuck(!fits || !found.length || able.length < found.length);
          if (fits) meet(binding.doc, able);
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
      return { destroy: () => setStuck(false) };
    },
  });
}
