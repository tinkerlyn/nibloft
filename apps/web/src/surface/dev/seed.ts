import type { InkPoint, Stroke } from "@nibloft/surface";
import { itemBounds } from "../bounds";
import { uuidv7 } from "../ids";
import { strokePayload } from "../ink/capture";
import { keyAfter } from "../order";
import type { MemorySeed } from "../store";
import type { Paper, SurfaceItem, SurfaceScope } from "../types";
import { DEFAULT_PAPER, paperOf, SHEET_SIZES } from "../notebook/paper";

/**
 * Notebooks for the development harness and measurements: an empty sheet, a short demo, and the stress notebook
 * (50 sheets of 1,000 handwriting-like strokes of about 30 points each). Deterministic, so that measurements compare.
 */

function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const now = new Date().toISOString();

function sheet(order: string, paper: Paper = DEFAULT_PAPER, seq = 1): SurfaceScope {
  return {
    id: uuidv7(),
    kind: "sheet",
    order,
    height: SHEET_SIZES.a4,
    paper,
    rev: 1,
    seq,
    itemSeq: seq,
    itemCount: 0,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
}

/** A cursive-looking word: a trochoid along the line, with loops of varying height and a pen pressure that breathes. */
function word(rand: () => number, x0: number, baseline: number, points: number, color: Stroke["color"] = "default"): Stroke {
  const loops = 2 + Math.floor(rand() * 4);
  const advance = 5 + rand() * 4;
  const height = 9 + rand() * 9;
  const pts: InkPoint[] = [];
  for (let i = 0; i < points; i++) {
    const t = (i / (points - 1)) * loops * Math.PI * 2;
    const x = x0 + (advance * t) / Math.PI - 3.2 * Math.sin(t);
    const tall = Math.sin(t / 2 + rand() * 0.2) > 0.7 ? 1.7 : 1;
    const y = baseline - (height * tall * (1 - Math.cos(t))) / 2;
    const pressure = 0.35 + 0.45 * Math.sin(t * 0.37 + 0.5) ** 2 + rand() * 0.05;
    pts.push({ x, y, w: 2 * (0.45 + 1.1 * pressure), dt: i * 8, force: Math.round(pressure * 255) });
  }
  return { ink: "pen", color, width: 2, blend: "normal", t0: 1_765_000_000_000, points: pts };
}

function item(scopeId: string, order: string, stroke: Stroke): SurfaceItem {
  const payload = strokePayload(stroke);
  return { id: uuidv7(), scopeId, type: "stroke", order, rev: 1, payload, bounds: itemBounds("stroke", payload)!, createdAt: now, updatedAt: now };
}

/** Handwriting filling a ruled sheet line by line, `count` strokes. */
function handwriting(scopeId: string, count: number, rand: () => number, spacing = 33.33): SurfaceItem[] {
  const items: SurfaceItem[] = [];
  let order: string | null = null;
  let baseline = spacing * 3 - 6;
  let x = 60 + rand() * 20;
  while (items.length < count) {
    const stroke = word(rand, x, baseline, 26 + Math.floor(rand() * 10));
    const right = Math.max(...stroke.points.map((p) => p.x));
    if (right > 950) {
      baseline += spacing;
      x = 60 + rand() * 20;
      if (baseline > SHEET_SIZES.a4 - spacing) baseline = spacing * 3 - 6 + rand() * 6;
      continue;
    }
    order = keyAfter(order);
    items.push(item(scopeId, order, stroke));
    // A dot over an "i" now and then: a one-point stroke.
    if (rand() < 0.08 && items.length < count) {
      order = keyAfter(order);
      items.push(
        item(scopeId, order, {
          ink: "pen",
          color: "default",
          width: 2,
          blend: "normal",
          t0: 1_765_000_000_000,
          points: [{ x: x + 8, y: baseline - 26, w: 2.6, dt: 0 }],
        }),
      );
    }
    x = right + 10 + rand() * 14;
  }
  return items;
}

export type SeedName = "none" | "empty" | "demo" | "stress";

export function notebookSeed(name: SeedName, options: { sheets?: number; strokes?: number } = {}): MemorySeed {
  if (name === "none") return {};
  if (name === "empty") return { scopes: [sheet("a0")] };
  const rand = random(42);
  if (name === "demo") {
    const first = sheet("a0");
    const second = sheet("a1", paperOf("grid"));
    const third = sheet("a2", paperOf("dotted"));
    const items = handwriting(first.id, 60, rand);
    let order = items[items.length - 1]!.order;
    const mark: Stroke = {
      ink: "highlighter",
      color: "yellow",
      width: 16,
      blend: "multiply",
      t0: 1_765_000_000_000,
      points: [
        { x: 55, y: 92, w: 16, dt: 0 },
        { x: 420, y: 93, w: 16, dt: 300 },
      ],
    };
    order = keyAfter(order);
    items.push(item(first.id, order, mark));
    const redWords = Array.from({ length: 6 }, (_, i) =>
      item(second.id, keyAfter(i ? `a${i - 1}` : null), word(rand, 80 + i * 120, 200, 30, i % 2 ? "red" : "blue")),
    );
    for (const s of [first, second]) s.itemCount = (s === first ? items : redWords).length;
    return { scopes: [first, second, third], items: [...items, ...redWords] };
  }
  const sheetCount = options.sheets ?? 50;
  const strokes = options.strokes ?? 1000;
  const scopes: SurfaceScope[] = [];
  const items: SurfaceItem[] = [];
  let order: string | null = null;
  for (let i = 0; i < sheetCount; i++) {
    order = keyAfter(order);
    const s = sheet(order);
    const written = handwriting(s.id, strokes, rand);
    s.itemCount = written.length;
    scopes.push(s);
    items.push(...written);
  }
  return { scopes, items };
}
