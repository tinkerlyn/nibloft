// Comments with formatting on the web: what is drawn of one, whatever is in it, and what the editor makes of it and back.
import { getExtensionField, getSchema, type Editor, type JSONContent } from "@tiptap/core";
import { history, redo, undo } from "@tiptap/pm/history";
import { DOMParser, Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import type { CommentFile, KeyedItem } from "@nibloft/shared";
import { commentFileSign, parseComment, tidyComment, writeComment, type CommentBlock, type CommentInline, type CommentText } from "@nibloft/shared/comment-format";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { commentOf, documentOf } from "@nibloft/shared/comment-document";
import {
  CommentFileNode,
  CommentKeyLinks,
  CommentKeys,
  CommentPaste,
  commentSchema,
  filesInDocument,
  finishKeys,
  insertCommentFiles,
  pastedToCode,
  toggleCodeBlock,
} from "../src/comments/extensions";
import { FilesUnder, FormattedComment } from "../src/comments/FormattedComment";
import { filesIn } from "../src/comments/pastedFiles";
import looks from "../../../packages/shared/test/fixtures/comment-looks.json";
import typed from "../../../packages/shared/test/fixtures/comment-typed.json";

const PAGE = "0b4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a11";
const SECRET = "1c4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a22";
vi.hoisted(() => {
  vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } });
  vi.stubGlobal("location", new URL("https://notes.example/page/current"));
});
vi.mock("../src/lib/queries", async (original) => ({
  ...(await original<object>()),
  useUserDirectory: () => ({ data: [{ id: "alice", name: "<b>Alice</b>" }, { id: "ada", name: "Ada" }] }),
  useLinkedPage: (id: string, source: string) => ({
    page:
      id === PAGE && source === "current/comments"
        ? { title: "Fix login", icon: null, kind: "row", item: { key: "WEB-12", status: { id: "o", name: "Doing", color: "blue", group: "in_progress" } } }
        : null,
    loading: false,
  }),
}));

const draw = (body: string, files: CommentFile[] = []) =>
  renderToStaticMarkup(
    <MemoryRouter>
      <FormattedComment body={body} files={files} pageId="current" />
    </MemoryRouter>,
  );
const page = (id: string) => `[@](/page/${id})`;
const fileOf = (id: string, filename: string, mimeType: string, width: number | null = null, height = width): CommentFile => ({
  id,
  filename,
  mimeType,
  size: 2048,
  url: `/api/comments/files/${id}`,
  width,
  height,
});
const picture = fileOf(PAGE, 'Shot "1" <b>.png', "image/png", 800, 400);
const report = fileOf(SECRET, "report.html", "text/html");

