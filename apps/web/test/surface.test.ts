import { afterEach, describe, expect, it, vi } from "vitest";
import { derivedItemId, encodeStroke, isCanonicalId, isOrderKey, STROKE_LIMITS, validateStrokeBytes } from "@nibloft/surface";
import { notebookSeed } from "../src/surface/dev/seed";
import { itemsEntry, replacePatch, sheetAddedEntry, sheetChangedEntry, sheetDeletedEntry, UndoHistory } from "../src/surface/history";
import { uuidv7 } from "../src/surface/ids";
import { finishStroke, pressureWidth, strokePayload, type InkSample, type StrokeStyle } from "../src/surface/ink/capture";
import { decodeItemStroke, StrokeCache } from "../src/surface/ink/cache";
import { eraseFrom, erasePart, eraseWhole } from "../src/surface/ink/erase";
import { InputPolicy, PALM_GRACE_MS, type PolicyPointer } from "../src/surface/ink/policy";
import {
  columnLayout,
  currentSheet,
  fitScale,
  MAX_SCALE,
  MAX_SHEET_PIXELS,
  MIN_SCALE,
  nearSheets,
  sheetBitmapScale,
  sheetRegion,
  zoomStep,
} from "../src/surface/notebook/layout";
import { paperColors, paperGeometry, SHEET_SIZES } from "../src/surface/notebook/paper";
import { compareByOrder, keyAfter, keyBetween, keyBetweenLoose, keysBetween } from "../src/surface/order";
import { applyMergePatch, createMemorySurfaceStore, liveSheets, sameSheets, type SurfaceStore } from "../src/surface/store";
import type { Affine, NewItem, SurfaceItem } from "../src/surface/types";

const A4 = SHEET_SIZES.a4;
const PEN: StrokeStyle = { ink: "pen", color: "default", width: 2, pressure: true };

/** A straight pen stroke on a sheet, as the notebook would create it. */
function strokeItem(scopeId: string, order: string, from: [number, number], to: [number, number], n = 20): NewItem {
  const samples: InkSample[] = Array.from({ length: n }, (_, i) => ({
    x: from[0] + ((to[0] - from[0]) * i) / (n - 1),
    y: from[1] + ((to[1] - from[1]) * i) / (n - 1),
    pressure: 0.5,
    t: i * 8,
  }));
  const stroke = finishStroke(samples, PEN, { tolerance: 0.1, t0: 1_765_000_000_000 })!;
  return { id: uuidv7(), scopeId, type: "stroke", order, payload: strokePayload(stroke) };
}

function sheetStore() {
  const store = createMemorySurfaceStore(notebookSeed("empty"));
  const sheet = liveSheets(store.getScopes())[0]!;
  return { store, sheet };
}

const ids = (store: SurfaceStore, scopeId: string) => store.getItems(scopeId).map((i) => i.id);

describe("order keys", () => {
  it("fall strictly between their neighbours, however often a gap is split", () => {
    let low: string | null = null;
    let high: string | null = null;
    const keys: string[] = [];
    for (let i = 0; i < 200; i++) {
      const key: string = keyBetween(low, high);
      expect(isOrderKey(key)).toBe(true);
      if (low) expect(key > low).toBe(true);
      if (high) expect(key < high).toBe(true);
      keys.push(key);
      // Alternate sides, the worst case for key length.
      if (i % 2) low = key;
      else high = key;
    }
    expect(Math.max(...keys.map((k) => k.length))).toBeLessThanOrEqual(64);
  });

  it("append without growing much, and spread several evenly", () => {
    let key: string | null = null;
    for (let i = 0; i < 1000; i++) {
      const next = keyAfter(key);
      if (key) expect(next > key).toBe(true);
      key = next;
    }
    expect(key!.length).toBeLessThan(6);
    const many = keysBetween("a0", "a1", 5);
    expect(many).toHaveLength(5);
    expect([...many].sort()).toEqual(many);
    expect(many.every((k) => k > "a0" && k < "a1")).toBe(true);
  });

  it("refuse an empty gap, and tie-break equal keys by id", () => {
    expect(() => keyBetween("a1", "a0")).toThrow();
    expect(compareByOrder({ order: "a0", id: "b" }, { order: "a0", id: "a" })).toBeGreaterThan(0);
    expect(isOrderKey("")).toBe(false);
    expect(isOrderKey("a".repeat(65))).toBe(false);
  });

  it("never make a key longer than the protocol takes", () => {
    // The longest key there can be: the only one between it and the next integer would have 65 characters.
    const full = `a0${"z".repeat(62)}`;
    expect(() => keyBetween(full, "a1")).toThrow(RangeError);
    expect(keyBetweenLoose(full, "a1")).toBe("a1");
    // Above the highest key of all there is none: the notebook and the board catch this.
    expect(() => keyAfter("z".repeat(64))).toThrow(RangeError);
  });
});

