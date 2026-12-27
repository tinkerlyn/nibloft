import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { LINK_DEFAULTS, setProsemirrorJSON, yDocToProsemirrorJSON, type ProseMirrorNode } from "../src/collab.js";
import { parseMarkdown } from "../src/markdown-in.js";

// Content that arrives as a whole (the API, an import, a template) is stored to the byte as Yjs itself writes it when each
// piece of text is inserted at the end of its line, in a time proportional to its size.

type Mark = NonNullable<ProseMirrorNode["marks"]>[number];
const paragraph = (content: ProseMirrorNode[]): ProseMirrorNode => ({ type: "paragraph", content });
const text = (text: string, ...marks: Mark[]): ProseMirrorNode => ({ type: "text", text, marks });
const newDoc = () => Object.assign(new Y.Doc(), { clientID: 1 });

/** The paragraphs as Yjs writes them, one `insert` after another. */
function inserted(doc: Y.Doc, paragraphs: ProseMirrorNode[]) {
  const fragment = doc.getXmlFragment("default");
  doc.transact(() => {
    fragment.delete(0, fragment.length);
    const elements = paragraphs.map(() => new Y.XmlElement("paragraph"));
    fragment.insert(0, elements);
    paragraphs.forEach(({ content = [] }, i) => {
      const lines: (Y.XmlText | Y.XmlElement)[] = [];
      const pieces: { line: Y.XmlText; node: ProseMirrorNode }[] = [];
      for (const node of content.filter((n) => n.type !== "text" || n.text)) {
        if (node.type !== "text") lines.push(new Y.XmlElement(node.type));
        else {
          if (!(lines.at(-1) instanceof Y.XmlText)) lines.push(new Y.XmlText());
          pieces.push({ line: lines.at(-1) as Y.XmlText, node });
        }
      }
      if (!content.length) return;
      elements[i]!.insert(0, lines);
      for (const { line, node } of pieces) {
        const styles = (node.marks ?? []).map((m) => [m.type, m.type === "link" ? { ...m.attrs, ...LINK_DEFAULTS, ...m.attrs } : (m.attrs ?? {})]);
        line.insert(line.length, node.text!, Object.fromEntries(styles));
      }
    });
  });
}

/** Stores the paragraphs both ways, on an empty page and over what `before` holds, and compares what is kept and what is sent to editors. */
function storesAsInserted(paragraphs: ProseMirrorNode[], before: ProseMirrorNode[] = [paragraph([text("before", { type: "bold" })])]) {
  for (const start of [[], before]) {
    const [ours, theirs] = [setProsemirrorJSON, (doc: Y.Doc, json: ProseMirrorNode) => inserted(doc, json.content!)].map((write) => {
      const doc = newDoc();
      if (start.length) inserted(doc, start);
      const sent: Uint8Array[] = [];
      doc.on("update", (update: Uint8Array) => sent.push(update));
      write(doc, { type: "doc", content: paragraphs });
      return { kept: Buffer.from(Y.encodeStateAsUpdate(doc)).toString("hex"), sent: sent.map((u) => Buffer.from(u).toString("hex")) };
    });
    expect(ours, JSON.stringify(paragraphs)).toEqual(theirs);
  }
}

const bold = { type: "bold" };
const italic = { type: "italic" };
const link = (href: string) => ({ type: "link", attrs: { href } });

