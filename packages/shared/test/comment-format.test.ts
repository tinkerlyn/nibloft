import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  COMMENT_DEPTH,
  commentAsText,
  commentFileSign,
  commentTextParts,
  commentHref,
  filesPlacedIn,
  mentionedIn,
  pagesLinkedIn,
  parseComment,
  storedComment,
  tidyComment,
  writeComment,
  type CommentBlock,
  type CommentInline,
} from "../src/comment-format.js";

const PAGE = "0b4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a11";
const OTHER = "1c4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a22";
const text = (value: string, marks: object = {}): CommentInline => ({ type: "text", text: value, ...marks });
const code = (value: string, marks: object = {}): CommentInline => ({ type: "code", text: value, ...marks });
const p = (...content: CommentInline[]): CommentBlock => ({ type: "paragraph", content });
const br: CommentInline = { type: "break" };
const list = (start: number | null, ...items: CommentBlock[][]): CommentBlock => ({ type: "list", start, items });

/** Reads as these blocks; and what is written of them reads as the same again. */
const reads = (body: string, ...blocks: CommentBlock[]) => {
  assert.deepEqual(parseComment(body), blocks, body);
  assert.deepEqual(parseComment(writeComment(blocks)), blocks, `written: ${writeComment(blocks)}`);
};
/** Is shown as it is written, and isn't changed by being written anew and read again. */
const literal = (body: string) => reads(body, p(...body.split("\n").flatMap((line, i) => [...(i ? [br] : []), ...(line ? [text(line)] : [])])));

