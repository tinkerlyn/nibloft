import * as Y from "yjs";
import { type Block, type BlockRef, type DocumentBinding } from "../src/index";
import { flat, isText, type Pick, type TextBlock } from "./written-fixture";

/** Pages for the edits across blocks, written as nested lists: `[name, attributes, ...content]`, and text. */

export type Marks = Record<string, unknown>;
export type Part = string | { text: string; marks: Marks } | Node;
export type Node = readonly [name: string, attrs: Record<string, unknown>, ...content: Part[]];

const isNode = (part: Part): part is Node => Array.isArray(part);

export function element([name, attrs, ...content]: Node): Y.XmlElement {
  const node = new Y.XmlElement(name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value as string);
  const children: (Y.XmlElement | Y.XmlText)[] = [];
  let text: Y.XmlText | undefined;
  let length = 0;
  for (const part of content) {
    if (isNode(part)) {
      children.push(element(part));
      text = undefined;
      continue;
    }
    if (!text) {
      children.push((text = new Y.XmlText()));
      length = 0;
    }
    const { text: value, marks } = typeof part === "string" ? { text: part, marks: {} } : part;
    text.insert(length, value, { ...marks }); // Yjs adds to the object it is given.
    length += value.length;
  }
  node.insert(0, children);
  return node;
}

/** A page written by client 1, as an update. */
export function pageOf(...nodes: Node[]): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = 1;
  doc.transact(() => body(doc).push(nodes.map(element)));
  return Y.encodeStateAsUpdate(doc);
}

export const body = (doc: Y.Doc) => doc.getXmlFragment("default");

export function open(update: Uint8Array, clientID = 9, gc = false) {
  const doc = new Y.Doc({ gc });
  body(doc);
  Y.applyUpdate(doc, update);
  doc.clientID = clientID;
  return doc;
}

/** A page as it is stored, in the same form; text nodes that stand side by side are one text. */
export function stored(node: Y.XmlFragment | Y.XmlElement): Part[] {
  const parts: Part[] = [];
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlElement) parts.push([child.nodeName, child.getAttributes(), ...stored(child)]);
    else if (child instanceof Y.XmlText)
      for (const { insert, attributes } of child.toDelta() as { insert: string; attributes?: Marks }[]) {
        const last = parts.at(-1);
        if (!attributes && typeof last === "string") parts[parts.length - 1] = last + insert;
        else parts.push(attributes ? { text: insert, marks: attributes } : insert);
      }
  }
  return parts;
}

export const p = (...content: Part[]): Node => ["paragraph", {}, ...content];
export const heading = (value: string): Node => ["heading", { level: 2, blockId: `id-${value}` }, value];
export const divider: Node = ["horizontalRule", {}];
export const item = (...content: Node[]): Node => ["listItem", {}, ...content];
export const toDo = (checked: boolean, ...content: Node[]): Node => ["taskItem", { checked }, ...content];
export const bullets = (...items: Node[]): Node => ["bulletList", {}, ...items];
export const numbers = (...items: Node[]): Node => ["orderedList", { start: 3 }, ...items];
export const toDos = (...items: Node[]): Node => ["taskList", {}, ...items];
export const quote = (...content: Node[]): Node => ["blockquote", {}, ...content];
export const code = (...content: Part[]): Node => ["codeBlock", { language: "ts", wrap: true, blockId: "id-code" }, ...content];
export const callout = (...content: Node[]): Node => ["callout", { emoji: "🌧️", color: "blue-bg", blockId: "id-callout" }, ...content];

/** A toggle with a heading as its title. */
export const toggle = (title: string, ...held: Node[]): Node => [
  "details",
  { level: 2, color: "red" },
  ["detailsSummary", {}, ...(title ? [title] : [])],
  ["detailsContent", {}, ...held],
];