describe("stored text", () => {
  it.each<[string, ProseMirrorNode[]]>([
    ["styles in turn", [text("a", bold), text(" b "), text("c", italic)]],
    ["a style within another", [text("a", bold), text("b", bold, italic), text("c", bold)]],
    ["styles that overlap", [text("a", bold), text("b", bold, italic), text("c", italic), text("d")]],
    ["styles that return after plain text", [text("a", bold, italic), text("b", bold), text("c"), text("d", italic, bold)]],
    ["links next to each other", [text("a", link("https://a.org")), text("b", link("https://b.org")), text("c"), text("d", link("https://a.org"))]],
    ["pieces in the same style", [text("a"), text("b"), text("c", bold), text("d", bold), text("e", bold), text("f"), text("g")]],
    ["half an emoji in each piece", [text("a\ud83d", bold), text("\ude00b", bold), text("\ud83d"), text("\ude00")]],
    ["a line break in a style", [text("a", bold), { type: "hardBreak" }, text("b", bold), text(""), { type: "hardBreak" }]],
    ["the same style twice", [text("a", link("https://a.org"), bold, link("https://b.org"))]],
    ["nothing", []],
  ])("%s", (_name, content) => storesAsInserted([paragraph(content), paragraph([text("after")])]));

  it("any mix of styles", () => {
    let seed = 1;
    const below = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) % 65_521) % n;
    const words = ["a", "two words ", " ", "e\u0301", "漢字", "שלום", "👨‍👩‍👧", "\ud83d", "\ude00", "\n", "x".repeat(40)];
    const styles: (() => Mark)[] = [
      ...["bold", "italic", "strike", "underline", "code", "highlight"].map((type) => () => ({ type })),
      () => link(`https://${below(2)}.org`),
      () => ({ type: "textColor", attrs: { color: ["red", "blue"][below(2)] } }),
      () => ({ type: "highlight", attrs: { color: "yellow" } }),
      () => ({ type: "unknown", attrs: { nested: { a: below(2) }, none: null } }),
    ];
    const line = () => {
      const pool = Array.from({ length: 1 + below(4) }, () => styles[below(styles.length)]!);
      let marks: Mark[] = [];
      return Array.from({ length: below(14) }, () => {
        if (!below(12)) return { type: "hardBreak" };
        if (below(3)) marks = pool.filter(() => below(2)).map((style) => style());
        return text(words[below(words.length)]!, ...marks);
      });
    };
    for (let i = 0; i < 1500; i++) storesAsInserted([paragraph(line()), paragraph(line())], [paragraph(line())]);
  });

  it("reads back as it was given", () => {
    const content = parseMarkdown("**a _b_ c** [d](https://a.org)[e](https://b.org) `f` ~~g~~\n\n- ==h== i").content!;
    const doc = newDoc();
    setProsemirrorJSON(doc, { type: "doc", content });
    const again = newDoc();
    setProsemirrorJSON(again, yDocToProsemirrorJSON(doc));
    expect(yDocToProsemirrorJSON(again)).toEqual(yDocToProsemirrorJSON(doc));
    expect(yDocToProsemirrorJSON(doc)).toMatchObject({ content });
  });
});

describe("a large text", () => {
  /** Processor time for one text of up to 512 KB, as in reading-time.test.ts: it takes well under a second, and took minutes. */
  const MOST_MS = 10_000;
  it.each<[string, (size: number) => ProseMirrorNode]>([
    ["one line with many styles", (size) => parseMarkdown("**a** *b* `c` [d](https://e.org) ".repeat(size / 32))],
    ["one line, bold, with many styles in it", (size) => parseMarkdown(`**${"a *b* `c` ".repeat(size / 10)}**`)],
    ["many lines with styles", (size) => parseMarkdown("Some **bold** and *italic* text.\n\n".repeat(size / 34))],
    [
      "many pieces in the same style",
      (size) => ({ type: "doc", content: [paragraph(Array.from({ length: size / 2 }, (_, i) => text("a", ...(i % 3 ? [] : [italic]))))] }),
    ],
    ["many links next to each other", (size) => parseMarkdown("[a](https://a.org)[b](https://b.org)".repeat(size / 36))],
  ])("%s", { timeout: 120_000 }, (_name, make) => {
    // Sizes double, so that a slow way is caught long before the largest.
    for (let size = 16 * 1024; size <= 512 * 1024; size *= 2) {
      const json = make(size);
      const doc = newDoc();
      const start = process.cpuUsage();
      setProsemirrorJSON(doc, json);
      const { user, system } = process.cpuUsage(start);
      expect((user + system) / 1000, `${size / 1024} KB`).toBeLessThan(MOST_MS);
    }
  });
});
