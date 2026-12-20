import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { quoteContext, rectToShown, rectToStored, textAnchorFromSelection, type PageRect, type PageRotation } from "../../src/reuse/content";
import { anchorFromSelection, parseNativeSelection, type NativeSelection } from "../../src/ink/marks/anchor";
import { compileSwift, hasSwift } from "./swift";

// The browser's reader reads PDFs with pdf.js (apps/web); the same version reads here what PDFKit selected.
type TextItem = { str: string; transform: number[]; width: number; hasEOL?: boolean };
type PdfJs = {
  GlobalWorkerOptions: { workerSrc: string };
  getDocument(src: { data: Uint8Array; disableFontFace: boolean; useSystemFonts: boolean }): {
    promise: Promise<{ getPage(n: number): Promise<{ view: number[]; rotate: number; getTextContent(): Promise<{ items: (TextItem | { type: string })[] }> }> }>;
    destroy(): Promise<void>;
  };
};
const pdfjsPath = join(import.meta.dirname, "../../../web/node_modules/pdfjs-dist/legacy/build");

describe.skipIf(!hasSwift())("selected text in a PDF (PDFKit) as the browser anchors it", () => {
  let dir = "";
  let payloads: Record<string, NativeSelection> = {};
  let pdf: Uint8Array;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pdf-text-selection-"));
    const binary = compileSwift(dir, "PDFTextSelectionTests.swift", ["PDFTextSelection.swift"]);
    const out = join(dir, "selection.pdf");
    const output = execFileSync(binary, { encoding: "utf8", env: { ...process.env, PDF_TEXT_SELECTION_OUT: out } });
    expect(output).toContain("all checks passed");
    const line = output.split("\n").find((l) => l.startsWith("PAYLOADS "))!;
    payloads = Object.fromEntries(
      Object.entries(JSON.parse(line.slice("PAYLOADS ".length)) as Record<string, unknown>).map(([k, v]) => [k, parseNativeSelection(JSON.stringify(v))!]),
    );
    pdf = new Uint8Array(readFileSync(out));
  }, 180_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  async function readWithPdfJs() {
    const pdfjs = (await import(pathToFileURL(join(pdfjsPath, "pdf.mjs")).href)) as PdfJs;
    pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(join(pdfjsPath, "pdf.worker.mjs")).href;
    const task = pdfjs.getDocument({ data: pdf.slice(), disableFontFace: true, useSystemFonts: false });
    const doc = await task.promise;
    const pages = [];
    for (let n = 1; n <= 6; n++) {
      const page = await doc.getPage(n);
      const items = (await page.getTextContent()).items.filter((i): i is TextItem => "str" in i);
      pages.push({ view: page.view, rotate: page.rotate, items });
    }
    await task.destroy();
    return pages;
  }

  /** A page's text as the browser's text layer gives it to `rangeText`: a space between lines. */
  const layerText = (items: TextItem[]) => {
    let out = "";
    for (const item of items) {
      out += item.str;
      if (item.hasEOL && !/\s$/.test(out)) out += " ";
    }
    return out;
  };

  it("stores the same boxes on pages turned 0, 90, 180 and 270 degrees, merged and rounded as the browser does", () => {
    const upright = anchorFromSelection(payloads.page0!)!;
    expect(upright.pages).toHaveLength(1);
    expect(upright.pages[0]!.rects).toHaveLength(2);
    for (const name of ["page1", "page2", "page3"]) {
      const turned = anchorFromSelection(payloads[name]!)!;
      expect(turned.pages[0]!.rects).toEqual(upright.pages[0]!.rects);
      expect(turned.text).toEqual(upright.text);
    }
    // The browser, given the same lines as it shows them on an upright or upside-down page, stores exactly this.
    const browser = (rotation: PageRotation) =>
      textAnchorFromSelection({
        pages: [{ page: 0, rotation, rects: payloads.page0!.pages[0]!.rects.map((r) => rectToShown(r as PageRect, rotation)) }],
        text: payloads.page0!.text,
        before: payloads.page0!.before,
        after: payloads.page0!.after,
      });
    expect(browser(0)).toEqual(upright);
    // Upside down it lists the lines bottom first; the boxes are the same.
    const sorted = (rects: number[][]) => [...rects].sort((a, b) => a[1]! - b[1]!);
    expect(sorted(browser(180)!.pages[0]!.rects)).toEqual(upright.pages[0]!.rects);
    expect(sorted(browser(90)!.pages[0]!.rects)).toEqual(upright.pages[0]!.rects);
    expect(sorted(browser(270)!.pages[0]!.rects)).toEqual(upright.pages[0]!.rects);
    // But on a page turned a quarter, lines run up the screen: the browser drops one longer than a quarter of the page
    // as its text layer's end, and merges two of the same length side by side into one box. The iPad keeps each line.
    const quarter = (rects: PageRect[]) =>
      textAnchorFromSelection({ pages: [{ page: 0, rotation: 90, rects: rects.map((r) => rectToShown(r, 90)) }], text: "a", before: "", after: "" });
    expect(quarter([[0.1, 0.1, 0.5, 0.02]])).toBeNull();
    expect(quarter([[0.1, 0.1, 0.2, 0.02], [0.1, 0.13, 0.2, 0.02]])!.pages[0]!.rects).toEqual([[0.1, 0.1, 0.2, 0.05]]);
    expect(anchorFromSelection({ pages: [{ page: 0, rotation: 90, rects: [[0.1, 0.1, 0.2, 0.02], [0.1, 0.13, 0.2, 0.02]] }], text: "a", before: "", after: "" })!.pages[0]!.rects).toHaveLength(2);
  });

  it("puts each line where pdf.js finds its text, also on turned and cropped pages", async () => {
    const pages = await readWithPdfJs();
    for (const [index, name] of ["page0", "page1", "page2", "page3", "page4"].entries()) {
      const { view, rotate, items } = pages[index]!;
      expect(rotate).toBe([0, 90, 180, 270, 0][index]);
      const [x0, , x1, y1] = view as [number, number, number, number];
      const w = x1 - x0;
      const h = y1 - view[1]!;
      const box = (item: TextItem) => ({ left: (item.transform[4]! - x0) / w, right: (item.transform[4]! + item.width - x0) / w, baseline: (y1 - item.transform[5]!) / h, size: Math.hypot(item.transform[2]!, item.transform[3]!) / h });
      const first = box(items.find((i) => i.str.includes("light into sugar"))!);
      const second = box(items.find((i) => i.str.includes("The leaf takes"))!);
      const [a, b] = anchorFromSelection(payloads[name]!)!.pages[0]!.rects as [PageRect, PageRect];
      // The first line ends where its text ends, the second starts where its text starts.
      expect(Math.abs(a[0] + a[2] - first.right)).toBeLessThan(0.01);
      expect(Math.abs(b[0] - second.left)).toBeLessThan(0.01);
      for (const [rect, line] of [[a, first], [b, second]] as const) {
        expect(rect[1]).toBeLessThan(line.baseline);
        expect(rect[1] + rect[3]).toBeGreaterThan(line.baseline);
        expect(rect[3]).toBeGreaterThan(line.size * 0.8);
        expect(rect[3]).toBeLessThan(line.size * 1.6);
      }
    }
  });

  it("takes the quote, prefix and suffix the browser takes from its text layer", async () => {
    const pages = await readWithPdfJs();
    for (const [index, name] of ["page0", "page1", "page2", "page3", "page4"].entries()) {
      const text = layerText(pages[index]!.items);
      const start = text.indexOf("light into sugar.");
      const end = text.indexOf("leaf takes") + "leaf takes".length;
      const anchor = anchorFromSelection(payloads[name]!)!;
      expect(anchor.text).toEqual({ quote: "light into sugar. The leaf takes", ...quoteContext(text.slice(0, start), text.slice(end)) });
    }
    // Across pages: the text before it on its first page, after it on its last.
    const across = anchorFromSelection(payloads.across!)!;
    const first = layerText(pages[0]!.items);
    const last = layerText(pages[5]!.items);
    expect(across.pages.map((p) => p.page)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(across.text.prefix).toBe(quoteContext(first.slice(0, first.indexOf("the chloroplast")), "").prefix);
    expect(across.text.suffix).toBe(quoteContext("", last.slice(last.indexOf("Plants turn") + "Plants turn".length)).suffix);
    expect(across.text.quote.startsWith("the chloroplast. Plants turn light")).toBe(true);
    expect(across.text.quote.endsWith("the chloroplast. Plants turn")).toBe(true);
  });
});

