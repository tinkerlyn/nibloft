import * as Y from "yjs";
import { DOCUMENT_FIELD, readFragment, type Block, type EditIntent } from "../../src/reuse/document";
import { base64ToBytes, bytesToBase64 } from "../../src/reuse/surface";
import fixtures from "../../../../packages/document-model/test/fixtures/web-updates.json";
import { toHex } from "./suite";

export { fixtures };

export const body = (doc: Y.Doc) => doc.getXmlFragment(DOCUMENT_FIELD);
export const range = (block: string, from: number, to = from) => ({ from: { block, offset: from }, to: { block, offset: to } });
export const element = (parent: Y.XmlFragment, index: number) => parent.get(index) as Y.XmlElement;
export const text = (parent: Y.XmlElement) => parent.get(0) as Y.XmlText;
export const ref = (node: Y.XmlElement) => bytesToBase64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(node, node.length)));
export const fixture = (name: Exclude<keyof typeof fixtures, "anchor">) => base64ToBytes(fixtures[name])!;

export function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(detail);
}

export function equalBytes(actual: Uint8Array, expected: Uint8Array, detail: string) {
  check(actual.length === expected.length, detail);
  for (let index = 0; index < actual.length; index++) {
    if (actual[index] !== expected[index]) throw new Error(detail);
  }
}

const clientIds = new WeakMap<Y.Doc, number>();

export function fresh(id: number) {
  const doc = new Y.Doc();
  doc.clientID = id;
  clientIds.set(doc, id);
  body(doc);
  return doc;
}

export function close(doc: Y.Doc) {
  const id = clientIds.get(doc);
  const actual = doc.clientID;
  doc.destroy();
  check(id === actual, `Yjs regenerated client ID ${id} as ${actual}`);
}

export function load(update: Uint8Array, id: number) {
  const doc = fresh(id);
  Y.applyUpdate(doc, update);
  check(!Y.decodeStateVector(Y.encodeStateVector(doc)).has(id), `Client ID ${id} already belongs to this fixture`);
  check(doc.clientID === id, `Loading the fixture regenerated client ID ${id}`);
  return doc;
}

export function snapshot(doc: Y.Doc) {
  return { update: toHex(Y.encodeStateAsUpdate(doc)), vector: toHex(Y.encodeStateVector(doc)) };
}

export function xml(name: string, ...children: (Y.XmlElement | Y.XmlText)[]) {
  const node = new Y.XmlElement(name);
  if (children.length) node.insert(0, children);
  return node;
}

export function run(value: string) {
  const text = new Y.XmlText();
  text.insert(0, value);
  return text;
}

export const paragraph = (value: string) => xml("paragraph", run(value));
export const code = (value: string) => xml("codeBlock", run(value));
export const title = (value: string) => xml("detailsSummary", run(value));
export const toggle = (head: Y.XmlElement, ...held: Y.XmlElement[]) => xml("details", head, xml("detailsContent", ...held));
export const listItem = (value: string) => xml("listItem", paragraph(value));

/** Put every protected content shape beside an editable inline fixture. */
export function withProtectedInlineNeighbors(target: Y.XmlElement) {
  const future = xml("futureBlock", paragraph("opaque child"));
  const whole = run("marked");
  whole.format(0, 6, { futureMark: { value: "kept" } });
  const partial = run("partially marked");
  partial.format(2, 4, { futureMark: { value: "kept" } });
  const markedBlock = xml("paragraph", whole, partial);
  const protectedParagraph = paragraph("protected block");
  const item = listItem("protected item");
  const list = xml("bulletList", item);
  const quote = xml("blockquote", list);
  const protectedNodes = [protectedParagraph, item, list, quote];
  for (const node of protectedNodes) node.setAttribute("futureAttribute", "preserve");
  const doc = fresh(17);
  body(doc).insert(0, [target, future, markedBlock, protectedParagraph, quote]);
  return { doc, verify: [future, whole, partial, ...protectedNodes].map(remember) };
}

export function flatten(blocks: readonly Block[]): Block[] {
  return blocks.flatMap((block) => (block.kind === "block" ? [block, ...flatten(block.children)] : [block]));
}

export function visible(block: Block) {
  check(block.kind === "text-block", "Expected a text block");
  return block.inline.map((part) => (part.kind === "text" ? part.text : "\ufffc")).join("");
}

function itemBytes(item: Y.Item) {
  const encoder = new Y.UpdateEncoderV1();
  encoder.writeLeftID(item.id);
  encoder.writeLen(item.length);
  item.write(encoder, 0);
  return encoder.toUint8Array();
}

type ItemContainer = Pick<Y.AbstractType<unknown>, "_map" | "_start">;

function collectItems(type: ItemContainer, items: Y.Item[]) {
  for (const item of type._map.values()) if (!item.deleted) items.push(item);
  for (let item = type._start; item; item = item.right) {
    if (item.deleted) continue;
    items.push(item);
    if (item.content instanceof Y.ContentType) collectItems(item.content.type, items);
  }
}

/** Record the actual stored IDs and item bytes, including text and format structs, without cloning. */
export function remember(type: Y.XmlElement | Y.XmlText) {
  const root = type._item;
  check(root && !root.deleted, "Expected an integrated opaque item");
  const items = [root];
  collectItems(type, items);
  return rememberItems(items);
}

