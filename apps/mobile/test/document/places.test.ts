import { afterAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createEditingContext } from "../../src/document/edit/context";
import { cardName, readCard, valueForRef } from "../../src/document/edit/describe";
import { displayRefs, elementRef, locate, placeOf, readPath, type Place } from "../../src/document/places";
import { pathOf, readBlocks, type ReadBlock } from "../../src/document/read/model";
import { projectDocumentReferences } from "../../src/library/document";
import { DOCUMENT_FIELD } from "../../src/reuse/document";
import { documentEntries } from "../../src/search/document";
import { bytes, contentDocument, freshDisplay, loadDocument } from "./edit/helpers";
import web from "./fixtures/page-places.json";

/**
 * Places in a page: the block a search result, a task or a link names. The page and what the web's editor finds in it
 * are written by the web's own code (`apps/web/test/documentPlacesFixture.test.ts`).
 */

const doc = loadDocument(bytes(web.update), 7);
const context = createEditingContext(doc.getXmlFragment(DOCUMENT_FIELD), {});
const display = freshDisplay(doc, context.binding);
const shown = new Map(display.map((block) => [block.ref as string, block]));
/** The page with every toggle open, as each opens once a place in it is shown. */
const toggles = [...doc.getXmlFragment(DOCUMENT_FIELD).createTreeWalker((node) => node instanceof Y.XmlElement && node.nodeName === "details")];
const opened = new Map(
  freshDisplay(doc, context.binding, new Set(toggles.map((toggle) => elementRef(toggle as Y.XmlElement)))).map((block) => [block.ref as string, block]),
);
const read = readBlocks(projectDocumentReferences(doc));
afterAll(() => context.destroy());

/** The text the web's `textContent` gives: the words of an element and everything in it, without its inline blocks. */
function textOf(element: Y.XmlElement): string {
  return element
    .toArray()
    .map((child) => {
      if (child instanceof Y.XmlText) return (child.toDelta() as { insert: unknown }[]).map(({ insert }) => insert).join("");
      return child instanceof Y.XmlElement ? textOf(child) : "";
    })
    .join("");
}
const found = (place: Place) => {
  const element = locate(doc, place);
  return element ? { type: element.nodeName, text: textOf(element) } : null;
};

/** Every part of the read view a jump can reach, by its path: blocks, list items, cells, tabs and toggles' own lines. */
function parts(blocks: readonly ReadBlock[], found = new Map<string, string>()) {
  for (const block of blocks) {
    found.set(pathOf(block.key), block.kind);
    switch (block.kind) {
      case "list":
        for (const item of block.items) parts(item.children, found.set(pathOf(item.key), "item"));
        break;
      case "quote":
      case "callout":
        parts(block.children, found);
        break;
      case "toggle":
        parts(block.children, found.set(`${pathOf(block.key)}.s`, "summary"));
        break;
      case "table":
        for (const row of block.rows) for (const cell of row.cells) parts(cell.children, found.set(pathOf(cell.key), "cell"));
        break;
      case "columns":
        for (const column of block.columns) parts(column.children, found);
        break;
      case "tabs":
        for (const tab of block.tabs) parts(tab.children, found.set(pathOf(tab.key), "tab"));
        break;
    }
  }
  return found;
}
const reached = parts(read);

