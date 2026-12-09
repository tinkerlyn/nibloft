import { applyMergePatch, base64ToBytes, isCanonicalId, SURFACE_LIMITS, validateOperation, validatePayload, validateStrokeBytes } from "@nibloft/surface";
import { describe, expect, it } from "vitest";
import { boardSeed } from "../src/surface/dev/boardSeed";
import { UndoHistory } from "../src/surface/history";
import { uuidv7 } from "../src/surface/ids";
import { finishStroke, strokePayload, type InkSample, type StrokeStyle } from "../src/surface/ink/capture";
import { eraseFrom, erasePart } from "../src/surface/ink/erase";
import { inkCache } from "../src/surface/ink/cache";
import { compareByOrder, keyAfter } from "../src/surface/order";
import { createMemorySurfaceStore } from "../src/surface/store";
import type { Affine, Bounds, NewItem, SurfaceItem, SurfaceMutation, SurfacePayload } from "../src/surface/types";
import { createItems, deleteItems, duplicateItems, moveItems, reorderItems, transformItems, updateItems, type Action } from "../src/surface/whiteboard/actions";
import { centredAt, clampZoom, fitCamera, MAX_ZOOM, MIN_ZOOM, toScreen, toWorld, zoomAround, zoomStep } from "../src/surface/whiteboard/camera";
import { clipJson, clipText, makeClip, parseClip, PASTE_WRAP, placeClip, textFromPaste } from "../src/surface/whiteboard/clipboard";
import { entryOfMutations, IdMap } from "../src/surface/whiteboard/entries";
import {
  applyPoint,
  compose,
  hitItem,
  itemBox,
  marqueeHits,
  paintBox,
  resizeBox,
  scaleAbout,
  shapeBounds,
  shapeFromDrag,
  transformPatch,
  translation,
  validTransform,
} from "../src/surface/whiteboard/geometry";
import { BoardIndex } from "../src/surface/whiteboard/spatial";
import { cleanText, fitPayloadText, layoutText, lineOffset, MAX_TEXT, stickyFitHeight, stickyInner, textBox } from "../src/surface/whiteboard/text";
import { colorKey, resolveSurfaceColor } from "../src/surface/whiteboard/style";
import { boardWriteProblem, isBoardItemType } from "../src/surface/whiteboard/write";
import { dotSpacing } from "../src/surface/whiteboard/tiles";

/** Every character half the font size wide: layout rules checked without a browser's fonts. */
const measure = (text: string, size: number) => Array.from(text).length * size * 0.5;

const PEN: StrokeStyle = { ink: "pen", color: "default", width: 2, pressure: true };

function board() {
  const pageId = uuidv7();
  const store = createMemorySurfaceStore(boardSeed("empty", pageId), { pageId });
  return { store, scopeId: pageId, ids: new IdMap(), history: new UndoHistory() };
}

/** An item as the store would hold it, for the pure functions (bounds as given). */
function item(type: string, payload: object, extra: Partial<SurfaceItem> = {}): SurfaceItem {
  return {
    id: uuidv7(),
    scopeId: "board",
    type,
    order: "a0",
    rev: 1,
    payload: payload as SurfacePayload,
    bounds: [0, 0, 0, 0],
    createdAt: "",
    updatedAt: "",
    ...extra,
  };
}

function strokeNew(scopeId: string, order: string, from: [number, number], to: [number, number]): NewItem {
  const samples: InkSample[] = Array.from({ length: 20 }, (_, i) => ({
    x: from[0] + ((to[0] - from[0]) * i) / 19,
    y: from[1] + ((to[1] - from[1]) * i) / 19,
    pressure: 0.5,
    t: i * 8,
  }));
  const stroke = finishStroke(samples, PEN, { tolerance: 0.1, t0: 1_765_000_000_000 })!;
  return { id: uuidv7(), scopeId, type: "stroke", order, payload: strokePayload(stroke) };
}

const record = (b: ReturnType<typeof board>, action: Action | null) => {
  expect(boardWriteProblem(action!.mutations, b.store.getItems(b.scopeId).length, b.store.getItem)).toBeNull();
  return b.history.record(b.store, action!.mutations, action!.entry);
};
const payloadOf = (b: ReturnType<typeof board>, id: string) => b.store.getItem(id)!.payload as Record<string, unknown>;