describe("what is drawn of a comment", () => {
  it("has its formatting, people by name, and items with key and status", () => {
    expect(draw("**a** *b* `c`\nd\n\n- e\n- f\n\n3. g\n\n> h\n\n```ts\ni <j>\n```")).toBe(
      "<p><strong>a</strong> <em>b</em> <code>c</code><br/>d</p><ul><li><p>e</p></li><li><p>f</p></li></ul>" +
        '<ol start="3"><li><p>g</p></li></ol><blockquote><p>h</p></blockquote><pre tabindex="0"><code>i &lt;j&gt;</code></pre>',
    );
    expect(draw("<@alice> <@bob>").replace(/<[^>]+>/g, "")).toBe("@&lt;b&gt;Alice&lt;/b&gt; @?");
    const item = draw(`see ${page(PAGE)}`);
    expect(item).toContain(`href="/page/${PAGE}"`);
    expect(item.replace(/<[^>]+>/g, "")).toMatch(/WEB-12 Fix login Doing$/);
  });

  it("says nothing of a page that the reader can't see, not even what the comment calls it", () => {
    expect(draw(`[ACME-1 Takeover](/page/${SECRET})`).replace(/<[^>]+>/g, "")).toBe("🔒 Page not found");
  });

  it("shows where a link leads, and opens others apart from the app", () => {
    expect(draw("[bank](https://evil.example/x)")).toBe(
      '<p><a href="https://evil.example/x" title="https://evil.example/x" target="_blank" rel="noopener noreferrer nofollow">bank</a></p>',
    );
    // Words that look like another address don't stand for it.
    const words = (body: string) => draw(body).replace(/<[^>]+>/g, "");
    expect(words("[https://bank.example/in](https://evil.example/x)")).toBe("https://bank.example/in (evil.example)");
    expect(words("[www.**bank**.example](https://evil.example) [bank.example](/tasks)")).toBe("www.bank.example (evil.example) bank.example (/tasks)");
    expect(words("[https://www.bank.example](https://bank.example/in) [bank.example/a](https://bank.example/b) https://bank.example/c")).not.toContain("(");
    expect(words("[the bank, 2.5 %](https://evil.example)")).toBe("the bank, 2.5 %");
    expect(draw("[here](/tasks)")).toBe('<p><a title="/tasks" href="/tasks" data-discover="true">here</a></p>');
  });

  it("has its pictures and files where they are in the text, and the others under it", () => {
    const img = '<img src="/api/comments/files/[^"]+[?]w=640" alt="Shot &quot;1&quot; &lt;b&gt;.png" loading="lazy" draggable="false" style="aspect-ratio:800 / 400;[^"]*"/>';
    const [asPicture, asFile] = [`<button type="button" class="nt-comment-picture" data-comment-file="true">${img}</button>`, `<a href="/api/comments/files/${SECRET}[?]download" download="report.html"`];
    expect(draw(`a ${commentFileSign(PAGE)} b`, [picture, report])).toMatch(new RegExp(`^<p>a ${asPicture} b</p><div class="nt-comment-files">${asFile}.*</div>$`));
    expect(draw(`${commentFileSign(SECRET)}\n${commentFileSign(PAGE)}`, [picture, report])).toMatch(new RegExp(`^<p>${asFile}.*</a><br/>${asPicture}</p>$`));
    expect(renderToStaticMarkup(<FilesUnder files={[picture]} placed={[]} />)).toMatch(new RegExp(asPicture));
    expect(renderToStaticMarkup(<FilesUnder files={[picture]} placed={[PAGE]} />)).toBe("");
  });

  it("shows no picture but its own", () => {
    for (const body of [commentFileSign(SECRET), `![a](https://evil.example/x.png)`, `![a](https://evil.example/api/comments/files/${PAGE})`, `![a](/api/attachments/${PAGE})`])
      expect(draw(body, [picture]).replace(/<div class="nt-comment-files">.*/, ""), body).not.toMatch(/<img|<button|download=/);
  });

  it("is made of these few elements and attributes, whatever somebody writes", () => {
    const long = (unit: string) => unit.repeat(Math.ceil(10_000 / unit.length)).slice(0, 10_000);
    const hostile = [
      "<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "<style>*{display:none}</style>", '<a href="javascript:alert(1)">x</a>', "</p></div></aside>",
      "&lt;script&gt;alert(1)&lt;/script&gt;", "&#60;img src=x&#62;", "[a](javascript:alert(1))", "[a](JaVa\tScRiPt:alert(1))", "[a](data:text/html,<b>)", "[a](vbscript:x)",
      "[a](&#106;avascript:alert(1))", "[a](//evil.example)", '[a](https://x.example/" onclick="alert(1))', "![a](https://evil.example/x.png)", "[![a](https://e.example/x.png)](https://e.example)",
      "![a][b]\n\n[b]: https://evil.example/x.png", "<https://x.example>", "```html\n<script>alert(1)</script>", "``` \" onload=x\na\n```", "<@<img src=x>>", "**<b>*</b>***", "\u202eabc\u202c \u0000\u0007",
      "[\u202egnp.exe](https://x.example/\u202etxt)", "a\u0301".repeat(500), `# a\n---\n| a | b |\n|---|---|`, "a".repeat(10_000),
      ...["[", "![", "[a](", "*", "**a *b ", "> ", "- ", "- a\n  ", "`", "```\n", "<", "<@a>", "(", "https://a.b/ ", "a\n", "a\n\n", "\\"].map(long),
    ];
    const allowed = /^<(?:\/?(?:p|strong|em|code|pre|ul|ol|li|blockquote|span|a|svg|path)|br\/)(?: (?:href|title|target|rel|class|start|tabindex|data-[\w-]+)="[^"<>]*")*\/?>$/;
    for (const body of hostile) {
      const from = performance.now();
      const drawn = draw(body);
      expect(performance.now() - from, body.slice(0, 40)).toBeLessThan(2_000);
      for (const [tag] of drawn.matchAll(/<[^>]*>?/g)) expect(tag, body.slice(0, 80)).toMatch(allowed);
      for (const [, href] of drawn.matchAll(/ href="([^"]*)"/g)) expect(href, body.slice(0, 80)).toMatch(/^(?:https?:\/\/|\/(?!\/))/);
    }
    // Nothing of it goes missing, either.
    expect(draw(hostile[0]!)).toBe("<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>");
    expect(draw("![a](https://evil.example/x.png)")).toContain("![a](");
  });
});

