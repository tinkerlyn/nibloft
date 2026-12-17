import { space } from "../../design/tokens";
import { orderedColumns, type DatabaseProperty, type ViewConfig } from "../../reuse/database";
import type { ViewRow } from "../model";
import type { makeLayout, Range, Slot } from "../table/window";

const minimumWidth = { small: 140, medium: 180, large: 260 };
export const galleryGap = space[3];
/** The page frame supplies the gutter around the grid. */
export const galleryInset = 0;

export function galleryGrid(width: number, scale: number, config: ViewConfig) {
  const available = Math.max(0, width - 2 * galleryInset);
  const size = config.cardSize === "small" || config.cardSize === "large" ? config.cardSize : "medium";
  const minimum = minimumWidth[size] * Math.max(1, scale);
  const columns = Math.max(1, Math.floor((available + galleryGap) / (minimum + galleryGap)));
  const cardWidth = (available + galleryGap) / columns - galleryGap;
  return { columns, cardWidth, previewHeight: config.showPreview === false ? 0 : (cardWidth * 9) / 16 };
}

export function galleryProperties(properties: readonly DatabaseProperty[], config: ViewConfig) {
  return orderedColumns(properties, config.columns).flatMap(({ col, prop }) => (col.hidden && prop.type !== "title" ? [] : [prop]));
}

export function showValue(row: ViewRow, prop: DatabaseProperty) {
  if (prop.type === "title") return false;
  const value = row.row.values[prop.id];
  return !!row.marks[prop.id] || (value != null && value !== "" && value !== false && !(Array.isArray(value) && !value.length));
}

export type GalleryLine = Range & {
  header?: Exclude<Slot, { kind: "row" }>;
  group?: string;
  add?: boolean;
};

// A visual line covers a contiguous range in the existing SQLite viewport.
// Headers always span the pane. A trailing creation card never consumes a database slot.
export function galleryLines(source: ReturnType<typeof makeLayout>, columns: number, create: boolean, createInGroup: boolean) {
  const lines: GalleryLine[] = [];
  const grouped = source.segments.some(({ supplement }) => supplement?.kind === "group");
  for (const { start, end, group, supplement } of source.segments) {
    if (supplement) {
      lines.push({ start, end, header: supplement });
      continue;
    }
    for (let i = start; i < end; i += columns) lines.push({ start: i, end: Math.min(i + columns, end), group });
    if (create && (!grouped || createInGroup)) {
      if ((end - start) % columns) lines.at(-1)!.add = true;
      else lines.push({ start: end, end, group, add: true });
    }
  }
  if (create && (grouped ? !createInGroup : !source.segments.some(({ supplement }) => !supplement))) {
    lines.push({ start: source.count, end: source.count, add: true });
  }
  return lines;
}

// Request a few extra lines on either side while the user scrolls. Never load a whole group.
export function galleryRange(lines: readonly GalleryLine[], first: number, last: number) {
  const padding = Math.max(3, last - first + 1);
  const start = lines[Math.max(0, first - padding)]?.start ?? 0;
  const end = lines[Math.min(lines.length - 1, last + padding)]?.end ?? 0;
  return { start, end };
}