describe("what the marks mean", () => {
  it("bold, italic, code and links", () => {
    reads("a **b** c *d* `e` f", p(text("a "), text("b", { bold: true }), text(" c "), text("d", { italic: true }), text(" "), code("e"), text(" f")));
    reads("***a** b*", p(text("a", { bold: true, italic: true }), text(" b", { italic: true })));
    reads("**a***b*", p(text("a", { bold: true }), text("b", { italic: true })));
    reads("**a *b** c*", p(text("a ", { bold: true }), text("b", { bold: true, italic: true }), text(" c", { italic: true })));
    reads("[a **b**](https://x.test/?a=b_c)", p(text("a ", { href: "https://x.test/?a=b_c" }), text("b", { bold: true, href: "https://x.test/?a=b_c" })));
    reads("[`run`](https://x.test/a_(b))", p(code("run", { href: "https://x.test/a_(b)" })));
    reads("`` a`b ``", p(code("a`b")));
    reads("**a\nb**", p(text("a", { bold: true }), br, text("b", { bold: true })));
  });

  it("an address alone is a link, without the punctuation of the sentence", () => {
    const url = "https://x.test/a?b=c";
    reads(`see ${url}, please`, p(text("see "), text(url, { href: url }), text(", please")));
    reads(`(${url})`, p(text("("), text(url, { href: url }), text(")")));
    const wiki = "https://x.test/a_(b)";
    reads(wiki, p(text(wiki, { href: wiki })));
    assert.equal(writeComment(parseComment(`see ${url} and`)), `see ${url} and`);
    reads(`[WIP] ${url}`, p(text("[WIP] "), text(url, { href: url })));
    reads(`[${url}](https://y.test)`, p(text(url, { href: "https://y.test" })));
    literal("xhttps://x.test https:// http");
    for (const same of [`(${url})`, `**${url}**`, `a, ${url}: b`, `${url}[@](/page/${PAGE})`, `*${url}*, a`]) assert.equal(writeComment(parseComment(same)), same);
    assert.equal(writeComment([p(text(url, { href: url }), text("b"))]), `[https\\://x.test/a?b=c](${url})b`);
  });

  it("lists, also in one another, quotes and code", () => {
    reads("a\n- b\n  - c\n  d\n- e", p(text("a")), list(null, [p(text("b")), list(null, [p(text("c"))]), p(text("d"))], [p(text("e"))]));
    reads("1. a\n\n2. b\n   - c\n\nd", list(1, [p(text("a"))], [p(text("b")), list(null, [p(text("c"))])]), p(text("d")));
    reads("7. a\n1. b\n- c", list(7, [p(text("a"))], [p(text("b"))]), list(null, [p(text("c"))]));
    reads("> a\n>\n> - b\nc", { type: "quote", content: [p(text("a")), list(null, [p(text("b"))])] }, p(text("c")));
    const error = "Error: x\n    at **y** (`z`)\n\n```\n<b>&amp;</b> <@someone>";
    reads("````ts\n" + error + "\n````", { type: "code", language: "ts", text: error });
    reads("- a\n\n  ```\n  b\n\n   c\n  ```\n- d", list(null, [p(text("a")), { type: "code", language: null, text: "b\n\n c" }], [p(text("d"))]));
    reads("a\n```\nnot closed\n- b", p(text("a")), { type: "code", language: null, text: "not closed\n- b" });
  });

  it("people and pages, of which only the ids are kept", () => {
    reads(`<@ada-1> [@](/page/${PAGE})`, p({ type: "mention", userId: "ada-1" }, text(" "), { type: "page", pageId: PAGE }));
    assert.deepEqual(parseComment(`[WEB-1 *Secret* title](/page/${PAGE}) a`), [p({ type: "page", pageId: PAGE }, text(" a"))]);
    assert.deepEqual(parseComment(`**a [b** c](/page/${PAGE}) d`), [p(text("a", { bold: true }), text(" "), { type: "page", pageId: PAGE }, text(" d"))]);
    const both = `<@ada> \`<@eve>\` [@](/page/${PAGE}) \`[@](/page/${OTHER})\`\n\n\`\`\`\n<@bob>\n\`\`\`\n- > <@joe>`;
    assert.deepEqual(mentionedIn({ body: both, format: "markdown" }), ["ada", "joe"]);
    assert.deepEqual(pagesLinkedIn({ body: both, format: "markdown" }), [PAGE]);
    assert.deepEqual(mentionedIn({ body: both, format: "plain" }), ["ada", "eve", "bob", "joe"]);
    assert.deepEqual(pagesLinkedIn({ body: both, format: "plain" }), []);
  });

  it("the place of one of the comment's files, whatever words are written for it", () => {
    const [url, sign] = [`/api/comments/files/${PAGE}`, commentFileSign(PAGE)];
    const file: CommentInline = { type: "file", fileId: PAGE };
    assert.equal(sign, `![@](${url})`);
    reads(sign, p(file));
    reads(`a ${sign}b\n- **${sign}**`, p(text("a "), file, text("b")), list(null, [p({ ...file, bold: true })]));
    assert.deepEqual(parseComment(`![Payroll.png](${url})`), [p(file)]);
    assert.deepEqual(parseComment(`![x](https://notes.test${url})`, { origin: "https://notes.test" }), [p(file)]);
    const body = `${sign} ${commentFileSign(OTHER)} ${sign} \`${commentFileSign("x")}\``;
    assert.deepEqual(filesPlacedIn({ body, format: "markdown" }), [PAGE, OTHER]);
    assert.deepEqual(filesPlacedIn({ body, format: "plain" }), []);
  });

  it("no picture from anywhere else", () => {
    const url = `/api/comments/files/${PAGE}`;
    for (const at of [
      "https://evil.test/a.png", "//evil.test/a.png", `https://evil.test${url}`, `//evil.test${url}`, "data:image/png;base64,AAAA", "javascript:alert(1)", "/api/attachments/x",
      `/api/attachments/${PAGE}`, `/api/public/x/attachments/${PAGE}`, `${url}?download`, `${url}/..`, `${url}/`, `/x/..${url}`, `${url}#a`, "/api/comments/files/x", "/api/comments/files/",
      `/api/comments/files/../../attachments/${PAGE}`, `/api/comments/files/%2e%2e`, url.slice(1), `${url}\u202e`, `<${url}>`, `${url} "t"`,
    ]) {
      const blocks = parseComment(`![a](${at})`, { origin: "https://notes.test" });
      assert.deepEqual(filesPlacedIn({ body: `![a](${at})`, format: "markdown" }), [], at);
      assert.doesNotMatch(JSON.stringify(blocks), /"type":"file"/, at);
    }
    // Nor of what isn't read, but made.
    assert.equal(writeComment([p({ type: "file", fileId: "x) ![a](https://evil.test/a.png" })]), "");
  });

  it("everything else is the text itself", () => {
    for (const body of [
      "# Title", "a | b\n--- | ---", "~~gone~~ ==marked== ~x~", "snake_case and _this_ and __that__", "![alt](/api/x.png)", "[ ] open [x] done",
      "2 * 3 * 4", "a ** b", "*", "-", "1.", "1.a", "-a", "+ a", "[a]: https", "a\\b C:\\dir", "&lt;b&gt; &#60; &amp;", "****", "[]()", "[a]()", "[](x)",
      "a\n2. b", "[a](b)", "\u00a0a\u00a0", "$x$", ":smile:", "<!-- a -->", "[a] (https)",
    ])
      literal(body);
    // A backslash makes a sign an ordinary one.
    reads("\\*a\\* \\- \\[b\\](c) 1\\. \\<@ada> <\\@ada>", p(text("*a* - [b](c) 1. <@ada> <@ada>")));
  });
});