/** One line of text in each kind of block the iPad's editor edits, at the depths it can have there. */
export const FAMILIES: Record<string, (value: string) => Node> = {
  paragraph: (value) => ["paragraph", { textAlign: "center", blockId: `id-${value}` }, value],
  heading,
  bullet: (value) => bullets(item(p(value))),
  number: (value) => numbers(item(p(value))),
  "to-do": (value) => toDos(toDo(true, p(value))),
  "second line of an item": (value) => bullets(item(p("outer"), p(value)), item(p("next"))),
  "nested bullet": (value) => bullets(item(p("outer"), bullets(item(p(value)), item(p("next"))))),
  "nested to-do": (value) => toDos(toDo(false, p("outer"), toDos(toDo(true, p(value)), toDo(false, p("next"))))),
  quote: (value) => quote(p(value)),
  "bullet in a quote": (value) => quote(heading("head"), bullets(item(p(value)), item(p("next")))),
  callout: (value) => callout(p(value)),
  code: (value) => code(value),
  "code in an item": (value) => bullets(item(p("outer"), code(value)), item(p("next"))),
  "code in a quote": (value) => quote(p("head"), code(value)),
  "bullet in a callout": (value) => callout(heading("head"), bullets(item(p(value)), item(p("next")))),
};
export const BETWEEN: Record<string, ((value: string) => Node) | undefined> = { nothing: undefined, divider: () => divider, ...FAMILIES };

export const lineOf = (block: TextBlock) => block.inline.map((part) => (part.kind === "text" ? part.text : "\ufffc")).join("");
export const textBlocks = (model: DocumentBinding): TextBlock[] => flat(model.project().blocks).filter(isText);
export const lines = (model: DocumentBinding) => textBlocks(model).map(lineOf);

/** The text block that shows a text, and the blocks around it, outermost first. */
export function around(blocks: readonly Block[], ref: BlockRef): Block[] {
  for (const block of blocks) {
    if (block.ref === ref) return [block];
    const inside = block.kind === "block" ? around(block.children, ref) : [];
    if (inside.length) return [block, ...inside];
  }
  return [];
}

/** Deletes, or replaces by `text`, from an offset in the block that shows `from` to one in the block that shows `to`. */
export function across(model: DocumentBinding, [from, start]: readonly [string, number], [to, end]: readonly [string, number], text = "") {
  const at = (line: string) => textBlocks(model).find((block) => lineOf(block) === line)!.ref;
  return model.apply(
    { type: "replaceAcrossBlocks", from: { block: at(from), offset: start }, to: { block: at(to), offset: end }, text },
    model.project().revision,
  );
}

/** Whether a block is a card or a line with something in it that this version does not know: no edit goes over it. */
export const isCard = (block: Block) =>
  block.kind === "opaque-block" || (block.kind === "text-block" && block.inline.some(({ kind }) => kind === "opaque-inline"));
/** A page of nested blocks with cards among them, and `toggles` if wanted, from a line to a line, with other text in each. */
export function randomPage(r: Pick, toggles = false): Node[] {
  let count = 0;
  const some = <T>(most: number, make: () => T) => Array.from({ length: 1 + r(most) }, make);
  const line = () => (r(4) ? p(`line ${count++}`) : heading(`line ${count++}`));
  const block = (depth: number): Node => {
    if (toggles && depth && !r(4)) return toggle(r(5) ? `line ${count++}` : "", ...some(3, () => block(depth - 1)));
    const kind = r(depth ? 10 : 6);
    if (kind < 4) return line();
    if (kind === 4) return divider;
    if (kind === 5) return r(2) ? ["callout", { emoji: "x", attributeOfTomorrow: "1" }, p("inside")] : p("text ", ["inlineOfTomorrow", {}]);
    const items = () => some(3, () => [p(`line ${count++}`), ...(r(2) ? some(2, () => block(depth - 1)) : [])]);
    if (kind === 6) return (r(2) ? quote : callout)(...some(3, () => block(depth - 1)));
    if (kind === 7) return toDos(...items().map((content) => toDo(!r(2), ...content)));
    return (kind === 8 ? bullets : numbers)(...items().map((content) => item(...content)));
  };
  return [line(), ...some(6, () => block(3)), line()];
}
