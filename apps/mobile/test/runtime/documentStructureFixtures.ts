import * as Y from "yjs";
import type { EditIntent } from "../../src/reuse/document";
import { body, check, fresh, listItem, paragraph, range, ref, run, xml } from "./documentFixtures";

type Path = readonly number[];
type PathIntent = EditIntent extends infer Intent ? (Intent extends { block: string } ? Omit<Intent, "block" | "next"> : never) : never;
type Command = PathIntent | { type: "insertBlock" } | { type: "insertListItem" } | { type: "replaceText"; from: number; to: number; text: string };

interface Scenario {
  name: string;
  document: () => Y.XmlElement[];
  target: Path;
  command: Command;
  webTarget?: Path;
  removes?: readonly string[];
  removesText?: readonly [path: string, from: number, to: number];
  webAlsoRemoves?: readonly string[];
  webAlsoRemovesText?: readonly [path: string, from: number, to: number];
  /** Text types the native edit empties where the web deletes them (`webAlsoRemoves`): their characters go. */
  nativeAlsoRemovesText?: readonly (readonly [path: string, from: number, to: number])[];
  trailingParagraph?: boolean;
}

const p = (value: string) => (value ? paragraph(value) : xml("paragraph"));
const li = (...blocks: Y.XmlElement[]) => xml("listItem", ...blocks);
const ul = (...items: Y.XmlElement[]) => xml("bulletList", ...items);
const ol = (...items: Y.XmlElement[]) => {
  const list = xml("orderedList", ...items);
  (list as Y.XmlElement<Record<string, string | number>>).setAttribute("start", 1);
  return list;
};
const br = () => xml("hardBreak");
const quote = (...blocks: Y.XmlElement[]) => {
  const node = xml("blockquote", ...blocks);
  node.setAttribute("color", "red");
  return node;
};
const prose = () => [p("first"), p("target"), p("after")];
const flatList = () => [ul(...["one", "two", "three", "four", "five"].map(listItem))];
const anchoredList = () => [p("before"), ...flatList(), p("after")];
const nested = () => [ul(li(p("one"), ul(listItem("n1"), listItem("n2"))), li(p("two"), p("twob")), li(p("")), listItem("four"))];
const empties = () => [ol(listItem("o1"), li(p("")), li(p("o3"), ol(listItem("x1"), li(p(""))))), p(""), ul(li(p(""))), p("tail")];
const breakProse = () => [p("before"), xml("paragraph", run("abc"), br(), run("def"), br(), run("ghi")), p("after")];

const emptyJoinVariants = [
  { name: "plain prose", left: {}, right: {} },
  { name: "different block IDs", left: { blockId: "left" }, right: { blockId: "right" } },
  { name: "different edit metadata", left: { editedBy: "old", editedAt: 123 }, right: { editedBy: "new", editedAt: 456 } },
  { name: "different alignment", left: { textAlign: "center" }, right: { textAlign: "right" } },
  { name: "left heading", left: { level: 2, blockId: "heading" }, right: { blockId: "prose" }, heading: true },
  { name: "inside a list item", left: { blockId: "left" }, right: { blockId: "right" }, listItem: true },
] as const;

export const emptyJoinScenarios: readonly Scenario[] = emptyJoinVariants.flatMap((variant) => {
  const leftPath = "listItem" in variant ? [0, 0, 1] : [0];
  const rightPath = [...leftPath.slice(0, -1), leftPath.at(-1)! + 1];
  return (["backspaceAtBlockStart", "joinBlocks"] as const).map((type) => ({
    name: `${type === "joinBlocks" ? "Delete" : "Backspace"} into empty prose with ${variant.name}`,
    document: () => {
      const left = xml("heading" in variant ? "heading" : "paragraph");
      const right = p("hello");
      for (const [node, attrs] of [
        [left, variant.left],
        [right, variant.right],
      ] as const) {
        const element = node as Y.XmlElement<Record<string, string | number>>;
        for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
      }
      return "listItem" in variant ? [ul(li(p("first"), left, right))] : [left, right];
    },
    target: type === "joinBlocks" ? leftPath : rightPath,
    command: { type },
    removes: [leftPath.join("/")],
  }));
});