describe("the comments of the list that the iPad app draws, too", () => {
  /**
   * The lines of a comment, each with the signs of the lists, quotes and code it stands in: `[b i code|text]`, `[link address|text]`,
   * and `{file}` on a line of its own, as the iPad app shows it. The icon of a page is left out.
   */
  function linesOf(html: string) {
    const lines: string[] = [];
    const inside: { tag: string; sign?: string; number?: number }[] = [];
    let line: { signs: string; runs: [string, string][] } | undefined;
    const end = () => {
      if (line) lines.push(line.signs + line.runs.map(([marks, text]) => (marks ? `[${marks}|${text}]` : text)).join(""));
      line = undefined;
    };
    const say = (text: string) => {
      line ??= { signs: inside.map(({ sign }) => sign ?? "").join(""), runs: [] };
      const has = (tag: string) => inside.some((open) => open.tag === tag);
      const link = inside.findLast(({ tag }) => tag.startsWith("link "))?.tag;
      const marks = [has("strong") && "b", has("em") && "i", has("code") && !has("pre") && "code", link].filter(Boolean).join(" ");
      const last = line.runs.at(-1);
      if (last?.[0] === marks) last[1] += text;
      else line.runs.push([marks, text]);
    };
    const plain = (text: string) => text.replace(/&(lt|gt|quot|#x27|amp);/g, (_, name: string) => ({ lt: "<", gt: ">", quot: '"', "#x27": "'", amp: "&" })[name]!);
    for (const [, close, tag, attributes, , text] of html.matchAll(/<(\/?)([a-z]+)((?: [\w-]+="[^"]*")*)(\/?)>|([^<]+)/g)) {
      if (text !== undefined) {
        const [first, ...rest] = plain(text).split("\n");
        if (!inside.some(({ tag }) => tag === "silent")) say(first!);
        for (const next of rest) (end(), say(next));
      } else if (tag === "br") (say(""), end(), say(""));
      else if (tag === "img") say(`{${plain(/ alt="([^"]*)"/.exec(attributes!)![1]!)}}`);
      else if (close) {
        if (["p", "pre"].includes(tag!)) (say(""), end());
        inside.pop();
      } else {
        const href = / href="([^"]*)"/.exec(attributes!)?.[1];
        const file = / download="([^"]*)"/.exec(attributes!)?.[1];
        const list = inside.at(-1);
        if (file) say(`{${plain(file)}}`);
        if (tag === "li") list!.number = (list!.number ?? 0) + 1;
        const start = Number(/ start="(\d+)"/.exec(attributes!)?.[1] ?? 1) - 1;
        const sign = tag === "blockquote" ? "> " : tag === "pre" ? "| " : tag === "li" ? (list!.tag === "ol" ? `${list!.number}. ` : "- ") : undefined;
        inside.push({ tag: file || tag === "svg" ? "silent" : href !== undefined ? `link ${plain(href)}` : tag!, sign, number: start });
      }
    }
    end();
    return lines.flatMap((line) => {
      const [, signs, words] = /^((?:> |- |\d+\. |\| )*)(.*)$/.exec(line.replace("📄 ", ""))!;
      const parts = words!.split(/(\{[\w.]+\})/);
      return parts.length > 1 ? parts.filter((part) => part.trim()).map((part) => signs + part.trim()) : [signs! + words!];
    });
  }

  it.each(looks)("$body", ({ body, shown }) => {
    const files = [fileOf("1c4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a22", "roof.png", "image/png", 800, 400), fileOf("2d4f1c1e-8a55-4d1c-9a0c-0f6b7f4f9a33", "plan.pdf", "application/pdf")];
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <FormattedComment body={body} files={files} pageId="current" />
      </MemoryRouter>,
    );
    expect(linesOf(html.replace(/<div class="nt-comment-files">.*/, ""))).toEqual(shown);
  });
});