describe("UUIDv7 ids", () => {
  it("are canonical lowercase version 7, variant 10", () => {
    const id = uuidv7();
    expect(isCanonicalId(id)).toBe(true);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(isCanonicalId(id.toUpperCase())).toBe(false);
  });

  it("sort in the order they were made, also within one millisecond", () => {
    const now = Date.now() + 60_000;
    const made = Array.from({ length: 500 }, () => uuidv7(now));
    expect([...made].sort()).toEqual(made);
    expect(new Set(made).size).toBe(made.length);
    expect(uuidv7(now + 1) > made[made.length - 1]!).toBe(true);
    // The first 48 bits are the time; a clock going back never makes an id sort earlier.
    expect(parseInt(made[0]!.replace(/-/g, "").slice(0, 12), 16)).toBe(now);
    expect(uuidv7(now - 5000) > made[made.length - 1]!).toBe(true);
  });
});

describe("pen input", () => {
  it("maps pressure to width around the nominal width", () => {
    expect(pressureWidth(2, undefined)).toBe(2);
    expect(pressureWidth(2, 0)).toBeCloseTo(0.9);
    expect(pressureWidth(2, 0.5)).toBeCloseTo(2);
    expect(pressureWidth(2, 1)).toBeCloseTo(3.1);
    expect(pressureWidth(2, 7)).toBeCloseTo(3.1);
    expect(pressureWidth(2, 0.2)).toBeLessThan(pressureWidth(2, 0.8));
  });

  it("keeps the first and last samples, and a dot as a dot", () => {
    const samples: InkSample[] = Array.from({ length: 40 }, (_, i) => ({ x: 10 + i, y: 50 + 0.001 * i, pressure: 0.5, t: i * 4 }));
    const line = finishStroke(samples, PEN, { tolerance: 0.3, t0: 0 })!;
    expect(line.points.length).toBeLessThan(samples.length);
    expect(line.points[0]).toMatchObject({ x: 10, y: 50, dt: 0 });
    expect(line.points.at(-1)).toMatchObject({ x: 49, dt: 156 });
    const dot = finishStroke([{ x: 5, y: 5, pressure: 0.7, t: 0 }], PEN, { tolerance: 0.3, t0: 0 })!;
    expect(dot.points).toHaveLength(1);
    expect(finishStroke([], PEN, { tolerance: 0.3 })).toBeNull();
  });

  it("records force and tilt only when every sample has them, and survives the codec", () => {
    const tilted: InkSample[] = [0, 1, 2].map((i) => ({ x: i * 10, y: 0, pressure: 0.3 + i * 0.2, altitude: 0.9, azimuth: 1, t: i * 10 }));
    const stroke = finishStroke(tilted, PEN, { tolerance: 0.1, t0: 5 })!;
    expect(stroke.points.every((p) => p.force !== undefined && p.altitude !== undefined && p.azimuth !== undefined)).toBe(true);
    const decoded = decodeItemStroke({ payload: strokePayload(stroke) } as SurfaceItem)!;
    expect(decoded.points).toHaveLength(stroke.points.length);
    expect(decoded.points[0]!.force).toBe(stroke.points[0]!.force);
    const mouse = finishStroke(
      tilted.map(({ x, y, t }) => ({ x, y, t })),
      PEN,
      { tolerance: 0.1 },
    )!;
    expect(mouse.points.some((p) => p.force !== undefined || p.altitude !== undefined)).toBe(false);
    expect(mouse.points.every((p) => p.w === 2)).toBe(true);
  });

  it("encodes a gesture above the point limit with its tail and safe absolute sample times", () => {
    const raw = Array.from({ length: 20_100 }, (_, i) => ({
      x: (i % 2 ? -1 : 1) * 1_000_000,
      y: i % 2 ? -1_000_000 : 1_000_000 - i,
      t: i * 1_000_000,
      pressure: i % 2,
      altitude: 0.9,
      azimuth: 1,
    }));
    const t0 = Number.MAX_SAFE_INTEGER - 10;
    const stroke = finishStroke(raw, { ...PEN, width: 4000 }, { tolerance: 0, t0 })!;
    const bytes = encodeStroke(stroke);
    expect(stroke.points).toHaveLength(STROKE_LIMITS.points);
    expect(stroke.points.at(-1)).toMatchObject({ x: raw.at(-1)!.x, y: raw.at(-1)!.y, dt: 10 });
    expect(bytes.byteLength).toBeLessThanOrEqual(STROKE_LIMITS.bytes);
    expect(validateStrokeBytes(bytes).ok).toBe(true);
  });

  it("ignores unusable optional sensor samples and keeps nondecreasing times", () => {
    const stroke = finishStroke(
      [
        { x: 0, y: 1, t: 10, pressure: NaN, altitude: 1, azimuth: NaN },
        { x: 10, y: 2, t: 9, pressure: 0.5, altitude: 1, azimuth: 1 },
        { x: 20, y: 3, t: NaN, pressure: 0.8, altitude: 1, azimuth: 1 },
      ],
      { ...PEN, width: 0.001, speedTaper: true },
      { tolerance: 0 },
    )!;
    expect(stroke.points.map((p) => p.dt)).toEqual([0, 0, 0]);
    expect(stroke.points.every((p) => p.force === undefined && p.azimuth === undefined)).toBe(true);
    expect(validateStrokeBytes(encodeStroke(stroke)).ok).toBe(true);
  });
});

