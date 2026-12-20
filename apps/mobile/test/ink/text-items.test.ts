import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { compareByOrder } from "../../src/reuse/surface";
import { describeTextRefusal } from "../../src/ink/objects/refusals";
// The browser's own text rules, the reference the iPad must match.
import { layoutText as webLayout, cleanText as webClean, lineOffset as webOffset } from "../../../web/src/surface/whiteboard/text";
import { resolveSurfaceColor as webColor, TEXT_COLORS as WEB_TEXT_COLORS, TEXT_SIZES as WEB_TEXT_SIZES } from "../../../web/src/surface/whiteboard/style";
import type { SurfaceItem } from "../../../web/src/surface/types";
import {
  checkTextPayload,
  cleanText,
  nativeTexts,
  resolveTextColor,
  TEXT_COLORS,
  TEXT_SIZES,
  TextRefused,
  textMutations,
  textSignature,
  transformTextPatch,
  widthPatch,
  type Affine,
  type TextPayload,
} from "../../src/ink/objects/text";
import type { LocalItem, SurfaceInkSync } from "../../src/ink/sync/surface";
import { textHistoryFor } from "../../src/ink/objects/history";
import { compileSwift, hasSwift } from "./swift";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));

// geometry.ts reaches the web's id helpers, which the iPad's TypeScript settings do not check: loaded untyped.
const webGeometryPath = new URL("../../../web/src/surface/whiteboard/geometry.ts", import.meta.url).href;
const { transformPatch: webTransform } = (await import(/* @vite-ignore */ webGeometryPath)) as {
  transformPatch: (item: SurfaceItem, m: Affine, scale?: number) => Record<string, unknown> | null;
};

const SHEET = "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60";
const id = (n: number) => `0193a8f3-0a41-7e52-b133-${String(n).padStart(12, "0")}`;
const text = (n: number, payload: Partial<TextPayload>, rev = 1, order = `a${n}`): LocalItem => ({
  id: id(n),
  scopeId: SHEET,
  type: "text",
  order,
  rev,
  payload: { x: 10, y: 20, text: "Hello", size: 24, color: "default", ...payload },
});
const stroke = (n: number, order: string): LocalItem => ({ id: id(n), scopeId: SHEET, type: "stroke", order, rev: 1, payload: { data: "TkkBQAABKAABAAAA" } });
const webItem = (item: LocalItem) => ({ ...item, bounds: [0, 0, 0, 0], createdAt: "", updatedAt: "" }) as unknown as SurfaceItem;

describe("text items match the browser", () => {
  it("offers the browser's sizes and colours", () => {
    expect(TEXT_SIZES).toEqual(WEB_TEXT_SIZES);
    expect(TEXT_COLORS).toEqual(WEB_TEXT_COLORS);
  });

  it("moves and scales with the browser's transformPatch, on a sheet and on a board with negative coordinates", () => {
    const cases: [Partial<TextPayload>, Affine, number | undefined][] = [
      [{}, [1, 0, 0, 1, 12.5, -3], undefined],
      [{ x: -1200.25, y: -40.5 }, [1, 0, 0, 1, -0.01, 999], undefined],
      [{ width: 300 }, [2, 0, 0, 2, -10, 5], 2],
      [{ x: -500, y: -500, width: 99999 }, [3, 0, 0, 3, 1, 1], 3],
      [{ size: 1 }, [0.1, 0, 0, 0.1, 0, 0], 0.1],
      [{ size: 900 }, [1.5, 0, 0, 1.5, 0, 0], 1.5],
    ];
    for (const [payload, m, scale] of cases) {
      const item = text(1, payload);
      expect(transformTextPatch(item.payload as TextPayload, m, scale)).toEqual(webTransform(webItem(item), m, scale));
    }
  });

  it("cleans typed text as the browser does, but never cuts it", () => {
    for (const sample of ["a\r\nb\rc", "tab\there", "\u0007bell", "lone \ud800 surrogate", "ok 👩‍👩‍👧 é"]) expect(cleanText(sample)).toBe(webClean(sample));
    const long = "x".repeat(10_001);
    expect(webClean(long)).toHaveLength(10_000);
    expect(cleanText(long)).toHaveLength(10_001);
  });

  it("resolves colours for each theme like the browser, unknown tokens as default", () => {
    for (const color of ["default", "blue", "red", "green", "yellow", "#7c3aedff", "#c2410c", "purple-ish", 42])
      for (const dark of [false, true]) expect(resolveTextColor(color, dark)).toBe(webColor(color, dark));
  });
});

