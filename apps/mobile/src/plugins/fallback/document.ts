import * as Y from "yjs";
import { DOCUMENT_EDIT_ORIGIN, DOCUMENT_FIELD, type Block, type Inline } from "../../reuse/document";
import type { PluginCatalog } from "./catalog";
import { pluginName } from "../registry";

const pluginWireName = /^plugin_([a-z][a-z0-9_]{1,39}?)__([a-z][a-z0-9_]{1,39})(?:--[A-Za-z0-9+/]{8})?$/;

export function documentPlugin(wireName: string, catalog: PluginCatalog | undefined) {
  const match = pluginWireName.exec(wireName);
  if (!match) return;
  const installed = catalog?.find(({ id, blocks }) => blocks.some((block) => wireName === `plugin_${id}__${block}`));
  const id = installed?.id ?? match[1]!;
  return { name: pluginName(id, catalog) ?? id, declaredBlock: !!installed };
}

export function markPlugins(part: Inline, catalog: PluginCatalog | undefined) {
  if (part.kind !== "text") return [];
  return [...new Set(part.unknownMarks?.flatMap((mark) => documentPlugin(mark, catalog)?.name ?? []))];
}

export function hasPluginContent(blocks: readonly Block[], catalog: PluginCatalog | undefined): boolean {
  return blocks.some((block) => {
    switch (block.kind) {
      case "opaque-block":
        return !!documentPlugin(block.name, catalog);
      case "text-block":
        return block.inline.some((part) => (part.kind === "opaque-inline" ? documentPlugin(part.name, catalog) : markPlugins(part, catalog).length > 0));
      case "block":
        return hasPluginContent(block.children, catalog);
    }
  });
}

export type PluginBlockAction = "earlier" | "later" | "delete";

export function pluginBlockActions(root: Y.XmlFragment, node: unknown, editable: boolean, catalog: PluginCatalog | undefined): PluginBlockAction[] {
  // These are the web's selectable/draggable leaf blocks. Extra wire data or
  // a node in an unvalidated container must keep the opaque-content protection.
  if (
    !editable ||
    !Object.is(root.doc?.share.get(DOCUMENT_FIELD), root) ||
    !(node instanceof Y.XmlElement) ||
    node.parent !== root ||
    !documentPlugin(node.nodeName, catalog)?.declaredBlock
  )
    return [];
  if (node.length || typeof node.getAttribute("data") !== "string" || [...node._map].some(([key, item]) => key !== "data" && !item.deleted)) return [];
  const siblings = root.toArray();
  const index = siblings.indexOf(node);
  if (index < 0) return [];
  return [
    ...(index > 0 ? ["earlier" as const] : []),
    ...(index + 1 < siblings.length ? ["later" as const] : []),
    ...(siblings.length > 1 ? ["delete" as const] : []),
  ];
}

export function editPluginBlock(
  root: Y.XmlFragment,
  node: Y.XmlElement,
  action: PluginBlockAction,
  editable: boolean,
  catalog: PluginCatalog | undefined,
): boolean {
  const doc = root.doc;
  if (!doc || doc._transaction || doc._transactionCleanups.length || !pluginBlockActions(root, node, editable, catalog).includes(action)) return false;
  return doc.transact(() => {
    // A beforeTransaction listener can change the Document before this callback.
    if (!pluginBlockActions(root, node, editable, catalog).includes(action)) return false;
    const index = root.toArray().indexOf(node);
    const copy = action === "delete" ? undefined : node.clone();
    root.delete(index, 1);
    if (copy) root.insert(index + (action === "earlier" ? -1 : 1), [copy]);
    return true;
  }, DOCUMENT_EDIT_ORIGIN);
}
