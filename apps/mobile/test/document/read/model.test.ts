import { expect, it } from "vitest";
import { readReferenceDocument } from "../../../src/library/document";
import {
  attachmentIdOf,
  codeLanguageLabel,
  imageAttachments,
  linkTarget,
  listMarker,
  proseText,
  readBlocks,
  type ReadBlock,
} from "../../../src/document/read/model";
import { documentBytes, everyBlockJson, ids } from "./fixture";

const blocks = () => readBlocks(readReferenceDocument(documentBytes()));
const kinds = (list: readonly ReadBlock[]) => list.map((block) => (block.kind === "fallback" ? `fallback:${block.type}` : block.kind));

it("maps every block the web Document supports, read back from its Yjs bytes", () => {
  const list = blocks();
  expect(kinds(list)).toEqual([
    "heading",
    "paragraph",
    "paragraph",
    "heading",
    "list",
    "list",
    "list",
    "heading",
    "quote",
    "callout",
    "code",
    "divider",
    "image",
    "table",
    "toggle",
    "fallback:linkedDatabase",
    "fallback:calendar",
    "paragraph",
  ]);
  // The same mapping from the JSON the server stores and from the Yjs body the iPad downloads.
  expect(readBlocks(everyBlockJson())).toEqual(list);
});

it("keeps headings' levels and block IDs as stable keys", () => {
  const [h1, , , h2, , , , h3] = blocks();
  expect(h1).toMatchObject({ kind: "heading", level: 1, key: "b.0:h-intro" });
  expect(h2).toMatchObject({ kind: "heading", level: 2, key: "b.3" });
  expect(h3).toMatchObject({ kind: "heading", level: 3 });
});

it("maps inline marks to styles and links to targets", () => {
  const paragraph = blocks()[1]!;
  if (paragraph.kind !== "paragraph") throw new Error("paragraph expected");
  const byText = Object.fromEntries(paragraph.prose.spans.flatMap((span) => (span.kind === "text" ? [[span.text, span]] : [])));
  expect(byText.bold).toMatchObject({ bold: true });
  expect(byText.italic).toMatchObject({ italic: true });
  expect(byText.underlined).toMatchObject({ underline: true });
  expect(byText.struck).toMatchObject({ strike: true });
  expect(byText["inline code"]).toMatchObject({ code: true });
  expect(byText["web link"]).toMatchObject({ link: { kind: "web", href: "https://example.com/notes" } });
  expect(byText["red text"]).toMatchObject({ color: "red" });
  expect(byText["yellow highlight"]).toMatchObject({ highlight: "yellow" });
  expect(byText["Plain, "]).toEqual({ kind: "text", text: "Plain, " });
});

it("maps page links, mentions, dates and hard breaks inside text", () => {
  const paragraph = blocks()[2]!;
  if (paragraph.kind !== "paragraph") throw new Error("paragraph expected");
  expect(paragraph.prose.spans).toEqual([
    { kind: "text", text: "See " },
    { kind: "page", pageId: ids.page, title: "Reading list" },
    { kind: "text", text: ", ask " },
    { kind: "user", name: "Ada" },
    { kind: "text", text: " by " },
    { kind: "date", date: "2026-12-24", reminder: false },
    { kind: "break" },
    { kind: "text", text: "Second line after a break." },
  ]);
});

it("keeps list nesting, numbering and to-do state", () => {
  const [, , , , bullets, numbers, todos] = blocks();
  if (bullets?.kind !== "list" || numbers?.kind !== "list" || todos?.kind !== "list") throw new Error("lists expected");
  expect(bullets.style).toBe("bullet");
  expect(kinds(bullets.items[1]!.children)).toEqual(["paragraph", "list"]);
  expect(numbers).toMatchObject({ style: "ordered", start: 3, numbering: "1" });
  expect(todos.items.map(({ checked }) => checked)).toEqual([true, false]);
  const nested = todos.items[1]!.children[1];
  expect(nested).toMatchObject({ kind: "list", style: "task", items: [{ checked: false }] });
});