describe("the element at a place", () => {
  it.each(Object.entries(web.words))("finds the word %s where the web does", (find, expected) => {
    expect(found({ find })).toEqual(expected);
  });

  it.each(Object.entries(web.blocks))("finds the block %s by its ID as the web does", (block, expected) => {
    expect(found({ block })).toEqual(expected);
  });

  it("finds the block of text that a comment's passage starts in, wherever that is by now, and none once it is gone", () => {
    const own = loadDocument(bytes(web.update), 9);
    const root = own.getXmlFragment(DOCUMENT_FIELD);
    const nested = locate(own, { find: "dogwood" })!;
    const text = nested.toArray().find((child) => child instanceof Y.XmlText)!;
    const passage = btoa(String.fromCharCode(...Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(text, 3))));
    expect(locate(own, { passage })).toBe(nested);
    const first = new Y.XmlElement("paragraph");
    root.insert(0, [first]);
    text.insert(0, "before ");
    expect(locate(own, { passage, visit: -1 })).toBe(nested);
    expect(displayRefs(nested)[0]).toBe(elementRef(nested));
    root.delete(0, root.length);
    expect(locate(own, { passage })).toBeUndefined();
    expect(locate(own, { passage: "not base64!" })).toBeUndefined();
    own.destroy();
  });

  it("counts to-dos as the web does", () => {
    expect(web.tasks.map((_, task) => found({ task }))).toEqual(web.tasks);
  });

  it("finds each root block by its Yjs ID, the locator search gives a block without one of its own", () => {
    for (const element of doc.getXmlFragment(DOCUMENT_FIELD).toArray() as Y.XmlElement[]) {
      expect(locate(doc, { block: elementRef(element) })).toBe(element);
    }
  });

  it("opens every locator the search index writes, at the found word inside a passage that is a whole list", () => {
    const passages = documentEntries(bytes(web.update));
    expect(passages.length).toBeGreaterThan(10);
    for (const { locator } of passages) expect(locate(doc, locator)).toBeDefined();
    const list = passages.find(({ parts }) => parts.join("").includes("bullet dogwood"))!;
    expect(found({ ...list.locator, find: "dogwood" })).toEqual({ type: "paragraph", text: "bullet dogwood" });
    // The item with an ID of its own is a passage of its own, with the list nested in it.
    const item = passages.find(({ locator }) => locator.block === "named-item")!;
    expect(found({ ...item.locator, find: "FIR" })).toEqual({ type: "paragraph", text: "nested fir" });
    // A word that is no longer there leaves the block itself.
    expect(found({ ...list.locator, find: "absent" })?.type).toBe("bulletList");
  });

  it("looks for the word only in the block it was found in", () => {
    const table = (doc.getXmlFragment(DOCUMENT_FIELD).toArray() as Y.XmlElement[]).find(({ nodeName }) => nodeName === "table")!;
    expect(found({ block: elementRef(table), find: "upas" })).toEqual({ type: "paragraph", text: "cell upas" });
    expect(found({ block: elementRef(table), find: "aspen" })?.type).toBe("table");
  });

  it("finds the words of mentions, dates and blocks without text of their own", () => {
    const other = contentDocument([
      { type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: "p" } }] },
      { type: "paragraph", content: [{ type: "userMention", attrs: { name: "Ada" } }] },
      { type: "mathBlock", attrs: { latex: "e=mc^2" } },
      { type: "fileQuote", attrs: { quote: "A quoted line" } },
    ]);
    const kinds = ["garden", "ada", "mc", "quoted"].map((find) => {
      const element = locate(other, { find }, (id) => (id === "p" ? "Garden plan" : null));
      return element && other.getXmlFragment(DOCUMENT_FIELD).toArray().indexOf(element);
    });
    expect(kinds).toEqual([0, 1, 2, 3]);
    other.destroy();
  });

  it("finds nothing for a block that has gone, whichever way it was named, and nothing else that has the word", () => {
    const gone = loadDocument(bytes(web.update), 8);
    gone.gc = false;
    const root = gone.getXmlFragment(DOCUMENT_FIELD);
    const at = (root.toArray() as Y.XmlElement[]).findIndex((element) => element.nodeName === "taskList");
    const list = root.get(at) as Y.XmlElement;
    const nested = locate(gone, { task: 1 })!;
    const refs = [elementRef(list), elementRef(nested)];
    root.delete(at, 1);
    for (const block of [...refs, "gone", "AAAA", "not base64!"]) {
      expect(locate(gone, { block })).toBeUndefined();
      expect(locate(gone, { block, find: "task" })).toBeUndefined();
    }
    expect(locate(gone, { task: 0 })).toBeUndefined();
    // The element itself is still there while an undo step can bring it back.
    expect(valueForRef(gone, refs[0]!)).toBe(list);
    gone.destroy();
  });
});

describe("the block an element shows as", () => {
  const first = (place: Place) => displayRefs(locate(doc, place)!).find((ref) => shown.has(ref));

  it("is itself for a block of text, whatever it is in, if the editor shows its container line by line", () => {
    for (const find of ["aspen", "birch", "cedar", "dogwood", "elm", "fir", "ginkgo", "hazel", "juniper", "kauri", "larch", "CAFE"]) {
      const element = locate(doc, { find })!;
      expect(first({ find })).toBe(elementRef(element));
    }
  });

  it("is the first line of a list, an item, a to-do or a callout, which are no blocks of the display", () => {
    const line = (find: string) => elementRef(locate(doc, { find })!);
    expect(first({ block: "named-item" })).toBe(line("elm"));
    expect(first({ task: 1 })).toBe(line("hazel"));
    expect(first({ block: elementRef(locate(doc, { block: "named-item" })!.parent as Y.XmlElement) })).toBe(line("dogwood"));
    expect(first({ block: elementRef(locate(doc, { find: "larch" })!.parent as Y.XmlElement) })).toBe(line("larch"));
  });

  it("is the closed toggle's title for the toggle, and nothing on display for what it holds", () => {
    const line = (find: string) => elementRef(locate(doc, { find })!);
    expect(first({ block: "toggle-heading" })).toBe(line("pine"));
    for (const find of ["oak", "quince"]) {
      expect(displayRefs(locate(doc, { find })!).some((ref) => shown.has(ref))).toBe(false);
      expect(displayRefs(locate(doc, { find })!).find((ref) => opened.has(ref))).toBe(line(find));
    }
  });

  it("is the card for anything inside a block the editor shows as one", () => {
    const names = { teak: "table", willow: "columns", zelkova: "tabsBlock", acacia: "tabsBlock" };
    for (const [find, name] of Object.entries(names)) {
      const ref = first({ find })!;
      expect(shown.get(ref)?.kind).toBe("card");
      expect((valueForRef(doc, ref) as Y.XmlElement).nodeName).toBe(name);
    }
  });

  it("exists for every element of the page once the toggles around it are open", () => {
    const walk = (parent: Y.XmlFragment) => {
      for (const child of parent.toArray()) {
        if (!(child instanceof Y.XmlElement)) continue;
        expect(displayRefs(child).some((ref) => opened.has(ref))).toBe(true);
        walk(child);
      }
    };
    walk(doc.getXmlFragment(DOCUMENT_FIELD));
  });
});