export function rememberItems(items: readonly Y.Item[]) {
  const original = items.map((item) => ({ id: item.id, bytes: itemBytes(item) }));
  return (doc: Y.Doc) => {
    for (const { id, bytes } of original) {
      const current = Y.getItem(doc.store, id);
      check(current instanceof Y.Item && !current.deleted && Y.compareIDs(current.id, id), `Opaque item ${id.client}:${id.clock} was removed or replaced`);
      equalBytes(itemBytes(current), bytes, `Opaque item ${id.client}:${id.clock} changed bytes`);
    }
    return original.length;
  };
}

type EditRefs = { first: string; next: string; list: string; item: string; root: string; offset: number };

export const editCases: Record<EditIntent["type"], (refs: EditRefs) => EditIntent> = {
  replaceText: ({ first, offset }) => ({ type: "replaceText", range: range(first, offset), text: "🖋" }),
  replaceAcrossBlocks: ({ first, next, offset }) => ({
    type: "replaceAcrossBlocks",
    from: { block: first, offset },
    to: { block: next, offset: 0 },
    text: "🖋",
  }),
  toggleMark: ({ first, offset }) => ({ type: "toggleMark", range: range(first, Math.max(0, offset - 1), Math.max(1, offset + 1)), mark: "bold" }),
  setMark: ({ first, offset }) => ({
    type: "setMark",
    range: range(first, Math.max(0, offset - 1), Math.max(1, offset + 1)),
    mark: "link",
    attrs: { href: "https://example.com/" },
  }),
  formatBlocks: ({ first, next }) => ({
    type: "formatBlocks",
    range: { from: { block: first, offset: 0 }, to: { block: next, offset: 0 } },
    format: "blockquote",
  }),
  insertBlock: ({ root }) => ({ type: "insertBlock", before: root, blockType: "orderedList", attrs: { start: 5 } }),
  setBlockAttribute: ({ first }) => ({ type: "setBlockAttribute", block: first, key: "color", value: "red" }),
  setBlockType: ({ first }) => ({ type: "setBlockType", block: first, blockType: "heading", level: 2 }),
  splitBlock: ({ first, offset }) => ({ type: "splitBlock", block: first, offset }),
  insertHardBreak: ({ first, offset }) => ({ type: "insertHardBreak", block: first, offset }),
  insertInline: ({ first, offset }) => ({
    type: "insertInline",
    range: range(first, offset),
    name: "pageLink",
    attrs: { pageId: "p1", title: "Plans" },
    text: " ",
  }),
  insertFragment: ({ first, offset }) => ({
    type: "insertFragment",
    range: range(first, offset),
    fragment: readFragment(
      { version: 1, openStart: 1, openEnd: 1, content: ["🖋", "b"].map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })) },
      { address: String, repeat: String, page: () => null },
    )!,
  }),
  joinBlocks: ({ first, next }) => ({ type: "joinBlocks", block: first, next }),
  indentListItem: ({ item }) => ({ type: "indentListItem", block: item }),
  outdentListItem: ({ item }) => ({ type: "outdentListItem", block: item }),
  insertListItem: ({ list, item }) => ({ type: "insertListItem", list, before: item }),
  convertToList: ({ first }) => ({ type: "convertToList", block: first, listType: "taskList" }),
  wrapInQuote: ({ first }) => ({ type: "wrapInQuote", block: first }),
  liftFromQuote: ({ first }) => ({ type: "liftFromQuote", block: first }),
  wrapInCallout: ({ first }) => ({ type: "wrapInCallout", block: first }),
  liftFromCallout: ({ first }) => ({ type: "liftFromCallout", block: first }),
  wrapInToggle: ({ first }) => ({ type: "wrapInToggle", block: first, level: 2 }),
  unwrapToggle: ({ first }) => ({ type: "unwrapToggle", block: first }),
  moveBlock: ({ first }) => ({ type: "moveBlock", block: first, direction: "down" }),
  deleteBlock: ({ first }) => ({ type: "deleteBlock", block: first }),
  backspaceAtBlockStart: ({ first }) => ({ type: "backspaceAtBlockStart", block: first }),
  indentCode: ({ first, offset }) => ({ type: "indentCode", range: range(first, offset) }),
  outdentCode: ({ first, offset }) => ({ type: "outdentCode", range: range(first, offset) }),
  exitCode: ({ first }) => ({ type: "exitCode", block: first }),
};

export const editTypes = Object.keys(editCases) as (keyof typeof editCases)[];
/** Edits that only a code block takes. */
export const codeEdits = new Set<EditIntent["type"]>(["indentCode", "outdentCode", "exitCode"]);
/** Edits that write only inside their own block: an attribute the model does not know on a block around it does not stop them. */
export const inPlace = new Set<EditIntent["type"]>([
  "replaceText",
  "toggleMark",
  "setMark",
  "insertHardBreak",
  "insertInline",
  "setBlockAttribute",
  "indentCode",
  "outdentCode",
]);

export function readOnly<T>(doc: Y.Doc, read: () => T) {
  const before = Y.encodeStateAsUpdate(doc);
  const vector = Y.encodeStateVector(doc);
  let transactions = 0;
  const observe = () => transactions++;
  doc.on("afterTransaction", observe);
  try {
    const result = read();
    check(transactions === 0, "A read emitted a Yjs transaction");
    equalBytes(Y.encodeStateAsUpdate(doc), before, "A read changed update bytes");
    equalBytes(Y.encodeStateVector(doc), vector, "A read changed the state vector");
    return result;
  } finally {
    doc.off("afterTransaction", observe);
  }
}

export function permutations<T>(values: readonly T[]): T[][] {
  if (values.length === 0) return [[]];
  return values.flatMap((value, index) => permutations(values.filter((_, position) => position !== index)).map((rest) => [value, ...rest]));
}
