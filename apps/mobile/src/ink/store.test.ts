import { describe, expect, it } from "vitest";
import type { InkAnchor } from "../reuse/content";
import { InkPrototypeStore, timingSummary, type FileInkItem, type SurfaceInkItem } from "./store";

const stroke = (n: number): SurfaceInkItem => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  payload: { data: "TkkBQAABKAABAAAA", transform: [1, 0, 0, 1, -30, -40] },
});

const anchor: InkAnchor = { v: 1, pages: [{ page: 1 }], strokes: [{ tool: "pen", color: "blue", width: 0.1, points: [[0.5, 0.5, 0.7, 0]] }] };
const file: FileInkItem = { id: stroke(4).id, color: "blue", anchor };

describe("ink prototype store", () => {
  it("logs a complete gesture once and keeps partial erase atomic and in drawing order", () => {
    const store = new InkPrototypeStore();
    const update = { id: "append", edits: [{ items: [stroke(1), stroke(2), stroke(3)] }] };
    expect(store.append("board", update, "gesture")).toBe(true);
    expect(store.append("board", update, "gesture")).toBe(false);
    expect(store.log).toHaveLength(1);
    store.append("board", { id: "split", edits: [{ replace: stroke(2).id, items: [stroke(4), stroke(5)] }] }, "gesture");
    expect(store.read("board")).toEqual([1, 4, 5, 3].map(stroke));
    expect(store.read("sheet")).toEqual([]);
    expect(store.undo("board", "undo")).toBeDefined();
    expect(store.read("board")).toEqual([1, 2, 3].map(stroke));
    expect(store.log.map(({ origin }) => origin)).toEqual(["gesture", "gesture", "undo"]);
  });

  it("rejects malformed or mixed-format updates without modifying items or log", () => {
    const store = new InkPrototypeStore();
    store.append("pdf", { id: "seed", edits: [{ items: [file] }] }, "remote");
    const invalid = { ...file, anchor: { ...anchor, strokes: [{ ...anchor.strokes[0]!, width: 0.3 }] } };
    expect(() => store.append("pdf", { id: "broken", clear: true, edits: [{ items: [file, invalid] }] }, "remote")).toThrow();
    expect(() => store.append("sheet", { id: "wrong", edits: [{ items: [file] }] }, "remote")).toThrow();
    expect(() => store.append("board", { id: "wrong", edits: [{ items: [{ ...stroke(1), payload: { data: "TkkB?" } }] }] }, "remote")).toThrow();
    expect(store.read("pdf")).toEqual([file]);
    expect(store.log).toHaveLength(1);
    expect(store.snapshot("pdf", "reload")).toEqual({ id: "reload", clear: true, edits: [{ items: [file] }] });
  });

  it("does not resurrect items in a late erase after a remote removal", () => {
    const store = new InkPrototypeStore();
    store.append("board", { id: "seed", edits: [{ items: [stroke(1)] }] }, "remote");
    store.append("board", { id: "removed", edits: [{ replace: stroke(1).id, items: [] }] }, "remote");
    expect(() => store.append("board", { id: "late-split", edits: [{ replace: stroke(1).id, items: [stroke(2)] }] }, "gesture")).toThrow();
    expect(store.read("board")).toEqual([]);
    expect(store.log).toHaveLength(2);
  });

  it("records independent nearest-rank JS and persistence timings", () => {
    const timings = Array.from({ length: 20 }, (_, index) => ({ jsMs: index + 1, persistenceMs: 21 - index }));
    expect(timingSummary(timings)).toEqual({ count: 20, js: { p50: 10, p95: 19 }, persistence: { p50: 11, p95: 20 } });
  });
});