const name = (id: string) => ({ alice: "Alice" })[id];
const schema = getSchema(commentSchema({ source: "current/comments" }));
const asWritten = (comment: CommentText) => commentOf(PMNode.fromJSON(schema, documentOf(comment, name)).toJSON() as JSONContent);

describe("a comment in the editor and back", () => {
  it.each(["2 * 3 * 4", "_a_ **b** `c`", "a\n\n\n b\n- c", "# x\n> y", "<@alice> hi", "[x](https://y.example)", "https://x.example", "<b>", "\\*", "*", "```\na\n```"])(
    "stays plain text as it stands: %j",
    (body) => expect(asWritten({ body, format: "plain" })).toEqual({ body, format: "plain" }),
  );

  it("keeps its formatting", () => {
    for (const body of [
      "**a** *b* `c` ***d***", "**`a`** [`b` **c**](https://x.example)", "*a*\nb\n\nc", "- a\n  b\n- c\n  1. d\n- ```\n  e\n  ```", "7. a\n8. b", "> a\n> \n> - b", "```ts\na\n\n  b\n```\nc",
      `<@alice> ${page(PAGE)}, **${page(SECRET)}**`, "2 \\* 3 **a**", "**a** <\\@alice>", "- > a", "> ```\n> a\n> ```",
    ]) {
      const back = asWritten({ body, format: "markdown" });
      expect(parseComment(back.body), body).toEqual(parseComment(body));
      expect(back.format, body).toBe("markdown");
    }
  });

  it("is plain text again without any, and isn't when the text would name somebody", () => {
    expect(asWritten({ body: "a \\* b\nc", format: "markdown" })).toEqual({ body: "a * b\nc", format: "plain" });
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "<@alice>" }] }] };
    const { body, format } = commentOf(doc);
    expect([body, format]).toEqual(["<\\@alice>", "markdown"]);
  });

  it("holds any formatting that a comment can have", () => {
    // Built from random blocks: what the editor doesn't know would be lost or refused here.
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const pick = <T,>(...of: T[]): T => of[random(of.length)]!;
    const inline = (): CommentInline => ({ type: pick("text", "code"), text: pick("a", "b c", "*", "`", "_x_", "<b>"), ...pick({}, { bold: true }, { italic: true }, { href: "https://x.example" }) }) as CommentInline;
    const block = (depth: number): CommentBlock =>
      pick<() => CommentBlock>(
        () => ({ type: "paragraph", content: [inline(), pick({ type: "break" }, { type: "page", pageId: PAGE }, { type: "mention", userId: "alice" }), inline()] }),
        () => ({ type: "code", language: pick(null, "ts"), text: "x\n\ny" }),
        () => (depth > 3 ? { type: "paragraph", content: [inline()] } : { type: "quote", content: [block(depth + 1), block(depth + 1)] }),
        () => ({ type: "list", start: pick(null, 1, 4), items: depth > 3 ? [[{ type: "paragraph", content: [inline()] }]] : [[block(depth + 1)], [block(depth + 1), block(depth + 1)]] }),
      )();
    for (let i = 0; i < 1_500; i++) {
      const blocks = tidyComment([block(0), block(0)]);
      const back = asWritten({ body: writeComment(blocks), format: "markdown" });
      if (back.format === "markdown") expect(parseComment(back.body)).toEqual(blocks);
    }
  });
});

