import { base64ToBytes, decodeStroke, outlineToSvgPath, strokeToOutline, type Stroke } from "@nibloft/surface";
import type { Affine, StrokePayload, SurfaceItem } from "../types";

/**
 * Decoded strokes and their outlines, kept between frames so that scrolling, panning and zooming never decode or
 * outline an unchanged stroke again. The same id and revision can have different content in an optimistic overlay.
 * Bounded: the least recently drawn entries go first, which is what lets
 * a 50-sheet notebook be scrolled end to end without keeping 50,000 outlines.
 */

/** A stroke's outline as a canvas path, in its own ink units. The one way committed and erased-preview strokes are drawn. */
export function strokePath(stroke: Stroke, tolerance: number): Path2D {
  return new Path2D(outlineToSvgPath(strokeToOutline(stroke, { tolerance })));
}

export interface StrokeEntry {
  id: string;
  rev: number;
  /** Null when the bytes are not a valid stroke (drawn as nothing, kept so as not to decode them again). */
  stroke: Stroke | null;
  transform: Affine | undefined;
  path?: Path2D;
  /** The tolerance the path was made with: a path made finer serves every coarser zoom. */
  pathTolerance?: number;
}

export function decodeItemStroke(item: SurfaceItem): Stroke | null {
  const data = (item.payload as StrokePayload).data;
  const bytes = typeof data === "string" ? base64ToBytes(data) : null;
  if (!bytes) return null;
  const result = decodeStroke(bytes);
  return result.ok ? result.stroke : null;
}

export class StrokeCache {
  private entries = new Map<string, { entry: StrokeEntry; data: string }>();
  /** Outlines made since the last `takeStats`, for measurements. */
  outlined = 0;

  constructor(private capacity = 12_000) {}

  get size() {
    return this.entries.size;
  }

  /** The decoded stroke of an item (decoded once per revision). Marks it as recently used. */
  get(item: SurfaceItem): StrokeEntry {
    const key = item.id;
    const cached = this.entries.get(key);
    if (cached && this.matches(cached, item)) {
      // Most recently used last: Map keeps insertion order.
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached.entry;
    }
    const { data, transform } = item.payload as StrokePayload;
    const entry = { id: key, rev: item.rev, stroke: decodeItemStroke(item), transform };
    this.entries.set(key, { entry, data });
    if (this.entries.size > this.capacity) this.trim();
    return entry;
  }

  /** Whether an item's outline is ready at a tolerance (no work to draw it now). */
  hasPath(item: SurfaceItem, tolerance: number): boolean {
    const cached = this.entries.get(item.id);
    return !!cached && this.matches(cached, item) && !!cached.entry.path && cached.entry.pathTolerance! <= tolerance * 1.01;
  }

  private matches({ entry, data }: { entry: StrokeEntry; data: string }, item: SurfaceItem) {
    const payload = item.payload as StrokePayload;
    return (
      entry.rev === item.rev &&
      data === payload.data &&
      (entry.transform === payload.transform || (!!payload.transform && !!entry.transform?.every((value, i) => value === payload.transform![i])))
    );
  }

  path(entry: StrokeEntry, tolerance: number): Path2D | null {
    if (!entry.stroke) return null;
    // A finer outline than needed is kept: zooming out never outlines again, zooming in does once per halving.
    if (entry.path && entry.pathTolerance! <= tolerance * 1.01) return entry.path;
    entry.path = strokePath(entry.stroke, tolerance);
    entry.pathTolerance = tolerance;
    this.outlined++;
    return entry.path;
  }

  private pieces = new WeakMap<Stroke, { path: Path2D; tolerance: number }>();

  /** The outline of a stroke that is not an item (a piece the eraser is about to leave), kept while it is shown. */
  pieceOutline(stroke: Stroke, tolerance: number): Path2D {
    const found = this.pieces.get(stroke);
    if (found && found.tolerance <= tolerance * 1.01) return found.path;
    const path = strokePath(stroke, tolerance);
    this.pieces.set(stroke, { path, tolerance });
    return path;
  }

  private trim() {
    const excess = this.entries.size - Math.floor(this.capacity * 0.8);
    let n = 0;
    for (const key of this.entries.keys()) {
      if (n++ >= excess) break;
      this.entries.delete(key);
    }
  }
}

/**
 * Outline tolerances come in steps (powers of two), so that a zoom moving by a few percent reuses the outlines it has
 * and only a zoom that doubles makes finer ones.
 */
export function toleranceFor(devicePixelsPerUnit: number): number {
  const exact = 0.3 / devicePixelsPerUnit;
  return Math.max(0.0001, 2 ** Math.floor(Math.log2(exact)));
}

/** Shared by every surface and thumbnail of the tab: the same stroke is decoded once. */
export const inkCache = new StrokeCache();
