import { describe, expect, test } from "vitest";
import { CommentEditing, type CommentNode } from "../src/comment";

const text = (value: string, ...marks: string[]): CommentNode => ({ type: "text", text: value, ...(marks.length && { marks: marks.map((type) => ({ type })) }) });
const line = (...content: (CommentNode | string)[]): CommentNode => ({
  type: "paragraph",
  ...(content.length && { content: content.map((part) => (typeof part === "string" ? text(part) : part)) }),
});
const entry = (...content: CommentNode[]): CommentNode => ({ type: "listItem", content });
const bullets = (...content: CommentNode[]): CommentNode => ({ type: "bulletList", content });
const code = (value: string, language: string | null = null): CommentNode => ({ type: "codeBlock", attrs: { language }, content: value ? [text(value)] : [] });
const quote = (...content: CommentNode[]): CommentNode => ({ type: "blockquote", content });

const web = /https?:\/\/[^\s]+/g;
function open(...content: CommentNode[]) {
  const editing = new CommentEditing(
    { type: "doc", content: content.length ? content : [line()] },
    {
      addresses: (value) => [...value.matchAll(web)].map(({ 0: href, index }) => ({ from: index, to: index + href.length, href })),
      page: (address) => /^https:\/\/nibloft\.example\/page\/(\w+)$/.exec(address)?.[1] ?? null,
      pageAddress: (id) => `https://nibloft.example/page/${id}`,
    },
  );
  const at = (index: number, from: number, to = from) => {
    const { ref } = editing.lines.at(index)!;
    return { from: { block: ref, offset: from }, to: { block: ref, offset: to } };
  };
  /** Letter by letter, as a keyboard does. */
  const type = (value: string) => {
    for (const letter of value) editing.type(editing.selection, letter);
  };
  return { editing, at, type, enter: () => editing.enter(editing.selection.from) };
}
/** Blocks as short text: "- " an entry, "> " a quote, "` " code, *bold*, _italic_, [code], {link}, with "|" for the caret. */
function look(editing: CommentEditing, caret = false): string[] {
  const { from } = editing.selection;
  return editing.lines.map(({ ref, node, quote, item }) => {
    let [value, at] = ["", 0];
    node.forEach((part) => {
      const words = part.isText ? part.text! : part.type.name === "userMention" ? `@${part.attrs.name}` : `<${part.attrs.pageId ?? part.attrs.key}>`;
      const signs: Record<string, [string, string]> = { bold: ["*", "*"], italic: ["_", "_"], code: ["[", "]"], link: ["{", "}"] };
      const split = caret && ref === from.block && from.offset >= at && from.offset < at + part.nodeSize ? from.offset - at : -1;
      const shown = split < 0 ? words : `${words.slice(0, split)}|${words.slice(split)}`;
      value += part.marks.reduce((all, { type }) => signs[type.name]![0] + all + signs[type.name]![1], shown);
      at += part.nodeSize;
    });
    if (caret && ref === from.block && from.offset === at) value += "|";
    const sign = item ? "  ".repeat(item.depth) + (item.first ? (item.list === "bullet" ? "- " : `${item.number}. `) : "  ") : "";
    return "> ".repeat(quote) + sign + (node.type.spec.code ? "` " : "") + value;
  });
}

