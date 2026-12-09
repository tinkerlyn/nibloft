import type { Bounds, SurfaceItem } from "../types";

/**
 * The board's items in a uniform grid of cells, so that drawing a tile, hit-testing a point or a marquee looks at the
 * items near it and not at all 20,000. Updated from the store's item list by identity: an unchanged item (the store
 * keeps the same object) costs a map lookup, so a new stroke on a full board updates one entry. Each item is indexed
 * by the box it covers when drawn (`boxOf`), which for text is measured here rather than the server's estimate.
 */

/** Cell side in ink units. */
const CELL = 256;
/** An item covering more cells than this is kept in a list of its own, checked by every query. */
const MAX_CELLS = 64;
const OFFSET = 1 << 20;

interface Entry {
  item: SurfaceItem;
  box: Bounds;
  /** Position in the z-order (bottom first). */
  z: number;
  cells: number[] | null;
  stamp: number;
}

const cellKey = (cx: number, cy: number) => (cx + OFFSET) * 2 * OFFSET + (cy + OFFSET);

export class BoardIndex {
  private entries = new Map<string, Entry>();
  private grid = new Map<number, Set<Entry>>();
  private big = new Set<Entry>();
  private stamp = 0;
  private items: readonly SurfaceItem[] = [];
  private content: Bounds | null | undefined = undefined;

  constructor(private boxOf: (item: SurfaceItem) => Bounds) {}

  get size() {
    return this.entries.size;
  }

  get list(): readonly SurfaceItem[] {
    return this.items;
  }

  /**
   * Takes the store's new item list (bottom first) and returns the boxes that changed (an item's old and new place,
   * items added and removed), for the canvas to redraw.
   */
  update(next: readonly SurfaceItem[]): Bounds[] {
    if (next === this.items) return [];
    const stamp = ++this.stamp;
    const dirty: Bounds[] = [];
    for (let z = 0; z < next.length; z++) {
      const item = next[z]!;
      let entry = this.entries.get(item.id);
      if (!entry) {
        entry = { item, box: this.boxOf(item), z, cells: null, stamp };
        this.entries.set(item.id, entry);
        this.insert(entry);
        dirty.push(entry.box);
        continue;
      }
      entry.stamp = stamp;
      if (entry.z !== z) entry.z = z;
      if (entry.item !== item) {
        const before = entry.box;
        entry.item = item;
        const box = this.boxOf(item);
        if (box.some((v, i) => v !== before[i])) {
          this.remove(entry);
          entry.box = box;
          this.insert(entry);
          dirty.push(before);
        }
        // A change of content or of place in the z-order: redrawn where it is.
        dirty.push(box);
      }
    }
    if (this.entries.size !== next.length) {
      for (const [id, entry] of this.entries) {
        if (entry.stamp === stamp) continue;
        this.remove(entry);
        this.entries.delete(id);
        dirty.push(entry.box);
      }
    }
    this.items = next;
    this.content = undefined;
    return dirty;
  }

  /** Every box again (a font loaded, the theme changed text metrics): returns the boxes that moved. */
  remeasure(): Bounds[] {
    const dirty: Bounds[] = [];
    for (const entry of this.entries.values()) {
      const box = this.boxOf(entry.item);
      if (box.every((v, i) => v === entry.box[i])) continue;
      this.remove(entry);
      dirty.push(entry.box, box);
      entry.box = box;
      this.insert(entry);
    }
    this.content = undefined;
    return dirty;
  }

  box(id: string): Bounds | undefined {
    return this.entries.get(id)?.box;
  }

  get(id: string): SurfaceItem | undefined {
    return this.entries.get(id)?.item;
  }

  /** The items whose boxes meet a rectangle, bottom first. */
  query(rect: Bounds): SurfaceItem[] {
    const found = new Set<Entry>();
    const [cx0, cy0, cx1, cy1] = cellRange(rect);
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > this.grid.size * 2) {
      // A rectangle wider than the board's occupied cells: walking the entries is cheaper.
      for (const entry of this.entries.values()) if (meets(entry.box, rect)) found.add(entry);
    } else {
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
          const cell = this.grid.get(cellKey(cx, cy));
          if (cell) for (const entry of cell) if (meets(entry.box, rect)) found.add(entry);
        }
      }
      for (const entry of this.big) if (meets(entry.box, rect)) found.add(entry);
    }
    return [...found].sort((a, b) => a.z - b.z).map((e) => e.item);
  }

  /** The box of everything on the board (null when it is empty). */
  contentBounds(): Bounds | null {
    if (this.content === undefined) {
      let out: Bounds | null = null;
      for (const { box } of this.entries.values()) {
        out = out ? [Math.min(out[0], box[0]), Math.min(out[1], box[1]), Math.max(out[2], box[2]), Math.max(out[3], box[3])] : [...box];
      }
      this.content = out;
    }
    return this.content;
  }

  private insert(entry: Entry) {
    const [cx0, cy0, cx1, cy1] = cellRange(entry.box);
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > MAX_CELLS) {
      entry.cells = null;
      this.big.add(entry);
      return;
    }
    const cells: number[] = [];
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const key = cellKey(cx, cy);
        let cell = this.grid.get(key);
        if (!cell) this.grid.set(key, (cell = new Set()));
        cell.add(entry);
        cells.push(key);
      }
    }
    entry.cells = cells;
  }

  private remove(entry: Entry) {
    if (!entry.cells) {
      this.big.delete(entry);
      return;
    }
    for (const key of entry.cells) {
      const cell = this.grid.get(key);
      if (!cell) continue;
      cell.delete(entry);
      if (!cell.size) this.grid.delete(key);
    }
    entry.cells = null;
  }
}

const meets = (a: Bounds, b: Bounds) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];

function cellRange(b: Bounds): [number, number, number, number] {
  const c = (v: number) => Math.max(-OFFSET + 1, Math.min(OFFSET - 1, Math.floor(v / CELL)));
  return [c(b[0]), c(b[1]), c(b[2]), c(b[3])];
}
