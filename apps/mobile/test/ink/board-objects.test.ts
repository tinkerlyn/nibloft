import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
// The browser's own Whiteboard rules, the reference the iPad must match.
import {
  FILL_COLORS as WEB_FILLS,
  noteFill as webNoteFill,
  SHAPE_COLORS as WEB_SHAPE_COLORS,
  SHAPE_WIDTHS as WEB_WIDTHS,
  STICKY_COLORS as WEB_STICKY_COLORS,
  STICKY_SIZES as WEB_STICKY_SIZES,
  DEFAULT_STYLES as WEB_DEFAULTS,
} from "../../../web/src/surface/whiteboard/style";
import { stickyFitHeight as webFit, stickyInner as webInner } from "../../../web/src/surface/whiteboard/text";
import type { SurfaceItem } from "../../../web/src/surface/types";
import {
  DEFAULT_OBJECT_STYLES,
  FILL_COLORS,
  noteFill,
  objectKind,
  placedPayload,
  SHAPE_COLORS,
  SHAPE_WIDTHS,
  shapeFromDrag,
  STICKY_COLORS,
  STICKY_SIZES,
  stickyInner,
  transformObjectPatch,
  type Affine,
  type Point,
} from "../../src/ink/objects/kinds";
import { describeTextRefusal } from "../../src/ink/objects/refusals";
import { nativeTexts, textMutations, textSignature, type TextIntent } from "../../src/ink/objects/text";
import { applyMergePatch, compareByOrder, type SurfaceMutation } from "../../src/reuse/surface";
import type { LocalItem } from "../../src/ink/sync/surface";
import { compileSwift, hasSwift } from "./swift";

// The browser's geometry.ts, loaded at run time: its imports (stroke decoding, IDs) are typed for the browser's
// TypeScript settings, not the app's.
type WebGeometry = {
  hitItem(item: SurfaceItem, x: number, y: number, tolerance: number, measure: (s: string, size: number) => number): boolean;
  isDrawable(item: SurfaceItem): boolean;
  resizeBox(box: [number, number, number, number], h: string, px: number, py: number, options: { keepAspect: boolean; min: number }): [number, number, number, number];
  shapeFromDrag(kind: string, a: Point, b: Point, constrain: boolean): unknown;
  transformPatch(item: SurfaceItem, m: Affine, scale?: number): unknown;
};
const GEOMETRY = new URL("../../../web/src/surface/whiteboard/geometry.ts", import.meta.url).pathname;
const { hitItem: webHit, isDrawable: webDrawable, resizeBox: webResize, shapeFromDrag: webDrag, transformPatch: webTransform } = (await import(/* @vite-ignore */ GEOMETRY)) as WebGeometry;

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));

const BOARD = "0190d7a4-0000-7000-8000-00000000b0a2";
const id = (n: number) => `0190d7a4-0000-7000-8000-${String(n).padStart(12, "0")}`;
const item = (n: number, type: string, payload: Record<string, unknown>, rev = 1, order = `a${n}`): LocalItem => ({ id: id(n), scopeId: BOARD, type, order, rev, payload });
const web = (local: Pick<LocalItem, "type" | "payload">, bounds: [number, number, number, number] = [0, 0, 0, 0]) =>
  ({ id: id(99), scopeId: BOARD, type: local.type, order: "a0", rev: 1, payload: local.payload, bounds }) as unknown as SurfaceItem;
const measure = (s: string, size: number) => Array.from(s).length * size * 0.6;

const note = (n: number, extra: Record<string, unknown> = {}, rev = 1) => item(n, "sticky", { rect: [10, 20, 200, 120], text: "Note", color: "yellow", ...extra }, rev);
const rect = (n: number, extra: Record<string, unknown> = {}, rev = 1) => item(n, "shape", { shape: "rect", rect: [0, 0, 100, 50], stroke: { color: "default", width: 3 }, ...extra }, rev);
const line = (n: number, kind = "line", extra: Record<string, unknown> = {}) => item(n, "shape", { shape: kind, from: [0, 0], to: [100, 0], stroke: { color: "blue", width: 1.5 }, ...extra });

