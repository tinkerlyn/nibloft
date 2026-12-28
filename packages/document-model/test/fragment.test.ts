import { describe, expect, test } from "vitest";
import { bindDocument, COPY_LIMIT, FRAGMENT_DEPTH, HTML_LIMIT, readFragment, readHtml, type CopyRules } from "../src/index";
import { HTML_PARTS } from "../src/html";
import clipboard from "./fixtures/clipboard.json";
import { body, bullets, callout, divider, FAMILIES, item, numbers, open, p, pageOf, quote, textBlocks, toDo, toDos, toggle, type Node } from "./ranges-fixture";

/** What is read of a pasteboard any app can write to, and what a copy puts on it. */

const rules: CopyRules = {
  address: (href) => (/^https?:\/\/[^\s"]+$/.test(href) ? href : null),
  repeat: (rule) => (rule === "1w" ? rule : null),
  page: (href) => (href.startsWith("https://notes.example/page/") ? href.slice(27) : null),
  label: (name, attrs) => `${name} ${attrs.title ?? attrs.date ?? ""}`,
  opaque: ({ name }) => `[${name}]`,
  card: ({ name }) => `[${name}]`,
  pageAddress: (pageId) => `https://notes.example/page/${pageId}`,
  pageTitle: (pageId) => (pageId === "renamed" ? "New name" : undefined),
};

type Json = Record<string, unknown>;
const t = (text: string, ...marks: Json[]) => ({ type: "text", text, marks });
const line = (...content: unknown[]) => ({ type: "paragraph", content });
const whole = (content: unknown, more: Json = {}) => ({ version: 1, openStart: 0, openEnd: 0, content, ...more });
const read = (value: unknown, limit?: number) => readFragment(value, rules, limit)?.slice;
/** What came out of a paragraph with this in it, as ProseMirror writes nodes down. */
const shown = (...content: unknown[]) => read(whole([line(...content)]))?.content.toString();
const attrsOf = (node: Json) => read(whole([node]))!.content.firstChild!.attrs;
const linkOn = (attrs: unknown) => read(whole([line(t("x", { type: "link", attrs }))]))!.content.firstChild!.firstChild!.marks[0]?.attrs;

describe("what is no fragment is not read at all", () => {
  test.each<[string, unknown]>([
    ["nothing", undefined],
    ["a text", "paragraph"],
    ["a list", [line(t("x"))]],
    ["no version", { openStart: 0, openEnd: 0, content: [line(t("x"))] }],
    ["another version", whole([line(t("x"))], { version: 2 })],
    ["a version of another type", whole([line(t("x"))], { version: "1" })],
    ["no content", whole(undefined)],
    ["empty content", whole([])],
    ["content of another type", whole({ type: "paragraph" })],
    ["a negative depth", whole([line(t("x"))], { openStart: -1 })],
    ["a depth that is no number", whole([line(t("x"))], { openEnd: "1" })],
    ["a node that is no object", whole([line(t("x")), "x"])],
    ["a node without a name", whole([{ content: [t("x")] }])],
    ["a node with a name of another type", whole([{ type: 7 }])],
    ["text that is no text", whole([line({ type: "text", text: 7 })])],
    ["content in a block that is no list", whole([{ type: "paragraph", content: "x" }])],
    ["marks that are no list", whole([line({ type: "text", text: "x", marks: { type: "bold" } })])],
    ["a mark that is no object", whole([line({ type: "text", text: "x", marks: ["bold"] })])],
    ["attributes that are no object", whole([{ type: "heading", attrs: [1], content: [t("x")] }])],
  ])("%s", (_, value) => expect(read(value)).toBeUndefined());

  test("one that says to be cut open deeper than it nests is cut open as deep as it does", () => {
    const slice = read(whole([line(t("x"))], { openStart: 99, openEnd: 1e9 }))!;
    expect([slice.openStart, slice.openEnd]).toEqual([1, 1]);
  });
});

describe("limits", () => {
  const nested = (depth: number, inner: unknown = line(t("x"))) => {
    let node = inner;
    for (let count = 0; count < depth; count++) node = { type: "blockquote", content: [node] };
    return whole([node]);
  };
  test("nesting", () => {
    expect(read(nested(FRAGMENT_DEPTH - 1))).toBeDefined();
    expect(read(nested(FRAGMENT_DEPTH))).toBeUndefined();
    // Blocks it does not know nest as deep as any.
    let node: unknown = line(t("x"));
    for (let count = 0; count < 50_000; count++) node = { type: "columns", content: [node] };
    expect(read(whole([node]))).toBeUndefined();
  });
  test("size: a long text, many short ones, many empty blocks, and long attributes all count", () => {
    expect(read(whole([line(t("x".repeat(COPY_LIMIT - 1000)))]))).toBeDefined();
    expect(read(whole([line(t("x".repeat(COPY_LIMIT)))]))).toBeUndefined();
    expect(read(whole(Array.from({ length: COPY_LIMIT }, () => line())))).toBeUndefined();
    expect(read(whole([line(...Array.from({ length: COPY_LIMIT }, () => t("x")))]))).toBeUndefined();
    expect(read(whole([line(...Array.from({ length: COPY_LIMIT }, () => ({ type: "hardBreak" })))]))).toBeUndefined();
    expect(read(whole([line(t("\n".repeat(COPY_LIMIT / 2)))]))).toBeUndefined();
    const href = `https://a.example/${"x".repeat(COPY_LIMIT)}`;
    expect(shown(t("x", { type: "link", attrs: { href } }))).toBeUndefined();
    expect(shown({ type: "linkChip", attrs: { href: "https://a.example", title: "x".repeat(COPY_LIMIT) } })).toBeUndefined();
    expect(shown({ type: "mathInline", attrs: { latex: "x".repeat(COPY_LIMIT) } })).toBeUndefined();
  });
  test("a limit of the caller's own", () => {
    const value = whole([line(t("x".repeat(COPY_LIMIT)))]);
    expect(read(value, 2 * COPY_LIMIT)).toBeDefined();
  });
});

describe("blocks", () => {
  test("those the model does not know become the lines in them", () => {
    const cell = (text: string) => ({ type: "tableCell", content: [line(t(text))] });
    const table = { type: "table", content: [{ type: "tableRow", content: [cell("a"), cell("b")] }] };
    const blocks = [
      table,
      { type: "databaseEmbed", attrs: { databaseId: "d" } },
      { type: "image", attrs: { src: "https://a.example/x.png" } },
      { type: "doc", content: [line(t("inner"))] },
      { type: "__proto__", content: [line(t("p"))] },
      { type: "constructor", content: [line(t("c"))] },
    ];
    expect(read(whole(blocks))!.content.toString()).toBe('<paragraph("a"), paragraph("b"), paragraph("inner"), paragraph("p"), paragraph("c")>');
  });
  test("those in the wrong place get a place", () => {
    const wrong = [
      { type: "listItem", content: [line(t("no list"))] },
      { type: "bulletList", content: [line(t("no item")), { type: "taskItem", attrs: { checked: true }, content: [line(t("other item"))] }, t("text")] },
      { type: "blockquote", content: [t("a"), t("b"), line(t("c"))] },
      { type: "paragraph", content: [t("a"), { type: "heading", content: [t("b")] }] },
      { type: "listItem", content: [{ type: "bulletList", content: [] }] },
      { type: "blockquote" },
    ];
    expect(read(whole(wrong))!.content.toString()).toBe(
      '<paragraph("no list"), bulletList(listItem(paragraph("no item")), listItem(paragraph("other item")), listItem(paragraph("text"))), ' +
        'blockquote(paragraph("ab"), paragraph("c")), paragraph("ab"), paragraph, bulletList(listItem(paragraph)), blockquote(paragraph)>',
    );
  });
  test("looks are of the palette, and headings of a level there is", () => {
    const looks = (attrs: Json) => attrsOf({ type: "paragraph", attrs, content: [t("x")] });
    expect(looks({ color: "red-bg", textAlign: "right" })).toMatchObject({ color: "red-bg", textAlign: "right" });
    expect(looks({ color: "red;background:url(https://a.example)", textAlign: "center;position:fixed" })).toMatchObject({ color: null, textAlign: null });
    expect(looks({ color: "#ff0000", textAlign: ["left"] })).toMatchObject({ color: null, textAlign: null });
    expect(looks({ color: { toString: "red" }, textAlign: "left" })).toMatchObject({ color: null, textAlign: null });
    const level = (value: unknown) => attrsOf({ type: "heading", attrs: { level: value }, content: [t("x")] }).level as number;
    expect([1, 3, 0, 7, "2", null, 1.5].map(level)).toEqual([1, 3, 1, 1, 1, 1, 1]);
  });
  test("code is text and nothing else: the web removes a code block that has a mark, a mention or a chip in it", () => {
    const code = (attrs: unknown, ...content: unknown[]) => read(whole([{ type: "codeBlock", attrs, content }]))!.content.firstChild!;
    expect(code({ language: "ts", wrap: true, blockId: "b" }, t("one\n two\n")).toJSON()).toEqual({
      type: "codeBlock",
      attrs: { language: "ts", wrap: true, blockId: null, editedBy: null, editedByName: null, editedAt: null },
      content: [{ type: "text", text: "one\n two\n" }],
    });
    const hostile = code(
      { language: "x".repeat(65), wrap: "yes" },
      t("a", { type: "bold" }, { type: "link", attrs: { href: "https://a.example" } }),
      { type: "hardBreak" },
      { type: "userMention", attrs: { userId: "u-1", name: "Ann" } },
      { type: "linkChip", attrs: { href: "javascript:x", title: "Chip" } },
      { type: "pageLink", attrs: { pageId: "p-1", title: "Page" }, content: [t("As shown")] },
      { type: "mathInline", attrs: { latex: "x" } },
      line(t("b\r\nc\rd\u2028e\ufffc\ud800")),
      { type: "image", attrs: { src: "https://a.example/x.png" } },
      { type: "codeBlock", content: [t("f")] },
    );
    expect(hostile.toString()).toBe(`codeBlock("a\\nAnnChipAs shownxb\\nc\\nd\\nef")`);
    expect(hostile.attrs).toMatchObject({ language: null, wrap: false });
    expect(hostile.firstChild!.marks).toEqual([]);
    for (const content of [
      "x",
      ["x"],
      [{}],
      [{ type: "text" }],
      [t("x".repeat(COPY_LIMIT))],
      [
        { type: "hardBreak", content: 7 },
        { type: "a", content: 7 },
      ],
    ]) {
      expect(read(whole([{ type: "codeBlock", content }]))).toBeUndefined();
    }
    let node: unknown = t("x");
    for (let count = 0; count < 50_000; count++) node = { type: "columns", content: [node] };
    expect(read(whole([{ type: "codeBlock", content: [node] }]))).toBeUndefined();
    // Many short lines are text, not a node each.
    expect(code({}, t("x\n".repeat(10_000))).textContent).toHaveLength(20_000);
    // In a line of text, each of its newlines is a hard break.
    expect(shown(t("a"), { type: "codeBlock", content: [t("b\nc")] })).toBe('<paragraph("ab", hardBreak, "c")>');
  });
  describe("a toggle is a title and a box of blocks, once each: the web removes any other for everyone", () => {
    const summary = (...content: unknown[]) => ({ type: "detailsSummary", attrs: { blockId: "s" }, content });
    const box = (...content: unknown[]) => ({ type: "detailsContent", content });
    const [title, held] = [summary(t("title")), box(line(t("held")))];
    const details = (...content: unknown[]) => ({ type: "details", attrs: { level: 2, color: "red", blockId: "d", open: true }, content });
    const cut = (node: unknown, openStart: number, openEnd: number) => {
      const slice = read(whole([node], { openStart, openEnd }))!;
      return [slice.content.toString(), slice.openStart, slice.openEnd];
    };
    test("a whole one, with its look", () => {
      const slice = read(whole([details(summary(t("a", { type: "bold" }), t("\nb")), box(details(title, held)))]))!;
      expect(slice.content.toString()).toBe(
        '<details(detailsSummary(bold("a"), " b"), detailsContent(details(detailsSummary("title"), detailsContent(paragraph("held")))))>',
      );
      expect(slice.content.firstChild!.attrs).toEqual({ level: 2, color: "red", blockId: null });
      expect(attrsOf({ ...details(title, held), attrs: { level: 9, color: "x" } })).toEqual({ level: null, color: null, blockId: null });
    });
    test("one that is cut open at an end can lack what is beyond it", () => {
      expect(cut(details(title), 2, 2)).toEqual(['<details(detailsSummary("title"))>', 2, 2]);
      expect(cut(details(title), 0, 2)).toEqual(['<details(detailsSummary("title"))>', 0, 2]);
      expect(cut(details(held), 3, 0)).toEqual(['<details(detailsContent(paragraph("held")))>', 3, 0]);
      expect(cut(details(title, held), 2, 3)).toEqual(['<details(detailsSummary("title"), detailsContent(paragraph("held")))>', 2, 3]);
    });
    const mention = { type: "userMention", attrs: { userId: "u", name: "Ann" } };
    test.each<[string, unknown, string]>([
      ["two titles", details(title, summary(t("second")), held), '<paragraph("title"), paragraph("second"), paragraph("held")>'],
      ["two boxes", details(title, held, box(line(t("more")))), '<paragraph("title"), paragraph("held"), paragraph("more")>'],
      ["the box before the title", details(held, title), '<paragraph("held"), paragraph("title")>'],
      ["a mention in the title", details(summary(t("a "), mention), held), '<paragraph("a ", userMention), paragraph("held")>'],
      ["a block in the place of the title", details(line(t("title")), held), '<paragraph("title"), paragraph("held")>'],
      ["a divider between them", details(title, { type: "horizontalRule" }, held), '<paragraph("title"), horizontalRule, paragraph("held")>'],
      ["text beside them", details(title, t("text"), held), '<paragraph("title"), paragraph("text"), paragraph("held")>'],
      ["no box", details(title), '<paragraph("title")>'],
      ["no title", details(held), '<paragraph("held")>'],
      ["a title alone", title, '<paragraph("title")>'],
      [
        "a box alone, and one in a list",
        box(line(t("a")), { type: "bulletList", content: [held] }),
        '<paragraph("a"), bulletList(listItem(paragraph("held")))>',
      ],
      [
        "a title in a list and in a quote",
        { type: "blockquote", content: [{ type: "bulletList", content: [title] }, title] },
        '<blockquote(bulletList(listItem(paragraph("title"))), paragraph("title"))>',
      ],
      ["one in a line", line(t("a"), details(title, held)), '<paragraph("atitleheld")>'],
      ["one in a title", details(summary(details(title, held)), held), '<details(detailsSummary("titleheld"), detailsContent(paragraph("held")))>'],
      ["one in code", { type: "codeBlock", content: [details(title, held)] }, '<codeBlock("titleheld")>'],
    ])("%s", (_, node, lines) => {
      const slice = read(whole([node]))!;
      expect(slice.content.toString()).toBe(lines);
      slice.content.forEach((block) => block.check());
    });
    test("nothing in it, and one deeper than the limit", () => {
      expect(read(whole([details()]))).toBeUndefined();
      expect(read(whole([details(summary(), box())]))!.content.toString()).toBe("<details(detailsSummary, detailsContent(paragraph))>");
      let nested: unknown = line(t("x"));
      for (let count = 0; count < FRAGMENT_DEPTH; count++) nested = details(title, box(nested));
      expect(read(whole([nested]))).toBeUndefined();
      expect(read(whole([{ ...details(), content: title }]))).toBeUndefined();
    });
  });
  test("list numbering, repeats and emoji", () => {
    const list = (attrs: Json) => attrsOf({ type: "orderedList", attrs, content: [{ type: "listItem", content: [line(t("x"))] }] });
    expect(list({ start: 4, type: "a" })).toMatchObject({ start: 4, type: "a" });
    expect(list({ start: 1e300, type: "url(x)" })).toMatchObject({ start: 1, type: null });
    const item = (repeat: unknown) =>
      read(whole([{ type: "taskList", content: [{ type: "taskItem", attrs: { repeat, checked: "yes" } }] }]))!.content.firstChild!.firstChild!.attrs;
    expect(item("1w")).toMatchObject({ repeat: "1w", checked: false });
    expect(item("every day")).toMatchObject({ repeat: null });
    const emoji = (value: unknown) => attrsOf({ type: "callout", attrs: { emoji: value }, content: [line(t("x"))] }).emoji as string;
    expect([emoji("🌧️"), emoji("x".repeat(65)), emoji(7)]).toEqual(["🌧️", "💡", "💡"]);
  });
  test("who wrote a block, what links to it and when it reminds are not taken", () => {
    const given = { blockId: "b", editedBy: "u", editedByName: "Ann", editedAt: 1, onclick: "x", class: "y" };
    const attrs = attrsOf({ type: "paragraph", attrs: given, content: [t("x")] });
    expect(attrs).toEqual({ textAlign: null, color: null, blockId: null, editedBy: null, editedByName: null, editedAt: null });
    const due = attrsOf({ type: "taskList", attrs: { blockId: "b" }, content: [{ type: "taskItem", attrs: { repeatAt: "2026-01-01", blockId: "c" } }] });
    expect(due).toEqual({ blockId: null });
    expect(
      read(whole([{ type: "taskList", content: [{ type: "taskItem", attrs: { repeatAt: "2026-01-01", blockId: "c" } }] }]))!.content.firstChild!.firstChild!
        .attrs,
    ).toEqual({
      color: null,
      blockId: null,
      checked: false,
      repeat: null,
      repeatAt: null,
    });
  });
});

describe("text and marks", () => {
  test("text has nothing in it that an edit could not write", () => {
    expect(shown(t("a\ufffcb\ud800c\udc00d😀"))).toBe('<paragraph("abcd😀")>');
    expect(shown(t("a\r\nb\rc\u2028d\u2029e"))).toBe('<paragraph("a", hardBreak, "b", hardBreak, "c", hardBreak, "d", hardBreak, "e")>');
    expect(shown(t(""), t("\ufffc"))).toBe("<paragraph>");
  });
  test("only known marks, with colours of the palette", () => {
    expect(shown(t("x", { type: "bold", attrs: { onclick: "y" } }, { type: "comment", attrs: { id: 1 } }, { type: "toString" }))).toBe(
      '<paragraph(bold("x"))>',
    );
    expect(shown(t("x", { type: "textColor", attrs: { color: "url(x)" } }))).toBe('<paragraph("x")>');
    expect(shown(t("x", { type: "textColor", attrs: { color: "red-bg" } }))).toBe('<paragraph("x")>');
    expect(read(whole([line(t("x", { type: "highlight", attrs: { color: "#fff" } }))]))!.content.firstChild!.firstChild!.marks[0]!.attrs).toEqual({
      color: "yellow",
    });
  });
  test.each(["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,x", "vbscript:x", "file:///etc/passwd", " java\nscript:x", "", 7, null, undefined])(
    "a link to %j is none: its text stays",
    (href) => {
      expect(shown(t("x", { type: "link", attrs: { href } }))).toBe('<paragraph("x")>');
      expect(shown({ type: "linkChip", attrs: { href, title: "Chip" } })).toBe('<paragraph("Chip")>');
      expect(shown({ type: "linkChip", attrs: { href }, content: [t("As shown")] })).toBe('<paragraph("As shown")>');
    },
  );
  test("how a link opens and looks is the editor's, and an icon's address passes the check of a link", () => {
    const href = "https://a.example";
    expect(linkOn({ href, target: "_self", rel: "opener", class: "nt-button", title: "T", icon: "🔗" })).toEqual({
      href,
      target: "_blank",
      rel: "noopener noreferrer nofollow",
      class: null,
      title: "T",
      icon: "🔗",
    });
    expect(linkOn({ href, icon: "javascript://x" })).toMatchObject({ icon: null });
    expect(linkOn({ href, icon: "https://a.example/i.png" })).toMatchObject({ icon: "https://a.example/i.png" });
    expect(linkOn({ href, icon: "x".repeat(65) })).toMatchObject({ icon: null });
  });
});

describe("mentions, dates and pages", () => {
  const atom = (type: string, attrs: Json) => read(whole([line({ type, attrs })]))!.content.firstChild!.firstChild;
  test("a mention names a person or a group, and has no ID: the server tells nobody of one without", () => {
    const attrs = { id: "m", userId: "u-1", groupId: null, name: "Ann", by: "u-2" };
    expect(atom("userMention", attrs)!.attrs).toEqual({ id: null, userId: "u-1", groupId: null, name: "Ann", by: null });
    expect(atom("userMention", { name: "Ann" })!.text).toBe("Ann");
    expect(atom("userMention", { userId: "../x", name: "Ann" })!.text).toBe("Ann");
  });
  test("a date keeps no reminder, and is a date", () => {
    const attrs = { id: "d", date: "2026-12-31T09:30", reminder: 10, remindAt: "2026-12-31T09:20Z", remindUser: "u-1" };
    expect(atom("dateMention", attrs)!.attrs).toEqual({ id: null, date: "2026-12-31T09:30", reminder: null, remindAt: null, remindUser: null });
    expect(atom("dateMention", { date: "soon" })!.text).toBe("soon");
  });
  test("a date is one of the calendar, and a time one of the clock", () => {
    for (const date of ["2028-02-29", "0001-01-01", "9999-12-31", "2026-12-31T00:00", "2026-12-31T23:59"]) {
      expect([date, atom("dateMention", { date })!.attrs?.date]).toEqual([date, date]);
    }
    for (const date of ["2026-99-99", "2026-02-29", "2026-04-31", "2026-00-10", "2026-01-00", "2026-13-01", "2026-12-31T24:00", "2026-12-31T09:60"]) {
      expect([date, atom("dateMention", { date })!.text]).toEqual([date, date]);
    }
  });
  test("a page of this server is linked by its ID, one of another server by its address", () => {
    const page = (attrs: Json) => atom("pageLink", { title: "Title", ...attrs })!;
    expect(page({ pageId: "p-1", href: "https://notes.example/page/p-1" }).attrs).toEqual({ pageId: "p-1", title: null });
    // One that names another page than it leads to, and one of a server where the same ID is another page.
    for (const href of ["https://notes.example/page/p-2", "https://other.example/page/p-1"]) {
      expect([page({ pageId: "p-1", href }).text, page({ pageId: "p-1", href }).marks[0]!.attrs.href]).toEqual(["Title", href]);
    }
    expect([page({ pageId: "p-1", href: "javascript:x" }).text, page({ pageId: "p-1", href: "javascript:x" }).marks]).toEqual(["Title", []]);
    // An ID without an address does not say on which server the page is.
    for (const pageId of ["../admin", "p-1"]) expect([page({ pageId }).text, page({ pageId }).marks]).toEqual(["Title", []]);
    // One that the person who copied it could not see names no page, on the web too.
    expect(page({}).attrs).toEqual({ pageId: null, title: "Title" });
  });
  test("an inline node nobody knows leaves its text", () => {
    expect(atom("pluginInline", { title: "x" })).toBeNull();
    expect(shown({ type: "pluginInline", content: [t("As shown", { type: "bold" })] })).toBe('<paragraph(bold("As shown"))>');
  });
});

describe("HTML", () => {
  const html = (inner: string, header = "0 0 []") => inner.replace(/^<(\w+)/, (tag) => `${tag} data-pm-slice='${header}'`);
  const of = (inner: string, header?: string) => read(readHtml(html(inner, header)));

  test("the web editor's own, as it wrote it and as Safari did", () => {
    const [editor, safari] = [read(readHtml(clipboard.editor))!, read(readHtml(clipboard.safari))!];
    expect(editor.content.toString()).toBe(
      '<paragraph("Plain ", bold("bold"), " ", link("link"), " ", userMention, " ", linkChip, " ", pageLink, " ", dateMention, " ", textColor("red"), "  two spaces"), ' +
        'heading("Title"), bulletList(listItem(paragraph("One"), bulletList(listItem(paragraph("Nested")))), listItem(paragraph("Two"))), ' +
        'taskList(taskItem(paragraph("Done")), taskItem(paragraph("Open"))), blockquote(paragraph("Quoted")), ' +
        'callout(paragraph("Called", hardBreak, "out")), paragraph("Last line")>',
    );
    expect(editor.content.firstChild!.attrs).toMatchObject({ color: "red-bg", textAlign: "center" });
    // Safari keeps one of two spaces of the page the test wrote, which is how it shows them.
    expect(JSON.stringify(safari.content.toJSON())).toBe(JSON.stringify(editor.content.toJSON()).replace("  two spaces", " two spaces"));
    expect([safari.openStart, safari.openEnd]).toEqual([1, 1]);
  });

  /** As the web's editor put it on the clipboard. */
  test.each<[string, string, string, number, number]>([
    [
      "from its title to a line below",
      '<details data-color="red-bg" data-level="2" data-pm-slice="2 1 []"><summary data-placeholder="Toggle">title <strong>bold</strong></summary>' +
        '<div data-type="detailsContent"><p>held one</p><p>held two</p></div></details><p>aft</p>',
      '<details(detailsSummary("title ", bold("bold")), detailsContent(paragraph("held one"), paragraph("held two"))), paragraph("aft")>',
      2,
      1,
    ],
    [
      "in its title",
      '<summary data-placeholder="Toggle" data-pm-slice="1 1 [&quot;details&quot;,{&quot;color&quot;:&quot;red-bg&quot;,&quot;blockId&quot;:null,&quot;level&quot;:2}]">itle</summary>',
      '<details(detailsSummary("itle"))>',
      2,
      2,
    ],
    [
      "in what it holds",
      '<div data-type="detailsContent" data-pm-slice="2 2 [&quot;details&quot;,{&quot;color&quot;:&quot;red-bg&quot;,&quot;blockId&quot;:null,&quot;level&quot;:2}]"><p>eld one</p><p>held t</p></div>',
      '<details(detailsContent(paragraph("eld one"), paragraph("held t")))>',
      3,
      3,
    ],
  ])("a toggle, copied %s", (_, copied, content, openStart, openEnd) => {
    const slice = read(readHtml(copied))!;
    expect([slice.content.toString(), slice.openStart, slice.openEnd]).toEqual([content, openStart, openEnd]);
    expect(slice.content.firstChild!.attrs).toEqual({ level: 2, color: "red-bg", blockId: null });
  });
  test("a toggle that a stranger wrote", () => {
    const hostile = '<details data-level="2"><summary>a</summary><summary>b <span data-user-mention data-user-id="u">@Ann</span></summary><p>c</p></details>';
    expect(of(hostile)!.content.toString()).toBe('<paragraph("a"), paragraph("b ", userMention), paragraph("c")>');
  });

  test("what a browser puts before it changes nothing: the first line stays cut open", () => {
    const own = '<p data-pm-slice="1 1 []"> b</p><p>c</p>';
    for (const before of ["<meta charset='utf-8'>", '<meta charset="utf-8">\n', "<html><head><title>x</title></head><body><!--StartFragment-->"]) {
      const slice = read(readHtml(before + own))!;
      expect([slice.content.toString(), slice.openStart, slice.openEnd]).toEqual(['<paragraph(" b"), paragraph("c")>', 1, 1]);
    }
  });

  test("that of any other app is not read", () => {
    expect(readHtml("<p>Text</p>")).toBeUndefined();
    expect(readHtml("<p>data-pm-slice</p>")).toBeUndefined();
    expect(readHtml('<!-- <p data-pm-slice="0 0 []"> --><p>x</p>')).toBeUndefined();
    for (const header of ["", "0", "x y []", "-1 0 []", "0 0", "1111 0 []"]) expect(of("<p>x</p>", header)).toBeUndefined();
  });

  test("what surrounds the content is read with it, and nothing that is no list of blocks", () => {
    const header = JSON.stringify(["bulletList", { blockId: "b" }, "listItem", null]);
    const slice = of("<p>x</p>", `1 1 ${header}`)!;
    expect([slice.content.toString(), slice.openStart, slice.openEnd]).toEqual(['<bulletList(listItem(paragraph("x")))>', 3, 3]);
    expect(slice.content.firstChild!.attrs.blockId).toBeNull();
    for (const around of ["{}", "[", "null", '"x"', '["bulletList"]']) expect(of("<p>x</p>", `1 1 ${around}`)!.content.toString()).toBe('<paragraph("x")>');
    expect(of("<p>x</p>", `1 1 [7,{}]`)).toBeUndefined();
    expect(of("<p>x</p>", `1 1 ${JSON.stringify(Array.from({ length: 200 }, (_, index) => (index % 2 ? {} : "blockquote")))}`)).toBeUndefined();
  });

  test("scripts, styles, handlers and unknown elements leave nothing but text", () => {
    const slice = of(
      '<p onclick="alert(1)" style="position:fixed;text-align:center">a<script>alert(1)</script><style>p{}</style><!-- c --><img src=x onerror=alert(1)>' +
        "<iframe src='https://a.example'>f</iframe><custom-tag>b</custom-tag><a href='javascript:alert(1)'>c</a><svg><text>s</text></svg></p>",
    )!;
    const text = slice.content.textBetween(0, slice.content.size, "");
    expect(text).toBe("abc");
    expect(JSON.stringify(slice.content.toJSON())).not.toMatch(/alert|onclick|fixed|example/);
  });

  test("a table becomes its lines, and code stays code", () => {
    expect(of("<table><tbody><tr><th>a</th><td><p>b</p></td></tr></tbody></table>")!.content.toString()).toBe('<paragraph("a"), paragraph("b")>');
    const code = of('<pre data-wrap="" class="x"><code class="hljs language-c++">one\n  <span class="k">two</span>\n<strong>3</strong><br>4</code></pre>')!;
    expect(code.content.toString()).toBe('<codeBlock("one\\n  two\\n3\\n4")>');
    expect(code.content.firstChild!.attrs).toMatchObject({ language: "c++", wrap: true });
    expect(of("<pre>one\ntwo</pre>")!.content.firstChild!.attrs).toMatchObject({ language: null, wrap: false });
  });

  test("entities, unquoted attributes and tags without an end", () => {
    const slice = of("<p style=text-align:right>a &lt;b&gt; &amp;amp; &#39;&#x1F600;&#0;&#xD800;&bogus; < c<br>d<strong>e")!;
    expect(slice.content.toString()).toBe(`<paragraph("a <b> &amp; '😀&bogus; < c", hardBreak, "d", bold("e"))>`);
    expect(slice.content.firstChild!.attrs.textAlign).toBe("right");
  });

  test("the limits", () => {
    const small = html("<p>x</p>");
    expect(readHtml(small + " ".repeat(HTML_LIMIT - small.length))).toBeDefined();
    expect(readHtml(small + " ".repeat(HTML_LIMIT - small.length + 1))).toBeUndefined();
    expect(readHtml(html("<div>".repeat(300) + "x"))).toBeUndefined();
    expect(of("<ul><li>".repeat(40) + "x")).toBeUndefined();
  });

  test("elements and pieces of text are counted while they are read, before anything is made of them", () => {
    const of = (parts: number, part: string) => html(`<p>${part.repeat(parts)}</p>`);
    for (const [part, count] of [
      ["<", 1],
      ["<br>", 1],
      ["<b></b>", 1],
      ["<i> </i>", 2],
      ["x<br>", 2],
    ] as const) {
      expect([part, readHtml(of(HTML_PARTS / count - 10, part)) !== undefined]).toEqual([part, true]);
      expect([part, readHtml(of(HTML_PARTS / count + 10, part))]).toEqual([part, undefined]);
    }
    // At the length that is read, inside as many marks: each piece was copied again for each of them.
    for (const part of ["<", "<i> </i>"]) {
      const start = `${html("<p>x</p>")}<p>${"<b>".repeat(250)}`;
      const value = start + part.repeat((HTML_LIMIT - start.length) / part.length);
      expect([part, value.length > HTML_LIMIT - 10, readHtml(value)]).toEqual([part, true, undefined]);
    }
    // The most that is pasted has far fewer, however it is marked.
    const run = "<strong><em><u><s><a href='https://example.org'>x</a></s></u></em></strong>";
    const most = read(readHtml(html(`<ul>${`<li><p>${run}y</p></li>`.repeat(100)}</ul>`)));
    expect(most!.content.firstChild!.childCount).toBe(100);
  });

  test("HTML made to be slow is read as fast as any", () => {
    const slow = [
      "<",
      "<!",
      "</",
      "<!--",
      "<a ",
      '<a b="',
      "<a b='",
      "<a b=",
      "<a b",
      "<a b ",
      "<script>",
      "</b",
      "&",
      "&#",
      "<p>",
      "<b>",
      "</p><p>",
      '<p style="text-align:',
      "<br>",
      "<b></b>",
    ];
    for (const part of slow) {
      const value = html("<p>x</p>") + part.repeat((HTML_LIMIT - 100) / part.length);
      const start = performance.now();
      const raw = readHtml(value);
      expect([part, raw && read(raw)]).toBeDefined();
      expect([part, performance.now() - start < 3000]).toEqual([part, true]);
    }
    const inMentions = html("<p>x</p>") + "<span data-user-mention data-user-id=u>".repeat(200) + "x".repeat(HTML_LIMIT / 2);
    const start = performance.now();
    expect(read(readHtml(inMentions))).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(3000);
  });
});

describe("a copy", () => {
  const page = (...nodes: Node[]) => {
    const model = bindDocument(body(open(pageOf(...nodes))));
    const refs = model.project().blocks;
    const all = (from = 0, to?: number) => {
      const blocks = textBlocks(model);
      const last = blocks.at(-1)!;
      return model.copy({ from: { block: blocks[0]!.ref, offset: from }, to: { block: last.ref, offset: to ?? last.length } }, rules);
    };
    return { model, refs, all };
  };
  const both = (copied: { fragment: string; html: string }) => {
    const [json, html] = [read(JSON.parse(copied.fragment), 1e6)!, read(readHtml(copied.html), 1e6)!];
    expect(JSON.stringify(html.toJSON())).toBe(JSON.stringify(json.toJSON()));
    return json;
  };

  test("both forms of each kind of block say the same", () => {
    for (const first of Object.values(FAMILIES))
      for (const last of Object.values(FAMILIES)) {
        const slice = both(page(first("alpha"), divider, last("omega")).all(1, 3)!);
        expect(slice.content.textBetween(0, slice.content.size, "|")).toMatch(/^(lpha|uter|ead).*(ome|nex)$/);
      }
  });

  test("a toggle, whole or cut at either end, and its text where the model does not know one", () => {
    const nodes = [p("before"), toggle("title", p("held"), toggle("", p("inner"))), p("after")];
    const { model } = page(...nodes);
    const blocks = textBlocks(model);
    const copied = (from: number, start: number, to: number, end: number) =>
      both(model.copy({ from: { block: blocks[from]!.ref, offset: start }, to: { block: blocks[to]!.ref, offset: end } }, rules)!).toString();
    const inner = 'details(detailsSummary, detailsContent(paragraph("inner")))';
    expect(copied(0, 0, 5, 5)).toBe(
      `<paragraph("before"), details(detailsSummary("title"), detailsContent(paragraph("held"), ${inner})), paragraph("after")>(1,1)`,
    );
    expect(copied(0, 3, 1, 2)).toBe('<paragraph("ore"), details(detailsSummary("ti"))>(1,2)');
    expect(copied(1, 1, 5, 1)).toBe(`<details(detailsSummary("itle"), detailsContent(paragraph("held"), ${inner})), paragraph("a")>(2,1)`);
    expect(copied(2, 1, 4, 2)).toBe('<details(detailsContent(paragraph("eld"), details(detailsSummary, detailsContent(paragraph("in")))))>(3,5)');
    const [before, [name, attrs, ...parts], after] = nodes as [Node, Node, Node];
    const later = page(before, [name, { ...attrs, futureAttribute: 1 }, ...parts], after);
    expect(both(later.all(0, 5)!).toString()).toBe('<paragraph("before"), paragraph("[details]"), paragraph("after")>(1,1)');
  });

  test("a card and a table leave their stand-in or their text, and no block of their kind", () => {
    const embed: Node = ["databaseEmbed", { databaseId: "secret-id" }];
    const copied = page(p("a"), embed, p("b")).all()!;
    expect(both(copied).content.toString()).toBe('<paragraph("a"), paragraph("[databaseEmbed]"), paragraph("b")>');
    expect(copied.fragment + copied.html).not.toMatch(/secret-id/);
  });

  test("a link to a page is copied with the title of now where that is known, and pasted as the page alone", () => {
    const copied = page(
      p(["pageLink", { pageId: "p-1", title: "Plans" }], ["pageLink", { pageId: "renamed", title: "Old" }], ["pageLink", { title: "Gone" }], "x"),
    ).all()!;
    // For another server or app the title is the link's words. The one stored with a link says nothing.
    expect(copied.fragment + copied.html).not.toMatch(/Old|Plans/);
    for (const part of [copied.fragment, copied.html]) expect(part).toMatch(/New name/);
    expect(
      both(copied)
        .content.firstChild!.content.content.slice(0, 3)
        .map(({ attrs }) => attrs),
    ).toEqual([
      { pageId: "p-1", title: null },
      { pageId: "renamed", title: null },
      { pageId: null, title: "Gone" },
    ]);
  });

  test("nobody who was mentioned, wrote or is reminded is told of it by the copy", () => {
    const mention: Node = ["userMention", { id: "m-1", userId: "u-1", name: "Ann", by: "u-9" }];
    const date: Node = ["dateMention", { id: "d-1", date: "2026-12-31", reminder: 5, remindAt: "t-1", remindUser: "u-9" }];
    const task: Node = ["taskItem", { checked: false, repeat: "1w", repeatAt: "t-2", blockId: "b-1" }, p(mention, date, "x")];
    const copied = page(toDos(task), ["paragraph", { editedBy: "u-9", editedByName: "Zoe", editedAt: 5, blockId: "b-2" }, "y"]).all()!;
    expect(copied.fragment + copied.html).not.toMatch(/m-1|u-9|d-1|t-1|t-2|b-1|b-2|Zoe/);
    expect(both(copied).content.firstChild!.firstChild!.attrs.repeat).toBe("1w");
  });

  test("a caret and a range the wrong way round copy nothing, and more than the limit no structure", () => {
    const { model, all } = page(p("alpha"), p("omega"));
    const [first, last] = textBlocks(model);
    const at = (block: typeof first, offset: number) => ({ block: block!.ref, offset });
    expect(model.copy({ from: at(first, 2), to: at(first, 2) }, rules)).toBeUndefined();
    expect(model.copy({ from: at(last, 0), to: at(first, 2) }, rules)).toBeUndefined();
    expect(model.copy({ from: at(first, 0), to: at(first, 99) }, rules)).toBeUndefined();
    expect(all()).toBeDefined();
    const long = Array.from({ length: 9 }, () => p("x".repeat(COPY_LIMIT)));
    expect(page(...long.slice(1, 4)).all()).toBeDefined();
    expect(page(...long).all()).toBeUndefined();
  });

  test("a divider the range only touches is not in it", () => {
    const { model } = page(divider, p("a"), divider, quote(p("b")), callout(p("c")), numbers(item(p("d"))), bullets(item(p("e"))), toDos(toDo(true, p("f"))));
    const [rule, first, second] = model.project().blocks;
    const copy = (from: [string, number], to: [string, number]) =>
      model.copy({ from: { block: from[0], offset: from[1] }, to: { block: to[0], offset: to[1] } }, rules);
    expect(both(copy([rule!.ref, 1], [second!.ref, 0])!).content.toString()).toBe('<paragraph("a")>');
    expect(both(copy([rule!.ref, 0], [second!.ref, 1])!).content.toString()).toBe('<horizontalRule, paragraph("a"), horizontalRule>');
    expect(copy([rule!.ref, 1], [rule!.ref, 1])).toBeUndefined();
    expect(copy([first!.ref, 0], [first!.ref, 0])).toBeUndefined();
  });
});
