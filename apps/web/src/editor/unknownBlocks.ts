import { useSyncExternalStore } from "react";
import { Extension, Node, type JSONContent } from "@tiptap/core";
import type { Node as PMNode, NodeType, Schema } from "@tiptap/pm/model";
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
 */
export interface UnknownBlock {
  name: string;
  /** Within a line of text. */
  inline: boolean;
}

/** Those met in this tab. An editor can't change its blocks: it is made again when one is added (usePluginSchema). */
let met: readonly UnknownBlock[] = [];
const listeners = new Set<() => void>();

function meet(found: UnknownBlock[]) {
  const added = found.filter(({ name }) => !met.some((block) => block.name === name));
  if (!added.length) return;
  met = [...met, ...added];
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const unknownBlocksMet = () => met;
export const useUnknownBlocks = () => useSyncExternalStore(subscribe, unknownBlocksMet);

type YNode = ReturnType<Y.XmlFragment["toArray"]>[number];
/** How to read a tree of blocks; text has no name. */
interface Reader<T> {
  name: (node: T) => string | null;
  children: (node: T) => T[];
}
const fromYjs: Reader<YNode> = {
  name: (node) => (node instanceof Y.XmlElement ? node.nodeName : null),
  children: (node) => (node instanceof Y.XmlElement ? node.toArray() : []),
};
const fromJson: Reader<JSONContent> = {
  name: (node) => (node.type && node.type !== "text" ? node.type : null),
  children: (node) => node.content ?? [],
};

function find<T>(top: T[], schema: Schema, { name, children }: Reader<T>): UnknownBlock[] {
  const found = new Map<string, UnknownBlock>();
  const walk = (nodes: T[], parent: NodeType | undefined) => {
    const inline =
      parent && !parent.spec.unknown
        ? parent.inlineContent
        : nodes.some((node) => {
            const own = name(node);
            return own === null || !!schema.nodes[own]?.isInline;
          });
    for (const node of nodes) {
      const own = name(node);
      if (own === null) continue;
      if (!schema.nodes[own] && !found.has(own)) found.set(own, { name: own, inline });
      walk(children(node), schema.nodes[own]);
    }
  };
  walk(top, schema.topNodeType);
  return [...found.values()];
}

/** The blocks of a published page or an older version that these extensions don't know. */
export const unknownBlocksIn = (content: JSONContent, schema: Schema) => find(content.content ?? [], schema, fromJson);

/** Copies made in this tab are trusted to be what they say; HTML from elsewhere isn't. */
let copyMark: string | undefined;
const copiedHere = () => (copyMark ??= randomId());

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

/** The stand-ins. `live`: in a page being edited, whose plugins may come back. */
export function unknownNodes(blocks: readonly UnknownBlock[], live: boolean) {
  return blocks.map(({ name, inline }) =>
    Node.create({
      name,
      group: inline ? "inline" : "block",
      inline,
      // Never edited, and what it holds is taken as it comes: see acceptAnything.
      content: "block*",
      atom: true,
      isolating: true,
      draggable: true,
      selectable: true,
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
      renderHTML: ({ node }) => {
        // As with every block, a copy doesn't carry the id that links point at.
        const attrs = Object.fromEntries(Object.entries(node.attrs).filter(([key]) => key !== "blockId"));
        const { content } = node.toJSON() as JSONContent;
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
      },
      addNodeView: () => {
        const draw = ReactNodeViewRenderer(UnknownBlockView, inline ? { as: "span" } : undefined);
        // Without a place for its content, which would be drawn there and could be picked and changed.
        return (props) => Object.defineProperty(draw(props), "contentDOM", { value: null });
      },
      extendNodeSchema: (extension) => (extension.name === name ? { unknown: true } : {}),
      addOptions: () => ({ live }),
    }),
  );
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

/**
 * Keeps the binding from deleting what the editor doesn't know. With `onInvalidContent` set, the binding leaves content
 * that doesn't fit in the page and takes no typing. That is right for an unknown block, for the moment until the editor
 * is made again with its stand-in, and for unknown formatting, which has none (`onStuck`). Anything else that doesn't
 * fit is ordinary (a list left empty by two people, a page emptied by undo): the binding then tidies up as it always does.
 * Must come before the sync plugin, which draws the page as soon as its view is made.
 */
export function keepUnknown(onStuck: (stuck: boolean) => void = () => {}): Plugin {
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
        const found = find(binding.type.toArray(), schema, fromYjs);
        if (found.length || wouldLoseUnknown(binding.type, schema)) {
          const cursor = binding.beforeTransactionSelection;
          if (cursor) cursorBefore.set(binding, { ...cursor, focused: view.hasFocus() });
          setStuck(!found.length);
          meet(found);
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
