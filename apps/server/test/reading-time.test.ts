import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain JavaScript plugin
import { parseMultistatus } from "../plugins/nextcloud/server.js";
import type { ProseMirrorNode } from "../src/collab.js";
import { parseHtml } from "../src/html-in.js";
import { cleanName } from "../src/import-files.js";
import { parseCsv, planImport } from "../src/import.js";
import { extractLinkMeta } from "../src/link-preview.js";
import { checkContent, parseMarkdown, splitFrontMatter, titleHeading } from "../src/markdown-in.js";
import { toMarkdown } from "../src/markdown.js";
import { translateFormula } from "../src/notion/formula.js";

// Reading what a person sends or a website answers takes time proportional to its size, whatever it holds: the server is
// one process, and answers nobody else meanwhile.

const KB = 1024;
/**
 * Processor time one reading may take, at any size up to 512 KB. Not a speed to keep: a reading takes well under a second,
 * and one whose time grows with the square of the size takes from half a minute to hours. The processor's time and not
 * the clock's, which other programs slow down.
 */
const MOST_MS = 10_000;

function processorMs(read: () => unknown) {
  const start = process.cpuUsage();
  read();
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

function staysQuick(read: (text: string) => unknown, make: (size: number) => string) {
  // Sizes double, so that a slow reading is caught long before the largest.
  for (let size = 8 * KB; size <= 512 * KB; size *= 2) {
    const text = make(size);
    expect(
      processorMs(() => read(text)),
      `${size / KB} KB`,
    ).toBeLessThan(MOST_MS);
  }
}
/** `unit` repeated up to a size. */
const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));
type Case = [name: string, before: string, unit: string, after?: string];
const cases = (read: (text: string) => unknown, list: Case[]) =>
  it.each(list)("%s", { timeout: 120_000 }, (_name, before, unit, after = "") => staysQuick(read, (size) => before + fill(unit, size) + after));

describe("link previews", () => {
  cases(
    (html) => extractLinkMeta(html, new URL("https://example.com/")),
    [
      ["a meta tag never closed", "<meta ", "a"],
      ["a link tag never closed", "<link ", "a"],
      ["a meta tag with one long name", "<meta ", "a", ">"],
      ["a link tag with one long name", "<link ", "a", ">"],
      ["meta tags opened over and over", "", "<meta "],
      ["link tags opened over and over", "", "<link "],
      ["both in turn, with a quote left open", "", "<meta a=\"<link b='"],
      ["quotes that close further on", "", '<meta a=">"x '],
      ["spaces before a missing =", "<meta a", " ", "b>"],
      ["spaces after an =", "", "<meta a=    "],
      ["titles opened over and over", "", "<title"],
      ["titles never closed", "", "<title>"],
      ["comments never closed", "", "<!--"],
      ["scripts and styles never closed", "", "<script><style>"],
      ["scripts without their >", "", "<script "],
      ["a value of spaces", '<meta name="description" content="', " ", 'x">'],
      ["half an entity", '<meta name="description" content="', "&#x1", '">'],
      ["a long entity", '<meta name="description" content="&', "a", '">'],
      ["an icon among spaces", '<link rel="', " ", 'icon" href="/a">'],
      ["many small tags", "", "<meta name=a content=b>"],
    ],
  );
});

