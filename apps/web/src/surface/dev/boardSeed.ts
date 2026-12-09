import type { InkPoint, Stroke } from "@nibloft/surface";
import { itemBounds } from "../bounds";
import { uuidv7 } from "../ids";
import { strokePayload } from "../ink/capture";
import { keysBetween } from "../order";
import type { MemorySeed } from "../store";
import type { Bounds, SurfaceItem, SurfacePayload, SurfaceScope } from "../types";

/**
 * Whiteboards for the development harness and measurements: an empty board, a small demo (notes, text, shapes and
 * handwriting), and the stress board: `items` mixed items (20,000 by default, the contract's limit), of which 5,000 sit
 * close together around the origin so that one screen can show them all at once. Deterministic, so that measurements
 * compare. Bounds are what the server would compute.
 */

export type BoardSeedName = "empty" | "demo" | "stress";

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

export function boardScope(id: string): SurfaceScope {
  return {
    id,
    kind: "board",
    order: "a0",
    height: null,
    paper: null,
    rev: 1,
    seq: 1,
    itemSeq: 1,
    itemCount: 0,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
}

/** A cursive-looking word: a trochoid along a baseline, with a breathing pressure. */
function word(rand: () => number, x0: number, baseline: number, points: number, color: Stroke["color"] = "default", scale = 1): Stroke {
  const loops = 2 + Math.floor(rand() * 4);
  const advance = (5 + rand() * 4) * scale;
  const height = (9 + rand() * 9) * scale;
  const pts: InkPoint[] = [];
  for (let i = 0; i < points; i++) {
    const t = (i / (points - 1)) * loops * Math.PI * 2;
    const x = x0 + (advance * t) / Math.PI - 3.2 * scale * Math.sin(t);
    const tall = Math.sin(t / 2 + rand() * 0.2) > 0.7 ? 1.7 : 1;
    const y = baseline - (height * tall * (1 - Math.cos(t))) / 2;
    const pressure = 0.35 + 0.45 * Math.sin(t * 0.37 + 0.5) ** 2 + rand() * 0.05;
    pts.push({ x, y, w: 2 * scale * (0.45 + 1.1 * pressure), dt: i * 8, force: Math.round(pressure * 255) });
  }
  return { ink: "pen", color, width: 2 * scale, blend: "normal", t0: 1_765_000_000_000, points: pts };
}

function make(scopeId: string, type: string, payload: SurfacePayload): Omit<SurfaceItem, "order"> {
  return { id: uuidv7(), scopeId, type, rev: 1, payload, bounds: itemBounds(type, payload) as Bounds, createdAt: now, updatedAt: now };
}

/** Text bounds as the server estimates them (docs/SURFACE_SYNC.md, "Items"). */
function textBounds(p: { x: number; y: number; text: string; size: number; width?: number }): Bounds {
  let longest = 0;
  let lines = 0;
  for (const part of p.text.split("\n")) {
    let count = 0;
    for (const ch of part) count += ch === "\t" ? 4 : 1;
    const estimate = count * p.size * 0.6;
    longest = Math.max(longest, estimate);
    lines += p.width ? Math.max(1, Math.ceil(estimate / p.width)) : 1;
  }
  return [Math.floor(p.x), Math.floor(p.y), Math.ceil(p.x + (p.width ?? longest)), Math.ceil(p.y + lines * p.size * 1.2)];
}

function text(scopeId: string, payload: { x: number; y: number; text: string; size: number; color: string; width?: number }) {
  return { ...make(scopeId, "text", payload), bounds: textBounds(payload) };
}

function shapeBounds(p: Record<string, unknown>): Bounds {
  const w = (p.stroke as { width: number }).width * (p.shape === "arrow" ? 4 : 0.5);
  if (p.from) {
    const [a, b] = [p.from as number[], p.to as number[]];
    return [
      Math.floor(Math.min(a[0]!, b[0]!) - w),
      Math.floor(Math.min(a[1]!, b[1]!) - w),
      Math.ceil(Math.max(a[0]!, b[0]!) + w),
      Math.ceil(Math.max(a[1]!, b[1]!) + w),
    ];
  }
  const r = p.rect as number[];
  return [Math.floor(r[0]! - w), Math.floor(r[1]! - w), Math.ceil(r[0]! + r[2]! + w), Math.ceil(r[1]! + r[3]! + w)];
}

const shape = (scopeId: string, payload: Record<string, unknown>) => ({ ...make(scopeId, "shape", payload), bounds: shapeBounds(payload) });

const STICKY_COLORS = ["yellow", "#4ade8066", "#f472b666", "#60a5fa66", "#c084fc66", "#fb923c66"];
const INK = ["default", "blue", "red", "green"] as const;
const PHRASES = [
  "Ask about question 3",
  "Variance = E[X²] − E[X]²",
  "Read chapter 4 before Friday",
  "Exam: 12 January, room B204",
  "Group project: split the slides",
  "Why does the integral converge?",
  "Photosynthesis → Calvin cycle",
  "Revise the proofs of week 2",
];

function ordered(items: Omit<SurfaceItem, "order">[]): SurfaceItem[] {
  const keys = keysBetween(null, null, items.length);
  return items.map((item, i) => ({ ...item, order: keys[i]! }));
}

function demo(scopeId: string, rand: () => number): Omit<SurfaceItem, "order">[] {
  const out: Omit<SurfaceItem, "order">[] = [];
  out.push(text(scopeId, { x: -420, y: -300, text: "Statistics — week 4", size: 56, color: "default" }));
  out.push(
    text(scopeId, {
      x: -420,
      y: -200,
      text: "Expectation is linear; variance is not.\nCovariance measures how two variables move together, and correlation is its scaled form.",
      size: 24,
      color: "blue",
      width: 420,
    }),
  );
  PHRASES.slice(0, 4).forEach((phrase, i) =>
    out.push(
      make(scopeId, "sticky", { rect: [140 + (i % 2) * 240, -300 + Math.floor(i / 2) * 240, 220, 220], text: phrase, color: STICKY_COLORS[i]!, size: 20 }),
    ),
  );
  out.push(shape(scopeId, { shape: "rect", rect: [-420, 60, 300, 160], stroke: { color: "default", width: 3 }, fill: "#60a5fa66" }));
  out.push(shape(scopeId, { shape: "ellipse", rect: [-80, 60, 200, 160], stroke: { color: "red", width: 3 } }));
  out.push(shape(scopeId, { shape: "arrow", from: [-120, 140], to: [-80, 140], stroke: { color: "default", width: 3 } }));
  out.push(shape(scopeId, { shape: "line", from: [-420, 260], to: [600, 260], stroke: { color: "green", width: 1.5 } }));
  out.push(shape(scopeId, { shape: "arrow", from: [160, 200], to: [360, 120], stroke: { color: "blue", width: 4 }, heads: "both" }));
  out.push(text(scopeId, { x: -400, y: 110, text: "sample", size: 28, color: "default" }));
  let x = -420;
  for (let i = 0; i < 9; i++) {
    const stroke = word(rand, x, 340, 30, i % 3 === 2 ? "red" : "default", 1.4);
    out.push(make(scopeId, "stroke", strokePayload(stroke)));
    x = Math.max(...stroke.points.map((p) => p.x)) + 18;
  }
  const mark: Stroke = {
    ink: "highlighter",
    color: "yellow",
    width: 24,
    blend: "multiply",
    t0: 1_765_000_000_000,
    points: [
      { x: -425, y: -270, w: 24, dt: 0 },
      { x: 60, y: -268, w: 24, dt: 300 },
    ],
  };
  out.push(make(scopeId, "stroke", strokePayload(mark)));
  return out;
}

/** One item of the stress mix at (x, y): 60 % strokes, 15 % notes, 10 % text, 15 % shapes. */
function mixed(scopeId: string, rand: () => number, x: number, y: number): Omit<SurfaceItem, "order"> {
  const r = rand();
  if (r < 0.6) return make(scopeId, "stroke", strokePayload(word(rand, x, y, 24 + Math.floor(rand() * 12), INK[Math.floor(rand() * INK.length)])));
  if (r < 0.75) {
    const side = 90 + rand() * 60;
    return make(scopeId, "sticky", {
      rect: [x, y, side, side],
      text: PHRASES[Math.floor(rand() * PHRASES.length)]!,
      color: STICKY_COLORS[Math.floor(rand() * 6)]!,
      size: 14,
    });
  }
  if (r < 0.85)
    return text(scopeId, {
      x,
      y,
      text: PHRASES[Math.floor(rand() * PHRASES.length)]!,
      size: 14 + Math.floor(rand() * 3) * 6,
      color: INK[Math.floor(rand() * INK.length)]!,
    });
  const kind = ["rect", "ellipse", "line", "arrow"][Math.floor(rand() * 4)]!;
  const w = 40 + rand() * 120;
  const h = 30 + rand() * 90;
  const stroke = { color: INK[Math.floor(rand() * INK.length)]!, width: [1.5, 3, 6][Math.floor(rand() * 3)]! };
  return shape(
    scopeId,
    kind === "line" || kind === "arrow"
      ? { shape: kind, from: [x, y], to: [x + w, y + h * (rand() - 0.5)], stroke }
      : { shape: kind, rect: [x, y, w, h], stroke, ...(rand() < 0.4 ? { fill: STICKY_COLORS[Math.floor(rand() * 6)] } : {}) },
  );
}

/**
 * The stress board: `dense` items in a 4,000 × 2,500 field around the origin (all on screen at about 35 %), the rest
 * spread over a 40,000-unit square around it.
 */
function stress(scopeId: string, rand: () => number, count: number, dense: number): Omit<SurfaceItem, "order">[] {
  const out: Omit<SurfaceItem, "order">[] = [];
  for (let i = 0; i < count; i++) {
    const near = i < dense;
    const x = near ? -2000 + rand() * 3880 : -20_000 + rand() * 40_000;
    const y = near ? -1250 + rand() * 2400 : -20_000 + rand() * 40_000;
    out.push(mixed(scopeId, rand, x, y));
  }
  // Shuffled in the z-order, as a board drawn over time would be.
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function boardSeed(name: BoardSeedName, pageId: string, options: { items?: number; dense?: number } = {}): MemorySeed {
  // A board's scope id is its page's id (docs/SURFACE_SYNC.md, "Pages, scopes and items").
  const scope = boardScope(pageId);
  if (name === "empty") return { scopes: [scope] };
  const rand = random(7);
  const items = ordered(
    name === "demo" ? demo(pageId, rand) : stress(pageId, rand, options.items ?? 20_000, Math.min(options.dense ?? 5_000, options.items ?? 20_000)),
  );
  scope.itemCount = items.length;
  return { scopes: [scope], items };
}