describe("whiteboard geometry", () => {
  it("composes transforms right to left, as the contract applies them to points", () => {
    const m = compose(translation(10, 0), scaleAbout(2, 2, 0, 0));
    expect(applyPoint(m, 1, 1)).toEqual([12, 2]);
    const n = compose(scaleAbout(2, 2, 0, 0), translation(10, 0));
    expect(applyPoint(n, 1, 1)).toEqual([22, 2]);
  });

  it("a stroke moved or scaled keeps its points: the change composes over its transform", () => {
    const stroke = item("stroke", { data: "", transform: [2, 0, 0, 2, 5, 5] });
    expect(transformPatch(stroke, translation(10, 20))).toEqual({ transform: [2, 0, 0, 2, 15, 25] });
    expect(transformPatch(stroke, scaleAbout(2, 2, 0, 0))).toEqual({ transform: [4, 0, 0, 4, 10, 10] });
    const plain = item("stroke", { data: "" });
    expect(transformPatch(plain, translation(1.23456, 0))).toEqual({ transform: [1, 0, 0, 1, 1.23456, 0] });
  });

  it("refuses stroke transforms outside the contract's limits", () => {
    expect(validTransform([101, 0, 0, 1, 0, 0])).toBeNull();
    expect(validTransform([0.001, 0, 0, 0.001, 0, 0])).toBeNull();
    expect(validTransform([1, 0, 0, 1, 2_000_000, 0])).toBeNull();
    expect(validTransform([1, 0, 0, 1, Number.NaN, 0])).toBeNull();
    expect(validTransform([1.0000004, 0, 0, 1, 0.0004, 0])).toEqual([1.0000004, 0, 0, 1, 0.0004, 0]);
    const tiny = item("stroke", { data: "", transform: [0.02, 0, 0, 0.02, 0, 0] });
    expect(transformPatch(tiny, scaleAbout(0.1, 0.1, 0, 0))).toBeNull();
  });

  it("moves text, notes and shapes by their fields; scaling a selection scales sizes and widths too", () => {
    const text = item("text", { x: 10, y: 20, text: "hi", size: 24, width: 200 });
    expect(transformPatch(text, translation(5, -5))).toEqual({ x: 15, y: 15 });
    expect(transformPatch(text, scaleAbout(2, 2, 0, 0), 2)).toEqual({ x: 20, y: 40, size: 48, width: 400 });
    const sticky = item("sticky", { rect: [0, 0, 100, 100], text: "", color: "yellow", size: 20 });
    expect(transformPatch(sticky, scaleAbout(1.5, 1.5, 0, 0))).toEqual({ rect: [0, 0, 150, 150] });
    expect(transformPatch(sticky, scaleAbout(1.5, 1.5, 0, 0), 1.5)).toEqual({ rect: [0, 0, 150, 150], size: 30 });
    const line = item("shape", { shape: "arrow", from: [0, 0], to: [10, 10], stroke: { color: "default", width: 2 } });
    expect(transformPatch(line, scaleAbout(3, 3, 0, 0), 3)).toEqual({ from: [0, 0], to: [30, 30], stroke: { width: 6 } });
    // A rectangle mirrored by a drag past its side still has a positive size.
    const rect = item("shape", { shape: "rect", rect: [0, 0, 10, 10], stroke: { color: "default", width: 1 } });
    expect(transformPatch(rect, scaleAbout(-1, 1, 0, 0))).toEqual({ rect: [-10, 0, 10, 10] });
  });

  it("never patches an item of a type it doesn't know, or one missing its fields", () => {
    expect(transformPatch(item("frame", { x: 0 }), translation(1, 1))).toBeNull();
    expect(transformPatch(item("text", { text: "no position" }), translation(1, 1))).toBeNull();
    expect(transformPatch(item("shape", { shape: "star", rect: [0, 0, 1, 1] }), translation(1, 1))).toBeNull();
  });

  it("resizes from a handle without turning the box inside out, keeping proportions from a corner", () => {
    const box: Bounds = [0, 0, 100, 50];
    expect(resizeBox(box, "se", 150, 80, { keepAspect: false, min: 4 })).toEqual([0, 0, 150, 80]);
    expect(resizeBox(box, "e", -40, 999, { keepAspect: false, min: 4 })).toEqual([0, 0, 4, 50]);
    expect(resizeBox(box, "nw", 50, -10, { keepAspect: false, min: 4 })).toEqual([50, -10, 100, 50]);
    expect(resizeBox(box, "se", 300, 60, { keepAspect: true, min: 4 })).toEqual([0, 0, 300, 150]);
    expect(resizeBox(box, "nw", 80, 40, { keepAspect: true, min: 4 })).toEqual([80, 40, 100, 50]);
    // Proportions kept: the larger of the two pulls wins, and never below the minimum side.
    expect(resizeBox(box, "nw", 90, 0, { keepAspect: true, min: 4 })).toEqual([0, 0, 100, 50]);
    expect(resizeBox(box, "se", 1, 1, { keepAspect: true, min: 4 })).toEqual([0, 0, 8, 4]);
  });

  it("draws shapes from a drag, squared or snapped to 45° with Shift", () => {
    expect(shapeFromDrag("rect", [10, 10], [0, 30], false)).toEqual({ rect: [0, 10, 10, 20] });
    expect(shapeFromDrag("ellipse", [0, 0], [10, -30], true)).toEqual({ rect: [0, -30, 30, 30] });
    const snapped = shapeFromDrag("line", [0, 0], [100, 8], true) as { from: number[]; to: number[] };
    expect(snapped.to).toEqual([100.32, 0]);
  });

  it("bounds shapes as the contract does: half the stroke width out, four widths for arrows", () => {
    expect(shapeBounds({ shape: "rect", rect: [0, 0, 10, 10], stroke: { color: "default", width: 4 } })).toEqual([-2, -2, 12, 12]);
    expect(shapeBounds({ shape: "arrow", from: [0, 0], to: [10, 0], stroke: { color: "default", width: 2 } })).toEqual([-8, -8, 18, 8]);
  });

  it("hit-tests outlines, fills, lines, text, notes and unknown items", () => {
    const stroke = { color: "default", width: 2 };
    const open = item("shape", { shape: "rect", rect: [0, 0, 100, 100], stroke });
    expect(hitItem(open, 0, 50, 2, measure)).toBe(true);
    expect(hitItem(open, 50, 50, 2, measure)).toBe(false);
    const filled = item("shape", { shape: "rect", rect: [0, 0, 100, 100], stroke, fill: "yellow" });
    expect(hitItem(filled, 50, 50, 2, measure)).toBe(true);
    const ellipse = item("shape", { shape: "ellipse", rect: [0, 0, 100, 50], stroke });
    expect(hitItem(ellipse, 100, 25, 2, measure)).toBe(true);
    expect(hitItem(ellipse, 50, 25, 2, measure)).toBe(false);
    expect(hitItem(ellipse, 98, 2, 2, measure)).toBe(false);
    const line = item("shape", { shape: "line", from: [0, 0], to: [100, 100], stroke });
    expect(hitItem(line, 50, 52, 2, measure)).toBe(true);
    expect(hitItem(line, 50, 60, 2, measure)).toBe(false);
    const text = item("text", { x: 0, y: 0, text: "abcd", size: 10 });
    expect(itemBox(text, measure)).toEqual([0, 0, 20, 12]);
    expect(hitItem(text, 19, 11, 0, measure)).toBe(true);
    expect(hitItem(text, 25, 5, 0, measure)).toBe(false);
    const unknown = item("frame", {}, { bounds: [0, 0, 10, 10] });
    expect(hitItem(unknown, 5, 5, 0, measure)).toBe(true);
  });

  it("hit-tests a stroke by its ink, through its transform", () => {
    const { store, scopeId } = board();
    const s = strokeNew(scopeId, "a1", [0, 0], [100, 0]);
    void store.commit([{ op: "create", item: s }]);
    const plain = store.getItem(s.id)!;
    expect(hitItem(plain, 50, 1, 2, measure)).toBe(true);
    expect(hitItem(plain, 50, 30, 2, measure)).toBe(false);
    const moved = { ...plain, rev: 2, payload: { ...plain.payload, transform: [1, 0, 0, 1, 0, 30] as Affine }, bounds: [-5, 25, 105, 35] as Bounds };
    expect(hitItem(moved, 50, 30, 2, measure)).toBe(true);
    expect(marqueeHits(moved, [40, 20, 60, 40], measure)).toBe(true);
    expect(marqueeHits(moved, [40, -10, 60, 10], measure)).toBe(false);
  });

  it("takes a line in a marquee only when the line itself crosses it", () => {
    const line = item("shape", { shape: "line", from: [0, 0], to: [100, 100], stroke: { color: "default", width: 1 } });
    expect(marqueeHits(line, [40, 40, 60, 60], measure)).toBe(true);
    // Inside the line's box, away from the line.
    expect(marqueeHits(line, [70, 0, 100, 20], measure)).toBe(false);
  });
});