describe("hostile input", () => {
  const LONG = 10_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(LONG / unit.length)).slice(0, LONG);

  it("never takes an address that runs code or hides where it leads", () => {
    for (const href of [
      "javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "java\nscript:alert(1)", "\u0001javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>", "vbscript:x", "file:///etc/passwd", "blob:https://x.test/1", "about:blank", "ftp://x.test", "intent://x",
      "//evil.test", "/\\evil.test", "\\\\evil.test", "/%2fevil.test", "/%5cevil.test", "https:evil.test", "x.test", "javascript&colon;alert(1)",
      "&#106;avascript:alert(1)", "https://x.test/\u202etxt.exe", "https://x\u200b.test", "https://x.test/ a", 'https://x.test/"onclick="', "https://x.test/<b>",
      "https://x.test/\\..", `https://x.test/${"a".repeat(2000)}`, "",
    ]) {
      assert.equal(commentHref(href), null, href);
      for (const body of [`[a](${href})`, `<${href}>`, `[a](<${href}>)`, `[a](${href} "t")`]) {
        const hrefs = JSON.stringify(parseComment(body)).match(/"href":"[^"]*"/g) ?? [];
        for (const found of hrefs) assert.match(found, /^"href":"https?:\/\/[a-z.]+[^\\<>]*"$/, body);
      }
    }
    for (const href of ["https://x.test/a#b", "http://localhost:3000", "mailto:a@x.test", "tel:+361", "/page/x?comment=y", "#a"]) assert.equal(commentHref(href), href);
  });

  it("keeps HTML as text", () => {
    for (const body of ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "<b>a</b>", "<svg/onload=alert(1)>", "</p></div>", "<iframe src=//x>", "<@<b>x</b>>"]) literal(body);
    reads("**<b>**", p(text("<b>", { bold: true })));
  });

  it("goes no deeper than the limit, and nothing is lost", () => {
    const depth = (blocks: CommentBlock[]): number =>
      Math.max(0, ...blocks.map((b) => (b.type === "quote" ? 1 + depth(b.content) : b.type === "list" ? 1 + Math.max(...b.items.map(depth)) : 0)));
    for (const sign of ["> ", ">", "- ", "1. ", "> - "]) {
      const blocks = parseComment(fill(sign) + "x");
      assert.ok(depth(blocks) <= COMMENT_DEPTH, sign);
      assert.deepEqual(parseComment(writeComment(blocks)), blocks);
    }
    let deep: CommentBlock[] = [p(text("x"))];
    for (let i = 0; i < 2000; i++) deep = i % 2 ? [{ type: "quote", content: deep }] : [list(null, deep)];
    assert.equal(commentAsText({ body: writeComment(deep), format: "markdown" }, { person: () => "", page: () => "" }).at(-1), "x");
  });

  it("takes time in proportion to the length", () => {
    const units = [
      "[", "]", "(", ")", "[]", "[](", "[a](", "[a](https://", "[a](https://x.test/(", "![", "*", "**", "***", "* ", "*a", "**a", "*a **b ", "`", "`a", "` `` ``` ", "``a`",
      "\\", "\\*", "<", "<@", "<@a", "<@a>", "<a ", "&amp;", "http", "https://", "https://a", "https://a.b/).", "https://a.b ", "(https://a", "> ", "- ", "- a\n", "1. a\n",
      "- a\n  ", " ", "a ", "a  ", "\t", "\n", "a\n", "a\n\n", "```\n", "~~~\n", "```a\n", "\u202e", "\u0000", "é\u0301", "**a** ", "[a](/page/" + PAGE + ")", commentFileSign(PAGE), "![a](/api", "![[", "> a\n\n", "-\t", "` ",
      "*a* [b](https://x.test) ",
    ];
    const spaces = `a${" ".repeat(LONG - 2)}b`;
    const inputs = [...units.map(fill), ...units.map((unit) => `[**\`${fill(unit)}`), spaces, `\` ${"x".repeat(LONG)}\``, `- ${spaces}`, "x".repeat(LONG)];
    const measure = (input: string) => {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const from = performance.now();
        writeComment(parseComment(input, { origin: "https://x.test" }));
        best = Math.min(best, performance.now() - from);
      }
      return best;
    };
    inputs.forEach(measure);
    const times = inputs.map((input) => ({ input, ms: measure(input) })).sort((a, b) => b.ms - a.ms);
    if (process.env.SHOW_TIMES)
      for (const { input, ms } of times.slice(0, 12))
        console.log(JSON.stringify(input.slice(0, 24)), ms.toFixed(2), "ms, four times as long:", measure(input.repeat(4)).toFixed(2));
    // Far above what it takes (some ms), far below what squares or worse would.
    assert.ok(times[0]!.ms < 250, times[0]!.input.slice(0, 24));
    for (const input of inputs) {
      const blocks = parseComment(input);
      assert.deepEqual(parseComment(writeComment(blocks)), blocks, input.slice(0, 30));
    }
  });
});