describe("Markdown", () => {
  const links = { page: () => null, file: () => null };
  cases(
    (text) => {
      parseMarkdown(text);
      parseMarkdown(text, { links });
    },
    [
      ["bold never closed", "", "**a "],
      ["bold with underscores never closed", "", "__a "],
      ["italic never closed", "", "*a "],
      ["italic with underscores never closed", "", " _a"],
      ["strike never closed", "", "~~a "],
      ["highlight never closed", "", "==a "],
      ["underline never closed", "", "<u>a "],
      ["equations never closed", "", "$a\\$ "],
      ["comments never closed", "", "%%a"],
      ["code never closed", "", "`` a"],
      ["links never closed", "", "[a"],
      ["links that share an end", "", "[a", "](b"],
      ["links with an address never closed", "", "[a](b"],
      ["links with an address in brackets never closed", "", "[](<a"],
      ["links with a title never closed", "", '[a](b "'],
      ["links with spaces for a title", "[a](b", " ", "x"],
      ["wiki links never closed", "", "[[a"],
      ["wiki links that share an end", "", "[[a", "|]]"],
      ["backslashes", "[", "\\", "]"],
      ["styles inside styles", "", "_*"],
      ["a heading with spaces", "# a", " ", "b"],
      ["a heading with signs", "# ", "# ", "b"],
      ["a code fence with spaces", "```", " ", "!"],
      ["a list item with spaces", "-", " ", "x\u2028y"],
      ["a callout with spaces", "> [!note]", " ", "x\u2028y"],
      ["a line of spaces inside a paragraph", "a", " ", "b\nc"],
      ["a table's second line", "|a|\n", " ", "x"],
      ["toggles never closed", "", "<details>\n"],
      ["tabs never closed", "", "<!-- tabs -->\n"],
      ["equations on lines of their own", "", "$$ a\n"],
      ["quotes in quotes", "", ">"],
    ],
  );

  it("a wide table with many short rows", { timeout: 120_000 }, () => {
    staysQuick(parseMarkdown, (size) => `${fill("|a", size / 2)}|\n|---|\n${fill("||\n", size / 2)}`);
  });

  it("a long line after many nested lists, read once and not by each of them", { timeout: 120_000 }, () => {
    // A file of 5 MB, the largest that is read: a few hundredths of a second, and many seconds when each list reads the line.
    const nested = Array.from({ length: 1500 }, (_, i) => `${" ".repeat(i)}- a`).join("\n");
    const text = `${nested}\n- ${"b".repeat(3_800_000)}`;
    expect(processorMs(() => parseMarkdown(text))).toBeLessThan(1000);
  });

  it("equations never closed: the lines after them are looked at once and not by each of them", () => {
    const trim = vi.spyOn(String.prototype, "trim");
    parseMarkdown("$$ a\n".repeat(1000));
    const calls = trim.mock.calls.length;
    trim.mockRestore();
    expect(calls).toBeLessThan(20_000);
  });

  cases(splitFrontMatter, [
    ["front matter never closed", "---\n", "a\n"],
    ["a key with spaces", "---\na", " ", "b\n---\n"],
    ["a value with spaces", "---\na: b", " ", "c\n---\n"],
    ["a quoted value, then spaces", '---\na: "b"', " ", "c\n---\n"],
    ["a comment cut by a line separator", "---\na: b", " #", "\u2028c\n---\n"],
    ["a list item with spaces", "---\na:\n  - b\n  -", " ", "c\u2028d\n---\n"],
    ["a long list", "---\na:\n", "- b\n", "---\n"],
  ]);

  cases(titleHeading, [["a title with spaces", "# a", " ", "b #"]]);
  cases(
    (text) => {
      const styled = { type: "text", text, marks: [{ type: "bold" }] };
      toMarkdown(
        { type: "doc", content: [{ type: "paragraph", content: [styled, { type: "mathInline", attrs: { latex: text } }] }] },
        { file: () => null, page: () => null },
      );
    },
    [
      ["written from a text with spaces", "a", " ", "b"],
      ["written from a text full of $", "", "$"],
    ],
  );
  cases(
    (type) => expect(() => checkContent({ type: "doc", content: [{ type }] }, "me")).toThrow("unknown block"),
    [["the name of a plugin's block", "plugin_a", "__a", "!"]],
  );
});

describe("files and other services", () => {
  cases(parseHtml, [
    ["a style that names a decoration over and over", '<span style="', "text-decoration", '">a</span>'],
    ["a style with many decorations", '<span style="', "text-decoration:", '">a</span>'],
    ["a tag full of quotes", "<a ", ' "'],
    ["paragraphs never closed", "", "<p>"],
    ["bold never closed", "", "<b>a"],
    ["bold and italic never closed", "", "<b>a<i>b"],
    ["blocks never closed", "", "<div>a<section>b"],
    ["blocks never closed, with line breaks", "", "<span>a<br>"],
    ["links never closed", "", '<a href="x">a'],
    ["lists never closed", "", "<ul><li>a"],
    ["figures never closed", "", "<figure>a"],
    ["tables never closed", "", "<table><tr><td>a"],
    ["tags opened over and over", "", "<a "],
    ["tags closed over and over", "", "<b></i>"],
    ["text ending with spaces", "<p>a", " ", "b</p>"],
  ]);
  it("tables in tables, as many as a file holds", { timeout: 120_000 }, () => {
    staysQuick(parseHtml, (size) => "<table><tr><td>a".repeat(size / 38) + "</td></tr></table>".repeat(size / 38));
    // As deep as they are read as tables, around everything else.
    staysQuick(parseHtml, (size) => `${"<table><tr><td>a".repeat(60)}${fill("<p>b</p>", size)}${"</td></tr></table>".repeat(60)}`);
  });
  it("a table with one wide row and many short ones", { timeout: 120_000 }, () => {
    staysQuick(parseHtml, (size) => `<table><tr>${fill("<td>a", size / 2)}${fill("<tr><td>b", size / 2)}</table>`);
  });
  cases((name) => cleanName(name, true), [["a file's name with spaces", "a", " ", "b.md"]]);
  cases(
    (text) => {
      const date = { id: "d", databaseId: "x", name: "Date", type: "date", config: {}, position: 1 };
      const title = { ...date, id: "t", name: "Name", type: "title", position: 0 };
      planImport(
        null as never,
        [title, date] as never,
        [
          ["Name", "Date"],
          ["a", text],
        ],
        { createColumns: false, canLink: () => false },
      );
    },
    [["a date column with spaces", "a", " ", "b"]],
  );
  cases(
    (text) => expect(() => translateFormula(text, () => "Name")).toThrow(),
    [["a Notion formula with columns never closed", "", "{{notion:block_property:a:"]],
  );
  it("a CSV with a very wide header and many short rows", { timeout: 120_000 }, () => {
    const title = { id: "t", databaseId: "x", name: "Name", type: "title", config: {}, position: 0 };
    for (let size = 128 * KB; size <= 4096 * KB; size *= 2) {
      const csv = `Name,${Array.from({ length: size / 16 }, (_, i) => `column${i}`).join(",")}\n${"a,1,2\n".repeat(Math.min(5000, size / 16))}`;
      const plan = () => planImport(null as never, [title] as never, parseCsv(csv), { createColumns: true, canLink: () => false });
      expect(processorMs(plan), `${size / KB} KB`).toBeLessThan(MOST_MS);
    }
  });
  it("a cell with thousands of new options", { timeout: 120_000 }, () => {
    const options = [
      { id: "first", name: "TAG1" },
      { id: "second", name: "tag1" },
    ];
    const properties = [
      { id: "t", name: "Name", type: "title", config: {} },
      { id: "m", name: "Tags", type: "multi_select", config: { options } },
    ];
    staysQuick(
      (text) => {
        const rows = [
          ["Name", "Tags"],
          ["a", text],
          ["b", "Tag1, TAG2"],
        ];
        const plan = planImport(null as never, properties as never, rows, { createColumns: false, canLink: () => false });
        const ids = plan.rows[0]!.values.m as string[];
        // An option that exists is used, the first of two with the same name; a new one is made once.
        expect(ids[1]).toBe("first");
        expect(plan.rows[1]!.values.m).toEqual(["first", ids[2]]);
      },
      (size) => Array.from({ length: size / 8 }, (_, i) => `tag${i}`).join(","),
    );
  });
  cases(
    (xml) => parseMultistatus(xml, "ada"),
    [
      ["a Nextcloud answer with files never closed", "", "<d:response>"],
      ["a Nextcloud answer with tags never closed", "", "<d:response"],
      ["a Nextcloud answer with properties never closed", "<d:response>", "<d:propstat><d:status>", "</d:response>"],
    ],
  );
});