describe("whiteboard actions", () => {
  it("creates items above everything, in the order given, with fresh ids", () => {
    const { store, scopeId, ids } = board();
    void store.commit([{ op: "create", item: strokeNew(scopeId, "a5", [0, 0], [10, 10]) }]);
    const items = store.getItems(scopeId);
    const action = createItems(ids, scopeId, items, [
      { type: "text", payload: { x: 0, y: 0, text: "one", size: 24, color: "default" } },
      { type: "sticky", payload: { rect: [0, 0, 100, 100], text: "two", color: "yellow" } },
    ]);
    expect(action.mutations.map((m) => m.op)).toEqual(["create", "create"]);
    const [a, b] = action.created;
    expect(a!.order > "a5").toBe(true);
    expect(b!.order > a!.order).toBe(true);
    expect(new Set([a!.id, b!.id, items[0]!.id]).size).toBe(3);
  });

  it("updates against each item's revision and leaves out changes that change nothing", () => {
    const text = item("text", { x: 0, y: 0, text: "a", size: 24 }, { rev: 7 });
    const action = updateItems(new IdMap(), [
      { item: text, patch: { color: "red" } },
      { item: item("text", { x: 0, y: 0, size: 1 }), patch: {} },
    ])!;
    expect(action.mutations).toEqual([{ op: "update", id: text.id, baseRev: 7, payload: { color: "red" } }]);
    expect(action.changes[0]!.rev).toBe(8);
    expect(action.changes[0]!.before).toEqual({ payload: { color: undefined } });
    expect(updateItems(new IdMap(), [{ item: text, order: text.order }])).toBeNull();
  });

  it("moves only the items it may change: an unknown type is left alone", () => {
    const known = item("shape", { shape: "rect", rect: [0, 0, 10, 10], stroke: { color: "default", width: 1 } });
    const unknown = item("frame", { x: 0 });
    const action = moveItems(new IdMap(), [known, unknown], 5, 5)!;
    expect(action.mutations).toEqual([{ op: "update", id: known.id, baseRev: 1, payload: { rect: [5, 5, 10, 10] } }]);
  });

  it("deletes with each item's revision", () => {
    const a = item("text", { x: 0, y: 0, text: "a", size: 24 }, { rev: 3 });
    expect(deleteItems(new IdMap(), [a])!.mutations).toEqual([{ op: "delete", id: a.id, baseRev: 3 }]);
    expect(deleteItems(new IdMap(), [])).toBeNull();
  });

  it("brings to front and sends to back with keys beyond the others, keeping the selection's own order", () => {
    const orders = ["a1", "a2", "a3", "a4"];
    const items = orders.map((order, i) => item("text", { x: i, y: 0, text: String(i), size: 24 }, { order, rev: 1 }));
    const front = reorderItems(new IdMap(), items, [items[2]!, items[0]!], "front")!;
    const keys = front.mutations.map((m) => (m as Extract<SurfaceMutation, { op: "update" }>).order!);
    expect(front.mutations.map((m) => (m as { id: string }).id)).toEqual([items[0]!.id, items[2]!.id]);
    expect(keys[0]! > "a4" && keys[1]! > keys[0]!).toBe(true);
    const back = reorderItems(new IdMap(), items, [items[3]!], "back")!;
    expect((back.mutations[0] as { order: string }).order < "a1").toBe(true);
    // Already there: nothing to do.
    expect(reorderItems(new IdMap(), items, [items[3]!], "front")).toBeNull();
    expect(reorderItems(new IdMap(), items, [items[0]!, items[1]!], "back")).toBeNull();
  });

  it("duplicates on top, moved by an offset, under new ids", () => {
    const items = [item("sticky", { rect: [0, 0, 100, 100], text: "x", color: "yellow" }, { order: "a1" }), item("frame", {}, { order: "a2" })];
    const action = duplicateItems(new IdMap(), "board", items, items, 24, 24);
    expect(action.created).toHaveLength(1);
    expect(action.created[0]!.payload).toEqual({ rect: [24, 24, 100, 100], text: "x", color: "yellow" });
    expect(action.created[0]!.order > "a2").toBe(true);
    expect(action.created[0]!.id).not.toBe(items[0]!.id);
  });

  it("preflights 5,000-item actions and the board count without writing any part of them", () => {
    const b = board();
    const objects = Array.from({ length: 5_000 }, () => item("sticky", { rect: [0, 0, 100, 100], text: "x", color: "yellow" }, { scopeId: b.scopeId }));
    const get = (id: string) => byId.get(id);
    const byId = new Map(objects.map((i) => [i.id, i]));
    for (const action of [deleteItems(b.ids, objects)!, moveItems(b.ids, objects, 1, 0)!, duplicateItems(b.ids, b.scopeId, objects, objects, 1, 0)]) {
      expect(boardWriteProblem(action.mutations, objects.length, get)).toBe("large");
    }
    const duplicated = duplicateItems(b.ids, b.scopeId, objects, objects.slice(0, 1), 1, 0);
    expect(boardWriteProblem(duplicated.mutations, SURFACE_LIMITS.boardItems, get)).toBe("full");
    expect(boardWriteProblem(duplicated.mutations, SURFACE_LIMITS.boardItems - 1, get)).toBeNull();
    expect(b.store.operations).toEqual([]);
  });

  it("refuses a request-sized paste even when every individual payload and the mutation count fit", () => {
    const b = board();
    const payload = { rect: [0, 0, 20, 20], text: "", color: "yellow", extension: "é".repeat(16_000) };
    expect(validatePayload("sticky", payload).ok).toBe(true);
    const paste = createItems(
      b.ids,
      b.scopeId,
      [],
      Array.from({ length: 180 }, () => ({ type: "sticky", payload })),
    );
    expect(boardWriteProblem(paste.mutations, 0, b.store.getItem)).toBe("large");
  });

  it("reports a blocked exact reorder and leaves exhausted keys in place", () => {
    const a = item("text", { x: 0, y: 0, text: "a", size: 20, color: "default" }, { order: "a0" });
    const b = item("text", { x: 0, y: 0, text: "b", size: 20, color: "default" }, { order: "z".repeat(64) });
    let blocked = false;
    expect(reorderItems(new IdMap(), [a, b], [a], "front", () => (blocked = true))).toBeNull();
    expect(blocked).toBe(true);
  });

  it("uses the wire id tie-break for creates and eraser pieces when the top key is exhausted", async () => {
    const b = board();
    const exhausted = "z".repeat(64);
    const s = strokeNew(b.scopeId, exhausted, [0, 0], [100, 0]);
    await b.store.commit([{ op: "create", item: s }]);
    const target = b.store.getItem(s.id)!;
    const copies = duplicateItems(b.ids, b.scopeId, [target], [target, target], 5, 5);
    expect(copies.created.map(({ order }) => order)).toEqual([exhausted, exhausted]);
    expect([target, ...copies.created].sort(compareByOrder).map(({ id }) => id)).toEqual([target.id, ...copies.created.map(({ id }) => id)]);
    const stroke = inkCache.get(target).stroke!;
    const pieces = eraseFrom(stroke, undefined, [{ x: 50, y: 0 }], 8);
    expect(pieces).toHaveLength(2);
    const op = erasePart([target], [{ item: target, pieces }])!;
    expect(op.mutations.flatMap((m) => (m.op === "create" ? [m.item.order] : []))).toEqual([exhausted, exhausted]);
    await record(b, { mutations: op.mutations, entry: entryOfMutations(b.ids, op.mutations, b.store.getItem) });
    expect(await b.history.undo(b.store)).toBe(true);
    expect(b.store.getItem(s.id)).toBeUndefined();
  });

  it("validates the wire operations and merged payloads for all four item types", async () => {
    const b = board();
    const stroke = strokeNew(b.scopeId, "a0", [0, 0], [100, 0]);
    const created = createItems(
      b.ids,
      b.scopeId,
      [],
      [
        stroke,
        { type: "text", payload: { x: 0, y: 0, size: 20, color: "default", text: "x\ty" } },
        { type: "sticky", payload: { rect: [0, 0, 100, 100], color: "yellow", text: "" } },
        { type: "shape", payload: { shape: "arrow", from: [0, 0], to: [30, 30], stroke: { width: 2, color: "red" } } },
      ],
    );
    function check(mutations: SurfaceMutation[]) {
      expect(validateOperation({ opId: uuidv7(), incarnation: "0".repeat(32), generation: 1, baseSeq: 0, mutations }).ok).toBe(true);
      for (const m of mutations) {
        const existing = m.op === "update" || m.op === "delete" ? b.store.getItem(m.id) : null;
        if (existing && "baseRev" in m) expect(m.baseRev).toBe(existing.rev);
        const change =
          m.op === "create"
            ? m.item
            : existing && m.op === "update" && m.payload
              ? { ...existing, payload: applyMergePatch(existing.payload, m.payload) }
              : null;
        if (!change) continue;
        expect(isCanonicalId(change.id)).toBe(true);
        if (!isBoardItemType(change.type)) throw new Error(change.type);
        expect(validatePayload(change.type, change.payload).ok).toBe(true);
        if (change.type === "stroke") {
          expect(validateStrokeBytes(base64ToBytes((change.payload as { data: string }).data)!).ok).toBe(true);
        }
      }
    }
    check(created.mutations);
    await record(b, created);
    const targets = b.store.getItems(b.scopeId);
    for (const action of [
      transformItems(b.ids, targets, scaleAbout(2, 2, 2, 2), 2),
      reorderItems(b.ids, targets, [targets[3]!], "back"),
      duplicateItems(b.ids, b.scopeId, targets, targets, 12, 12),
      deleteItems(b.ids, targets),
    ])
      check(action!.mutations);
    expect(moveItems(b.ids, targets, 2_000_000, 0)).toBeNull();
    const text = targets.find((item) => item.type === "text")!;
    expect(boardWriteProblem(moveItems(b.ids, [text], 2_000_000, 0)!.mutations, targets.length, b.store.getItem)).toBe("invalid");
  });

  it("keeps every packed point and the imported affine coefficients through repeated moves", () => {
    const data = (strokeNew(uuidv7(), "a0", [0, 0], [100, 0]).payload as { data: string }).data;
    const a = 1.194857681;
    let stroke = item("stroke", { data, transform: [a, 0, 0, a, 0.123456789, 0] });
    for (let i = 0; i < 1_000; i++) stroke = { ...stroke, payload: applyMergePatch(stroke.payload, transformPatch(stroke, translation(0.13, 0.09))!) };
    const result = stroke.payload as { data: string; transform: Affine };
    expect(result.data).toBe(data);
    expect(result.transform[0]).toBe(a);
    expect(result.transform[4]).toBeCloseTo(130.123456789, 9);
    expect(result.transform[5]).toBeCloseTo(90, 9);
  });
});