describe("text gestures", () => {
  const view = [stroke(1, "a1"), text(2, {}, 3, "a2"), stroke(3, "a3")];

  it("creates a text on top of everything, rounded as the browser rounds, and skips an empty one", () => {
    const made = textMutations(view, SHEET, { type: "create", id: id(9), payload: { x: 10.123, y: -4.567, text: "Hi", size: 24, color: "blue", width: 120.004 } });
    expect(made.mutations).toEqual([
      { op: "create", item: { id: id(9), scopeId: SHEET, type: "text", order: "a4", payload: { x: 10.12, y: -4.57, text: "Hi", size: 24, color: "blue", width: 120 } } },
    ]);
    expect(made.inverse).toEqual({ type: "delete", id: id(9), expectRev: 1, expect: { payload: { x: 10.12, y: -4.57, text: "Hi", size: 24, color: "blue", width: 120 }, order: "a4" } });
    expect(textMutations(view, SHEET, { type: "create", id: id(9), payload: { x: 0, y: 0, text: "  \n ", size: 24, color: "default" } }).mutations).toEqual([]);
  });

  it("puts a new or brought-forward text above a top key the generator did not make (\"z\"), as the browser's keyAfter", () => {
    const foreign = [text(1, {}, 1, "a0"), text(9, {}, 1, "z")];
    const made = textMutations(foreign, SHEET, { type: "create", id: id(0), payload: { x: 0, y: 0, text: "New", size: 24, color: "default" } });
    const order = (made.mutations[0] as { item: { order: string } }).item.order;
    expect(order).toBe("zV");
    expect([...foreign, { id: id(0), order }].sort(compareByOrder).at(-1)!.id).toBe(id(0));
    expect(textMutations(foreign, SHEET, { type: "order", id: id(1), where: "front" }).mutations).toEqual([{ op: "update", id: id(1), baseRev: 1, order: "zV" }]);
  });

  it("changes the texts' signature only when a text changes, so a stroke does not send every text to the view again", () => {
    const before = textSignature(view, SHEET, new Set());
    expect(textSignature([...view, stroke(7, "a7")], SHEET, new Set())).toBe(before);
    expect(textSignature(view, SHEET, new Set([id(1)]))).toBe(before);
    expect(textSignature([stroke(1, "a1"), text(2, {}, 4, "a2"), stroke(3, "a3")], SHEET, new Set())).not.toBe(before);
    expect(textSignature(view, SHEET, new Set([id(2)]))).not.toBe(before);
    expect(textSignature([stroke(1, "a1"), text(2, {}, 3, "a9"), stroke(3, "a3")], SHEET, new Set())).not.toBe(before);
  });

  it("never creates under the ID of an item already there (the server would refuse it as item_exists)", () => {
    for (const intent of [
      { type: "create" as const, id: id(2), payload: { x: 0, y: 0, text: "Again", size: 24, color: "default" } },
      { type: "restore" as const, id: id(1), scopeId: SHEET, payload: { x: 0, y: 0, text: "Again", size: 24, color: "default" } },
    ])
      expect(() => textMutations(view, SHEET, intent)).toThrow(expect.objectContaining({ reason: "invalid" }));
  });

  it("edits text against the revision it began at, deletes an emptied text, and keeps a conflicting edit as a copy beside", () => {
    const edit = { type: "text" as const, id: id(2), rev: 3, initial: "Hello", copyId: id(8) };
    expect(textMutations(view, SHEET, { ...edit, text: "Hello there" }).mutations).toEqual([{ op: "update", id: id(2), baseRev: 3, payload: { text: "Hello there" } }]);
    expect(textMutations(view, SHEET, { ...edit, text: "   " }).mutations).toEqual([{ op: "delete", id: id(2), baseRev: 3 }]);
    // Someone changed the text meanwhile (rev 4, other text): theirs stays, mine is a new item 24 units away.
    const changed = [stroke(1, "a1"), text(2, { text: "Theirs" }, 4, "a2"), stroke(3, "a3")];
    const copy = textMutations(changed, SHEET, { ...edit, text: "Mine" });
    expect(copy.notice).toBe("whiteboard.textConflict");
    expect(copy.mutations).toEqual([
      { op: "create", item: { id: id(8), scopeId: SHEET, type: "text", order: "a4", payload: { x: 34, y: 44, text: "Mine", size: 24, color: "default" } } },
    ]);
    // Only moved meanwhile (rev changed, text the same): the edit applies to the current revision.
    const moved = [text(2, { x: 99 }, 4, "a2")];
    expect(textMutations(moved, SHEET, { ...edit, text: "Mine" }).mutations).toEqual([{ op: "update", id: id(2), baseRev: 4, payload: { text: "Mine" } }]);
    // Deleted meanwhile: kept as a new text where the editing began, or refused (the editor gets it back) without a base.
    expect(textMutations([], SHEET, { ...edit, text: "Mine", base: text(2, { x: -5 }).payload }).mutations).toEqual([
      { op: "create", item: { id: id(8), scopeId: SHEET, type: "text", order: "a0", payload: { x: 19, y: 44, text: "Mine", size: 24, color: "default" } } },
    ]);
    expect(() => textMutations([], SHEET, { ...edit, text: "Mine" })).toThrow(TextRefused);
  });

  it("sets the wrapping width from a side handle, never below the size", () => {
    expect(widthPatch(text(1, {}).payload as TextPayload, -10.004, 5)).toEqual({ x: -10, width: 24 });
    expect(textMutations(view, SHEET, { type: "width", id: id(2), x: 5, width: 300.456 }).mutations).toEqual([
      { op: "update", id: id(2), baseRev: 3, payload: { x: 5, width: 300.46 } },
    ]);
  });

  it("restyles only what changes, and undoes a restyle only while the text is as it was left", () => {
    const styled = textMutations(view, SHEET, { type: "style", id: id(2), color: "red", size: 24 });
    expect(styled.mutations).toEqual([{ op: "update", id: id(2), baseRev: 3, payload: { color: "red" } }]);
    expect(styled.inverse).toEqual({ type: "patch", id: id(2), patch: { color: "default" }, expectRev: 4, expect: { payload: { color: "red" } } });
    expect(() => textMutations(view, SHEET, styled.inverse!)).toThrow(/changed/);
    const after = [text(2, { color: "red" }, 4, "a2")];
    expect(textMutations(after, SHEET, styled.inverse!).mutations).toEqual([{ op: "update", id: id(2), baseRev: 4, payload: { color: "default" } }]);
    // The revision it expects, reached by someone else's change (a refused undo's revision taken by the browser): dropped.
    expect(() => textMutations([text(2, { color: "blue" }, 4, "a2")], SHEET, styled.inverse!)).toThrow(/changed/);
    const created = textMutations(view, SHEET, { type: "create", id: id(9), payload: { x: 0, y: 0, text: "Hi", size: 24, color: "default" } });
    expect(() => textMutations([text(9, { text: "Edited elsewhere" }, 1, "a4")], SHEET, created.inverse!)).toThrow(/changed/);
  });

  it("brings a text to the front or back with an order key and never sends a payload patch for another type", () => {
    expect(textMutations(view, SHEET, { type: "order", id: id(2), where: "front" }).mutations).toEqual([{ op: "update", id: id(2), baseRev: 3, order: "a4" }]);
    expect(textMutations(view, SHEET, { type: "order", id: id(2), where: "back" }).mutations[0]).toMatchObject({ op: "update", id: id(2) });
    expect(() => textMutations(view, SHEET, { type: "style", id: id(1), color: "red" })).toThrow(TextRefused);
  });

  it("keeps fields it does not know: patches carry only what changed", () => {
    const extended = [text(2, { font: "serif", future: { nested: true } }, 3, "a2")];
    const moved = textMutations(extended, SHEET, { type: "transform", id: id(2), m: [1, 0, 0, 1, 5, 5] });
    expect(moved.mutations).toEqual([{ op: "update", id: id(2), baseRev: 3, payload: { x: 15, y: 25 } }]);
    const edited = textMutations(extended, SHEET, { type: "text", id: id(2), rev: 3, initial: "Hello", text: "Bye", copyId: id(8) });
    expect(edited.mutations).toEqual([{ op: "update", id: id(2), baseRev: 3, payload: { text: "Bye" } }]);
  });

  it("refuses a text over 10,000 scalars or over the payload limit before queueing", () => {
    const base = { x: 0, y: 0, size: 24, color: "default" };
    expect(() => checkTextPayload({ ...base, text: "a".repeat(10_000) })).not.toThrow();
    expect(() => checkTextPayload({ ...base, text: "a".repeat(10_001) })).toThrow(expect.objectContaining({ reason: "too_long", key: "ink.textTooLong" }));
    // 10,000 scalars of four UTF-8 bytes each: within the scalar limit, over 32 KiB of payload JSON.
    expect(() => checkTextPayload({ ...base, text: "😀".repeat(10_000) })).toThrow(expect.objectContaining({ reason: "too_large", key: "ink.textTooLarge" }));
    expect(() => textMutations([], SHEET, { type: "create", id: id(9), payload: { ...base, text: "a".repeat(10_001) } })).toThrow(TextRefused);
  });

  it("gives the native view the scope's texts in drawing order, resolved for the theme, what it can't draw as placeholders", () => {
    const items = [
      stroke(1, "a1"),
      text(2, { color: "blue", align: "center", width: 50 }, 1, "a2"),
      { ...text(3, {}), type: "sticky" },
      { ...text(4, {}), scopeId: "other" },
      text(5, { size: 0 }),
    ];
    // A note without its box and a text without a size are kept and shown as a quiet box where their payload places them.
    const placeholder = (n: number) => ({ id: id(n), rev: 1, kind: "other", x: 10, y: 20, text: "", size: 0, color: webColor("default", true), bounds: [10, 20, 106, 48.8], pending: false });
    expect(nativeTexts(items, SHEET, true, new Set([id(2)]))).toEqual([
      { id: id(2), rev: 1, kind: "text", x: 10, y: 20, text: "Hello", size: 24, color: webColor("blue", true), width: 50, align: "center", pending: true },
      placeholder(3),
      placeholder(5),
    ]);
  });
});