describe("a native selection as an anchor", () => {
  const line: PageRect = [0.1, 0.2, 0.5, 0.02];

  it("keeps PDFKit's boxes as stored on any turn of the page, one per line, also a line as wide as the page", () => {
    const wide: PageRect = [0, 0.3, 1, 0.02];
    for (const rotation of [0, 90, 180, 270]) {
      const anchor = anchorFromSelection({ pages: [{ page: 2, rotation, rects: [line, wide] }], text: " a  quote\n", before: "x  y ", after: " z" })!;
      expect(anchor).toEqual({ v: 1, pages: [{ page: 2, rects: [line, wide] }], text: { quote: "a quote", prefix: "x y ", suffix: " z" } });
    }
    // The browser drops such a line as its text layer's end; the iPad has no such block.
    expect(textAnchorFromSelection({ pages: [{ page: 2, rotation: 0, rects: [wide] }], text: "a", before: "", after: "" })).toBeNull();
    expect(rectToStored(rectToShown(line, 90), 90).map((n) => Math.round(n * 1e4) / 1e4)).toEqual(line);
  });

  it("refuses what isn't a selection and keeps only real boxes", () => {
    expect(parseNativeSelection("{")).toBeNull();
    expect(parseNativeSelection(JSON.stringify({ text: "x" }))).toBeNull();
    const parsed = parseNativeSelection(JSON.stringify({ pages: [{ page: -1, rects: [line] }, { page: 0, rotation: 450, rects: [line, [1, 2], "x"] }], text: "x" }))!;
    expect(parsed.pages).toEqual([{ page: 0, rotation: 450, rects: [line] }]);
    expect(anchorFromSelection(parsed)!.pages).toEqual([{ page: 0, rects: [line] }]);
    expect(anchorFromSelection({ pages: [{ page: 0, rotation: 0, rects: [line] }], text: "  \n", before: "", after: "" })).toBeNull();
    expect(anchorFromSelection({ pages: [{ page: 0, rotation: 0, rects: [[0.1, 0.1, 0, 0.02]] }], text: "x", before: "", after: "" })).toBeNull();
  });
});