describe("whiteboard undo and redo", () => {
  async function withNote() {
    const b = board();
    const made = createItems(b.ids, b.scopeId, [], [{ type: "sticky", payload: { rect: [0, 0, 100, 100], text: "note", color: "yellow" } }]);
    await b.history.record(b.store, made.mutations, made.entry);
    return { ...b, id: made.created[0]!.id };
  }

  it("undoes and redoes a move, each step against the revision the last one left", async () => {
    const b = await withNote();
    await record(b, moveItems(b.ids, [b.store.getItem(b.id)!], 10, 20));
    expect(payloadOf(b, b.id).rect).toEqual([10, 20, 100, 100]);
    expect(await b.history.undo(b.store)).toBe(true);
    expect(payloadOf(b, b.id).rect).toEqual([0, 0, 100, 100]);
    expect(await b.history.redo(b.store)).toBe(true);
    expect(payloadOf(b, b.id).rect).toEqual([10, 20, 100, 100]);
    expect(b.store.getItem(b.id)!.rev).toBe(4);
  });

  it("never revives a deleted id: undoing a delete makes the item again, and older steps follow it there", async () => {
    const b = await withNote();
    const before = b.store.getItem(b.id)!;
    await record(b, moveItems(b.ids, [before], 50, 0));
    await record(b, deleteItems(b.ids, [b.store.getItem(b.id)!]));
    expect(b.store.getItems(b.scopeId)).toHaveLength(0);

    expect(await b.history.undo(b.store)).toBe(true);
    const [again] = b.store.getItems(b.scopeId);
    expect(again!.id).not.toBe(b.id);
    expect(again!.order).toBe(before.order);
    expect((again!.payload as { rect: number[] }).rect).toEqual([50, 0, 100, 100]);

    // The move, recorded against the old id, undoes on the item made again.
    expect(await b.history.undo(b.store)).toBe(true);
    expect(payloadOf(b, again!.id).rect).toEqual([0, 0, 100, 100]);
    // And the creation itself: the note goes.
    expect(await b.history.undo(b.store)).toBe(true);
    expect(b.store.getItems(b.scopeId)).toHaveLength(0);

    // Redo all three: made, moved, deleted, each time under ids never used before.
    expect(await b.history.redo(b.store)).toBe(true);
    const [third] = b.store.getItems(b.scopeId);
    expect([b.id, again!.id]).not.toContain(third!.id);
    expect(await b.history.redo(b.store)).toBe(true);
    expect(payloadOf(b, third!.id).rect).toEqual([50, 0, 100, 100]);
    expect(await b.history.redo(b.store)).toBe(true);
    expect(b.store.getItems(b.scopeId)).toHaveLength(0);
    const created = b.store.operations.flatMap((o) => o.mutations).filter((m) => m.op === "create");
    expect(new Set(created.map((m) => (m as { item: NewItem }).item.id)).size).toBe(created.length);
  });

  it("undoes a creation after a later change of the same item was undone", async () => {
    const b = await withNote();
    await record(b, moveItems(b.ids, [b.store.getItem(b.id)!], 10, 0));
    await record(b, updateItems(b.ids, [{ item: b.store.getItem(b.id)!, patch: { color: "blue" } }]));
    expect(await b.history.undo(b.store)).toBe(true);
    expect(await b.history.undo(b.store)).toBe(true);
    expect(await b.history.undo(b.store)).toBe(true);
    expect(b.store.getItems(b.scopeId)).toHaveLength(0);
    for (let i = 0; i < 3; i++) expect(await b.history.redo(b.store)).toBe(true);
    expect(b.store.getItems(b.scopeId)[0]!.payload).toMatchObject({ rect: [10, 0, 100, 100], color: "blue" });
  });

  it("leaves someone else's later change alone: the step can't be undone", async () => {
    const b = await withNote();
    await record(b, moveItems(b.ids, [b.store.getItem(b.id)!], 10, 0));
    const current = b.store.getItem(b.id)!;
    b.store.applyRemote([{ op: "update", id: b.id, baseRev: current.rev, payload: { text: "theirs" } }]);
    expect(await b.history.undo(b.store)).toBe(false);
    expect(payloadOf(b, b.id)).toMatchObject({ rect: [10, 0, 100, 100], text: "theirs" });
  });

  it("rolls back a rejected inverse's revision mapping before a peer uses that revision", async () => {
    const b = await withNote();
    await record(b, moveItems(b.ids, [b.store.getItem(b.id)!], 10, 0));
    await record(b, updateItems(b.ids, [{ item: b.store.getItem(b.id)!, patch: { text: "local" } }]));
    const refuse = { ...b.store, commit: async () => ({ outcome: "rejected" as const, error: "locked" }) };
    expect(await b.history.undo(refuse)).toBe(false);
    b.store.applyRemote([{ op: "update", id: b.id, baseRev: 3, payload: { text: "peer" } }]);
    expect(await b.history.undo(b.store)).toBe(false);
    expect(payloadOf(b, b.id)).toMatchObject({ rect: [10, 0, 100, 100], text: "peer" });
  });

  it("still finds the creation after more than a thousand revision links", async () => {
    const b = await withNote();
    await record(b, moveItems(b.ids, [b.store.getItem(b.id)!], 10, 0));
    for (let i = 0; i < 1_010; i++) {
      expect(await b.history.undo(b.store)).toBe(true);
      expect(await b.history.redo(b.store)).toBe(true);
    }
    expect(await b.history.undo(b.store)).toBe(true);
    expect(await b.history.undo(b.store)).toBe(true);
    expect(b.store.getItems(b.scopeId)).toHaveLength(0);
  });

  it("undoes and redoes only the nested fields a restyle changed", async () => {
    const b = board();
    const made = createItems(
      b.ids,
      b.scopeId,
      [],
      [
        {
          type: "shape",
          payload: { shape: "rect", rect: [0, 0, 20, 20], stroke: { width: 2, color: "red", texture: { id: 8 } } },
        },
      ],
    );
    await record(b, made);
    const id = made.created[0]!.id;
    await record(b, updateItems(b.ids, [{ item: b.store.getItem(id)!, patch: { stroke: { width: 4 } } }]));
    expect(await b.history.undo(b.store)).toBe(true);
    expect(b.store.operations.at(-1)?.mutations).toEqual([{ op: "update", id, baseRev: 2, payload: { stroke: { width: 2 } } }]);
    expect(await b.history.redo(b.store)).toBe(true);
    expect(b.store.operations.at(-1)?.mutations).toEqual([{ op: "update", id, baseRev: 3, payload: { stroke: { width: 4 } } }]);
    expect(payloadOf(b, id).stroke).toEqual({ width: 4, color: "red", texture: { id: 8 } });
  });

  it("restores the original nudge entry when a following nudge is refused", async () => {
    const b = await withNote();
    const first = moveItems(b.ids, [b.store.getItem(b.id)!], 1, 0)!;
    await record(b, first);
    const next = moveItems(b.ids, [b.store.getItem(b.id)!], 1, 0)!;
    const revert = first.entry.extend(next.changes);
    expect(revert).toBeTypeOf("function");
    revert!();
    expect(await b.history.undo(b.store)).toBe(true);
    expect(payloadOf(b, b.id).rect).toEqual([0, 0, 100, 100]);
  });

  it("folds arrow-key nudges in a row into one step", async () => {
    const b = await withNote();
    const first = moveItems(b.ids, [b.store.getItem(b.id)!], 1, 0)!;
    await b.history.record(b.store, first.mutations, first.entry);
    for (let i = 0; i < 4; i++) {
      const next = moveItems(b.ids, [b.store.getItem(b.id)!], 1, 0)!;
      expect(first.entry.extend(next.changes)).toBeTypeOf("function");
      await b.store.commit(next.mutations);
    }
    expect(payloadOf(b, b.id).rect).toEqual([5, 0, 100, 100]);
    expect(await b.history.undo(b.store)).toBe(true);
    expect(payloadOf(b, b.id).rect).toEqual([0, 0, 100, 100]);
    // A nudge of other items isn't folded in.
    const other = item("text", { x: 0, y: 0, text: "x", size: 24 });
    expect(first.entry.extend(moveItems(b.ids, [other], 1, 0)!.changes)).toBeNull();
  });

  it("undoes a resize of strokes and objects together", async () => {
    const b = board();
    const s = strokeNew(b.scopeId, keyAfter(null), [0, 0], [100, 0]);
    await b.store.commit([{ op: "create", item: s }]);
    const made = createItems(b.ids, b.scopeId, b.store.getItems(b.scopeId), [
      { type: "text", payload: { x: 0, y: 20, text: "label", size: 20, color: "default" } },
    ]);
    await b.store.commit(made.mutations);
    const targets = b.store.getItems(b.scopeId);
    await record(b, transformItems(b.ids, targets, scaleAbout(2, 2, 0, 0), 2));
    expect(payloadOf(b, s.id).transform).toEqual([2, 0, 0, 2, 0, 0]);
    expect(payloadOf(b, made.created[0]!.id)).toMatchObject({ x: 0, y: 40, size: 40 });
    await b.history.undo(b.store);
    // The stroke had no transform: undo removes the field again rather than leaving identity behind.
    expect(payloadOf(b, s.id).transform).toBeUndefined();
    expect(payloadOf(b, made.created[0]!.id)).toMatchObject({ x: 0, y: 20, size: 20 });
  });

  it("undoes a bring-to-front by putting the old keys back", async () => {
    const b = board();
    const a = createItems(
      b.ids,
      b.scopeId,
      [],
      [
        { type: "text", payload: { x: 0, y: 0, text: "a", size: 20, color: "default" } },
        { type: "text", payload: { x: 0, y: 0, text: "b", size: 20, color: "default" } },
      ],
    );
    await b.store.commit(a.mutations);
    const [first, second] = b.store.getItems(b.scopeId);
    await record(b, reorderItems(b.ids, b.store.getItems(b.scopeId), [first!], "front"));
    expect(b.store.getItems(b.scopeId).map((i) => i.id)).toEqual([second!.id, first!.id]);
    await b.history.undo(b.store);
    expect(b.store.getItems(b.scopeId).map((i) => i.id)).toEqual([first!.id, second!.id]);
  });
});