describe("the memory store", () => {
  it("applies a commit at once, revs it, and lists items in z-order", async () => {
    const { store, sheet } = sheetStore();
    const changes: boolean[] = [];
    store.subscribe((c) => changes.push(c.items.has(sheet.id)));
    const b = strokeItem(sheet.id, "a2", [0, 0], [10, 10]);
    const a = strokeItem(sheet.id, "a1", [0, 0], [10, 10]);
    const result = await store.commit([
      { op: "create", item: b },
      { op: "create", item: a },
    ]);
    expect(result.outcome).toBe("applied");
    expect(ids(store, sheet.id)).toEqual([a.id, b.id]);
    expect(store.getItem(a.id)?.rev).toBe(1);
    expect(store.getItem(a.id)?.bounds).toBeTruthy();
    expect(changes).toEqual([true]);
    expect(store.getScope(sheet.id)!.itemCount).toBe(2);
    expect(store.operations).toHaveLength(1);
  });

  it("refuses a whole operation when one mutation conflicts, and never reuses an id", async () => {
    const { store, sheet } = sheetStore();
    const a = strokeItem(sheet.id, "a1", [0, 0], [10, 10]);
    await store.commit([{ op: "create", item: a }]);
    const failures: string[] = [];
    store.onFailure((f) => failures.push(f.result.outcome));
    const b = strokeItem(sheet.id, "a2", [0, 0], [10, 10]);
    const stale = await store.commit([
      { op: "create", item: b },
      { op: "delete", id: a.id, baseRev: 2 },
    ]);
    expect(stale).toMatchObject({ outcome: "conflict", error: "rev_mismatch", conflicts: [{ mutation: 1, id: a.id }] });
    expect(store.getItem(b.id)).toBeUndefined();
    await store.commit([{ op: "delete", id: a.id, baseRev: 1 }]);
    const again = await store.commit([{ op: "create", item: a }]);
    expect(again).toMatchObject({ outcome: "conflict", error: "item_exists" });
    expect(failures).toEqual(["conflict", "conflict"]);
    expect(store.getStatus().state).toBe("conflict");
  });

  it("keeps the last sheet, and deletes a sheet only as the user saw it", async () => {
    const { store, sheet } = sheetStore();
    const last = await store.commit([{ op: "deleteScope", id: sheet.id, baseRev: 1, baseItemSeq: sheet.itemSeq }]);
    expect(last.outcome).not.toBe("applied");
    const second = { id: uuidv7(), kind: "sheet" as const, order: keyAfter(sheet.order), height: A4, paper: { kind: "grid", spacing: 20 } };
    await store.commit([{ op: "addScope", scope: second }]);
    const seen = store.getScope(second.id)!;
    // Someone writes on it meanwhile: a delete based on the empty sheet is refused.
    store.applyRemote([{ op: "create", item: strokeItem(second.id, "a0", [0, 0], [5, 5]) }]);
    const outdated = await store.commit([{ op: "deleteScope", id: second.id, baseRev: seen.rev, baseItemSeq: seen.itemSeq }]);
    expect(outdated).toMatchObject({ outcome: "conflict", error: "scope_changed" });
    const fresh = store.getScope(second.id)!;
    expect((await store.commit([{ op: "deleteScope", id: second.id, baseRev: fresh.rev, baseItemSeq: fresh.itemSeq }])).outcome).toBe("applied");
    expect(liveSheets(store.getScopes())).toHaveLength(1);
    const deleted = store.getScope(second.id)!;
    expect((await store.commit([{ op: "restoreScope", id: second.id, baseRev: deleted.rev }])).outcome).toBe("applied");
    expect(store.getItems(second.id)).toHaveLength(1);
  });

  it("answers a restore of a live sheet with scope_not_deleted, reporting compact state", async () => {
    const { store, sheet } = sheetStore();
    const result = await store.commit([{ op: "restoreScope", id: sheet.id, baseRev: sheet.rev }]);
    expect(result).toMatchObject({
      outcome: "conflict",
      error: "scope_not_deleted",
      conflicts: [{ mutation: 0, target: "scope", id: sheet.id, current: { id: sheet.id, rev: sheet.rev, itemSeq: sheet.itemSeq, deleted: false } }],
    });
  });

  it("duplicates a sheet with its items under new ids", async () => {
    const { store, sheet } = sheetStore();
    const a = strokeItem(sheet.id, "a1", [0, 0], [10, 10]);
    await store.commit([{ op: "create", item: a }]);
    const copy = uuidv7();
    const scope = store.getScope(sheet.id)!;
    const result = await store.commit([{ op: "duplicateScope", sourceId: sheet.id, id: copy, order: keyAfter(sheet.order), baseItemSeq: scope.itemSeq }]);
    expect(result.outcome).toBe("applied");
    const copied = store.getItems(copy);
    expect(copied).toHaveLength(1);
    expect(copied[0]!.id).toBe(derivedItemId(copy, a.id));
    expect(copied[0]!.payload).toEqual(a.payload);
    expect(store.getScope(copy)!.paper).toEqual(scope.paper);
  });

  it("is read-only when told, refusing every commit", async () => {
    const store = createMemorySurfaceStore(notebookSeed("empty"), { readOnly: "public" });
    const sheet = liveSheets(store.getScopes())[0]!;
    expect(store.getStatus()).toMatchObject({ state: "readOnly", readOnlyReason: "public" });
    expect((await store.commit([{ op: "create", item: strokeItem(sheet.id, "a0", [0, 0], [1, 1]) }])).outcome).toBe("rejected");
    expect(store.getItems(sheet.id)).toHaveLength(0);
  });

  describe("with latency", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it("holds already scheduled writes when going offline and keeps optimistic duplicate IDs stable", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("window", globalThis);
      const store = createMemorySurfaceStore(notebookSeed("empty"), { latency: 100 });
      const sheet = store.getScopes()[0]!;
      const item = strokeItem(sheet.id, "a0", [0, 0], [20, 20]);
      const first = store.commit([{ op: "create", item }]);
      const id = uuidv7();
      const duplicate = store.commit([{ op: "duplicateScope", sourceId: sheet.id, id, order: "a1", baseItemSeq: store.getScope(sheet.id)!.itemSeq }]);
      const copyId = derivedItemId(id, item.id);
      expect(store.getItems(id)[0]?.id).toBe(copyId);
      store.setOnline(false);
      await vi.advanceTimersByTimeAsync(500);
      expect(store.getStatus()).toMatchObject({ state: "offline", pending: 2 });
      store.setOnline(true);
      await vi.advanceTimersByTimeAsync(200);
      expect((await first).outcome).toBe("applied");
      expect((await duplicate).outcome).toBe("applied");
      expect(store.getItems(id)[0]?.id).toBe(copyId);
    });

    it("shows a change before the server has it, and takes it back when the server refuses it", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("window", globalThis);
      let refuse = false;
      const store = createMemorySurfaceStore(notebookSeed("empty"), {
        latency: 100,
        decide: (op) =>
          refuse ? { opId: op.opId, outcome: "rejected", status: 400, error: "invalid_input", path: "mutations.0.item.payload", message: "No" } : null,
      });
      const sheet = liveSheets(store.getScopes())[0]!;
      const a = strokeItem(sheet.id, "a1", [0, 0], [10, 10]);
      const first = store.commit([{ op: "create", item: a }]);
      expect(store.getItem(a.id)).toBeDefined();
      expect(store.getStatus()).toMatchObject({ state: "saving", pending: 1 });
      await vi.advanceTimersByTimeAsync(100);
      expect((await first).outcome).toBe("applied");
      expect(store.getStatus().state).toBe("saved");

      refuse = true;
      const b = strokeItem(sheet.id, "a2", [0, 0], [10, 10]);
      const second = store.commit([{ op: "create", item: b }]);
      expect(store.getItem(b.id)).toBeDefined();
      await vi.advanceTimersByTimeAsync(100);
      expect((await second).outcome).toBe("rejected");
      expect(store.getItem(b.id)).toBeUndefined();
      expect(store.getItem(a.id)).toBeDefined();
    });

    it("holds operations while offline and sends them on reconnect", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("window", globalThis);
      const store = createMemorySurfaceStore(notebookSeed("empty"), { latency: 50 });
      const sheet = liveSheets(store.getScopes())[0]!;
      store.setOnline(false);
      const done = store.commit([{ op: "create", item: strokeItem(sheet.id, "a1", [0, 0], [10, 10]) }]);
      await vi.advanceTimersByTimeAsync(500);
      expect(store.getStatus()).toMatchObject({ state: "offline", pending: 1 });
      store.setOnline(true);
      await vi.advanceTimersByTimeAsync(50);
      expect((await done).outcome).toBe("applied");
      expect(store.getStatus()).toMatchObject({ state: "saved", pending: 0 });
    });
  });
});