/** An editor without a page: its state, and what the extensions do with it. */
function open(comment: CommentText, before = "") {
  let state = EditorState.create({ doc: PMNode.fromJSON(schema, documentOf(comment, name)), plugins: [history()] });
  const find = vi.fn(async (keys: string[]) =>
    keys.flatMap((asked): KeyedItem[] => {
      const page = { "WEB-12": PAGE, "WEB-13": "current" }[asked];
      return page ? [{ asked, page: { id: page } as KeyedItem["page"], item: { key: asked } }] : [];
    }),
  );
  const options = { pageId: "current", before, find, onFound: vi.fn() };
  const storage = { commentKeyLinks: { kept: new Set(), turned: new Set(), after: null }, commentPaste: { lines: null } };
  const run = (command: typeof undo) => command(state, dispatch);
  const editor = {
    get state() {
      return state;
    },
    view: { dispatch: (tr: Transaction) => dispatch(tr), focus() {}, composing: false },
    commands: { undo: () => run(undo) },
    storage,
    isDestroyed: false,
    extensionManager: { extensions: [{ name: "commentKeyLinks", options }] },
  } as unknown as Editor;
  const bound = { name: "commentKeyLinks", options, storage: storage.commentKeyLinks, editor } as never;
  const listeners = [
    getExtensionField<(props: object) => void>(CommentKeyLinks, "onTransaction", bound)!,
    getExtensionField<(props: object) => void>(CommentPaste, "onTransaction", { name: "commentPaste", options: {}, storage: storage.commentPaste, editor } as never)!,
  ];
  function dispatch(tr: Transaction) {
    state = state.apply(tr);
    for (const listener of listeners) listener({ editor, transaction: tr });
  }
  getExtensionField<() => void>(CommentKeyLinks, "onCreate", bound)!();
  dispatch(state.tr.setSelection(TextSelection.atEnd(state.doc)));
  return {
    editor,
    find,
    run,
    type: async (text: string) => {
      for (const letter of text) dispatch(state.tr.insertText(letter));
      await new Promise((resolve) => setTimeout(resolve));
    },
    paste: (lines: string[]) => {
      const nodes = lines.map((line) => schema.nodes.paragraph!.create(null, line ? schema.text(line) : null));
      dispatch(state.tr.replaceWith(0, state.doc.content.size, nodes).setMeta("paste", true).setMeta("uiEvent", "paste"));
    },
    select: (from: number, to: number) => dispatch(state.tr.setSelection(TextSelection.create(state.doc, from, to))),
    backspace: () => getExtensionField<() => Record<string, (props: object) => boolean>>(CommentKeyLinks, "addKeyboardShortcuts", bound)!().Backspace!({ editor }),
    written: () => commentOf(state.doc.toJSON() as JSONContent),
    pasted: () => storage.commentPaste.lines,
  };
}
const plain = (body: string): CommentText => ({ body, format: "plain" });

describe("code in a comment", () => {
  it("is made of the lines just pasted, with one click", () => {
    const { editor, paste, pasted, written, run } = open(plain(""));
    const error = ["TypeError: x is not *a* function", "", "    at main.rs:3 <b>"];
    paste(error);
    expect(written()).toEqual(plain(error.join("\n")));
    expect(pasted()).not.toBeNull();
    expect(pastedToCode(editor)).toBe(true);
    expect(written()).toEqual({ body: ["```", ...error, "```"].join("\n"), format: "markdown" });
    expect(pasted()).toBeNull();
    run(undo);
    expect(written()).toEqual(plain(error.join("\n")));
  });

  it("isn't offered for one line, nor after something else was written", async () => {
    const { paste, pasted, type } = open(plain(""));
    paste(["one line"]);
    expect(pasted()).toBeNull();
    paste(["a", "b"]);
    await type("!");
    expect(pasted()).toBeNull();
  });

  it("is made of the lines selected, with links by their address, and back again", () => {
    const { editor, select, written } = open({ body: `a\n**b** ${page(PAGE)}\n\n- c\n- d`, format: "markdown" });
    select(2, editor.state.doc.content.size - 3);
    toggleCodeBlock(editor);
    expect(written().body).toBe(`\`\`\`\na\nb https://notes.example/page/${PAGE}\nc\nd\n\`\`\``);
    toggleCodeBlock(editor);
    expect(written()).toEqual(plain(`a\nb https://notes.example/page/${PAGE}\nc\nd`));
  });
});