/** Applies one gesture's mutations to a view, as the engine shows them before the server answers. */
function applied(view: readonly LocalItem[], mutations: readonly SurfaceMutation[]): LocalItem[] {
  let next = [...view];
  for (const m of mutations) {
    if (m.op === "create") next.push({ ...m.item, rev: 1 } as LocalItem);
    else if (m.op === "delete") next = next.filter((i) => i.id !== m.id);
    else if (m.op === "update")
      next = next.map((i) =>
        i.id === m.id ? { ...i, rev: i.rev + 1, ...(m.order ? { order: m.order } : {}), payload: m.payload ? (applyMergePatch(i.payload as never, m.payload) as Record<string, unknown>) : i.payload } : i,
      );
  }
  return next.sort(compareByOrder);
}

describe("notes and shapes follow the browser's own rules", () => {
  it("draws what the browser draws: the same kinds count as drawable, a newer kind or a payload without geometry does not", () => {
    const samples: Pick<LocalItem, "type" | "payload">[] = [
      note(1),
      { type: "sticky", payload: { text: "no box", color: "yellow" } },
      rect(2),
      rect(3, { shape: "ellipse", fill: "yellow" }),
      line(4),
      line(5, "arrow", { heads: "both" }),
      { type: "shape", payload: { shape: "line", from: [0, 0], stroke: { color: "default", width: 1 } } },
      { type: "shape", payload: { shape: "star", rect: [0, 0, 1, 1], stroke: { color: "default", width: 1 } } },
      { type: "shape", payload: { shape: "rect", from: [0, 0], to: [1, 1], stroke: { color: "default", width: 1 } } },
      { type: "text", payload: { x: 1, y: 2, text: "t", size: 24, color: "default" } },
      { type: "text", payload: { x: 1, y: 2, text: "t", size: 0, color: "default" } },
      { type: "frame", payload: { rect: [0, 0, 10, 10] } },
    ];
    for (const sample of samples) {
      const drawable = sample.type === "frame" ? false : webDrawable(web(sample));
      expect({ sample, drawable: objectKind(sample) !== undefined }).toEqual({ sample, drawable });
    }
  });

  it("offers the browser's colours, sizes, widths, fills and defaults", () => {
    expect(STICKY_COLORS).toEqual(WEB_STICKY_COLORS);
    expect(STICKY_SIZES).toEqual(WEB_STICKY_SIZES);
    expect(SHAPE_COLORS).toEqual(WEB_SHAPE_COLORS);
    expect(SHAPE_WIDTHS).toEqual(WEB_WIDTHS);
    expect(FILL_COLORS).toEqual(WEB_FILLS);
    expect(DEFAULT_OBJECT_STYLES).toEqual({ sticky: WEB_DEFAULTS.sticky, shape: WEB_DEFAULTS.shape });
  });

  it("lays a note's colour over the board as the browser does, in both themes", () => {
    for (const color of [...STICKY_COLORS, "red", "#123456", "#12345680", "nonsense", undefined])
      for (const dark of [false, true]) {
        // The browser gives `rgb(r,g,b)`; the iPad the same colour as `#rrggbbff`.
        const [r, g, b] = webNoteFill(color as never, dark).match(/\d+/g)!.map(Number);
        expect(noteFill(color, dark), String(color)).toBe(`#${[r, g, b].map((c) => c!.toString(16).padStart(2, "0")).join("")}ff`);
      }
  });

  it("moves and resizes a note and every shape exactly as the browser's transformPatch", () => {
    const moves: [Affine, number | undefined][] = [
      [[1, 0, 0, 1, 12.5, -7], undefined],
      [[2, 0, 0, 0.5, 10, 10], undefined],
      [[1.5, 0, 0, 1.5, -3, 4], 1.5],
      [[-1, 0, 0, 1, 0, 0], undefined],
      [[0.001, 0, 0, 0.001, 0, 0], 0.001],
    ];
    const samples = [note(1), note(2, { size: 28 }), rect(3), rect(4, { shape: "ellipse", rect: [5, 5, 0, 0] }), line(5), line(6, "arrow", { stroke: { color: "red", width: 400 } })];
    for (const sample of samples)
      for (const [m, scale] of moves)
        expect(transformObjectPatch(sample.type as "sticky" | "shape", sample.payload, m, scale), JSON.stringify([sample.payload, m, scale])).toEqual(webTransform(web(sample), m, scale));
  });

  it("makes a note's text box and its fit height as the browser does", () => {
    for (const size of [14, 20, 28, 40])
      for (const r of [[0, 0, 220, 220], [5, 5, 40, 40], [0, 0, 10, 10]] as [number, number, number, number][]) {
        expect(stickyInner(r, size)).toEqual(webInner(r, size));
      }
  });

  it("draws a shape from a drag and places a tap's default shape and note as the browser does", () => {
    const pairs: [Point, Point][] = [
      [[0, 0], [100, 50]],
      [[100.004, 50.006], [-20.333, 7.777]],
      [[3, 3], [3, 3]],
      [[0.004, 0], [0.006, 0.4]],
    ];
    for (const kind of ["rect", "ellipse", "line", "arrow"] as const) for (const [a, b] of pairs) expect(shapeFromDrag(kind, a, b)).toEqual(webDrag(kind, a, b, false));
    // A tap: a rectangle centred on it, a line from it; a note 220 × 220 centred, a short drag's note at least 40.
    const style = { kind: "rect" as const, color: "red", width: 6, fill: "yellow" };
    expect(placedPayload("shape", [10, 10], [10, 10], false, style)).toEqual({ shape: "rect", rect: [-70, -40, 160, 100], stroke: { color: "red", width: 6 }, fill: "yellow" });
    expect(placedPayload("shape", [10, 10], [10, 10], false, { ...style, kind: "arrow" })).toEqual({ shape: "arrow", from: [10, 10], to: [170, 10], stroke: { color: "red", width: 6 } });
    expect(placedPayload("sticky", [0, 0], [0, 0], false, { color: "yellow", size: 20 })).toEqual({ rect: [-110, -110, 220, 220], text: "", color: "yellow" });
    expect(placedPayload("sticky", [0, 0], [10, 5], true, { color: "#4ade8066", size: 28 })).toEqual({ rect: [0, 0, 40, 40], text: "", color: "#4ade8066", size: 28 });
  });
});