export const emptyLeftProtections = ["attribute", "child", "mark"] as const;

interface BlockquoteScenario extends Scenario {
  quote: Path;
  key: "handle" | "Backspace" | "Delete" | "Enter";
  shape: string;
}

const quoteContexts = [
  {
    name: "at the document start",
    wrap: (...nodes: Y.XmlElement[]) => nodes,
    path: [],
    prefix: "",
    suffix: "",
  },
  {
    name: "after prose",
    wrap: (...nodes: Y.XmlElement[]) => [p("head"), ...nodes],
    path: [],
    offset: 1,
    prefix: "p(head) ",
    suffix: "",
  },
  {
    name: "inside a list item",
    wrap: (...nodes: Y.XmlElement[]) => [ul(li(p("head"), ...nodes))],
    path: [0, 0],
    offset: 1,
    prefix: "ul(li(p(head) ",
    suffix: "))",
  },
  {
    name: "inside another quote",
    wrap: (...nodes: Y.XmlElement[]) => [quote(...nodes)],
    path: [0],
    prefix: "q(",
    suffix: ")",
  },
] as const;

export const blockquoteScenarios: readonly BlockquoteScenario[] = [
  ...quoteContexts.flatMap((context): BlockquoteScenario[] => {
    const index = "offset" in context ? context.offset : 0;
    const path = [...context.path, index];
    const target = [...path, 0];
    const shape = (middle: string) => context.prefix + middle + context.suffix;
    return [
      ...(["handle", "Backspace", "Delete"] as const).map((key): BlockquoteScenario => ({
        name: `${key} clears the only quoted paragraph ${context.name}`,
        document: () => context.wrap(quote(p("only"))),
        target,
        quote: path,
        command: key === "handle" ? { type: "deleteBlock" } : { type: "replaceText", from: 0, to: 4, text: "" },
        key,
        shape: shape("q(p())"),
        removesText: [[...target, 0].join("/"), 0, 4],
      })),
      ...["only", ""].map((value): BlockquoteScenario => ({
        name: `Backspace lifts the ${value ? "first" : "empty"} quoted paragraph ${context.name}`,
        document: () => context.wrap(quote(p(value))),
        target,
        quote: path,
        command: { type: "backspaceAtBlockStart" },
        key: "Backspace",
        shape: shape(`p(${value})`),
        removes: [path.join("/")],
      })),
      {
        name: `Backspace moves following prose into the quote ${context.name}`,
        document: () => context.wrap(quote(p("only")), p("after")),
        target: [...context.path, index + 1],
        quote: path,
        command: { type: "backspaceAtBlockStart" },
        key: "Backspace",
        shape: shape("q(p(only) p(after))"),
        removes: [[...context.path, index + 1].join("/")],
      },
      {
        name: `Enter on the only, empty quoted line removes the quote ${context.name}`,
        document: () => context.wrap(quote(p(""))),
        target,
        quote: path,
        command: { type: "splitBlock", offset: 0 },
        key: "Enter",
        shape: shape("p()"),
        removes: [path.join("/")],
      },
      {
        name: `Enter on the empty last line ends the quote ${context.name}`,
        document: () => context.wrap(quote(p("only"), p(""))),
        target: [...path, 1],
        quote: path,
        command: { type: "splitBlock", offset: 0 },
        key: "Enter",
        shape: shape("q(p(only)) p()"),
        removes: [[...path, 1].join("/")],
      },
      {
        name: `Enter on an empty first line puts it above the quote ${context.name}`,
        document: () => context.wrap(quote(p(""), p("keep"))),
        target,
        quote: path,
        command: { type: "splitBlock", offset: 0 },
        key: "Enter",
        shape: shape("p() q(p(keep))"),
        removes: [target.join("/")],
      },
      {
        name: `Enter on an empty middle line splits the quote ${context.name}`,
        document: () => context.wrap(quote(p("only"), p(""), p("keep"))),
        target: [...path, 1],
        quote: path,
        command: { type: "splitBlock", offset: 0 },
        key: "Enter",
        shape: shape("q(p(only)) q(p() p(keep))"),
        // The half with more lines stays in the quote that was there.
        removes: [[...path, 0].join("/")],
      },
    ];
  }),
  ...["after", ""].map((value): BlockquoteScenario => ({
    name: `Backspace moves the ${value ? "last line" : "last empty line"} into a quote on a page`,
    document: () => [quote(p("only")), p(value)],
    target: [1],
    quote: [0],
    command: { type: "backspaceAtBlockStart" },
    key: "Backspace",
    shape: `q(p(only) p(${value})) p()`,
    trailingParagraph: true,
    ...(value ? { removesText: ["1/0", 0, value.length] } : {}),
  })),
  ...[true, false].map((trailingParagraph): BlockquoteScenario => ({
    name: `Enter ends a quote with text after it${trailingParagraph ? " on a page" : ""}`,
    document: () => [p("head"), quote(p("only"), p("")), p("tail")],
    target: [1, 1],
    quote: [1],
    command: { type: "splitBlock", offset: 0 },
    key: "Enter",
    shape: "p(head) q(p(only)) p() p(tail)",
    trailingParagraph,
    removes: ["1/1"],
  })),
  {
    name: "Enter ends a quote above the page's empty last line",
    document: () => [p("head"), quote(p("only"), p("")), p("")],
    target: [1, 1],
    quote: [1],
    command: { type: "splitBlock", offset: 0 },
    key: "Enter",
    shape: "p(head) q(p(only)) p() p()",
    trailingParagraph: true,
    removes: ["1/1"],
  },
  {
    name: "Enter splits a quote between mapped siblings",
    document: () => [p("head"), quote(p("only"), p(""), p("keep")), p("tail")],
    target: [1, 1],
    quote: [1],
    command: { type: "splitBlock", offset: 0 },
    key: "Enter",
    shape: "p(head) q(p(only)) q(p() p(keep)) p(tail)",
    removes: ["1/1", "1/2"],
  },
  {
    name: "the quote's own handle deletes the entire quote",
    document: () => [quote(p("only"))],
    target: [0],
    quote: [0],
    command: { type: "deleteBlock" },
    key: "handle",
    shape: "p()",
    removes: ["0"],
  },
  {
    name: "Backspace merges neighboring quotes",
    document: () => [quote(p("head")), quote(p("only")), p("tail")],
    target: [1, 0],
    quote: [1],
    command: { type: "backspaceAtBlockStart" },
    key: "Backspace",
    shape: "q(p(head) p(only)) p(tail)",
    removes: ["1"],
  },
  {
    name: "Backspace lifts the first line and retains a trailing quote",
    document: () => [quote(p("only"), p("keep"))],
    target: [0, 0],
    quote: [0],
    command: { type: "backspaceAtBlockStart" },
    key: "Backspace",
    shape: "p(only) q(p(keep))",
    removes: ["0/0"],
  },
  {
    name: "Backspace drops a redundant empty text run in the surviving quote",
    document: () => [quote(p(""), xml("paragraph", new Y.XmlText(), br()))],
    target: [0, 0],
    quote: [0],
    command: { type: "backspaceAtBlockStart" },
    key: "Backspace",
    shape: "p() q(p())",
    removes: ["0/0", "0/1/0"],
  },
  {
    name: "Backspace lifts the first line and recreates a quote between mapped siblings",
    document: () => [p("head"), quote(p("only"), p("keep")), p("tail")],
    target: [1, 0],
    quote: [1],
    command: { type: "backspaceAtBlockStart" },
    key: "Backspace",
    shape: "p(head) p(only) q(p(keep)) p(tail)",
    removes: ["1"],
  },
  {
    name: "the first of identical quoted paragraphs survives handle deletion",
    document: () => [quote(p("only"), p("only"))],
    target: [0, 0],
    quote: [0],
    command: { type: "deleteBlock" },
    key: "handle",
    shape: "q(p(only))",
    removes: ["0/1"],
  },
];