describe("undo and redo", () => {
  async function write(store: SurfaceStore, history: UndoHistory, item: NewItem) {
    return history.record(store, [{ op: "create", item }], itemsEntry([], [{ item, rev: 1 }]));
  }

  it.each(["whole", "precise"] as const)("undoes and redoes drawing and %s erasing in sequence with fresh IDs", async (mode) => {
    const { store, sheet } = sheetStore();
    const history = new UndoHistory();
    const original = strokeItem(sheet.id, "a1", [0, 0], [100, 0]);
    await write(store, history, original);
    const target = store.getItem(original.id)!;
    const pieces = eraseFrom(decodeItemStroke(target)!, undefined, [{ x: 50, y: 0 }], 5);
    const erase = (mode === "whole" ? eraseWhole([target]) : erasePart([target], [{ item: target, pieces }]))!;
    expect((await history.record(store, erase.mutations, erase.entry)).outcome).toBe("applied");
    const firstPieces = ids(store, sheet.id);
    expect(await history.undo(store)).toBe(true);
    const [restored] = ids(store, sheet.id);
    expect(restored).not.toBe(original.id);
    expect(await history.undo(store)).toBe(true);
    expect(ids(store, sheet.id)).toEqual([]);
    expect(await history.redo(store)).toBe(true);
    expect(ids(store, sheet.id)[0]).not.toBe(restored);
    expect(await history.redo(store)).toBe(true);
    expect(ids(store, sheet.id)).toHaveLength(firstPieces.length);
    expect(ids(store, sheet.id).every((id) => !firstPieces.includes(id))).toBe(true);
  });

  it("does not undo a draw against a restored copy of a remotely edited revision", async () => {
    const { store, sheet } = sheetStore();
    const history = new UndoHistory();
    const item = strokeItem(sheet.id, "a0", [0, 0], [10, 10]);
    await write(store, history, item);
    store.applyRemote([{ op: "update", id: item.id, baseRev: 1, order: "a1" }]);
    const erase = eraseWhole([store.getItem(item.id)!])!;
    await history.record(store, erase.mutations, erase.entry);
    expect(await history.undo(store)).toBe(true);
    expect(await history.undo(store)).toBe(false);
    expect(store.getItems(sheet.id)[0]?.order).toBe("a1");
  });

  it("keeps an existing redo when the next gesture is rejected", async () => {
    const { store, sheet } = sheetStore();
    const history = new UndoHistory();
    const original = strokeItem(sheet.id, "a1", [0, 0], [100, 0]);
    await write(store, history, original);
    await history.undo(store);
    expect((await write(store, history, original)).outcome).toBe("conflict");
    expect(history.canRedo).toBe(true);
    expect(await history.redo(store)).toBe(true);
  });

  it("preserves extension fields when erasing a transformed stroke", async () => {
    const { store, sheet } = sheetStore();
    const item = strokeItem(sheet.id, "a1", [0, 0], [100, 0]);
    const transform: Affine = [-2, 0, 0, 2, 200, 30];
    item.payload = { ...item.payload, transform, extension: { text: "keep" } };
    await store.commit([{ op: "create", item }]);
    const target = store.getItem(item.id)!;
    const pieces = eraseFrom(decodeItemStroke(target)!, transform, [{ x: 100, y: 30 }], 10);
    expect(pieces).toHaveLength(2);
    expect(pieces[0]!.points.at(-1)?.x).toBeCloseTo(44);
    expect(pieces[1]!.points[0]?.x).toBeCloseTo(56);
    const op = erasePart([target], [{ item: target, pieces }])!;
    expect((await store.commit(op.mutations)).outcome).toBe("applied");
    expect(store.getItems(sheet.id).every((child) => child.payload.extension && child.payload.transform === transform)).toBe(true);
  });

  it("undoes nested paper changes and leaves a concurrent paper change in place", async () => {
    const { store, sheet } = sheetStore();
    const history = new UndoHistory();
    const before = sheet.paper!;
    const after = { ...before, extra: { nested: true } };
    const paper = replacePatch(before, after);
    expect(applyMergePatch(after, replacePatch(after, before))).toEqual(before);
    await history.record(
      store,
      [{ op: "updateScope", id: sheet.id, baseRev: sheet.rev, paper }],
      sheetChangedEntry(sheet.id, { paper: before }, { paper: after }),
    );
    const current = store.getScope(sheet.id)!;
    store.applyRemote([{ op: "updateScope", id: sheet.id, baseRev: current.rev, paper: { kind: "grid" } }]);
    expect(await history.undo(store)).toBe(false);
    expect(store.getScope(sheet.id)?.paper?.kind).toBe("grid");
  });

  it("undo a stroke by deleting it, redo it under a fresh id", async () => {
    const { store, sheet } = sheetStore();
    const history = new UndoHistory();
    const a = strokeItem(sheet.id, "a1", [0, 0], [10, 10]);
    await write(store, history, a);
    expect(await history.undo(store)).toBe(true);
    expect(store.getItems(sheet.id)).toHaveLength(0);
    expect(await history.redo(store)).toBe(true);
    const [again] = store.getItems(sheet.id);
    expect(again!.id).not.toBe(a.id);
    expect(again!.payload).toEqual(a.payload);
    expect(again!.order).toBe(a.order);
    // And round again: the redone stroke is the one undone now.
    expect(await history.undo(store)).toBe(true);
    expect(store.getItems(sheet.id)).toHaveLength(0);
  });

  it("undo a partial erase in one operation: the pieces go and the stroke comes back where it was", async () => {
    const { store, sheet } = sheetStore();
    const history = new UndoHistory();
    const below = strokeItem(sheet.id, "a1", [0, 50], [200, 50]);
    const line = strokeItem(sheet.id, "a2", [0, 100], [200, 100]);
    const above = strokeItem(sheet.id, "a3", [0, 150], [200, 150]);
    await store.commit([below, line, above].map((item) => ({ op: "create" as const, item })));
    const target = store.getItem(line.id)!;
    const stroke = decodeItemStroke(target)!;
    const pieces = eraseFrom(
      stroke,
      undefined,
      [
        { x: 100, y: 80 },
        { x: 100, y: 120 },
      ],
      5,
    );
    expect(pieces).toHaveLength(2);
    const op = erasePart(store.getItems(sheet.id), [{ item: target, pieces }])!;
    expect(op.mutations.map((m) => m.op)).toEqual(["delete", "create", "create"]);
    await history.record(store, op.mutations, op.entry);
    const after = store.getItems(sheet.id);
    expect(after).toHaveLength(4);
    // The pieces stay between the strokes below and above.
    expect(after[0]!.id).toBe(below.id);
    expect(after[3]!.id).toBe(above.id);

    const before = store.operations.length;
    expect(await history.undo(store)).toBe(true);
    expect(store.operations).toHaveLength(before + 1);
    expect(store.operations.at(-1)!.mutations.map((m) => m.op)).toEqual(["delete", "delete", "create"]);
    const restored = store.getItems(sheet.id);
    expect(restored.map((i) => i.payload)).toEqual([below.payload, line.payload, above.payload]);
    expect(restored[1]!.id).not.toBe(line.id);

    expect(await history.redo(store)).toBe(true);
    expect(store.getItems(sheet.id)).toHaveLength(4);
  });

  it("is not disturbed by others changing other strokes, and gives up when they changed its own", async () => {
    const { store, sheet } = sheetStore();
    const dropped: string[] = [];
    const history = new UndoHistory({ onDropped: (r) => dropped.push(r.outcome) });
    const mine = strokeItem(sheet.id, "a1", [0, 0], [10, 10]);
    await write(store, history, mine);
    store.applyRemote([{ op: "create", item: strokeItem(sheet.id, "a2", [0, 0], [10, 10]) }]);
    expect(await history.undo(store)).toBe(true);
    expect(store.getItems(sheet.id)).toHaveLength(1);

    const second = strokeItem(sheet.id, "a3", [0, 0], [10, 10]);
    await write(store, history, second);
    store.applyRemote([{ op: "delete", id: second.id, baseRev: 1 }]);
    expect(await history.undo(store)).toBe(false);
    expect(dropped).toEqual(["conflict"]);
    expect(history.canRedo).toBe(false);
  });

  it("erases whole strokes and brings them back", async () => {
    const { store, sheet } = sheetStore();
    const history = new UndoHistory();
    const a = strokeItem(sheet.id, "a1", [0, 0], [10, 10]);
    const b = strokeItem(sheet.id, "a2", [0, 0], [10, 10]);
    await store.commit([
      { op: "create", item: a },
      { op: "create", item: b },
    ]);
    const op = eraseWhole(store.getItems(sheet.id))!;
    await history.record(store, op.mutations, op.entry);
    expect(store.getItems(sheet.id)).toHaveLength(0);
    await history.undo(store);
    expect(store.getItems(sheet.id).map((i) => i.order)).toEqual(["a1", "a2"]);
  });

  it("undo sheet changes: add, delete, paper", async () => {
    const { store, sheet } = sheetStore();
    const history = new UndoHistory();
    const id = uuidv7();
    await history.record(
      store,
      [{ op: "addScope", scope: { id, kind: "sheet", order: keyAfter(sheet.order), height: A4, paper: { kind: "ruled" } } }],
      sheetAddedEntry(id),
    );
    await history.undo(store);
    expect(store.getScope(id)!.deletedAt).toBeTruthy();
    await history.redo(store);
    expect(store.getScope(id)!.deletedAt).toBeNull();

    const scope = store.getScope(id)!;
    await history.record(store, [{ op: "deleteScope", id, baseRev: scope.rev, baseItemSeq: scope.itemSeq }], sheetDeletedEntry(id));
    await history.undo(store);
    expect(store.getScope(id)!.deletedAt).toBeNull();

    const now = store.getScope(id)!;
    await history.record(
      store,
      [{ op: "updateScope", id, baseRev: now.rev, paper: { kind: "grid", spacing: 20 } }],
      sheetChangedEntry(id, { paper: now.paper }, { paper: { kind: "grid", spacing: 20 } }),
    );
    expect(store.getScope(id)!.paper).toEqual({ kind: "grid", spacing: 20 });
    await history.undo(store);
    expect(store.getScope(id)!.paper).toEqual({ kind: "ruled" });
  });

  it("does not undo an added sheet that someone else has written on, and says so", async () => {
    const { store, sheet } = sheetStore();
    const dropped = vi.fn();
    const history = new UndoHistory({ onDropped: dropped });
    const id = uuidv7();
    await history.record(
      store,
      [{ op: "addScope", scope: { id, kind: "sheet", order: keyAfter(sheet.order), height: A4, paper: { kind: "ruled" } } }],
      sheetAddedEntry(id),
    );
    // Someone else (not in this history) writes on the new sheet.
    await store.commit([{ op: "create", item: strokeItem(id, "a0", [0, 0], [10, 10]) }]);
    expect(await history.undo(store)).toBe(false);
    expect(store.getScope(id)!.deletedAt).toBeNull();
    expect(dropped).toHaveBeenCalledWith(expect.objectContaining({ error: "scope_changed" }));
  });

  it("undoes a duplicated sheet holding only its copies, and the notice's Undo is the Ctrl+Z step", async () => {
    const { store, sheet } = sheetStore();
    await store.commit([{ op: "create", item: strokeItem(sheet.id, "a0", [0, 0], [10, 10]) }]);
    const history = new UndoHistory();
    const id = uuidv7();
    const copies = store.getItems(sheet.id).map((item) => derivedItemId(id, item.id));
    await history.record(store, [{ op: "duplicateScope", sourceId: sheet.id, id, order: keyAfter(sheet.order) }], sheetAddedEntry(id, copies));
    expect(ids(store, id)).toEqual(copies);
    const scope = store.getScope(id)!;
    const entry = sheetDeletedEntry(id, copies);
    await history.record(store, [{ op: "deleteScope", id, baseRev: scope.rev, baseItemSeq: scope.itemSeq }], entry);
    expect(await history.undoEntry(store, entry)).toBe(true);
    expect(store.getScope(id)!.deletedAt).toBeNull();
    // Already undone: neither the notice nor Ctrl+Z restores it a second time; the next Ctrl+Z undoes the duplicate.
    expect(await history.undoEntry(store, entry)).toBe(false);
    expect(await history.undo(store)).toBe(true);
    expect(store.getScope(id)!.deletedAt).toBeTruthy();
  });

  it("keeps a bounded number of entries", async () => {
    const { store, sheet } = sheetStore();
    const history = new UndoHistory({ limit: 3 });
    let key: string | null = null;
    for (let i = 0; i < 5; i++) await write(store, history, strokeItem(sheet.id, (key = keyAfter(key)), [0, 0], [10, 10]));
    let undone = 0;
    while (await history.undo(store)) undone++;
    expect(undone).toBe(3);
    expect(store.getItems(sheet.id)).toHaveLength(2);
  });
});