describe("typing", () => {
  test("signs become formatting as they are typed, and one Backspace gives them back", () => {
    for (const [typed, made, back] of [
      ["a **b c**", ["a *b c*"], ["a **b c**"]],
      ["a *b*", ["a _b_"], ["a *b*"]],
      ["a `b`", ["a [b]"], ["a `b`"]],
      ["- ", ["- "], ["- "]],
      ["2. ", ["2. "], ["2. "]],
      ["> ", ["> "], ["> "]],
      ["```ts ", ["` "], ["```ts "]],
    ] as const) {
      const { editing, type } = open();
      type(typed);
      expect(look(editing)).toEqual(made);
      expect(editing.selection.from.offset).toBe(editing.lines[0]!.node.content.size);
      const { from } = editing.selection;
      if (from.offset) editing.delete({ from: { ...from, offset: from.offset - 1 }, to: from });
      else editing.joinBackward(from);
      expect(editing.lines).toHaveLength(1);
      expect(editing.lines[0]!.node.textContent).toBe(back[0]);
      expect(editing.toJSON().content![0]!.type).toBe("paragraph");
    }
  });

  test("what would not be read as formatting stays", () => {
    for (const typed of ["2 * 3 * 4", "__init__", "a ** b **", "* a", "-a", "1.5 "]) {
      const { editing, type } = open(line("x"));
      type(typed);
      expect(look(editing)).toEqual([`x${typed}`]);
    }
  });

  test("formatting without a selection is for what is typed next, until the caret moves", () => {
    const { editing, type, at } = open(line("ab"));
    editing.mark(at(0, 1), "bold");
    expect(editing.active.bold).toBe(true);
    type("XY");
    expect(look(editing)).toEqual(["a*XY*b"]);
    editing.mark(editing.selection, "bold");
    type("Z");
    expect(look(editing)).toEqual(["a*XY*Zb"]);
    editing.mark(editing.selection, "code");
    editing.select(at(0, 0));
    type("w");
    expect(look(editing)).toEqual(["wa*XY*Zb"]);
  });

  test("code can be bold, and typing in it goes on in both", () => {
    const { editing, type, at } = open(line(text("both", "bold", "code"), " end"));
    editing.select(at(0, 2));
    type("-");
    expect(look(editing)).toEqual(["*[bo-th]* end".replace("*[", "[*").replace("]*", "*]")]);
  });

  test("an address becomes a link with the space after it, and one more letter is no part of it", () => {
    const { editing, type } = open();
    type("see https://a.example now");
    expect(look(editing)).toEqual(["see {https://a.example} now"]);
  });
});

describe("Return and Backspace", () => {
  test("in a list Return makes another entry, and an empty one ends it", () => {
    const { editing, type, enter } = open();
    type("- one");
    enter();
    type("two");
    editing.newline();
    type("more");
    enter();
    expect(look(editing, true)).toEqual(["- one", "- two", "  more", "- |"]);
    enter();
    expect(look(editing, true)).toEqual(["- one", "- two", "  more", "|"]);
  });

  test("in a quote Return goes on, and an empty line ends it", () => {
    const { editing, type, enter } = open();
    type("> a");
    enter();
    type("b");
    enter();
    enter();
    expect(look(editing, true)).toEqual(["> a", "> b", "|"]);
  });

  test("three times Return ends code, and a fence with Return begins it", () => {
    const { editing, type, enter } = open();
    type("```js");
    enter();
    type("a");
    enter();
    type("  b");
    expect(editing.toJSON().content).toEqual([code("a\n  b", "js")]);
    enter();
    enter();
    enter();
    expect(editing.toJSON().content).toEqual([code("a\n  b", "js"), line()]);
  });

  test("Backspace at the start lifts an entry, a quote and code, and joins lines", () => {
    const { editing, at } = open(bullets(entry(line("a")), entry(line("b"))), quote(line("c")), code(""), line("d"), line("e"));
    editing.joinBackward(at(5, 0).from);
    expect(look(editing, true)).toEqual(["- a", "- b", "> c", "` ", "d|e"]);
    editing.joinBackward(at(3, 0).from);
    expect(look(editing, true)).toEqual(["- a", "- b", "> c", "|", "de"]);
    editing.joinBackward(at(1, 0).from);
    expect(look(editing, true)).toEqual(["- a", "|b", "> c", "", "de"]);
  });

  test("bold goes on in the next line", () => {
    const { editing, type } = open(line(text("a", "bold")));
    editing.newline();
    type("b");
    expect(look(editing)).toEqual(["*a*", "*b*"]);
  });
});