it("maps quotes, callouts, code, images, tables and toggles with their content", () => {
  const list = blocks();
  const find = <K extends ReadBlock["kind"]>(kind: K) => list.find((block): block is Extract<ReadBlock, { kind: K }> => block.kind === kind)!;
  expect(kinds(find("quote").children)).toEqual(["paragraph"]);
  expect(find("callout")).toMatchObject({ emoji: "🧭" });
  expect(find("callout").children).toHaveLength(2);
  expect(find("code")).toEqual({ kind: "code", key: "b.10", language: "typescript", text: 'const greeting = "hello";\nconsole.log(greeting);', wrap: false });
  expect(find("image")).toMatchObject({
    attachmentId: ids.attachment,
    alt: "A mountain lake",
    caption: "The lake at dawn",
    width: 480,
    align: "left",
  });
  const table = find("table");
  expect(table.rows).toHaveLength(2);
  expect(table.rows[0]!.cells.map(({ header, width }) => [header, width])).toEqual([
    [true, 180],
    [true, undefined],
  ]);
  const toggle = find("toggle");
  expect(proseText(toggle.summary)).toBe("Toggle summary");
  expect(kinds(toggle.children)).toEqual(["paragraph"]);
});

it("labels embedded databases and other unsupported blocks, keeping what they open", () => {
  const list = blocks();
  expect(list.filter((block) => block.kind === "fallback")).toEqual([
    { kind: "fallback", key: "b.15", type: "linkedDatabase", name: "databaseBlock", title: "", pageId: ids.database, href: null },
    { kind: "fallback", key: "b.16:cal1", type: "calendar", name: "calendarBlock", title: "", pageId: null, href: null },
  ]);
  expect(
    readBlocks({
      type: "doc",
      content: [
        { type: "syncedBlock", attrs: { sourceId: ids.page } },
        { type: "video", attrs: { src: "https://video.example/v.mp4" } },
        { type: "video", attrs: { src: "javascript:alert(1)" } },
        { type: "futureBlock" },
        { type: "plugin_alpha__card", attrs: { data: "{}" } },
        { type: "habitTracker", attrs: { name: "Run" } },
      ],
    }).map((block) => (block.kind === "fallback" ? [block.type, block.pageId, block.href, block.title] : block.kind)),
  ).toEqual([
    ["synced", ids.page, null, ""],
    ["video", null, "https://video.example/v.mp4", ""],
    ["video", null, null, ""],
    ["unknown", null, null, ""],
    ["plugin", null, null, ""],
    ["widget", null, null, "Run"],
  ]);
});

it("reads columns, tabs, file quotes, equations, link cards and a table of contents", () => {
  const list = readBlocks({
    type: "doc",
    content: [
      { type: "tableOfContents" },
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Later" }] },
      {
        type: "columns",
        content: [
          { type: "column", attrs: { width: 0.3 }, content: [{ type: "paragraph", content: [{ type: "text", text: "Left" }] }] },
          { type: "column", content: [{ type: "paragraph", content: [{ type: "text", text: "Right" }] }] },
        ],
      },
      { type: "tabsBlock", content: [{ type: "tabsPanel", attrs: { title: "One" }, content: [{ type: "paragraph" }] }] },
      { type: "fileQuote", attrs: { attachmentId: "a1", quote: "Quoted", page: 4, color: "green" } },
      { type: "mathBlock", attrs: { latex: "e^{i\\pi}+1=0" } },
      {
        type: "linkCards",
        attrs: {
          cards: [
            { href: "https://a.example", title: "A" },
            { href: "javascript:x", title: "B" },
          ],
        },
      },
    ],
  });
  expect(list[0]).toMatchObject({ kind: "contents", headings: [{ level: 2, text: "Later" }] });
  expect(list[2]).toMatchObject({ kind: "columns", columns: [{ width: 0.3 }, { width: null }] });
  expect(list[3]).toMatchObject({ kind: "tabs", tabs: [{ title: "One" }] });
  expect(list[4]).toMatchObject({ kind: "fileQuote", quote: "Quoted", page: 4, color: "green" });
  expect(list[5]).toMatchObject({ kind: "math", latex: "e^{i\\pi}+1=0" });
  expect(list[6]).toMatchObject({ kind: "linkCards", cards: [{ href: "https://a.example", title: "A" }] });
});