describe("writing and reading again", () => {
  /** The same numbers every time. */
  function random(seed: number) {
    let state = seed;
    return (below: number) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return Math.floor((state / 2 ** 32) * below);
    };
  }

  it("gives the same blocks, whatever is in them", () => {
    const next = random(7);
    const pick = <T,>(from: readonly T[]) => from[next(from.length)]!;
    const bits = ["a", "b c", " ", "  ", "*", "**", "_", "`", "``", "[", "]", "(", ")", "](", "!", "\\", "<", "<@x>", "@", ">", "- ", "1. ", "12. x", "#", "https://x.test/a", "://", "http", ".", ",", "\n", "\u00a0", "\t", "&", "é", "```", "WEB-1"];
    const word = () => Array.from({ length: 1 + next(4) }, () => pick(bits)).join("");
    const hrefs = ["https://x.test/a", "https://x.test/(a", "https://x.test/a)", "/x", "mailto:a@b.c", "javascript:x", "https://x.test/a_(b)."];
    const inline = (): CommentInline => {
      const marks = { ...(next(3) === 0 && { bold: true as const }), ...(next(3) === 0 && { italic: true as const }) };
      const href = next(4) === 0 ? { href: pick(hrefs) } : {};
      const kind = next(12);
      if (kind === 0) return { type: "mention", userId: "ada-1", ...marks };
      if (kind === 1) return { type: "page", pageId: PAGE, ...marks };
      if (kind === 2) return next(2) ? { type: "file", fileId: PAGE, ...marks } : { type: "break" };
      if (kind === 3) return { type: "text", ...marks, text: "https://x.test/a", href: "https://x.test/a" };
      return { type: kind < 6 ? "code" : "text", text: word(), ...marks, ...href };
    };
    const blocks = (depth: number): CommentBlock[] =>
      Array.from({ length: 1 + next(3) }, (): CommentBlock => {
        const kind = next(depth < 3 ? 6 : 4);
        if (kind === 0) return { type: "code", language: pick([null, "ts", "c++", "no good"]), text: Array.from({ length: 1 + next(3) }, word).join("\n") };
        if (kind === 4) return { type: "quote", content: blocks(depth + 1) };
        if (kind === 5) return list(pick([null, null, 1, 9, 120]), ...Array.from({ length: 1 + next(3) }, () => blocks(depth + 1)));
        return p(...Array.from({ length: 1 + next(6) }, inline));
      });
    for (let i = 0; i < 3_000; i++) {
      const made = blocks(0);
      const body = writeComment(made);
      assert.deepEqual(parseComment(body), tidyComment(made), `${i}: ${JSON.stringify(body)}`);
      assert.equal(writeComment(parseComment(body)), body);
    }
  });

  it("gives the same blocks for any text that was read", () => {
    const next = random(11);
    const bits = ["a", "b ", " ", "*", "**", "***", "`", "``", "```", "[", "](", ")", "(", "!", "\\", "<@x>", ">", "> ", "- ", "* ", "1. ", "2. ", "\n", "\n\n", "\n  ", "\n   ", "https://x.test/a", "[a](https://x.test)", `](/page/${PAGE})`, `](/api/comments/files/${PAGE})`, "\t", "\u00a0"];
    for (let i = 0; i < 8_000; i++) {
      const body = Array.from({ length: 1 + next(14) }, () => bits[next(bits.length)]).join("");
      const blocks = parseComment(body);
      assert.deepEqual(parseComment(writeComment(blocks)), blocks, `${i}: ${JSON.stringify(body)} → ${JSON.stringify(writeComment(blocks))}`);
    }
  });
});