describe("keys of items in a comment", () => {
  it("become links once they are finished, for those the writer can read", async () => {
    const { type, find, written, run } = open(plain(""));
    await type("See WEB-12");
    expect(find).not.toHaveBeenCalled();
    await type(" ");
    await type("ACME-1 ");
    await type("covid-19 ");
    expect(find.mock.calls).toEqual([[["WEB-12"]], [["ACME-1"]]]);
    expect(written()).toEqual({ body: `See ${page(PAGE)} ACME-1 covid-19`, format: "markdown" });
    // Undone and done again, step by step.
    while (written().format === "markdown") run(undo);
    expect(written().body).toBe("See WEB-12");
    run(redo);
    expect(written().format).toBe("markdown");
  });

  it("stay text after Backspace, and when they were there before", async () => {
    const { type, find, written, editor } = open(plain("ACME-1 is old"), "ACME-1 is old");
    await type(", WEB-12.");
    await type(" WEB-12 ");
    await finishKeys(editor);
    expect(find.mock.calls).toEqual([[["WEB-12"]], [["WEB-12"]]]);
    expect(written().body).toBe(`ACME-1 is old, ${page(PAGE)}. ${page(PAGE)}`);
    const other = open(plain(""));
    await other.type("WEB-12");
    await other.type(" ");
    expect(other.backspace()).toBe(true);
    await finishKeys(other.editor);
    expect(other.written()).toEqual(plain("WEB-12"));
  });

  it("are not alone in that: an address that was there before stays text, too", () => {
    const link = (before: string) => commentSchema({ before }).find(({ name }) => name === "link")!.options as { shouldAutoLink: (address: string) => boolean };
    const old = link("2 * 3 `x` see https://a.example/b");
    expect(["https://a.example/b", "https://a.example/c", "main.rs"].map(old.shouldAutoLink)).toEqual([false, true, false]);
    expect(link("").shouldAutoLink("https://a.example/b")).toBe(true);
  });

  it("at the very end become links when the comment is sent, but not that of the item itself, nor in code", async () => {
    const { editor, written } = open({ body: "`WEB-12` WEB-13 WEB-12", format: "markdown" });
    await finishKeys(editor);
    expect(written().body).toBe(`\`WEB-12\` WEB-13 ${page(PAGE)}`);
  });
});

describe("Enter in a comment", () => {
  const press = (key: string, comment: CommentText) => {
    const { editor } = open(comment);
    const [onSubmit, onCancel] = [vi.fn(), vi.fn()];
    const bound = { name: "commentKeys", options: { onSubmit, onCancel }, editor } as never;
    const handled = getExtensionField<() => Record<string, (props: object) => boolean>>(CommentKeys, "addKeyboardShortcuts", bound)!()[key]!({ editor });
    return [handled, onSubmit.mock.calls.length];
  };
  it("sends, and goes on in a list, a quote and code, and after the sign of a block of code", () => {
    expect(press("Enter", plain("a"))).toEqual([true, 1]);
    for (const body of ["- a", "> a", "```\na\n```"]) {
      expect(press("Enter", { body, format: "markdown" }), body).toEqual([false, 0]);
      expect(press("Mod-Enter", { body, format: "markdown" }), body).toEqual([true, 1]);
    }
    expect(press("Enter", plain("```ts"))).toEqual([false, 0]);
  });
});

it.each(typed.typed)("makes of what is typed what the iPad makes of it: %j", async (text, body, format) => {
  const rules = ["bold", "italic", "code"].map((name) => {
    const extension = commentSchema().find((extension) => extension.name === name)!;
    const [rule] = getExtensionField<() => { find: RegExp }[]>(extension, "addInputRules", { name, options: {}, type: schema.marks[name] } as never)!();
    return [schema.marks[name]!, rule!.find] as const;
  });
  const { editor, type, written } = open(plain(""));
  for (const letter of text!) {
    await type(letter);
    const { state } = editor;
    const before = state.selection.$from.parent.textBetween(0, state.selection.$from.parentOffset, undefined, "\ufffc");
    // As Tiptap's rule for a mark does: the signs go, the words in them have it, and what is typed next hasn't.
    for (const [mark, find] of rules) {
      const [sign, words] = find.exec(before) ?? [];
      if (!sign) continue;
      const start = state.selection.from - sign.length;
      editor.view.dispatch(state.tr.replaceWith(start, state.selection.from, schema.text(words!, [mark.create()])).removeStoredMark(mark));
      break;
    }
  }
  await finishKeys(editor);
  expect(written()).toEqual({ body: body!.replaceAll("PAGE", PAGE), format });
});

