import type { ViewChange, ViewInfo } from "../model";
import { isBoardCellKey } from "../model/board";
import { isCalendarDayKey } from "../model/calendar";
import type { Range, ViewReader, WindowRow } from "../table/window";

/** The window key of every row, in order: a board shown without columns while the view's order is uncertain. */
export const ALL_ROWS = "\u0001all";

export type KeyedSnapshot = {
  info?: ViewInfo;
  /** Loaded rows by window key (a group key, a `boardCellKey`, a `calendarDayKey` or `ALL_ROWS`), then by position. */
  rows: ReadonlyMap<string, ReadonlyMap<number, WindowRow>>;
  ready: boolean;
  failed: boolean;
};

const READ_LIMIT = 250;
const noRows = new Map<string, ReadonlyMap<number, WindowRow>>();
export const emptyWindows: KeyedSnapshot = { rows: noRows, ready: false, failed: false };

/** How many rows a window key holds in this state of the view. */
export function windowCount(info: Pick<ViewInfo, "count" | "groups" | "cells">, key: string): number {
  if (key === ALL_ROWS) return info.count;
  if (isBoardCellKey(key) || isCalendarDayKey(key)) return info.cells?.[key] ?? 0;
  return info.groups.find((group) => group.key === key)?.count ?? 0;
}

const sameRange = (a: Range | undefined, b: Range | undefined) => a?.start === b?.start && a?.end === b?.end;

/**
 * Rows of a view read a few at a time under several keys: each board column (or cell of a row of columns) and each
 * calendar day asks for the positions it shows, as the table and gallery ask the `Viewport` for theirs. Only those
 * rows are read from SQLite, so a calendar of thousands of dated rows reads only the days on screen.
 */
export class KeyedWindows {
  private snapshot = emptyWindows;
  private ranges = new Map<string, Range>();
  private listeners = new Set<() => void>();
  private stop: () => void;
  private closed = false;
  private full = false;
  private dirty = new Set<string>();
  private rangesChanged = false;
  private running?: Promise<void>;
  private revision = 0;

  constructor(private view: ViewReader) {
    this.stop = view.subscribe(this.invalidate);
    this.invalidate({ rows: null, layout: true });
  }

  get reader() {
    return this.view;
  }

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  replace(view: ViewReader) {
    if (view === this.view) return;
    this.stop();
    this.view = view;
    this.stop = view.subscribe(this.invalidate);
    this.invalidate({ rows: null, layout: true });
  }

  /** The positions a column or day shows (plus some to come), by its window key. An empty range releases its rows. */
  setRange(key: string, range: Range) {
    const next = range.end > range.start ? range : undefined;
    if (sameRange(this.ranges.get(key), next)) return;
    if (next) this.ranges.set(key, next);
    else this.ranges.delete(key);
    this.rangesChanged = true;
    this.schedule();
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
      if (unavailable) this.publish({ ...emptyWindows, ready: true });
    } else for (const id of rows) this.dirty.add(id);
    this.schedule();
  };

  private schedule() {
    if (this.closed || this.running) return;
    const revision = this.revision;
    this.running = this.update()
      .catch(() => {
        if (revision === this.revision) this.publish({ ...this.snapshot, ready: true, failed: true });
      })
      .finally(() => {
        this.running = undefined;
        if (this.full || this.rangesChanged || this.dirty.size) this.schedule();
      });
  }

  private publish(snapshot: KeyedSnapshot) {
    if (this.closed) return;
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  private async update() {
    const refresh = this.full;
    const revision = this.revision;
    const dirty = this.dirty;
    this.dirty = new Set();
    this.full = this.rangesChanged = false;
    const before = this.snapshot;
    const view = this.view;
    const stale = () => this.closed || revision !== this.revision;
    const info = refresh ? (await view.read(0, 0))?.info : before.info;
    if (stale()) return;
    if (!info) {
      this.publish({ ...emptyWindows, ready: true });
      return;
    }
    const loaded = new Map<string, Map<number, WindowRow>>();
    for (const [key, range] of this.ranges) {
      const count = windowCount(info, key);
      const end = Math.min(range.end, count);
      const kept = new Map<number, WindowRow>();
      const previous = refresh ? undefined : before.rows.get(key);
      for (const [index, item] of previous ?? []) if (index >= range.start && index < end) kept.set(index, item);
      for (let index = range.start; index < end;) {
        if (kept.has(index)) {
          index++;
          continue;
        }
        let gap = index + 1;
        while (gap < end && gap - index < READ_LIMIT && !kept.has(gap)) gap++;
        const window = await view.read(index, gap - index, key === ALL_ROWS ? undefined : key);
        if (stale()) return;
        if (!window) {
          this.publish({ ...emptyWindows, ready: true });
          return;
        }
        window.rows.forEach((row, i) => kept.set(index + i, { row, people: window.people, related: window.related }));
        index = gap;
      }
      loaded.set(key, kept);
    }
    if (!refresh && dirty.size) {
      for (const [, column] of loaded) {
        for (const [index, item] of column) {
          if (!dirty.has(item.row.row.id)) continue;
          const window = await view.readRowWindow(item.row.row.id);
          if (stale()) return;
          const row = window?.rows[0];
          if (!window || !row) {
            this.invalidate({ rows: null, layout: true });
            return;
          }
          column.set(index, { row, people: window.people, related: window.related });
        }
      }
    }
    this.publish({ info, rows: loaded, ready: true, failed: false });
  }
}