export function protectEmptyLeft(doc: Y.Doc, protection: (typeof emptyLeftProtections)[number]): Y.Item {
  const left = atPath(body(doc), [0]);
  if (protection === "attribute") {
    left.setAttribute("futureAttribute", "preserve");
    return left._map.get("futureAttribute")!;
  }
  if (protection === "child") {
    const child = xml("futureInline");
    child.setAttribute("payload", "preserve");
    left.insert(0, [child]);
    return child._item!;
  }
  const run = new Y.XmlText();
  left.insert(0, [run]);
  // A format item can exist even when the shared text has no characters.
  const id = Y.createID(doc.clientID, Y.getState(doc.store, doc.clientID));
  const format = new Y.Item(id, null, null, null, null, run, null, new Y.ContentFormat("futureMark", { tint: "preserve" }));
  doc.transact((transaction) => format.integrate(transaction, 0));
  return format;
}

export const structureScenarios: readonly Scenario[] = [
  { name: "Backspace lifting one", document: nested, target: [0, 0, 0], command: { type: "backspaceAtBlockStart" }, removes: ["0/0"] },
  { name: "Backspace lifting two", document: nested, target: [0, 1, 0], command: { type: "backspaceAtBlockStart" }, removes: ["0/0", "0/1"] },
  {
    name: "Backspace lifting an empty item",
    document: empties,
    target: [0, 1, 0],
    command: { type: "backspaceAtBlockStart" },
    removes: ["0/1", "0/2"],
  },
  { name: "Backspace joining prose", document: prose, target: [1], command: { type: "backspaceAtBlockStart" }, removes: ["1"] },
  {
    name: "Backspace joining into a list",
    document: () => [ul(listItem("inside")), p("target"), p("after")],
    target: [1],
    command: { type: "backspaceAtBlockStart" },
    removes: ["1"],
  },
  { name: "split prose in the middle", document: prose, target: [1], command: { type: "splitBlock", offset: 3 }, removesText: ["1/0", 3, 6] },
  { name: "split prose at the start", document: prose, target: [1], command: { type: "splitBlock", offset: 0 }, webAlsoRemovesText: ["1/0", 0, 6] },
  {
    name: "split prose just before a break",
    document: breakProse,
    target: [1],
    command: { type: "splitBlock", offset: 3 },
    // The native split empties the moved text types and keeps them, so typing that lands in them stays.
    removes: ["1/1", "1/3"],
    webAlsoRemoves: ["1/2", "1/4"],
    nativeAlsoRemovesText: [
      ["1/2", 0, 3],
      ["1/4", 0, 3],
    ],
  },
  {
    name: "split list item with mapped right siblings",
    document: nested,
    target: [0, 0, 0],
    command: { type: "splitBlock", offset: 1 },
    removes: ["0/0/1"],
    removesText: ["0/0/0/0", 1, 3],
  },
  {
    name: "split list item retaining the right",
    document: () => [ul(li(p("target"), ul(listItem("child"))))],
    target: [0, 0, 0],
    command: { type: "splitBlock", offset: 3 },
    removesText: ["0/0/0/0", 0, 3],
  },
  {
    name: "split list item retaining the left",
    document: () => [ul(listItem("before"), li(p("prefix"), p("target"), ul(listItem("child"))), listItem("after"))],
    target: [0, 1, 1],
    command: { type: "splitBlock", offset: 3 },
    removes: ["0/1/2"],
    removesText: ["0/1/1/0", 3, 6],
  },
  { name: "split empty item", document: empties, target: [0, 1, 0], command: { type: "splitBlock", offset: 0 }, removes: ["0/1", "0/2"] },
  { name: "join prose", document: prose, target: [0], command: { type: "joinBlocks" }, removes: ["1"] },
  { name: "join empty prose", document: () => [p(""), p("target"), p("after")], target: [0], command: { type: "joinBlocks" }, removes: ["0"] },
  { name: "insert break in text", document: prose, target: [1], command: { type: "insertHardBreak", offset: 3 }, removesText: ["1/0", 3, 6] },
  { name: "insert break at start", document: prose, target: [1], command: { type: "insertHardBreak", offset: 0 }, webAlsoRemoves: ["1/0"] },
  {
    name: "remove break and merge text",
    document: breakProse,
    target: [1],
    command: { type: "replaceText", from: 3, to: 4, text: "" },
    removes: ["1/1", "1/2"],
  },
  { name: "sink item", document: flatList, target: [0, 1], command: { type: "indentListItem" }, removes: ["0/1"] },
  { name: "sink item into an existing list", document: nested, target: [0, 1], command: { type: "indentListItem" }, removes: ["0/1"] },
  { name: "lift first item", document: flatList, target: [0, 0], command: { type: "outdentListItem" }, removes: ["0/0"] },
  { name: "lift last item", document: flatList, target: [0, 4], command: { type: "outdentListItem" }, removes: ["0/4"] },
  {
    name: "lift middle item retaining trailing list",
    document: flatList,
    target: [0, 1],
    command: { type: "outdentListItem" },
    removes: ["0/0", "0/1"],
  },
  {
    name: "lift middle item retaining preceding list",
    document: anchoredList,
    target: [1, 1],
    command: { type: "outdentListItem" },
    removes: ["1/1", "1/2", "1/3", "1/4"],
  },
  { name: "lift nested item", document: nested, target: [0, 0, 1, 0], command: { type: "outdentListItem" }, removes: ["0/0/1"] },
  { name: "convert prose to list", document: prose, target: [1], command: { type: "convertToList", listType: "bulletList" }, removes: ["1"] },
  { name: "wrap prose in a quote", document: prose, target: [1], command: { type: "wrapInQuote" }, removes: ["1"] },
  { name: "wrap an empty line in a quote", document: () => [p("before"), p(""), p("after")], target: [1], command: { type: "wrapInQuote" }, removes: ["1"] },
  { name: "wrap the only line in a quote", document: () => [p("")], target: [0], command: { type: "wrapInQuote" }, removes: ["0"] },
  {
    name: "wrap an empty heading between two quotes",
    document: () => [quote(p("one")), xml("heading"), quote(p("two"))],
    target: [1],
    command: { type: "wrapInQuote" },
    removes: ["1"],
  },
  { name: "change prose to heading", document: prose, target: [1], command: { type: "setBlockType", blockType: "heading", level: 2 }, removes: ["1"] },
  { name: "delete prose", document: prose, target: [1], command: { type: "deleteBlock" }, removes: ["1"] },
  { name: "delete sole prose", document: () => [p("target")], target: [0], command: { type: "deleteBlock" }, removesText: ["0/0", 0, 6] },
  {
    name: "delete sole item prose",
    document: () => [ul(listItem("target")), p("after")],
    target: [0, 0, 0],
    webTarget: [0],
    command: { type: "deleteBlock" },
    removes: ["0"],
  },
  { name: "delete complete list", document: () => [ul(listItem("target")), p("after")], target: [0], command: { type: "deleteBlock" }, removes: ["0"] },
  { name: "insert root block", document: prose, target: [1], command: { type: "insertBlock" } },
  { name: "insert list item", document: flatList, target: [0, 1], command: { type: "insertListItem" } },
  ...emptyJoinScenarios,
];