describe("whiteboard clipboard", () => {
  const note = item("sticky", { rect: [100, 100, 100, 100], text: "second", color: "yellow" }, { order: "a2" });
  const label = item("text", { x: 0, y: 0, text: "first", size: 20, color: "default" }, { order: "a1" });
  const box = (i: SurfaceItem) => itemBox(i, measure);

  it("copies the items it knows, bottom first, and reads back only its own format", () => {
    const clip = makeClip([note, label, item("frame", {}, { bounds: [0, 0, 1, 1] })], box)!;
    expect(clip.items.map((i) => i.type)).toEqual(["text", "sticky"]);
    expect(clip.box).toEqual([0, 0, 200, 200]);
    expect(parseClip(clipJson(clip))).toEqual(clip);
    expect(parseClip(JSON.stringify({ items: clip.items, box: clip.box }))).toBeNull();
    expect(parseClip("not json")).toBeNull();
  });

  it("pastes centred where it is asked, by moving each item's own fields", () => {
    const clip = makeClip([note, label], box)!;
    const placed = placeClip(clip, 1000, 1000);
    expect(placed[0]!.payload).toMatchObject({ x: 900, y: 900 });
    expect(placed[1]!.payload).toMatchObject({ rect: [1000, 1000, 100, 100] });
  });

  it("writes the plain text in reading order", () => {
    expect(clipText([note, label], box)).toBe("first\n\nsecond");
  });

  it("makes a text box of pasted text, wrapping lines longer than the limit", () => {
    const short = textFromPaste("hello\r\nworld\u0007", 500, 500, measure, { color: "default" })!;
    expect(short).toEqual({ x: 470, y: 471, text: "hello\nworld", size: 24, color: "default" });
    const long = textFromPaste("word ".repeat(100), 0, 0, measure, { color: "red" })!;
    expect(long.width).toBe(PASTE_WRAP);
    expect(long.x).toBe(-PASTE_WRAP / 2);
    expect(textFromPaste(" \n\t ", 0, 0, measure, { color: "default" })).toBeNull();
  });
});