describe("what others make of a comment", () => {
  const names = { person: (id: string) => (id === "ada" ? "Ada" : undefined), page: (id: string) => (id === PAGE ? "WEB-12 Fix login" : undefined) };

  it("is its text without the signs, and without a word on a page that isn't the reader's", () => {
    const body = `**Hi** <@ada>, see [@](/page/${PAGE}) and [@](/page/${OTHER}):\n- \`npm i\`\n- [docs](https://x.test)\n\n> quoted\n\n\`\`\`sh\nrm *\n\`\`\``;
    assert.equal(commentAsText({ body, format: "markdown" }, names), "Hi @Ada, see WEB-12 Fix login and 🔒:\n- npm i\n- docs\n> quoted\nrm *");
    assert.equal(commentAsText({ body: "**a** _b_ <@ada> <@x>", format: "plain" }, names), "**a** _b_ @Ada @?");
  });

  it("has the names of people apart, for who shows them in another colour", () => {
    assert.deepEqual(commentTextParts(`- **a** <@ada>\n  <@x>, [@](/page/${OTHER})\n- [b](https://x.test)`, names), [
      { text: "- a ", mention: false },
      { text: "@Ada", mention: true },
      { text: "\n  ", mention: false },
      { text: "@?", mention: true },
      { text: ", 🔒\n- b", mention: false },
    ]);
  });

  it("says as much of its files as it is told to, and leaves no empty line for the rest", () => {
    const body = `Look:\n${commentFileSign(PAGE)}\nand ${commentFileSign(OTHER)}.\n\n![x](https://x.test/a.png)`;
    const say = (file?: (id: string) => string) => commentAsText({ body, format: "markdown" }, { ...names, file });
    assert.equal(say(), "Look:\n📎\nand 📎.\n![x](https://x.test/a.png)");
    assert.equal(say(() => ""), "Look:\nand .\n![x](https://x.test/a.png)");
    const between = `a ${commentFileSign(PAGE)}${commentFileSign(OTHER)} b \`  c\``;
    assert.equal(commentAsText({ body: between, format: "markdown" }, { ...names, file: () => "" }), "a b   c");
    assert.equal(say((id) => (id === PAGE ? "a.png" : "b.csv")), "Look:\na.png\nand b.csv.\n![x](https://x.test/a.png)");
    assert.equal(commentAsText({ body: commentFileSign(PAGE), format: "markdown" }, { ...names, file: () => "" }), "");
  });

  it("is stored without the names of its files", () => {
    const stored = (body: string) => storedComment({ body, format: "markdown" }, "https://notes.test").body;
    assert.equal(stored(`![Payroll.png](/api/comments/files/${PAGE}) a`), `${commentFileSign(PAGE)} a`);
    assert.equal(stored(`![](https://notes.test/api/comments/files/${PAGE})`), commentFileSign(PAGE));
    assert.equal(stored(`![a](https://x.test/a.png) ${commentFileSign(PAGE)}`), `![a](https://x.test/a.png) ${commentFileSign(PAGE)}`);
  });

  it("is stored without the words of links to pages, and else as it was sent", () => {
    const stored = (body: string) => storedComment({ body, format: "markdown" }, "https://notes.test").body;
    const same = `*  a* [@](/page/${PAGE}) [b](https://notes.test/page/${PAGE}?comment=1) # x\n\n\n* y`;
    assert.equal(stored(same), same);
    for (const link of [`[Secret](/page/${PAGE})`, `[](/page/${PAGE})`, `[Secret](https://notes.test/page/${PAGE})`, `https://notes.test/page/${PAGE}`])
      assert.equal(stored(`a ${link} \`[@](/page/${PAGE})\``), `a [@](/page/${PAGE}) \`[@](/page/${PAGE})\``);
    assert.equal(stored(`[theirs](https://other.test/page/${PAGE})`), `[theirs](https://other.test/page/${PAGE})`);
    const plain = { body: `[Secret](/page/${PAGE})`, format: "plain" } as const;
    assert.deepEqual(storedComment(plain, "https://notes.test"), plain);
    for (const body of ["```\n```", "> ", ">", "``` ``` "]) {
      const { format } = storedComment({ body, format: "markdown" }, "https://notes.test");
      assert.equal(format, parseComment(body).length ? "markdown" : "plain", body);
    }
  });
});