describe("the read view's path of an element", () => {
  it.each([
    ["aspen", "paragraph"],
    ["elm", "paragraph"],
    ["fir", "paragraph"],
    ["hazel", "paragraph"],
    ["kauri", "paragraph"],
    ["larch", "paragraph"],
    ["maple", "code"],
    ["nutmeg", "summary"],
    ["oak", "paragraph"],
    ["pine", "summary"],
    ["rowan", "paragraph"],
    ["teak", "paragraph"],
    ["willow", "paragraph"],
    ["zelkova", "paragraph"],
    ["acacia", "tab"],
  ])("reaches %s in a %s", (find, kind) => {
    expect(reached.get(readPath(locate(doc, { find })!)!)).toBe(kind);
  });

  it("reaches items, to-dos and toggles by their ID or rank", () => {
    expect(reached.get(readPath(locate(doc, { block: "named-item" })!)!)).toBe("item");
    expect(reached.get(readPath(locate(doc, { task: 2 })!)!)).toBe("item");
    expect(reached.get(readPath(locate(doc, { block: "toggle-heading" })!)!)).toBe("toggle");
  });
});

describe("the contents block", () => {
  const contents = doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement;

  it("lists the headings and toggle headings the web lists, in the read view, each with the path of its block", () => {
    const [block] = read;
    if (block?.kind !== "contents") throw new Error("the page starts with its contents");
    expect(block.headings.map(({ level, text }) => ({ level, text }))).toEqual(web.headings);
    expect(web.headings.map(({ text }) => text)).toContain("Toggle heading pine");
    for (const { key } of block.headings) expect(["heading", "toggle"]).toContain(reached.get(pathOf(key)));
  });

  it("lists the same on the editor's card, from the whole page, each with the ref of its element", () => {
    const card = readCard(doc, elementRef(contents))!;
    if (card.kind !== "contents") throw new Error("not a contents block");
    expect(card.headings.map(({ level, text }) => ({ level, text }))).toEqual(web.headings);
    for (const { key, text } of card.headings) {
      const element = locate(doc, { block: key })!;
      expect(textOf(element)).toContain(text);
      expect(displayRefs(element).some((ref) => opened.has(ref))).toBe(true);
    }
    expect(cardName(card, (key) => key).label).toBe("toc.title");
    expect(shown.get(elementRef(contents))).toMatchObject({ kind: "card", preview: "Chapter birch\nIn a callout\nIn a toggle" });
  });

  it("lists the page's headings wherever it is, also in a list or a table", () => {
    const other = contentDocument([
      { type: "bulletList", content: [{ type: "listItem", content: [{ type: "tableOfContents" }] }] },
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "After" }] },
    ]);
    const [list] = readBlocks(projectDocumentReferences(other));
    expect(list?.kind === "list" && list.items[0]?.children[0]).toMatchObject({ kind: "contents", headings: [{ level: 2, text: "After" }] });
    other.destroy();
  });
});

it("reads a place from a locator, and none from one that names only a page or a file", () => {
  expect(placeOf(undefined)).toBeUndefined();
  expect(placeOf({ pageId: "p" }, 1)).toBeUndefined();
  expect(placeOf({ pageId: "p", file: "f", annotation: "a" })).toBeUndefined();
  expect(placeOf({ pageId: "p", block: "b", find: "word" }, 2)).toEqual({ block: "b", find: "word", visit: 2 });
  expect(placeOf({ pageId: "p", task: 0 })).toEqual({ task: 0 });
});