export function atPath(root: Y.XmlFragment, path: Path): Y.XmlElement {
  let node = root;
  for (const index of path) {
    const child = node.get(index);
    check(child instanceof Y.XmlElement, `Expected an element at ${path.join("/")}`);
    node = child;
  }
  check(node instanceof Y.XmlElement, "Expected a non-root element");
  return node;
}

/** The scenario's document and intent; with `holder` "callout", every quote in it is a callout. */
export function structureFixture(scenario: Scenario, holder: "blockquote" | "callout" = "blockquote") {
  const source = fresh(17);
  const root = body(source);
  root.insert(0, scenario.document());
  if (holder === "callout") {
    for (const quote of root.querySelectorAll("blockquote") as Y.XmlElement[]) {
      quote.nodeName = holder;
      quote.setAttribute("emoji", "🧭");
    }
  }
  const target = atPath(root, scenario.target);
  const block = ref(target);
  const command = scenario.command;
  const parentPath = scenario.target.slice(0, -1);
  let intent: EditIntent;
  switch (command.type) {
    case "joinBlocks":
      intent = { type: command.type, block, next: ref(atPath(root, [...parentPath, scenario.target.at(-1)! + 1])) };
      break;
    case "insertBlock":
      intent = { type: command.type, before: block, blockType: "horizontalRule" };
      break;
    case "insertListItem":
      intent = { type: command.type, list: ref(atPath(root, parentPath)), before: block };
      break;
    case "replaceText":
      intent = { type: command.type, range: range(block, command.from, command.to), text: command.text };
      break;
    default:
      intent = { ...command, block };
  }
  return { source, intent };
}