describe("whiteboard culling", () => {
  it("finds the items meeting a rectangle, bottom first, as a scan of all of them would", () => {
    const items: SurfaceItem[] = [];
    let order: string | null = null;
    for (let i = 0; i < 20_000; i++) {
      order = keyAfter(order);
      const x = ((i * 7919) % 40_000) - 20_000;
      const y = ((i * 104_729) % 40_000) - 20_000;
      items.push(item("stroke", { data: "" }, { id: `s${i}`, order, bounds: [x, y, x + 30 + (i % 50), y + 20] }));
    }
    items.push(item("frame", {}, { id: "huge", order: keyAfter(order), bounds: [-30_000, -30_000, 30_000, 30_000] }));
    const index = new BoardIndex((i) => i.bounds);
    const dirty = index.update(items);
    expect(dirty).toHaveLength(items.length);
    for (const rect of [
      [0, 0, 1280, 800],
      [-20_000, -20_000, -19_000, -19_500],
      [5_000, -3_000, 9_000, 3_000],
    ] as Bounds[]) {
      const expected = items.filter((i) => i.bounds[0] <= rect[2] && i.bounds[2] >= rect[0] && i.bounds[1] <= rect[3] && i.bounds[3] >= rect[1]);
      expect(index.query(rect).map((i) => i.id)).toEqual(expected.map((i) => i.id));
    }
    expect(index.contentBounds()).toEqual([-30_000, -30_000, 30_000, 30_000]);
  });

  it("reports what to redraw: nothing for the same list, both places for a moved item, the place of a removed one", () => {
    const a = item("stroke", { data: "" }, { id: "a", order: "a1", bounds: [0, 0, 10, 10] });
    const b = item("stroke", { data: "" }, { id: "b", order: "a2", bounds: [100, 100, 110, 110] });
    const index = new BoardIndex((i) => i.bounds);
    const list = [a, b];
    index.update(list);
    expect(index.update(list)).toEqual([]);
    expect(index.update([a, b].slice())).toEqual([]);
    const moved = { ...a, rev: 2, bounds: [500, 500, 510, 510] as Bounds };
    expect(index.update([moved, b])).toEqual([
      [0, 0, 10, 10],
      [500, 500, 510, 510],
    ]);
    expect(index.query([0, 0, 20, 20])).toEqual([]);
    expect(index.update([moved])).toEqual([[100, 100, 110, 110]]);
    expect(index.size).toBe(1);
  });

  it("indexes text by the box it is drawn in, not the server's estimate", () => {
    const text = item("text", { x: 0, y: 0, text: "abcdef", size: 10 }, { bounds: [0, 0, 999, 999] });
    const index = new BoardIndex((i) => itemBox(i, measure));
    index.update([text]);
    expect(index.box(text.id)).toEqual([0, 0, 30, 12]);
    expect(index.query([40, 0, 50, 10])).toEqual([]);
  });
});