describe("gestures on notes and shapes", () => {
  it("places a note that opens for typing and keeps it when emptied; it grows to fit its words", () => {
    const placed = textMutations([], BOARD, { type: "place", id: id(1), kind: "sticky", start: [0, 0], end: [0, 0], moved: false, style: { color: "yellow", size: 20 } });
    expect(placed).toMatchObject({ edit: true, selected: id(1), mutations: [{ op: "create", item: { type: "sticky", payload: { rect: [-110, -110, 220, 220], text: "" } } }] });
    let view = applied([], placed.mutations);
    const typed = textMutations(view, BOARD, { type: "text", kind: "sticky", id: id(1), rev: 1, initial: "", text: "Hello", copyId: id(9), grow: 300 });
    expect(typed.mutations).toEqual([{ op: "update", id: id(1), baseRev: 1, payload: { text: "Hello", rect: [-110, -110, 220, 300] } }]);
    view = applied(view, typed.mutations);
    // Emptied: kept with no words (a text would be deleted).
    const emptied = textMutations(view, BOARD, { type: "text", kind: "sticky", id: id(1), rev: 2, initial: "Hello", text: "  ", copyId: id(9) });
    expect(emptied.mutations).toEqual([{ op: "update", id: id(1), baseRev: 2, payload: { text: "  " } }]);
    // Undo of the edit gives the words and the height back, only while the note still holds what the edit left.
    expect(typed.inverse).toEqual({ type: "patch", id: id(1), patch: { text: "", rect: [-110, -110, 220, 220] }, expectRev: 2, expect: { payload: { text: "Hello", rect: [-110, -110, 220, 300] } } });
  });

  it("grows a note to fit its words at a new size from Style, in the same change, and undoes both", () => {
    const current = note(1);
    const gesture = textMutations([current], BOARD, { type: "style", id: id(1), size: 40, grow: 210.004 });
    expect(gesture.mutations).toEqual([{ op: "update", id: id(1), baseRev: 1, payload: { size: 40, rect: [10, 20, 200, 210] } }]);
    expect(gesture.inverse).toEqual({ type: "patch", id: id(1), patch: { size: null, rect: [10, 20, 200, 120] }, expectRev: 2, expect: { payload: { size: 40, rect: [10, 20, 200, 210] } } });
    // A smaller size, or words that already fit, keep the box (never shrinks), as in the browser.
    expect(textMutations([current], BOARD, { type: "style", id: id(1), size: 14, grow: 120 }).mutations).toEqual([{ op: "update", id: id(1), baseRev: 1, payload: { size: 14 } }]);
    // Only a size change grows; a colour pick ignores a height, and a text never takes one.
    expect(textMutations([current], BOARD, { type: "style", id: id(1), color: "pink", grow: 400 }).mutations).toEqual([{ op: "update", id: id(1), baseRev: 1, payload: { color: "pink" } }]);
    const words = item(2, "text", { x: 0, y: 0, text: "Hi", size: 24, color: "default" });
    expect(textMutations([words], BOARD, { type: "style", id: id(2), size: 40, grow: 400 }).mutations).toEqual([{ op: "update", id: id(2), baseRev: 1, payload: { size: 40 } }]);
  });

  it("keeps a note's words beside it, 24 to the right and down, when someone changed it meanwhile", () => {
    const theirs = note(1, { text: "Theirs" }, 3);
    const gesture = textMutations([theirs], BOARD, { type: "text", kind: "sticky", id: id(1), rev: 1, initial: "Note", text: "Mine", copyId: id(2) });
    expect(gesture).toMatchObject({ notice: "whiteboard.textConflict", selected: id(2) });
    expect(gesture.mutations).toEqual([{ op: "create", item: expect.objectContaining({ id: id(2), type: "sticky", payload: { rect: [34, 44, 200, 120], text: "Mine", color: "yellow" } }) }]);
    // Deleted meanwhile: the copy goes where the editing began.
    const gone = textMutations([], BOARD, { type: "text", kind: "sticky", id: id(1), rev: 1, initial: "Note", text: "Mine", copyId: id(2), base: note(1).payload });
    expect(gone.mutations[0]).toMatchObject({ op: "create", item: { type: "sticky", payload: { rect: [34, 44, 200, 120], text: "Mine" } } });
  });

  it("restyles a shape's stroke as a nested merge patch, a fill only on closed shapes, and undoes exactly that", () => {
    const view = [rect(1, { future: { kept: 1 } }), line(2)];
    const gesture = textMutations(view, BOARD, { type: "style", id: id(1), color: "red", width: 10, fill: "#60a5fa66" });
    expect(gesture.mutations).toEqual([{ op: "update", id: id(1), baseRev: 1, payload: { stroke: { color: "red", width: 10 }, fill: "#60a5fa66" } }]);
    expect(gesture.inverse).toEqual({
      type: "patch",
      id: id(1),
      patch: { stroke: { color: "default", width: 3 }, fill: null },
      expectRev: 2,
      expect: { payload: { stroke: { color: "red", width: 10 }, fill: "#60a5fa66" } },
    });
    const after = applied(view, gesture.mutations);
    expect(after.find((i) => i.id === id(1))!.payload).toEqual({ shape: "rect", rect: [0, 0, 100, 50], stroke: { color: "red", width: 10 }, fill: "#60a5fa66", future: { kept: 1 } });
    // The undo applies: the stroke's other fields (none here) and the unknown field stay.
    const undo = textMutations(after, BOARD, gesture.inverse!);
    expect(applied(after, undo.mutations).find((i) => i.id === id(1))!.payload).toEqual(view[0]!.payload);
    // Someone else changed the width meanwhile: the undo no longer applies, even at the same revision.
    const changed = after.map((i) => (i.id === id(1) ? { ...i, payload: { ...i.payload, stroke: { color: "red", width: 6 } } } : i));
    expect(() => textMutations(changed, BOARD, gesture.inverse!)).toThrow(expect.objectContaining({ reason: "changed" }));
    // A line takes no fill; the same colour again changes nothing.
    expect(textMutations(view, BOARD, { type: "style", id: id(2), fill: "yellow" }).mutations).toEqual([]);
    expect(textMutations(view, BOARD, { type: "style", id: id(2), color: "blue" }).mutations).toEqual([]);
  });

  it("changes one stroke field without touching the other: a width alone is valid, sent alone, undone alone, and unknown stroke fields stay", () => {
    const view = [rect(1, { stroke: { color: "default", width: 3, dash: [2, 2] } })];
    const gesture = textMutations(view, BOARD, { type: "style", id: id(1), width: 6 });
    expect(gesture.mutations).toEqual([{ op: "update", id: id(1), baseRev: 1, payload: { stroke: { width: 6 } } }]);
    expect((gesture.inverse as Extract<TextIntent, { type: "patch" }>).patch).toEqual({ stroke: { width: 3 } });
    const after = applied(view, gesture.mutations);
    expect(after[0]!.payload.stroke).toEqual({ color: "default", width: 6, dash: [2, 2] });
    const undo = textMutations(after, BOARD, gesture.inverse!);
    expect(undo.mutations).toEqual([{ op: "update", id: id(1), baseRev: 2, payload: { stroke: { width: 3 } } }]);
    expect(applied(after, undo.mutations)[0]!.payload).toEqual(view[0]!.payload);
    // A step whose nested value is already there changes nothing and sends nothing.
    expect(textMutations(view, BOARD, { type: "patch", id: id(1), patch: { stroke: { width: 3 } }, expectRev: 1 }).mutations).toEqual([]);
  });

  it("drags a line's end, refuses a text's width handle and an end on a note, and refuses ends on a closed shape", () => {
    const view = [line(1, "arrow"), note(2), rect(3)];
    // A note would take the field (the contract keeps unknown fields): refused here, never sent.
    expect(() => textMutations(view, BOARD, { type: "end", id: id(2), end: "to", point: [1, 1] })).toThrow(expect.objectContaining({ reason: "invalid" }));
    expect(textMutations(view, BOARD, { type: "end", id: id(1), end: "to", point: [50.004, 20.006] }).mutations).toEqual([{ op: "update", id: id(1), baseRev: 1, payload: { to: [50, 20.01] } }]);
    expect(() => textMutations(view, BOARD, { type: "width", id: id(2), x: 0, width: 10 })).toThrow(expect.objectContaining({ reason: "invalid", key: "ink.objectInvalid" }));
    expect(() => textMutations(view, BOARD, { type: "end", id: id(3), end: "to", point: [1, 1] })).toThrow(expect.objectContaining({ reason: "invalid" }));
  });

  it("resizes a note and a rectangle without scaling their text or stroke, and duplicates and deletes any kind", () => {
    const view = [note(1), rect(2)];
    const m: Affine = [2, 0, 0, 1, -10, 0];
    expect(textMutations(view, BOARD, { type: "transform", id: id(1), m }).mutations[0]).toEqual({ op: "update", id: id(1), baseRev: 1, payload: { rect: [10, 20, 400, 120] } });
    expect(textMutations(view, BOARD, { type: "transform", id: id(2), m }).mutations[0]).toEqual({ op: "update", id: id(2), baseRev: 1, payload: { rect: [-10, 0, 200, 50] } });
    const copy = textMutations(view, BOARD, { type: "duplicate", id: id(2), newId: id(3) });
    expect(copy.mutations[0]).toMatchObject({ op: "create", item: { id: id(3), type: "shape", payload: { ...view[1]!.payload, rect: [20, 20, 100, 50] } } });
    const deleted = textMutations(view, BOARD, { type: "delete", id: id(1) });
    expect(deleted.inverse).toMatchObject({ type: "restore", kind: "sticky", payload: view[0]!.payload, order: view[0]!.order });
    const restored = textMutations([view[1]!], BOARD, { ...(deleted.inverse as Extract<TextIntent, { type: "restore" }>), id: id(4) });
    expect(restored.mutations[0]).toMatchObject({ op: "create", item: { id: id(4), type: "sticky", payload: view[0]!.payload } });
  });

  it("never changes an item it cannot draw, and refuses what the server would refuse before queueing", () => {
    const future = item(1, "frame", { rect: [0, 0, 10, 10] });
    for (const intent of [
      { type: "transform", id: id(1), m: [1, 0, 0, 1, 1, 1] },
      { type: "style", id: id(1), color: "red" },
      { type: "delete", id: id(1) },
      { type: "order", id: id(1), where: "front" },
      { type: "duplicate", id: id(1), newId: id(2) },
    ] as TextIntent[])
      expect(() => textMutations([future], BOARD, intent), intent.type).toThrow(expect.objectContaining({ reason: "unknown_type" }));
    // A stroke width out of range, or a note too small, is refused here with the item's own wording.
    expect(() => textMutations([rect(2)], BOARD, { type: "style", id: id(2), width: 501 })).toThrow(expect.objectContaining({ reason: "invalid", key: "ink.objectInvalid" }));
    expect(() => textMutations([], BOARD, { type: "create", kind: "sticky", id: id(3), payload: { rect: [0, 0, 0.5, 10], text: "", color: "yellow" } })).toThrow(
      expect.objectContaining({ key: "ink.objectInvalid" }),
    );
    expect(() => textMutations([], BOARD, { type: "create", kind: "sticky", id: id(3), payload: { rect: [0, 0, 50, 50], text: "😀".repeat(9000), color: "yellow" } })).toThrow(
      expect.objectContaining({ reason: "too_large", key: "ink.objectTooLarge" }),
    );
  });

  it("gives the native layer each kind, a placeholder for what it can't draw, and re-sends only when such an item changes", () => {
    const items = [note(1, { size: 28 }), rect(2, { fill: "yellow" }), line(3, "arrow", { heads: "both" }), item(4, "frame", { rect: [0, 0, 10, 10] }), item(5, "stroke", { data: "" })];
    const shown = nativeTexts(items, BOARD, false, new Set([id(2)]));
    expect(shown.map((s) => s.kind)).toEqual(["sticky", "shape", "shape", "other"]);
    expect(shown[0]).toMatchObject({ rect: [10, 20, 200, 120], x: 26.8, y: 36.8, size: 28, fill: noteFill("yellow", false) });
    expect(shown[1]).toMatchObject({ shape: "rect", rect: [0, 0, 100, 50], strokeWidth: 3, pending: true, fill: expect.stringMatching(/^#[0-9a-f]{8}$/) });
    expect(shown[2]).toMatchObject({ shape: "arrow", from: [0, 0], to: [100, 0], heads: "both", strokeWidth: 1.5 });
    expect(shown[3]).toMatchObject({ kind: "other", bounds: [0, 0, 10, 10] });
    const before = textSignature(items, BOARD, new Set());
    expect(textSignature([...items, item(6, "stroke", { data: "" })], BOARD, new Set())).toBe(before);
    expect(textSignature(items.map((i) => (i.id === id(2) ? { ...i, rev: 2 } : i)), BOARD, new Set())).not.toBe(before);
  });
});

describe("Changes not sent names the kind of each refused item", () => {
  const t = ((key: string, params?: Record<string, unknown>) => (params?.text ? `${key}(${String(params.text)})` : key)) as never;
  const base = { pageId: "p", itemId: "i", reason: "rev_mismatch", sequences: [1], detached: false };
  it("says note or the shape's kind, quotes a note's words, and offers a copy only of what the person made or typed", () => {
    const noteEdit = describeTextRefusal({ ...base, type: "sticky", action: "edit", text: "Mine" }, "Board", t);
    expect(noteEdit).toMatchObject({ title: "whiteboard.sticky · ink.textEdited", copy: true, quote: "“Mine”", message: "ink.objectRefusedChangedCopy" });
    // A restyle, move or resize of someone else's changed note or shape: nothing of the person's to keep, Discard only.
    const shape = describeTextRefusal({ ...base, type: "shape", action: "style", text: "", payload: { shape: "ellipse" } }, "Board", t);
    expect(shape).toMatchObject({ title: "whiteboard.ellipse · ink.objectRestyled", copy: false, quote: "", message: "ink.objectRefusedChanged", discardMessage: "ink.objectDiscardChange" });
    expect(describeTextRefusal({ ...base, type: "shape", action: "move", text: "", payload: { shape: "line" } }, "Board", t)).toMatchObject({ copy: false });
    expect(describeTextRefusal({ ...base, type: "sticky", action: "move", text: "Words", payload: { rect: [0, 0, 1, 1], text: "Words" } }, "Board", t)).toMatchObject({ copy: false, message: "ink.objectRefusedChanged" });
    expect(describeTextRefusal({ ...base, type: "sticky", action: "style", text: "Words" }, "Board", t)).toMatchObject({ copy: false });
    // A new shape the person made is theirs to keep.
    expect(describeTextRefusal({ ...base, type: "shape", action: "create", text: "", payload: { shape: "rect", rect: [0, 0, 1, 1] } }, "Board", t)).toMatchObject({ copy: true });
    // Deleting a shape has nothing to keep; a shape refused as invalid would be refused again.
    expect(describeTextRefusal({ ...base, type: "shape", action: "delete", text: "", payload: { shape: "line" } }, "Board", t)).toMatchObject({ copy: false, message: "ink.objectRefusedChanged" });
    expect(describeTextRefusal({ ...base, reason: "invalid", type: "shape", action: "create", text: "", payload: { shape: "arrow" } }, "Board", t)).toMatchObject({
      title: "whiteboard.arrow · ink.textMade",
      copy: false,
      message: "ink.objectRefusedInvalid",
    });
    // A text keeps its rule: its words can be added back when it was made or edited.
    expect(describeTextRefusal({ ...base, type: "text", action: "edit", text: "Mine" }, "Board", t)).toMatchObject({ copy: true, message: "ink.textRefusedChangedCopy" });
    expect(describeTextRefusal({ ...base, type: "text", action: "move", text: "Mine" }, "Board", t)).toMatchObject({ copy: false, message: "ink.textRefusedChanged" });
    // An item gone here whose kind is not known: listed as an item, its words kept.
    expect(describeTextRefusal({ ...base, type: "unknown", action: "edit", text: "Mine" }, "Board", t)).toMatchObject({ title: "ink.objectItem · ink.textEdited", copy: true, message: "ink.objectRefusedChangedCopy" });
  });
});

type HitCase = { spec: Record<string, unknown>; x: number; y: number; tolerance: number };

describe.skipIf(!hasSwift())("the iPad's (Swift) geometry matches the browser's", () => {
  it("hits lines, arrows, outlines, fills and notes at the same points with the touch slop, and drags, fits, places and resizes the same", () => {
    // Native specs and the browser's items for the same shapes.
    const shapes: { local: LocalItem; spec: Record<string, unknown> }[] = [];
    const add = (local: LocalItem) => {
      const [spec] = nativeTexts([local], BOARD, false, new Set());
      shapes.push({ local, spec: spec as unknown as Record<string, unknown> });
    };
    add(line(1, "line", { stroke: { color: "default", width: 0.1 } }));
    add(line(2, "arrow", { from: [0, 0], to: [60, 80], stroke: { color: "default", width: 6 } }));
    add(rect(3));
    add(rect(4, { fill: "yellow", rect: [-50, -50, 100, 20] }));
    add(rect(5, { shape: "ellipse", rect: [0, 0, 120, 60] }));
    add(rect(6, { shape: "ellipse", rect: [0, 0, 120, 60], fill: "#a1a1aa4d" }));
    add(rect(7, { shape: "ellipse", rect: [0, 0, 2, 2] }));
    add(note(8));
    const hits: HitCase[] = [];
    const answers: boolean[] = [];
    for (const { local, spec } of shapes)
      for (let x = -70; x <= 230; x += 7.5)
        for (let y = -70; y <= 150; y += 7.5)
          for (const tolerance of [0, 12, 3]) {
            hits.push({ spec, x, y, tolerance });
            answers.push(webHit(web(local), x, y, tolerance, measure));
          }
    const dragPairs: [Point, Point][] = [
      [[0, 0], [100, 50]],
      [[100.004, 50.006], [-20.333, 7.777]],
      [[3, 3], [3, 3]],
    ];
    const drags = ["rect", "ellipse", "line", "arrow"].flatMap((kind) => dragPairs.map(([a, b]) => ({ kind, a, b })));
    const fits = ["", "a", "a few words that wrap across the note", "line\nline\nline\nline\nline\nline\nline\nline"].flatMap((text) =>
      [14, 20, 40].flatMap((size) => [[0, 0, 220, 220], [0, 0, 60, 40]].map((r) => ({ text, size, rect: r }))),
    );
    const places = ["sticky", "shape:rect", "shape:ellipse", "shape:line", "shape:arrow"].flatMap((tool) =>
      [
        { start: [10.005, -3], end: [10.005, -3], moved: false },
        { start: [0, 0], end: [-30, 75.555], moved: true },
        { start: [0, 0], end: [5, 5], moved: true },
      ].map((p) => ({ tool, ...p })),
    );
    const resizes = ["nw", "n", "ne", "e", "se", "s", "sw", "w"].flatMap((handle) =>
      [false, true].flatMap((keepAspect) => [[150, 90], [-500, -500], [10, 10]].map((to) => ({ box: [0, 0, 100, 50], handle, to, min: 4, keepAspect }))),
    );
    const dir = mkdtempSync(join(tmpdir(), "ink-objects-"));
    try {
      const file = join(dir, "cases.json");
      writeFileSync(file, JSON.stringify({ hits, drags, fits, places, resizes }));
      const binary = compileSwift(dir, "InkObjectGeometryTests.swift", ["InkTextLayout.swift", "InkObjectGeometry.swift"]);
      const native = JSON.parse(execFileSync(binary, { encoding: "utf8", env: { ...process.env, INK_OBJECT_CASES: file }, maxBuffer: 64 * 1024 * 1024 })) as {
        hits: boolean[];
        drags: Record<string, unknown>[];
        fits: number[];
        places: Record<string, unknown>[];
        resizes: number[][];
        stickySizes: number[];
        sizeFits: number[];
      };
      const wrong = hits.map((c, i) => ({ c, web: answers[i], ipad: native.hits[i] })).filter((r) => r.web !== r.ipad);
      expect(wrong.slice(0, 5)).toEqual([]);
      expect(answers.filter(Boolean).length).toBeGreaterThan(1000);
      drags.forEach((d, i) => expect(native.drags[i], JSON.stringify(d)).toEqual(webDrag(d.kind as never, d.a as Point, d.b as Point, false)));
      fits.forEach((f, i) => expect(native.fits[i], JSON.stringify(f)).toBeCloseTo(webFit({ rect: f.rect as never, text: f.text, size: f.size }, measure), 9));
      places.forEach((p, i) => {
        const kind = p.tool === "sticky" ? "sticky" : "shape";
        const payload = placedPayload(kind, p.start as Point, p.end as Point, p.moved, kind === "sticky" ? { color: "yellow", size: 20 } : { kind: p.tool.slice(6) as never, color: "default", width: 3, fill: "yellow" });
        const expected: Record<string, unknown> = { filled: kind === "sticky" || "fill" in payload };
        for (const key of ["rect", "from", "to"]) if (key in payload) expected[key] = payload[key];
        expect(native.places[i], JSON.stringify(p)).toEqual(expected);
      });
      // The heights sent with a selected note are the browser's fit at each size Style offers.
      expect(native.stickySizes).toEqual([...WEB_STICKY_SIZES]);
      native.stickySizes.forEach((size, i) =>
        expect(native.sizeFits[i]).toBeCloseTo(webFit({ rect: [0, 0, 120, 40], text: "a few words that wrap across the note", size }, measure), 9),
      );
      resizes.forEach((r, i) => expect(native.resizes[i], JSON.stringify(r)).toEqual(webResize(r.box as never, r.handle as never, r.to[0]!, r.to[1]!, { keepAspect: r.keepAspect, min: r.min })));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