type XmlNode = Y.XmlElement | Y.XmlText;

export function originalNodes(doc: Y.Doc) {
  const entries: { path: string; node: XmlNode; id: Y.ID }[] = [];
  function collect(container: Y.XmlFragment, path: string) {
    container.toArray().forEach((node, index) => {
      if (!(node instanceof Y.XmlElement || node instanceof Y.XmlText) || !node._item) return;
      const childPath = path ? `${path}/${index}` : String(index);
      entries.push({ path: childPath, node, id: node._item.id });
      if (node instanceof Y.XmlElement) collect(node, childPath);
    });
  }
  collect(body(doc), "");
  return entries;
}

export function removedNodes(nodes: ReturnType<typeof originalNodes>, edited: Y.Doc) {
  return nodes.filter(({ id }) => Y.getItem(edited.store, id).deleted).map(({ path }) => path);
}

export function expectedRemovedNodes(scenario: Scenario, nodes: ReturnType<typeof originalNodes>, actor: "native" | "web") {
  const removed = [...(scenario.removes ?? []), ...(actor === "web" ? (scenario.webAlsoRemoves ?? []) : [])];
  return nodes.filter(({ path }) => removed.some((root) => path === root || path.startsWith(`${root}/`))).map(({ path }) => path);
}

export function expectedRemovedCharacters(scenario: Scenario, actor: "native" | "web") {
  const ranges = [
    scenario.removesText,
    actor === "web" ? scenario.webAlsoRemovesText : undefined,
    ...(actor === "native" ? (scenario.nativeAlsoRemovesText ?? []) : []),
  ];
  return ranges.flatMap((range) => {
    if (!range) return [];
    const [path, from, to] = range;
    return Array.from({ length: to - from }, (_, index) => `${path}:${from + index}`);
  });
}

/** Deleted original UTF-16 offsets in text types that still exist. */
export function removedCharacters(nodes: ReturnType<typeof originalNodes>, edited: Y.Doc) {
  const removed: string[] = [];
  for (const { path, node, id } of nodes) {
    if (!(node instanceof Y.XmlText) || Y.getItem(edited.store, id).deleted) continue;
    let offset = 0;
    for (let item = node._start; item; item = item.right) {
      if (item.deleted || !(item.content instanceof Y.ContentString)) continue;
      for (let index = 0; index < item.length; index++, offset++) {
        if (Y.getItem(edited.store, Y.createID(item.id.client, item.id.clock + index)).deleted) removed.push(`${path}:${offset}`);
      }
    }
  }
  return removed;
}