it("reads block colours, alignment and the image crop", () => {
  const [paragraph, quote, image] = readBlocks(
    {
      type: "doc",
      content: [
        { type: "paragraph", attrs: { color: "blue", textAlign: "center" }, content: [{ type: "text", text: "x" }] },
        { type: "blockquote", attrs: { color: "green-bg" }, content: [{ type: "paragraph" }] },
        { type: "image", attrs: { src: "https://img.example/a.png", align: "center", crop: { x: 0.1, y: 0, w: 0.5, h: 1, r: 1.5 } } },
      ],
    },
    "https://notes.example",
  );
  expect(paragraph).toMatchObject({ prose: { color: "blue", align: "center" } });
  expect(quote).toMatchObject({ background: "green" });
  expect(image).toMatchObject({
    attachmentId: null,
    preview: { url: "https://img.example/a.png", host: "img.example" },
    align: "center",
    crop: { x: 0.1, w: 0.5, r: 1.5 },
  });
});

it("finds attachments and page links by their web addresses", () => {
  expect(attachmentIdOf("/api/attachments/abc-123")).toBe("abc-123");
  expect(attachmentIdOf("https://notes.example/file/abc?download=1")).toBe("abc");
  expect(attachmentIdOf("https://elsewhere.example/a.png")).toBeNull();
  expect(linkTarget(`/page/${ids.page}#block`)).toEqual({ kind: "page", pageId: ids.page });
  // The web's "Copy link" to a block, whole or as the web writes it into a page.
  expect(linkTarget(`/page/${ids.page}#block-a1_B-2`)).toEqual({ kind: "page", pageId: ids.page, block: "a1_B-2" });
  expect(linkTarget(`https://notes.example/page/${ids.page.toUpperCase()}?x=1#block-abc`)).toEqual({ kind: "page", pageId: ids.page, block: "abc" });
  for (const hash of ["#block-", "#block-a b", "#find=word", "#task-3"]) {
    expect(linkTarget(`/page/${ids.page}${hash}`)).toEqual({ kind: "page", pageId: ids.page });
  }
  expect(linkTarget("https://example.com/#block-abc")).toEqual({ kind: "web", href: "https://example.com/#block-abc" });
  expect(linkTarget("javascript:alert(1)")).toBeNull();
  expect(linkTarget("mailto:a@example.com")).toEqual({ kind: "web", href: "mailto:a@example.com" });
  expect([...imageAttachments(blocks())]).toEqual([ids.attachment]);
});

it("numbers ordered lists like the web's list styles", () => {
  expect(listMarker("1", 3)).toBe("3.");
  expect(listMarker("a", 1)).toBe("a.");
  expect(listMarker("a", 27)).toBe("aa.");
  expect(listMarker("A", 2)).toBe("B.");
  expect(listMarker("i", 4)).toBe("iv.");
  expect(listMarker("I", 1994)).toBe("MCMXCIV.");
});