describe("the bar", () => {
  test("a list is made of the lines that are selected, changed to the other kind and taken away", () => {
    const { editing, at } = open(line("a"), line("b"), line("c"));
    const both = { from: at(0, 0).from, to: at(1, 1).to };
    editing.format(both, "bullet");
    expect(look(editing)).toEqual(["- a", "- b", "c"]);
    expect(editing.active.bullet).toBe(true);
    editing.format(editing.selection, "ordered");
    expect(look(editing)).toEqual(["1. a", "2. b", "c"]);
    editing.format(at(2, 0), "ordered");
    expect(look(editing)).toEqual(["1. a", "2. b", "3. c"]);
    editing.format({ from: at(0, 0).from, to: at(2, 1).to }, "ordered");
    expect(look(editing)).toEqual(["a", "b", "c"]);
    for (let left = 4; left; left--) editing.undo();
    expect(look(editing)).toEqual(["a", "b", "c"]);
    expect(editing.canUndo).toBe(false);
  });

  test("a quote around lines and a list, and off them again", () => {
    const { editing, at } = open(line("a"), bullets(entry(line("b"))));
    const all = { from: at(0, 0).from, to: at(1, 1).to };
    editing.format(all, "quote");
    expect(look(editing)).toEqual(["> a", "> - b"]);
    editing.format(editing.selection, "quote");
    expect(look(editing)).toEqual(["a", "- b"]);
  });

  test("a block of code is the text as it reads, with a page as its address and files behind it, and lines again", () => {
    const { editing, at } = open(
      line("a ", { type: "userMention", attrs: { userId: "u", name: "Ada" } }, " ", { type: "pageLink", attrs: { pageId: "p1" } }, { type: "commentFile", attrs: { key: "f" } }),
      line(text("b", "bold")),
    );
    editing.format({ from: at(0, 0).from, to: at(1, 1).to }, "codeBlock");
    expect(editing.toJSON().content).toEqual([code("a @Ada https://nibloft.example/page/p1\nb"), line({ type: "commentFile", attrs: { key: "f" } })]);
    editing.format(editing.selection, "codeBlock");
    expect(look(editing)).toEqual(["a @Ada https://nibloft.example/page/p1", "b", "<f>"]);
  });

  test("a link on a selection, a new address for the one at the caret, none any more, and words put in as one", () => {
    const { editing, at } = open(line("go here now"));
    editing.link(at(0, 3, 7), "https://a.example");
    expect(look(editing)).toEqual(["go {here} now"]);
    editing.select(at(0, 5));
    expect(editing.active.link).toBe(true);
    expect(editing.address).toBe("https://a.example");
    editing.link(at(0, 5), "https://b.example");
    editing.select(at(0, 7));
    expect(editing.address).toBe("https://b.example");
    editing.link(at(0, 7), null);
    expect(look(editing)).toEqual(["go here now"]);
    editing.link(at(0, 11), "https://c.example", "c.example");
    editing.type(editing.selection, "!");
    expect(look(editing)).toEqual(["go here now{c.example}!"]);
  });

  test("the depth of an entry, and spaces before lines of code", () => {
    const { editing, at } = open(bullets(entry(line("a")), entry(line("b"))), code("x\ny\n\tz"));
    editing.indent(at(1, 0), true);
    expect(look(editing).slice(0, 2)).toEqual(["- a", "  - b"]);
    editing.indent(at(1, 0), false);
    expect(look(editing).slice(0, 2)).toEqual(["- a", "- b"]);
    editing.indent(at(2, 0, 3), true);
    expect(editing.lines[2]!.node.textContent).toBe("  x\n  y\n\tz");
    editing.indent(at(2, 0, 8), false);
    expect(editing.lines[2]!.node.textContent).toBe("x\ny\n\tz");
  });
});