describe.skipIf(!hasSwift())("text layout on the iPad (Swift) matches the browser's layoutText", () => {
  it("wraps, breaks words between graphemes, hangs trailing spaces and aligns lines at the same places", () => {
    const measure = (s: string, size: number) => Array.from(s).length * size * 0.6;
    const texts = [
      "Lecture 4 — Variance",
      "",
      "a",
      "two  spaces and trailing   ",
      "   leading spaces",
      "tab\tstop\t\tend",
      "line one\nline two\n\nafter an empty line\n",
      "supercalifragilisticexpialidocious word",
      "👩‍👩‍👧👩‍👩‍👧👩‍👩‍👧 family emoji and e\u0301 combining",
      "日本語のテキストは空白がありません",
      "x ".repeat(40),
      "a b c d e f g h i j k l m n o p",
    ];
    const cases = texts.flatMap((t) => [undefined, 1, 30, 60, 125.5, 600].flatMap((width) => [16, 24].map((size) => ({ text: t, size, width }))));
    const dir = mkdtempSync(join(tmpdir(), "ink-text-"));
    try {
      const file = join(dir, "cases.json");
      writeFileSync(file, JSON.stringify(cases));
      const binary = compileSwift(dir, "InkTextLayoutTests.swift", ["InkTextLayout.swift"]);
      const native = JSON.parse(execFileSync(binary, { encoding: "utf8", env: { ...process.env, INK_TEXT_CASES: file } })) as {
        lines: { text: string; width: number }[];
        width: number;
        height: number;
        offsets: number[][];
      }[];
      expect(native).toHaveLength(cases.length);
      cases.forEach((c, i) => {
        const web = webLayout(c.text, c.size, c.width, measure);
        const got = native[i]!;
        expect({ case: c, lines: got.lines.map((l) => l.text) }).toEqual({ case: c, lines: web.lines.map((l) => l.text) });
        got.lines.forEach((line, j) => expect(line.width).toBeCloseTo(web.lines[j]!.width, 9));
        expect(got.width).toBeCloseTo(web.width, 9);
        expect(got.height).toBeCloseTo(web.height, 9);
        (["left", "center", "right"] as const).forEach((align, k) =>
          web.lines.forEach((line, j) => expect(got.offsets[k]![j]).toBeCloseTo(webOffset(line, web.width, align), 9)),
        );
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("Changes not sent wording for a refused text", () => {
  const t = ((key: string, params?: Record<string, unknown>) => (params?.text ? `${key}(${String(params.text)})` : key)) as never;
  const base = { pageId: "p", itemId: "i", reason: "rev_mismatch", sequences: [1], detached: false };
  it("offers Add as a copy only for typed text, says so only there, and names what Discard removes", () => {
    const edit = describeTextRefusal({ ...base, action: "edit", text: "Mine" }, "Board", t);
    expect(edit).toMatchObject({ copy: true, message: "ink.textRefusedChangedCopy", discardMessage: "ink.textDiscardTyped(“Mine”)" });
    for (const action of ["move", "style", "delete"] as const) {
      const other = describeTextRefusal({ ...base, action, text: "Theirs" }, "Board", t);
      expect(other).toMatchObject({ copy: false, message: "ink.textRefusedChanged", discardMessage: "ink.textDiscardChange" });
    }
    expect(describeTextRefusal({ ...base, reason: "item_deleted", action: "edit", text: "Mine" }, "Board", t).message).toBe("ink.textRefusedDeletedCopy");
    expect(describeTextRefusal({ ...base, reason: "item_deleted", action: "move", text: "x" }, "Board", t).message).toBe("ink.textRefusedDeleted");
    expect(describeTextRefusal({ ...base, reason: "too_long", action: "edit", text: "Mine" }, "Board", t).message).toBe("ink.textTooLong");
  });

  it("offers Add as a copy only where adding can work: never for text kept because it is too long, invalid or on a deleted sheet", () => {
    for (const reason of ["too_long", "invalid", "too_large", "scope_deleted", "limit_exceeded", "set_aside", "dependency_failed"]) {
      const kept = describeTextRefusal({ ...base, reason, action: "create", text: "Typed" }, "Board", t);
      // Still quoted and named in Discard's confirmation.
      expect(kept, reason).toMatchObject({ copy: false, quote: "“Typed”", discardMessage: "ink.textDiscardTyped(“Typed”)" });
    }
    for (const reason of ["rev_mismatch", "item_exists", "rebase_conflict", "item_deleted", "not_found", "gone"])
      expect(describeTextRefusal({ ...base, reason, action: "edit", text: "Typed" }, "Board", t).copy, reason).toBe(true);
  });
});

describe("text undo history", () => {
  it("is kept per engine and sheet: another account's engine on the same page starts with nothing to undo", () => {
    const first = { pageId: "p" } as unknown as SurfaceInkSync;
    const second = { pageId: "p" } as unknown as SurfaceInkSync;
    const history = textHistoryFor(first, "s");
    history.record({ mutations: [], inverse: { type: "delete", id: "x", expectRev: 1 } });
    expect(textHistoryFor(first, "s")).toBe(history);
    expect(textHistoryFor(first, "s").canUndo).toBe(true);
    expect(textHistoryFor(first, "other").canUndo).toBe(false);
    expect(textHistoryFor(second, "s")).not.toBe(history);
    expect(textHistoryFor(second, "s").canUndo).toBe(false);
  });
});