describe("paper", () => {
  it("rules a sheet below a header, never closer than a line to the bottom", () => {
    const ruled = paperGeometry({ kind: "ruled", spacing: 33.33 }, A4);
    expect(ruled.rows[0]).toBeCloseTo(99.99);
    expect(ruled.rows.at(-1)!).toBeLessThanOrEqual(A4 - 33.33 + 1e-6);
    expect(ruled.columns).toEqual([]);
    expect(paperGeometry({ kind: "ruled", spacing: 30, margin: 120 }, A4).margin).toBe(120);
  });

  it("centres a grid and dots, and keeps spacing sensible", () => {
    const grid = paperGeometry({ kind: "grid", spacing: 30 }, A4);
    expect(grid.columns[0]!).toBeCloseTo(1000 - grid.columns.at(-1)!, 3);
    expect(grid.rows[0]!).toBeCloseTo(A4 - grid.rows.at(-1)!, 3);
    expect(paperGeometry({ kind: "dotted" }, A4).dots).toBe(true);
    expect(paperGeometry({ kind: "grid", spacing: 0.1 }, A4).columns.length).toBeLessThanOrEqual(200);
    expect(paperGeometry({ kind: "blank" }, A4)).toEqual({ rows: [], columns: [], dots: false });
    // An unknown kind from a newer client draws as blank.
    expect(paperGeometry({ kind: "isometric" }, A4).rows).toEqual([]);
  });
});

