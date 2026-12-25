import { describe, expect, it } from "vitest";
import { readReferenceDocument } from "../../../src/library/document";
import { imageAttachments, readBlocks, type ReadBlock, type Span } from "../../../src/document/read/model";
import { bytes, editorFamilies } from "../edit/helpers";

/**
 * What the read view makes of the blocks the editor shows as cards today, from the bytes the web's own editor writes
 * (`editor-families.json`, generated in `apps/web/test/documentModelFixtures.test.ts`). Each case follows a line that
 * names it.
 */
const read = (name: keyof typeof editorFamilies) => readBlocks(readReferenceDocument(bytes(editorFamilies[name])), "https://notes.example.com");

/** The blocks without their keys, which `keys` checks. */
type Keyless<T> = T extends readonly (infer Item)[]
  ? Keyless<Item>[]
  : T extends object
    ? { [Key in keyof T as Key extends "key" ? never : Key]: Keyless<T[Key]> }
    : T;
function keyless<T>(value: T): Keyless<T> {
  if (Array.isArray(value)) return value.map(keyless) as Keyless<T>;
  if (!value || typeof value !== "object") return value as Keyless<T>;
  return Object.fromEntries(Object.entries(value).flatMap(([key, field]) => (key === "key" ? [] : [[key, keyless(field)]]))) as Keyless<T>;
}

/** Each case by the line before it. */
function cases(name: keyof typeof editorFamilies) {
  const blocks = read(name);
  const found: Record<string, Keyless<ReadBlock>> = {};
  for (const [index, block] of blocks.entries()) {
    const line = blocks[index - 1];
    if (block.kind === "paragraph" || line?.kind !== "paragraph") continue;
    found[line.prose.spans.map((span) => (span.kind === "text" ? span.text : "")).join("")] = keyless(block);
  }
  return found;
}

const text = (value: string, marks: Partial<Extract<Span, { kind: "text" }>> = {}): Span => ({ kind: "text", text: value, ...marks });
const line = (...spans: (string | Span)[]) => ({ kind: "paragraph", prose: { spans: spans.map((span) => (typeof span === "string" ? text(span) : span)) } });
const list = (style: string, items: object[], start = 1) => ({ kind: "list", style, start, numbering: "1", items });
const item = (...children: object[]) => ({ children });

