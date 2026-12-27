import { describe, expect, it } from "vitest";
import { HTMLElement, parse, type Node } from "node-html-parser";
import { parseHtml } from "../src/html-in.js";
import { readHtml } from "../src/html-tree.js";

const tree = (n: Node): unknown => (n instanceof HTMLElement ? [n.rawTagName, n.rawAttrs, ...n.childNodes.map(tree)] : n.rawText);
const wellLinked = (n: HTMLElement): boolean => n.childNodes.every((c) => c.parentNode === n && (!(c instanceof HTMLElement) || wellLinked(c)));

describe("elements of an HTML page", () => {
  it("are the library's own, whatever a page leaves open or closes twice", () => {
    const tags = "div p b ul li table tr td a span h1 br img section dl dt pre title textarea svg script noscript DIV".split(" ");
    const ends = ["", "", "", "<a hre", "<!-- x", '<b title="', "<script>x", "</", "<br", "<textarea>z"];
    let seed = 1;
    const pick = <T>(list: readonly T[]) => list[((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8) % list.length]!;
    for (let page = 0; page < 20_000; page++) {
      const parts = Array.from({ length: 1 + (page % 14) }, () => {
        const tag = pick(tags);
        return pick([`<${tag}>`, `<${tag}>`, `<${tag}>`, `</${tag}>`, `</${tag}>`, `<${tag} class="x">`, `<${tag}/>`, "<!-- c -->", " ", "word", "word"]);
      });
      const html = parts.join("") + pick(ends);
      const read = readHtml(html);
      expect(tree(read), html).toEqual(tree(parse(html, { comment: false, blockTextElements: { script: true, style: true, noscript: true } })));
      expect(wellLinked(read), html).toBe(true);
    }
  });

  it("keeps the text of elements nested deeper than any page's, and says where", () => {
    const levels = 20_000;
    const words = Array.from({ length: levels }, (_, i) => `w${i}`);
    const told: string[] = [];
    const { doc } = parseHtml(`${words.map((w) => `<div>${w}`).join("")}<p>inner</p>${"</div>".repeat(levels)}<p>after</p>`, {
      simplified: (text) => told.push(text),
    });
    const texts = doc.content!.map((n) => n.content!.map((c) => c.text).join(""));
    expect(texts.join(" ").split(/\s+/)).toEqual([...words, "inner", "after"]);
    expect(texts.at(-1)).toBe("after");
    expect(told).toEqual([expect.stringMatching(/^w\d+ w\d+/)]);
  });
});