describe("the column of sheets", () => {
  it("fits, stacks and finds sheets", () => {
    const sheets = Array.from({ length: 10 }, () => ({ height: A4 }));
    const scale = fitScale(800);
    const layout = columnLayout(sheets, scale, 800);
    expect(layout.boxes).toHaveLength(10);
    expect(layout.boxes[1]!.top).toBeGreaterThan(layout.boxes[0]!.top + layout.boxes[0]!.height);
    const viewport = 900;
    const top = layout.boxes[4]!.top;
    expect(currentSheet(layout.boxes, top, viewport)).toBe(4);
    const near = nearSheets(layout.boxes, top, viewport);
    expect(near.first).toBeLessThanOrEqual(4);
    expect(near.last).toBeGreaterThanOrEqual(4);
    expect(near.last - near.first).toBeLessThanOrEqual(4);
  });

  it("zooms in steps within its limits", () => {
    expect(zoomStep(MAX_SCALE, 1)).toBe(MAX_SCALE);
    expect(zoomStep(MIN_SCALE, -1)).toBe(MIN_SCALE);
    expect(zoomStep(1, 1)).toBeGreaterThan(1);
  });

  it("keeps a sheet's bitmap within its pixel budget", () => {
    expect(sheetRegion(A4, 1, [0, 0, 1000, 300])).toEqual([0, 0, 1000, A4]);
    const visible = [200, 600, 500, 700] as const;
    const region = sheetRegion(A4, 6, [...visible]);
    expect((region[2] - region[0]) * (region[3] - region[1]) * 36).toBeLessThanOrEqual(9_000_000);
    expect(region[0] <= visible[0] && region[1] <= visible[1] && region[2] >= visible[2] && region[3] >= visible[3]).toBe(true);
  });

  it("ignores item counters when telling whether the sheet list changed", () => {
    const store = createMemorySurfaceStore(notebookSeed("demo"));
    const sheets = liveSheets(store.getScopes());
    const counted = sheets.map((s) => ({ ...s, itemSeq: s.itemSeq + 1, itemCount: s.itemCount + 1 }));
    expect(sameSheets(sheets, counted)).toBe(true);
    expect(sameSheets(sheets, [...sheets].reverse())).toBe(false);
    expect(
      sameSheets(
        sheets,
        sheets.map((s, i) => (i ? s : { ...s, rev: s.rev + 1 })),
      ),
    ).toBe(false);
  });
});