describe("whiteboard text layout", () => {
  it("doesn't wrap without a width: one line per LF, a TAB as four spaces", () => {
    const layout = layoutText("ab\n\tc", 10, undefined, measure);
    expect(layout.lines.map((l) => l.text)).toEqual(["ab", "    c"]);
    expect(layout.width).toBe(25);
    expect(layout.height).toBe(24);
  });

  it("wraps greedily at spaces, with spaces at a line's end hanging outside it", () => {
    // Width 30 at size 10: six characters a line.
    const layout = layoutText("one two three", 10, 30, measure);
    expect(layout.lines.map((l) => l.text)).toEqual(["one ", "two ", "three"]);
    expect(layout.lines[0]!.width).toBe(15);
    expect(layoutText("ab cd", 10, 25, measure).lines.map((l) => l.text)).toEqual(["ab cd"]);
    expect(layout.width).toBe(30);
  });

  it("breaks a word longer than the line between characters", () => {
    const layout = layoutText("abcdefghij xy", 10, 20, measure);
    expect(layout.lines.map((l) => l.text)).toEqual(["abcd", "efgh", "ij ", "xy"]);
  });

  it("measures a shaped line as one run and excludes hanging ASCII spaces", () => {
    const shaped = (text: string, size: number) => (text === "a b" ? 12 : measure(text, size));
    expect(layoutText("a b ", 10, 12, shaped).lines).toEqual([{ text: "a b ", width: 12 }]);
  });

  it("aligns lines within the box", () => {
    const line = { text: "ab", width: 10 };
    expect(lineOffset(line, 30, "left")).toBe(0);
    expect(lineOffset(line, 30, "center")).toBe(10);
    expect(lineOffset(line, 30, "right")).toBe(20);
  });

  it("insets a note's text by 0.6 of its size and grows the note for its own user only", () => {
    expect(stickyInner([0, 0, 100, 100], 20)).toEqual([12, 12, 76, 76]);
    const note = { rect: [0, 0, 100, 100] as [number, number, number, number], text: "", size: 20 };
    expect(stickyFitHeight(note, measure)).toBe(100);
    // 76 units hold 7 characters at size 20: "aaaaaaa " × 5 is 5 lines of 24.
    expect(stickyFitHeight({ ...note, text: "aaaaaaa ".repeat(5).trim() }, measure)).toBe(5 * 24 + 24);
  });

  it("gives an empty text box a size it can be picked by", () => {
    expect(textBox({ x: 5, y: 5, text: "", size: 20 }, measure)).toEqual([5, 5, 15, 29]);
  });

  it("cleans text as the contract accepts it", () => {
    expect(cleanText("a\r\nb\rc\u0000\u001b\td")).toBe("a\nb\nc\td");
    expect(cleanText("x\ud800y")).toBe("x�y");
    expect(cleanText("😀")).toBe("😀");
    expect(Array.from(cleanText("😀".repeat(MAX_TEXT + 5)))).toHaveLength(MAX_TEXT);
  });

  it("breaks long words between graphemes and keeps nonbreaking spaces as text", () => {
    expect(layoutText("e\u0301🧑‍🎨", 10, 8, measure).lines.map(({ text }) => text)).toEqual(["e\u0301", "🧑‍🎨"]);
    expect(layoutText("x\u00a0", 10, undefined, measure).lines[0]!.width).toBe(10);
  });

  it("fits astral characters with JSON escaping and extensions within 32 KiB", () => {
    const note = { rect: [0, 0, 50, 50], color: "yellow", text: "", extension: "1".repeat(1024) };
    const fitted = fitPayloadText(note, '😀"'.repeat(10_000));
    expect(validatePayload("sticky", fitted).ok).toBe(true);
    expect(fitted.extension).toBe(note.extension);
    expect(validatePayload("sticky", { ...fitted, text: fitted.text + "😀" }).ok).toBe(false);
  });

  it("caps local growth at the wire rectangle limit", () => {
    expect(stickyFitHeight({ rect: [0, 0, 1, 1], size: 1000, text: "x".repeat(200) }, measure)).toBe(100_000);
  });

  it("includes the note shadow in tile invalidation and treats unknown color names as default", () => {
    const note = item("sticky", { rect: [0, 0, 20, 30], color: "constructor", text: "" });
    expect(paintBox(note, measure)).toEqual([0, 0, 20.9, 33]);
    expect(resolveSurfaceColor("constructor", true)).toEqual(resolveSurfaceColor("default", true));
    expect(colorKey("constructor")).toBe("ink.colorCustom");
  });
});