describe("files in the editor", () => {
  const written = (files: string) => ({ body: files, format: "markdown" }) as const;

  it("keep their place, and one that isn't sent is left out", () => {
    const body = `a ${commentFileSign(PAGE)}\n- ${commentFileSign(SECRET)}`;
    expect(asWritten(written(body))).toEqual(written(body));
    const doc = PMNode.fromJSON(schema, documentOf(written(body), name));
    expect(filesInDocument(doc)).toEqual([PAGE, SECRET]);
    expect(commentOf(doc.toJSON() as JSONContent, (key) => (key === PAGE ? undefined : key)).body).toBe(`a\n- ${commentFileSign(SECRET)}`);
  });

  it("come where the caret is, after a block of code, and where they are dropped", () => {
    const { editor, written: now, type } = open(plain("ab"));
    insertCommentFiles(editor, [PAGE, SECRET], 2);
    expect(now().body).toBe(`a${commentFileSign(PAGE)}${commentFileSign(SECRET)}b`);
    void type("c");
    expect(now().body).toBe(`a${commentFileSign(PAGE)}${commentFileSign(SECRET)}cb`);
    const code = open({ body: "```\nx\n```\ny", format: "markdown" });
    code.select(1, 2);
    insertCommentFiles(code.editor, [PAGE]);
    expect(code.written().body).toBe(`\`\`\`\nx\n\`\`\`\n\n${commentFileSign(PAGE)}\ny`);
    code.run(undo);
    expect(code.written().body).toBe("```\nx\n```\n\ny");
  });

  it("aren't lost when the text around them becomes code", () => {
    const { editor, select, written: now } = open(written(`a ${commentFileSign(PAGE)}\nb`));
    select(1, editor.state.doc.content.size - 1);
    toggleCodeBlock(editor);
    expect(now().body).toBe(`\`\`\`\na \nb\n\`\`\`\n\n${commentFileSign(PAGE)}`);
  });

  it("are taken from what is pasted, but not the picture of a copied text", () => {
    const data = (text: string, ...names: string[]) => ({ files: names.map((name) => ({ name })), getData: () => text }) as unknown as DataTransfer;
    const names = (data: DataTransfer) => filesIn(data).map((file) => file.name);
    expect(names(data("", "image.png"))).toEqual(["image.png"]);
    expect(names(data("a.png\rb c.pdf", "a.png", "b c.pdf"))).toEqual(["a.png", "b c.pdf"]);
    expect(names(data("12\t13", "image.png"))).toEqual([]);
    expect(names(data("a.png"))).toEqual([]);
  });
});

it("takes no picture and no style from what is pasted, and only safe links", () => {
  const rules = DOMParser.fromSchema(schema).rules;
  expect(rules.map(({ tag }) => tag).filter((tag) => tag && /img|video|iframe|style|script|svg|h1|table/.test(tag))).toEqual([]);
  // A file only within its own comment.
  const file = (mine: string) =>
    DOMParser.fromSchema(getSchema(commentSchema({ file: CommentFileNode.configure({ mine: (key) => key === mine }) })))
      .rules.find(({ tag }) => tag === "span[data-file-key]")!
      .getAttrs!({ getAttribute: () => "k" } as never);
  expect([file("k"), file("other")]).toEqual([{ key: "k" }, false]);
  const link = rules.find(({ tag }) => tag === "a[href]")!;
  const attrs = (href: string) => link.getAttrs!({ getAttribute: (name: string) => (name === "href" ? href : null) } as never);
  expect(["javascript:alert(1)", "data:text/html,x", "//x.example"].map(attrs)).toEqual([false, false, false]);
  expect(attrs("https://x.example")).not.toBe(false);
});
