import type { DatabaseModel, ViewChange, ViewInfo, ViewRow, ViewWindow } from "../model";

type ModelView = ReturnType<DatabaseModel["openView"]>;
export type ViewReader = Pick<ModelView, "read" | "readRowWindow" | "subscribe"> & Partial<Pick<ModelView, "indexOf" | "stepOf" | "selectable" | "showMoreGroups">>;
export type Range = { start: number; end: number };
export type RowSlot = { kind: "row"; offset: number; group?: string };
type Supplement = { kind: "group"; group: ViewInfo["groups"][number]; folded: boolean } | { kind: "summary"; group?: string };
type Segment = { start: number; end: number; group?: string; supplement?: Supplement };
export type Slot = RowSlot | Supplement;

export function makeLayout(info: Pick<ViewInfo, "view" | "count" | "groups" | "summaries" | "groupSummaries">, groupFolds: ReadonlyMap<string, boolean>) {
  const segments: Segment[] = [];
  let count = 0;
  function add(length: number, group?: string, supplement?: Supplement) {
    if (!length) return;
    segments.push({ start: count, end: count + length, group, supplement });
    count += length;
  }
  if (info.groups.length) {
    for (const group of info.groups) {
      const folded = groupFolds.get(group.key) ?? info.view?.config.collapsedGroups?.includes(group.key) === true;
      add(1, undefined, { kind: "group", group, folded });
      if (!folded) {
        add(group.count, group.key);
        if (info.groupSummaries?.[group.key]) add(1, undefined, { kind: "summary", group: group.key });
      }
    }
  } else add(info.count);
  if (!info.groupSummaries && Object.keys(info.summaries).length) add(1, undefined, { kind: "summary" });

  function segmentAt(index: number) {
    let low = 0;
    let high = segments.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (segments[mid]!.end <= index) low = mid + 1;
      else high = mid;
    }
    const segment = segments[low];
    return segment && index >= segment.start ? segment : undefined;
  }
  function slotAt(index: number): Slot | undefined {
    const segment = segmentAt(index);
    return segment && (segment.supplement ?? { kind: "row", offset: index - segment.start, group: segment.group });
  }
  function reads({ start, end }: Range) {
    const reads: { index: number; offset: number; limit: number; group?: string }[] = [];
    for (let index = start; index < end;) {
      const segment = segmentAt(index);
      if (!segment) break;
      const limit = Math.min(end, segment.end, index + 250) - index;
      if (!segment.supplement) reads.push({ index, offset: index - segment.start, limit, group: segment.group });
      index += limit;
    }
    return reads;
  }
  function positionOf(offset: number, group?: string) {
    if (offset < 0) return -1;
    const segment = segments.find((segment) => !segment.supplement && segment.group === group);
    return segment && segment.start + offset < segment.end ? segment.start + offset : -1;
  }
  return { count, slotAt, reads, positionOf, segments: segments as readonly Segment[] };
}

export function recycledRowKey(index: number, pool: number, rowId: string | undefined, editingRowId: string | undefined) {
  return editingRowId && rowId === editingRowId ? "editing:" + editingRowId : index % pool;
}

export function viewportRange(offset: number, height: number, rowHeight: number): Range {
  const first = Math.floor(offset / rowHeight);
  const size = Math.max(1, Math.ceil(height / rowHeight));
  const step = Math.max(4, Math.floor(size / 2));
  const start = Math.max(0, Math.floor(first / step) * step - step);
  return { start, end: start + size + 3 * step };
}

export type WindowRow = {
  row: ViewRow;
  people: ViewWindow["people"];
  related: ViewWindow["related"];
};
/** A row read again on its own, while the layout stays: it keeps its place, which that answer doesn't have. */
export function readAgain({ row: { position } }: WindowRow, { rows: [row], people, related }: ViewWindow): WindowRow | undefined {
  return row && { row: { ...row, ...(position && { position }) }, people, related };
}
/** Rows changed their places. The list follows the one that was at `from`, or with `show` only makes sure that `to` is in sight. */
export type Anchor = { from: number; to: number; show?: boolean };
type Snapshot = {
  info?: ViewInfo;
  layout?: ReturnType<typeof makeLayout>;
  rows: ReadonlyMap<number, WindowRow>;
  range: Range;
  ready: boolean;
  failed: boolean;
  anchor?: Anchor;
};

const emptyRows = new Map<number, WindowRow>();
export const emptyWindow: Snapshot = { rows: emptyRows, range: { start: 0, end: 24 }, ready: false, failed: false };
const equalRange = (a: Range, b: Range) => a.start === b.start && a.end === b.end;

export class Viewport {
  private snapshot = emptyWindow;
  private range = emptyWindow.range;
  private folds: ReadonlyMap<string, boolean> = new Map();
  private listeners = new Set<() => void>();
  private stop: () => void;
  private closed = false;
  private full = false;
  private layoutChanged = false;
  private dirty = new Set<string>();
  private running?: Promise<void>;
  private revision = 0;
  private anchorIndex = 0;
  private moving = 0;