describe("whiteboard camera", () => {
  it("zooms around a point, which stays under the pointer", () => {
    const cam = { x: 100, y: 50, z: 1 };
    const next = zoomAround(cam, 2, 300, 200);
    expect(toWorld(next, 300, 200)).toEqual(toWorld(cam, 300, 200));
    expect(toScreen(next, ...toWorld(cam, 300, 200))).toEqual([300, 200]);
    expect(zoomAround(cam, 100, 0, 0).z).toBe(MAX_ZOOM);
    expect(clampZoom(0)).toBe(MIN_ZOOM);
  });

  it("steps through the zoom levels both ways", () => {
    expect(zoomStep(1, 1)).toBeGreaterThan(1);
    expect(zoomStep(1, -1)).toBeLessThan(1);
    expect(zoomStep(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(zoomStep(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
  });

  it("fits content centred, never past 100 %, and an empty board at the origin", () => {
    const small = fitCamera([0, 0, 100, 100], 1000, 800);
    expect(small.z).toBe(1);
    expect(toWorld(small, 500, 400)).toEqual([50, 50]);
    const big = fitCamera([0, 0, 5_000, 1000], 1000, 800);
    expect(big.z).toBeCloseTo((1000 - 96) / 5_000);
    expect(fitCamera([0, 0, 1e6, 10], 1000, 800).z).toBe(MIN_ZOOM);
    expect(fitCamera(null, 1000, 800)).toEqual(centredAt(0, 0, 1, 1000, 800));
  });

  it("spaces the background dots 14 to 28 pixels apart at any zoom", () => {
    for (const z of [0.1, 0.13, 0.5, 0.7, 1, 1.4, 2, 3, 8]) {
      const px = dotSpacing(z) * z;
      expect(px).toBeGreaterThanOrEqual(14);
      expect(px).toBeLessThan(28);
    }
  });
});

describe("whiteboard demo seed", () => {
  it("is a board scope whose id is the page's, with items in order", () => {
    const pageId = uuidv7();
    const seed = boardSeed("demo", pageId);
    expect(seed.scopes).toEqual([expect.objectContaining({ id: pageId, kind: "board" })]);
    const items = seed.items ?? [];
    expect(items.length).toBeGreaterThan(10);
    expect([...items].sort(compareByOrder).map((i) => i.id)).toEqual(items.map((i) => i.id));
  });
});