it("projects only this server's link-card banners from nested Yjs blocks, independently of icons and destinations", () => {
  const issuer = "https://notes.example";
  const cards = [
    { href: "https://a.example", title: "A", description: "First", image: "/api/attachments/first?w=640", icon: "/api/attachments/icon" },
    { href: "https://b.example", image: issuer + "/file/second#part" },
    { href: "https://c.example", image: "/file/first" },
    { href: "https://d.example", image: issuer + ".other.example/api/attachments/first" },
    { href: "https://e.example", image: "https://notes.example@other.example/file/first" },
    { href: "https://f.example", image: "file:///private/first" },
    { href: "https://g.example", image: null, icon: "custom:icon" },
    { href: "javascript:alert(1)", image: "/file/ignored" },
  ];
  const block = { type: "linkCards", attrs: { cards } };
  const doc = { type: "doc", content: [{ type: "columns", content: [{ type: "column", content: [block] }] }] };
  const restored = readReferenceDocument(documentBytes(doc));
  const result = readBlocks(restored, issuer);
  expect(result).toEqual(readBlocks(doc, issuer));
  expect([...imageAttachments(result)]).toEqual(["first", "second"]);
  expect([...imageAttachments(readBlocks(restored))]).toEqual(["first"]);
  const [grid] = readBlocks({ type: "doc", content: [block] }, issuer);
  if (grid?.kind !== "linkCards") throw new Error("Missing card grid");
  expect(grid.cards.map((card) => card.attachmentId)).toEqual(["first", "second", "first", null, null, null, null]);
  expect(grid.cards[0]).toMatchObject({ href: cards[0]!.href, title: "A", description: "First" });
  expect(restored?.content?.[0]?.content?.[0]?.content?.[0]?.attrs?.cards).toEqual(cards);
});

it("keeps a pasted Open Graph banner separate from the destination, icon and downloaded files", () => {
  const issuer = "https://notes.example";
  const cards = [
    { href: "https://article.example", image: "https://CDN.example:443/media/photo?width=640&sig=a%2Bb", icon: "https://icons.example/favicon" },
    { href: "https://article.example", image: "/file/photo" },
  ];
  const [grid] = readBlocks(readReferenceDocument(documentBytes({ type: "doc", content: [{ type: "linkCards", attrs: { cards } }] })), issuer);
  if (grid?.kind !== "linkCards") throw new Error("Missing card grid");
  expect(grid.cards[0]).toMatchObject({
    href: cards[0]!.href,
    attachmentId: null,
    preview: { host: "cdn.example", url: "https://cdn.example/media/photo?width=640&sig=a%2Bb" },
  });
  expect(grid.cards[1]?.preview).toBeUndefined();
  expect([...imageAttachments([grid])]).toEqual(["photo"]);
});

it("retains the link alone for unsafe, malformed, truncated or non-external image addresses", () => {
  const cards = [
    "http://cdn.example/image",
    "data:image/png;base64,abc",
    "file:///private/image",
    "//cdn.example/image",
    "https:///cdn.example/image",
    "https://user@cdn.example/img",
    "https://name:password@cdn.example/img",
    "https://cdn.example\\@bad.example/img",
    "https://cdn.example/\nimage",
    "https://cdn.example/%2fimage",
    "https://cdn.example/a%ZZ",
    "https://cdn.example/a#fragment",
    "https://localhost/a",
    "https://foo.local/a",
    "https://router/a",
    "https://127.1/a",
    "https://[::1]/a",
    "https://0x7f000001/a",
    "https://10.1.1.2/a",
    "https://[::ffff:192.168.10.1]/a",
    "https://foo..example/a",
    "https://cdn.example:8080/a",
    "https://notes.example/private",
    "https://elsewhere.example/api/attachments/photo",
    "https://elsewhere.example/file/photo",
    "https://cdn.example/" + "a".repeat(2200),
  ].map((image) => ({ href: "https://article.example", image }));
  const [grid] = readBlocks({ type: "doc", content: [{ type: "linkCards", attrs: { cards } }] }, "https://notes.example");
  if (grid?.kind !== "linkCards") throw new Error("Missing card grid");
  expect(grid.cards).toHaveLength(cards.length);
  for (const card of grid.cards) {
    expect(card.preview).toBeUndefined();
    expect(card.attachmentId).toBeNull();
  }
});

it("names a code block's language as the web's menu does, and any other by its own word", () => {
  expect(["typescript", "mermaid", "plaintext", "", null].map(codeLanguageLabel)).toEqual(["TypeScript", "Mermaid", null, null, null]);
  // Words that every object of JavaScript answers to are languages nobody knows, like any other.
  for (const word of ["brainfuck", "__proto__", "constructor", "toString", "valueOf"]) expect(codeLanguageLabel(word)).toBe(word);
});