  constructor(private view: ViewReader) {
    this.stop = view.subscribe(this.invalidate);
    this.invalidate({ rows: null, layout: true });
  }

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** The open view this viewport reads, for a renderer that reads its own windows (the board's columns). */
  reader(): ViewReader {
    return this.view;
  }

  replace(view: ViewReader) {
    this.stop();
    this.view = view;
    this.stop = view.subscribe(this.invalidate);
    this.reload();
  }

  setRange(range: Range, anchorIndex = range.start) {
    this.anchorIndex = anchorIndex;
    if (equalRange(this.range, range)) return;
    this.range = range;
    this.schedule();
  }

  setFolds(folds: ReadonlyMap<string, boolean>) {
    if (this.folds === folds) return;
    this.folds = folds;
    this.layoutChanged = true;
    this.revision++;
    this.schedule();
  }

  /**
   * While somebody moves a row here, the list stays where it is, as the board does. It would follow the row on top, and
   * a row put above that one would be out of sight. Call what comes back when the move has been read.
   */
  still(): () => void {
    this.moving++;
    let still = true;
    return () => {
      if (still) this.moving--;
      still = false;
    };
  }

  /** Scrolls to a row, if it is out of sight. */
  async show(rowId: string, group?: string) {
    const { view, revision } = this;
    const offset = await view.indexOf?.(rowId, group);
    const to = offset === undefined ? -1 : (this.snapshot.layout?.positionOf(offset, group) ?? -1);
    if (to >= 0 && view === this.view && revision === this.revision) this.publish({ ...this.snapshot, anchor: { from: to, to, show: true } });
  }

  reload() {
    this.invalidate({ rows: null, layout: true });
  }

  close() {
    this.closed = true;
    this.stop();
    this.listeners.clear();
  }

  async settled(): Promise<void> {
    while (this.running) await this.running;
  }

  private invalidate = ({ rows, layout, unavailable }: ViewChange) => {
    if (rows === null || layout || unavailable) {
      this.full = true;
      this.revision++;
      if (unavailable) this.publish({ ...emptyWindow, ready: true, range: this.range });
    } else for (const id of rows) this.dirty.add(id);
    this.schedule();
  };

  private schedule() {
    if (this.closed || this.running) return;
    const revision = this.revision;
    this.running = this.update()
      .catch(() => {
        if (revision !== this.revision) return;
        this.publish({ ...this.snapshot, range: this.range, ready: true, failed: true });
      })
      .finally(() => {
        this.running = undefined;
        if (this.full || this.layoutChanged || this.dirty.size || !equalRange(this.range, this.snapshot.range)) this.schedule();
      });
  }

  private publish(snapshot: Snapshot) {
    if (this.closed) return;
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  private async update() {
    const refresh = this.full;
    const relayout = refresh || this.layoutChanged;
    const revision = this.revision;
    const dirty = this.dirty;
    this.dirty = new Set();
    this.full = this.layoutChanged = false;
    const before = this.snapshot;
    const view = this.view;
    const info = refresh ? (await view.read(0, 0))?.info : before.info;
    if (this.closed || revision !== this.revision) return;
    const requested = this.range;
    let range = requested;
    if (!info) {
      this.publish({ ...emptyWindow, range, ready: true });
      return;
    }
    const layout = relayout ? makeLayout(info, this.folds) : before.layout!;
    let anchor: Snapshot["anchor"];
    const previousIndex = this.anchorIndex;
    const previousRow = before.rows.get(previousIndex)?.row.row.id;
    const previousSlot = before.layout?.slotAt(previousIndex);
    // Another view begins at its top, wherever the one before had been scrolled to.
    const other = !!before.info && before.info.view?.id !== info.view?.id;
    if (other) {
      range = { start: 0, end: requested.end - requested.start };
      anchor = { from: previousIndex, to: 0, show: true };
    } else if (relayout && !this.moving && previousRow && previousSlot?.kind === "row" && view.indexOf) {
      const index = layout.positionOf(await view.indexOf(previousRow, previousSlot.group), previousSlot.group);
      if (this.closed || revision !== this.revision) return;
      if (requested === this.range && previousIndex === this.anchorIndex && index >= 0 && index !== previousIndex) {
        const shift = index - previousIndex;
        const start = Math.max(0, requested.start + shift);
        range = { start, end: start + requested.end - requested.start };
        anchor = { from: previousIndex, to: index };
      }
    }
    const rows = new Map<number, WindowRow>();
    for (const [index, item] of before.rows) {
      if (!relayout && index >= range.start && index < range.end) rows.set(index, item);
    }
    // Read only gaps, including when a new range overlaps the previous one.
    for (let index = range.start; index < Math.min(range.end, layout.count);) {
      if (rows.has(index)) {
        index++;
        continue;
      }
      let end = index + 1;
      while (end < Math.min(range.end, layout.count) && !rows.has(end)) end++;
      for (const read of layout.reads({ start: index, end })) {
        const window = await view.read(read.offset, read.limit, read.group);
        if (this.closed || revision !== this.revision) return;
        if (!window) {
          this.publish({ ...emptyWindow, range, ready: true });
          return;
        }
        window.rows.forEach((row, i) => rows.set(read.index + i, { row, people: window.people, related: window.related }));
      }
      index = end;
    }
    if (!relayout && dirty.size) {
      for (const [index, item] of rows) {
        if (!dirty.has(item.row.row.id) || item !== before.rows.get(index)) continue;
        const window = await view.readRowWindow(item.row.row.id);
        if (this.closed || revision !== this.revision) return;
        const again = window && readAgain(item, window);
        if (again) rows.set(index, again);
        else {
          this.reload();
          return;
        }
      }
    }
    if (anchor && (other || (requested === this.range && previousIndex === this.anchorIndex))) {
      this.range = range;
      this.anchorIndex = anchor.to;
    } else anchor = undefined;
    this.publish({ info, layout, rows, range, anchor, ready: true, failed: false });
  }
}