describe("what is read of an extreme text", () => {
  const textOf = (n: ProseMirrorNode): string => (n.type === "hardBreak" ? "\n" : (n.text ?? (n.content ?? []).map(textOf).join("")));
  const depthOf = (n: ProseMirrorNode): number => 1 + Math.max(0, ...(n.content ?? []).map(depthOf));

  it("keeps quotes nested past the limit as text", () => {
    const thirty = parseMarkdown(`${">".repeat(30)} deep`);
    expect(depthOf(thirty)).toBe(33);
    expect(textOf(thirty)).toBe("deep");
    const many = parseMarkdown(`${">".repeat(5000)} deep`);
    expect(depthOf(many)).toBeLessThan(60);
    expect(textOf(many)).toMatch(/^>+ deep$/);
  });

  it("keeps text quoted at any depth when a file is imported, which takes only so many levels", () => {
    for (const depth of [40, 47, 48, 49, 50, 51, 5000]) {
      const doc = checkContent(parseMarkdown(`${">".repeat(depth)} deep`, { links: { page: () => null, file: () => null } }), "me");
      expect(textOf(doc), `${depth} levels`).toMatch(/^>* ?deep$/);
    }
  });

  it("closes an equation at the first line ending with $$, within 200 lines and before an empty one", () => {
    const types = (text: string) => parseMarkdown(text).content!.map((n) => n.type);
    expect(types("$$\na\n$$\n\n$$ b\nc $$\ntext")).toEqual(["mathBlock", "mathBlock", "paragraph"]);
    expect(types(`$$\n${"a\n".repeat(198)}$$`)).toEqual(["mathBlock"]);
    expect(types(`$$\n${"a\n".repeat(199)}$$`)).toEqual(["paragraph", "paragraph"]);
    expect(types("$$ a\n\n$$ b\n$$")).toEqual(["paragraph", "mathBlock"]);
  });

  it("keeps every line of a table with too many cells missing", () => {
    const columns = 1000;
    const { content = [] } = parseMarkdown(`${"|a".repeat(columns)}|\n|---|\n${"|b|\n".repeat(200)}`);
    expect(content[0]!.type).toBe("table");
    expect(content.map(textOf).join("").match(/b/g)).toHaveLength(200);
  });

  it("reads each file of a WebDAV answer, whatever its prefixes and empty elements", () => {
    const file = (p: string, name: string) =>
      `<${p}response><${p}href>/remote.php/dav/files/ada/${name}</${p}href><${p}propstat><${p}prop><${p}getcontentlength>5</${p}getcontentlength><${p}getcontenttype/></${p}prop><${p}status>HTTP/1.1 200 OK</${p}status></${p}propstat></${p}response>`;
    const found = parseMultistatus(`<d:multistatus xmlns:d="DAV:"><d:response/>${file("d:", "a.txt")}${file("", "b.txt")}</d:multistatus>`, "ada");
    expect(found.map((f: { path: string; size: number; mimeType: string }) => [f.path, f.size, f.mimeType])).toEqual([
      ["/a.txt", 5, "application/octet-stream"],
      ["/b.txt", 5, "application/octet-stream"],
    ]);
  });
});