describe("the input policy", () => {
  let id = 0;
  const at = (pointerType: string, timeStamp: number, more: Partial<PolicyPointer> = {}): PolicyPointer => ({
    pointerId: ++id,
    pointerType,
    button: 0,
    buttons: 1,
    timeStamp,
    ...more,
  });

  it("lets a finger draw until a pen is used, then scroll", () => {
    const policy = new InputPolicy();
    const finger = at("touch", 0);
    expect(policy.down(finger)).toEqual({ kind: "draw", eraser: false });
    policy.up({ pointerId: finger.pointerId, timeStamp: 100 });
    const pen = at("pen", 200);
    expect(policy.down(pen)).toEqual({ kind: "draw", eraser: false });
    policy.up({ pointerId: pen.pointerId, timeStamp: 300 });
    expect(policy.penSeen).toBe(true);
    expect(policy.down(at("touch", 300 + PALM_GRACE_MS + 1))).toEqual({ kind: "pan" });
  });

  it("ignores the hand while the pen writes and just after", () => {
    const policy = new InputPolicy();
    const pen = at("pen", 0);
    policy.down(pen);
    expect(policy.down(at("touch", 10))).toEqual({ kind: "ignore" });
    policy.up({ pointerId: pen.pointerId, timeStamp: 1000 });
    expect(policy.down(at("touch", 1000 + PALM_GRACE_MS - 1))).toEqual({ kind: "ignore" });
    expect(policy.down(at("touch", 5000, { width: 60, height: 60 }))).toEqual({ kind: "ignore" });
  });

  it("drops a finger's ink when a pen arrives", () => {
    const policy = new InputPolicy();
    const finger = at("touch", 0);
    policy.down(finger);
    expect(policy.drawing).toBe(finger.pointerId);
    const pen = at("pen", 5);
    policy.down(pen);
    expect(policy.actionOf(finger.pointerId)).toBeNull();
    expect(policy.drawing).toBe(pen.pointerId);
  });

  it("turns a second finger into a pinch that cancels the first one's ink", () => {
    const policy = new InputPolicy();
    const first = at("touch", 0);
    policy.down(first);
    const second = at("touch", 40);
    expect(policy.down(second)).toEqual({ kind: "pinch", cancel: first.pointerId });
    expect(policy.actionOf(first.pointerId)).toBe("pinch");
    expect(policy.drawing).toBeNull();
    expect(policy.down(at("touch", 50))).toEqual({ kind: "ignore" });
  });

  it("knows the pen's eraser, the mouse's buttons and the finger setting", () => {
    const policy = new InputPolicy({ fingerDrawing: "off" });
    expect(policy.down(at("pen", 0, { button: 5, buttons: 32 }))).toEqual({ kind: "draw", eraser: true });
    expect(policy.down(at("pen", 0, { button: 2, buttons: 2 }))).toEqual({ kind: "ignore" });
    expect(policy.down(at("mouse", 0, { button: 1, buttons: 4 }))).toEqual({ kind: "ignore" });
    expect(new InputPolicy().down(at("mouse", 0, { button: 1, buttons: 4 }))).toEqual({ kind: "pan" });
    expect(policy.down(at("mouse", 0, { button: 2, buttons: 2 }))).toEqual({ kind: "ignore" });
    expect(new InputPolicy({ fingerDrawing: "off" }).down(at("touch", 0))).toEqual({ kind: "pan" });
    expect(new InputPolicy({ fingerDrawing: "on", penSeen: true }).down(at("touch", 0))).toEqual({ kind: "draw", eraser: false });
  });
});