describe("what is put in", () => {
  test("pasted text is a line for each line, with links for its addresses and signs as they are", () => {
    const { editing, at } = open(line("ab"));
    editing.paste(at(0, 1), "1\n\n  **2** https://a.example/x\n");
    expect(look(editing, true)).toEqual(["a1", "", "  **2** {https://a.example/x}|b"]);
  });

  test("an address over words is their link, and that of a page a link to it", () => {
    const { editing, at } = open(line("words"));
    editing.paste(at(0, 0, 5), " https://a.example ");
    expect(look(editing)).toEqual(["{words}"]);
    editing.paste(at(0, 5), "https://nibloft.example/page/p1");
    expect(look(editing)).toEqual(["{words}<p1>"]);
  });

  test("in code everything is text", () => {
    const { editing, at } = open(code("ab"));
    editing.paste(at(0, 1), "\n- **x**\n");
    expect(editing.toJSON().content).toEqual([code("a\n- **x**\nb")]);
  });

  test("content with its structure goes in as it is, and none that a comment cannot hold", () => {
    const { editing, at } = open(line("a"));
    expect(editing.pasteNodes(at(0, 1), [bullets(entry(line("x")), entry(line("y")))], 0, 0)).toBe(true);
    expect(look(editing)).toEqual(["a", "- x", "- y"]);
    const before = editing.version;
    expect(editing.pasteNodes(at(0, 1), [{ type: "heading", content: [text("h")] }], 0, 0)).toBe(false);
    expect(editing.pasteNodes(at(0, 1), [{ type: "bulletList", content: [line("h")] }], 0, 0)).toBe(false);
    expect(editing.version).toBe(before);
  });

  test("a file is found, and taken out wherever it is", () => {
    const { editing, at } = open(line("ab"));
    editing.select(at(0, 1));
    editing.insertFiles(["k"]);
    expect(editing.files).toEqual(["k"]);
    expect(look(editing, true)).toEqual(["a<k>|b"]);
    editing.removeFile("k");
    expect(look(editing)).toEqual(["ab"]);
  });

  test("files go where the caret is, in place of what is selected, and after a block of code", () => {
    const { editing, at } = open(line("abc"));
    editing.select(at(0, 1, 2));
    editing.insertFiles(["k", "l"]);
    expect(look(editing, true)).toEqual(["a<k><l>|c"]);
    editing.undo();
    expect(look(editing)).toEqual(["abc"]);

    const inCode = open(code("a"));
    inCode.editing.select(inCode.at(0, 1));
    inCode.editing.insertFiles(["k"]);
    expect(inCode.editing.toJSON().content).toEqual([code("a"), line({ type: "commentFile", attrs: { key: "k" } })]);
    inCode.editing.type(inCode.editing.selection, "b");
    expect(inCode.editing.toJSON().content!.at(-1)).toEqual(line({ type: "commentFile", attrs: { key: "k" } }, "b"));
  });

  test("nothing is in an empty one, whatever its lines are, and a space is something", () => {
    expect(open().editing.empty).toBe(true);
    expect(open(line(), bullets(entry(line()))).editing.empty).toBe(true);
    expect(open(line({ type: "commentFile", attrs: { key: "k" } })).editing.empty).toBe(false);
    expect(open(line(" ")).editing.empty).toBe(false);
  });
});

describe("keys of items", () => {
  test("a finished key becomes a link, and Backspace right after makes it text for good", () => {
    const { editing, type } = open();
    type("see WEB-12");
    expect(editing.writtenKeys()).toEqual([]);
    expect(editing.writtenKeys(true)).toEqual(["WEB-12"]);
    type(",");
    expect(editing.writtenKeys()).toEqual(["WEB-12"]);
    expect(editing.linkKeys(new Map([["WEB-12", "p1"]]))).toBe(true);
    expect(look(editing, true)).toEqual(["see <p1>,|"]);
    const { from } = editing.selection;
    editing.delete({ from: { ...from, offset: from.offset - 1 }, to: from });
    expect(look(editing)).toEqual(["see WEB-12,"]);
    expect(editing.writtenKeys(true)).toEqual([]);
  });

  test("words, code, links, keys that name nothing and those that were there stay text", () => {
    const { editing } = open(line("covid-19 ", text("WEB-1", "code"), " x/WEB-2 WEB-3-b @WEB-4 "));
    expect(editing.writtenKeys(true)).toEqual([]);
    const kept = new CommentEditing({ type: "doc", content: [line("WEB-5 and WEB-6")] }, {}, "WEB-5");
    expect(kept.writtenKeys(true)).toEqual(["WEB-6"]);
    kept.linkKeys(new Map([["WEB-6", null]]), true);
    expect(kept.writtenKeys(true)).toEqual([]);
  });
});

test("a line keeps its name while it is the same line", () => {
  const { editing, at } = open(line("one"), line("two"), line("three"));
  const [one, two, three] = editing.lines.map(({ ref }) => ref);
  editing.type(at(1, 1), "X");
  editing.format(at(1, 0), "bullet");
  expect(editing.lines.map(({ ref }) => ref)).toEqual([one, two, three]);
  editing.enter(at(1, 2).from);
  const refs = editing.lines.map(({ ref }) => ref);
  expect([refs[0], refs[1], refs[3]]).toEqual([one, two, three]);
  expect(new Set(refs).size).toBe(4);
  editing.delete({ from: at(0, 1).from, to: at(3, 1).to });
  expect(editing.lines.map(({ ref }) => ref)).toEqual([one]);
  expect(look(editing, true)).toEqual(["o|hree"]);
});
