import { inkAnchorSchema, annotationIdSchema, ANNOTATION_COLORS, type AnnotationColor, type InkAnchor } from "../reuse/content";
import { type StrokePayload, validatePayload } from "../reuse/surface";

export type { AnnotationColor, InkAnchor, InkTool } from "../reuse/content";
export type { Affine, InkPoint, Stroke, StrokePayload } from "../reuse/surface";

export type InkTarget = "pdf" | "sheet" | "board";
export type FileInkItem = { id: string; color: AnnotationColor; anchor: InkAnchor };
export type SurfaceInkItem = { id: string; payload: StrokePayload };
export type InkItem = FileInkItem | SurfaceInkItem;
export type InkEdit = {
  replace?: string;
  items: readonly InkItem[];
  /** Local File preconditions. Replacements name the original portable drawing, restores the old deleted ID. */
  base?: FileInkItem;
  restore?: string;
};
/**
 * `seen`: the last native commit the sender had received; the native view re-applies its later commits on top.
 * `seq`: increasing per runtime; the view skips an update it already applied. `settled` and `refused`: commits the
 * engine journalled or refused since the last update.
 */
export type InkUpdate = {
  id: string;
  seq?: number;
  clear?: boolean;
  edits: readonly InkEdit[];
  seen?: string;
  settled?: readonly string[];
  refused?: readonly string[];
};
export type InkCommit = { id: string; endedAtMs: number; kind: "stroke" | "erase" | "undo"; edits: readonly InkEdit[]; scripted: boolean; recoveryBeganAtMs?: number };
export type InkTiming = { jsMs: number; persistenceMs: number };

type LogEntry = { target: InkTarget; update: InkUpdate; origin: "gesture" | "remote" | "undo" };

export function applyInkUpdate(target: InkTarget, current: readonly InkItem[], update: InkUpdate): InkItem[] {
  const next = update.clear ? [] : [...current];
  for (const edit of update.edits) {
    for (const item of edit.items) {
      annotationIdSchema.parse(item.id);
      if (target === "pdf") {
        if (!("anchor" in item) || !ANNOTATION_COLORS.includes(item.color)) throw new Error("Expected a File ink annotation");
        inkAnchorSchema.parse(item.anchor);
      } else {
        if (!("payload" in item) || !validatePayload("stroke", item.payload).ok) throw new Error("Invalid packed ink item");
      }
    }
    const index = edit.replace === undefined ? -1 : next.findIndex(({ id }) => id === edit.replace);
    if (index >= 0) next.splice(index, 1, ...edit.items);
    else next.push(...edit.items);
  }
  if (new Set(next.map(({ id }) => id)).size !== next.length) throw new Error("Duplicate ink item ID");
  return next;
}

export class InkPrototypeStore {
  private readonly items: Record<InkTarget, readonly InkItem[]> = { pdf: [], sheet: [], board: [] };
  private readonly applied = new Set<string>();
  private readonly entries: LogEntry[] = [];
  private readonly history: Record<InkTarget, (readonly InkItem[])[]> = { pdf: [], sheet: [], board: [] };

  read(target: InkTarget): readonly InkItem[] {
    return this.items[target];
  }

  get log(): readonly LogEntry[] {
    return this.entries;
  }

  append(target: InkTarget, update: InkUpdate, origin: LogEntry["origin"]): boolean {
    if (this.applied.has(update.id)) return false;
    if (origin === "gesture") {
      const existing = new Set(this.items[target].map(({ id }) => id));
      if (update.edits.some(({ replace }) => replace !== undefined && !existing.has(replace))) {
        throw new Error("Ink changed while erasing. Retry on the latest drawing.");
      }
    }
    const next = applyInkUpdate(target, this.items[target], update);
    if (origin !== "undo") this.history[target].push(this.items[target]);
    this.items[target] = next;
    this.entries.push({ target, update, origin });
    this.applied.add(update.id);
    return true;
  }

  snapshot(target: InkTarget, id: string): InkUpdate {
    return { id, clear: true, edits: [{ items: this.read(target) }] };
  }

  undo(target: InkTarget, id: string): InkUpdate | undefined {
    const prior = this.history[target].pop();
    if (!prior) return undefined;
    const update = { id, clear: true, edits: [{ items: prior }] };
    this.append(target, update, "undo");
    return update;
  }
}

export function timingSummary(timings: readonly InkTiming[]) {
  const summarize = (key: keyof InkTiming) => {
    const sorted = timings.map((sample) => sample[key]).sort((a, b) => a - b);
    const percentile = (rank: number) => sorted[Math.ceil(sorted.length * rank) - 1] ?? null;
    return { p50: percentile(0.5), p95: percentile(0.95) };
  };
  return { count: timings.length, js: summarize("jsMs"), persistence: summarize("persistenceMs") };
}