describe("the read view draws the blocks the web writes", () => {
  it("callouts: colour, no emoji, a list inside, in a list item and nested", () => {
    expect(cases("callouts")).toEqual({
      "background colour": { kind: "callout", emoji: "🧭", background: "blue", children: [line("Follow the river."), line()] },
      "text colour": { kind: "callout", emoji: "🥾", color: "red", children: [line("Mind the ", text("wet", { bold: true }), " rocks.")] },
      "without emoji": { kind: "callout", emoji: "", children: [line("No picture on this one.")] },
      "holding a list": {
        kind: "callout",
        emoji: "🎒",
        children: [
          { kind: "heading", level: 3, prose: { spans: [text("To pack")] } },
          list("bullet", [item(line("Rope"), list("ordered", [item(line("Long")), item(line("Short"))], 2)), item(line("Lamp"))]),
          list("task", [
            { checked: true, ...item(line("Water")) },
            { checked: false, ...item(line("Bread")) },
          ]),
        ],
      },
      "inside a list item": list("bullet", [
        item(line("Second day"), { kind: "callout", emoji: "⛺", children: [line("Camp by the lake.")] }),
        item(line("Third day")),
      ]),
      "two nested": {
        kind: "callout",
        emoji: "🌧️",
        children: [line("If it rains"), { kind: "callout", emoji: "🏠", children: [line("stay at the hut")] }, line("and wait.")],
      },
    });
    expect(read("callouts")[1]!.key).toBe("b.1:callout-id");
  });

  it("toggles: heading levels, empty title, empty content, nested, in a list item, a title with bold and a link", () => {
    const toggle = (summary: Span[], children: object[], more: object = {}) => ({
      kind: "toggle",
      level: null,
      summary: { spans: summary },
      children,
      ...more,
    });
    expect(cases("toggles")).toEqual({
      "heading level 1": toggle([text("Birds")], [line("Heron")], { level: 1 }),
      "heading level 2": toggle([text("Water birds")], [line("Grebe"), line("Coot")], { level: 2, color: "green" }),
      "heading level 3": toggle([text("Ducks")], [line("Teal")], { level: 3 }),
      "empty title": toggle([], [line("Under no title")]),
      "empty content": toggle([text("Nothing inside")], [line()]),
      nested: toggle([text("Outer")], [line("Before the inner one"), toggle([text("Inner")], [line("Innermost line")]), line("After the inner one")]),
      "in a list item": list("ordered", [item(line("First stop"), toggle([text("Details of the stop")], [line("Bridge")])), item(line("Second stop"))]),
      "title with bold and a link": toggle(
        [text("See "), text("all", { bold: true }), text(" the "), text("maps", { link: { kind: "web", href: "https://example.com/maps" } })],
        [line("Folded")],
      ),
    });
    expect(read("toggles")[1]!.key).toBe("b.1:toggle-id");
  });

  it("code: every line, blank ones and tabs included, with its language and wrapping", () => {
    const code = (value: string, language: string | null, wrap = false) => ({ kind: "code", language, text: value, wrap });
    const rows = Array.from({ length: 240 }, (_, index) => `row ${index + 1}`);
    expect(cases("code")).toEqual({
      "no language": code("plain words, no language", null),
      "wrap on": code("a long line that wraps on the screen", "bash", true),
      empty: code("", "python"),
      "blank last line": code("first\n\nthird\n", "ts"),
      tabs: code("if ok {\n\tgo()\n\t\treturn\n}\t// end", "go"),
      "more than 200 lines": code(rows.join("\n"), "plaintext"),
    });
    expect(read("code")[3]!.key).toBe("b.3:code-id");
  });

  it("link cards: one, several with images, and cards with missing fields", () => {
    const cards = cases("linkCards");
    expect(cards).toEqual({
      "one card": {
        kind: "linkCards",
        cards: [{ href: "https://example.com/herons", title: "Herons", description: "Where they nest", attachmentId: null }],
      },
      "several, with images": {
        kind: "linkCards",
        cards: [
          {
            href: "https://example.com/lake",
            title: "The lake",
            description: "",
            attachmentId: null,
            preview: { url: "https://images.example.com/lake.jpg", host: "images.example.com" },
          },
          { href: "/page/0b7c1f7e-3f43-4a2b-9a51-0f1e2d3c4b5a", title: "Route", description: "Day by day", attachmentId: "route-map" },
          { href: "mailto:guide@example.com", title: "The guide", description: "", attachmentId: null },
        ],
      },
      "missing fields": {
        kind: "linkCards",
        cards: [
          { href: "https://example.com/only-the-address", title: "", description: "", attachmentId: null },
          { href: "https://example.com/untitled", title: "", description: "No title", attachmentId: null },
        ],
      },
    });
    expect([...imageAttachments(read("linkCards"))]).toEqual(["route-map"]);
  });

  it("a group mention: its name, at the start, inside and at the end of a line and in a to-do", () => {
    const team: Span = { kind: "user", name: "Field team" };
    expect(keyless(read("mentions"))).toEqual([
      line("Ask ", team, " about the map"),
      line(team, " and ", { kind: "user", name: "Reader" }, team),
      list("task", [{ checked: false, ...item(line("Carry the tent ", team)) }]),
      line("after the mentions"),
    ]);
  });

  it("a page of headings and toggle headings, with the contents under its title", () => {
    const [title, contents, ...rest] = read("contents");
    expect(title).toMatchObject({ kind: "heading", level: 1 });
    expect(contents).toMatchObject({ kind: "contents", key: "b.1:contents-id" });
    expect(keyless(rest)).toEqual([
      line("below the contents"),
      { kind: "heading", level: 2, prose: { spans: [text("Morning")] } },
      {
        kind: "toggle",
        level: 2,
        summary: { spans: [text("Afternoon")] },
        children: [{ kind: "heading", level: 3, prose: { spans: [text("Lunch")] } }, line("By the water")],
      },
      { kind: "toggle", level: null, summary: { spans: [text("Not a heading")] }, children: [line("Plain toggle")] },
      { kind: "heading", level: 2, prose: { spans: [] } },
      { kind: "heading", level: 3, prose: { spans: [text("Late "), text("evening", { italic: true })] } },
      line("after the contents"),
    ]);
  });
});

/** The entries of the table of contents the read view draws, as `level text`. */
function contentsEntries() {
  const block = read("contents")[1]!;
  if (block.kind !== "contents") throw new Error("The page has no contents block");
  return block.headings.map(({ level, text: value }) => `${level} ${value}`);
}

describe("what the read view leaves out", () => {
  it("the contents list the page's headings, one without text included, and no toggle heading", () => {
    expect(contentsEntries()).toEqual(["1 Field notes", "2 Morning", "3 Lunch", "2 ", "3 Late evening"]);
  });
  // The web's list (`headingsOf` in apps/web/src/editor/TableOfContentsView.tsx), read from a real browser in
  // `families.web.mixed.mjs`.
  it.fails("FAULT: the contents list what the web's do: toggle headings too, and no heading without text", () => {
    expect(contentsEntries()).toEqual(["1 Field notes", "2 Morning", "2 Afternoon", "3 Lunch", "3 Late evening"]);
  });

  const lake = () => {
    const block = read("linkCards")[3]!;
    if (block.kind !== "linkCards") throw new Error("The page has no link cards");
    return block.cards[0]!;
  };
  it("a card's emoji is not in what the read view draws", () => {
    expect(lake().title).toBe("The lake");
    expect(JSON.stringify(lake())).not.toContain("🦆");
  });
  it.fails("FAULT: a link card shows the emoji the web shows before its title", () => {
    expect(JSON.stringify(lake())).toContain("🦆");
  });
});