describe("item records", () => {
  it("rechecks the cache when optimistic and authoritative items share the same revision", async () => {
    const { store, sheet } = sheetStore();
    const item = strokeItem(sheet.id, "a1", [10, 10], [110, 10]);
    await store.commit([{ op: "create", item }]);
    const authoritative = store.getItem(item.id)!;
    const cache = new StrokeCache();
    const a = cache.get(authoritative);
    const optimistic = { ...authoritative, payload: { ...authoritative.payload, transform: [1, 0, 0, 1, 10, 20] } };
    expect(cache.get(optimistic).transform).toEqual([1, 0, 0, 1, 10, 20]);
    expect(cache.get(authoritative).transform).toBeUndefined();
    const otherBytes = strokeItem(sheet.id, "a1", [20, 10], [110, 10]).payload;
    expect(cache.get({ ...authoritative, payload: otherBytes }).stroke?.points[0]?.x).not.toBe(a.stroke?.points[0]?.x);
  });

  it("uses the contract A4 preset, draws an unknown paper colour as default, and caps an oversized viewport", () => {
    expect(SHEET_SIZES.a4).toBe(1414.2);
    expect(paperColors(true, "future-palette-color")).toEqual(paperColors(true, "default"));
    const ppu = sheetBitmapScale([0, 0, 1000, 800], 7.1433);
    expect(Math.round(1000 * ppu) * Math.round(800 * ppu)).toBeLessThanOrEqual(MAX_SHEET_PIXELS);
  });
  it("carry the stroke's bounds, transformed", async () => {
    const { store, sheet } = sheetStore();
    const item = strokeItem(sheet.id, "a1", [10, 10], [110, 10]);
    item.payload = { ...item.payload, transform: [1, 0, 0, 1, 100, 200] } as SurfaceItem["payload"];
    await store.commit([{ op: "create", item }]);
    const [x0, y0, x1] = store.getItem(item.id)!.bounds!;
    expect(x0).toBeGreaterThanOrEqual(105);
    expect(x1).toBeLessThanOrEqual(215);
    expect(y0).toBeGreaterThan(200);
  });
});
