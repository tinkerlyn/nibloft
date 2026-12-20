import { keyBetweenLoose } from "../sync/sheets";
import { applyMergePatch, canonicalJson, compareByOrder, keyBetween, SURFACE_LIMITS, validatePayload, type MergePatch, type SurfaceMutation } from "../../reuse/surface";
import type { LocalItem } from "../sync/surface";
import {
  endPatch,
  noteFill,
  objectKind,
  placedPayload,
  placeholderBox,
  rectBounds,
  resolveSurfaceColor,
  stickyInner,
  stickySize,
  transformObjectPatch,
  type Affine,
  type ShapeStyle,
  type StickyStyle,
  type ObjectKind,
  type Point,
  type Rect,
  type ShapeKind,
} from "./kinds";

/**
 * Texts, sticky notes and shapes on a Notebook sheet or a Whiteboard, as the browser makes and changes them
 * (apps/web/src/surface/whiteboard: WhiteboardSurface.tsx, actions.ts, geometry.ts, text.ts), turned into surface
 * operations for the iPad's ink engine (../sync/surface.ts). Pure: each function takes the engine's view (confirmed
 * items with the queued operations applied) and returns the mutations of one gesture. Tested against the browser's own
 * functions in test/ink/text-items.test.ts and test/ink/board-objects.test.ts. A note's and a shape's own geometry and
 * style rules are in ./kinds.ts.
 *
 * A text payload is `{ x, y, text, size, color, width?, align? }` (docs/SURFACE_SYNC.md "Text"): no transform and no
 * rotation. Fields this iPad does not know are never sent and stay as they are (updates are merge patches).
 */

export type { Affine };
export type TextAlign = "left" | "center" | "right";
export type TextPayload = { x: number; y: number; text: string; size: number; color: string; width?: number; align?: TextAlign } & Record<string, unknown>;

/**
 * What the native view or the style popover asks for. `rev` is the revision the person saw when the gesture began.
 * `kind` of a create is the item type (a text when absent).
 */
export type TextIntent =
  | { type: "create"; id: string; kind?: ObjectKind; payload: Record<string, unknown> }
  /** A note or a shape placed with a tap (`moved` false) or a drag from `start` to `end`, in the tool's style. */
  | { type: "place"; id: string; kind: "sticky" | "shape"; start: Point; end: Point; moved: boolean; style: StickyStyle | ShapeStyle }
  /**
   * The end of an editing of a text or a note that began at `rev` with `initial`. `copyId` names the copy kept when
   * someone else changed it meanwhile; `base` is the payload the editing began from, where the copy goes if it was
   * deleted. `grow`: the height a note needs for its new text (the browser's `stickyFitHeight`), measured by the view.
   */
  | { type: "text"; id: string; rev: number; initial: string; text: string; copyId: string; base?: Record<string, unknown>; grow?: number; kind?: "text" | "sticky" }
  | { type: "transform"; id: string; m: Affine; scale?: number }
  | { type: "width"; id: string; x: number; width: number }
  /** A line's or an arrow's end dragged to `point`. */
  | { type: "end"; id: string; end: "from" | "to"; point: Point }
  /**
   * `color` is a shape's stroke colour; `width` its stroke width; `fill` null removes a fill. `grow`: the height a
   * note needs at its new `size` (the browser's `stickyFitHeight`), measured by the view.
   */
  | { type: "style"; id: string; color?: string; size?: number; width?: number; fill?: string | null; grow?: number }
  | { type: "order"; id: string; where: "front" | "back" }
  | { type: "duplicate"; id: string; newId: string }
  | { type: "delete"; id: string; expectRev?: number; expect?: Expected }
  /** Undo and redo of a change: fields and order set back, only while the item is still at `expectRev` and as `expect`. */
  | { type: "patch"; id: string; patch?: MergePatch; order?: string; expectRev: number; expect?: Expected }
  /** Undo of a delete, or "Add as a copy" from Changes not sent: the saved payload again, under a fresh ID. */
  | { type: "restore"; id: string; scopeId: string; kind?: string; payload: Record<string, unknown>; order?: string; was?: { id: string; rev: number } };

/**
 * What a gesture set (payload fields, `null` for one it removed, and the order): its undo or redo applies only while the
 * text still holds these values. A revision alone can alias: the iPad links the revision it expects an undo to leave
 * before the server applied it, and if that undo is refused the browser's next change gets the same number.
 */
export type Expected = { payload?: Record<string, unknown>; order?: string };

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const same = (a: unknown, b: unknown) => canonicalJson(a ?? null) === canonicalJson(b ?? null);

/** Whether `current` holds `expected`, a merge patch's value: an object only for the keys it names (a shape's `stroke`). */
function holdsValue(current: unknown, expected: unknown): boolean {
  if (isPlain(expected)) return isPlain(current) && Object.entries(expected).every(([key, value]) => holdsValue(current[key], value));
  return same(current, expected);
}

/** Whether the item still holds what `expect` says the gesture left. */
function holds(current: LocalItem, expect: Expected | undefined): boolean {
  if (!expect) return true;
  if (expect.order !== undefined && current.order !== expect.order) return false;
  return Object.entries(expect.payload ?? {}).every(([key, value]) => holdsValue(current.payload[key], value));
}

/** The part of a merge patch that changes something in `payload` (nested objects compared key by key). */
function changesOf(payload: Record<string, unknown>, patch: MergePatch): MergePatch {
  const out: MergePatch = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      if (payload[key] !== undefined) out[key] = null;
    } else if (isPlain(value) && isPlain(payload[key])) {
      const inner = changesOf(payload[key], value as MergePatch);
      if (Object.keys(inner).length) out[key] = inner;
    } else if (!same(payload[key], value)) out[key] = value;
  }
  return out;
}

/** The sizes and colours the browser's text tool offers (style.ts `TEXT_SIZES`, `TEXT_COLORS`). */
export const TEXT_SIZES = [16, 24, 36, 56] as const;
export const TEXT_COLORS = ["default", "blue", "red", "green", "#7c3aedff", "#c2410cff"] as const;
export const DEFAULT_TEXT_STYLE = { color: "default", size: 24 } as const;
/** How far a kept copy sits from the text it was edited from (WhiteboardSurface.tsx `finishEditing`). */
export const COPY_OFFSET = 24;
/** How far Duplicate moves the copy (WhiteboardSurface.tsx `DUPLICATE_OFFSET`). */
export const DUPLICATE_OFFSET = 20;
/** Line boxes are 1.2 × size tall (text.ts `LINE_HEIGHT`). */
export const LINE_HEIGHT = 1.2;

/** Why a gesture was not queued; the message key says it in the person's language. */
export class TextRefused extends Error {
  constructor(
    readonly reason: "too_long" | "too_large" | "invalid" | "gone" | "unknown_type" | "changed",
    readonly key:
      | "ink.textTooLong"
      | "ink.textTooLarge"
      | "ink.textInvalid"
      | "ink.textGone"
      | "ink.objectTooLarge"
      | "ink.objectInvalid"
      | "ink.objectGone"
      | "whiteboard.undoDropped",
  ) {
    super(`Not saved: ${reason}`);
  }
}

/** The refusal of `reason` worded for the kind it concerns: a text's own words, or a note's and a shape's ("this item"). */
export function refused(reason: TextRefused["reason"], kind?: string): TextRefused {
  const text = kind === "text";
  switch (reason) {
    case "too_long":
      return new TextRefused(reason, "ink.textTooLong");
    case "too_large":
      return new TextRefused(reason, text ? "ink.textTooLarge" : "ink.objectTooLarge");
    case "gone":
      return new TextRefused(reason, text ? "ink.textGone" : "ink.objectGone");
    case "changed":
      return new TextRefused(reason, "whiteboard.undoDropped");
    default:
      return new TextRefused(reason, text ? "ink.textInvalid" : "ink.objectInvalid");
  }
}

/** The browser's rounding of geometry (geometry.ts `round`). */
export const round = (value: number, places = 2) => {
  const k = 10 ** places;
  return Math.round(value * k) / k + 0;
};
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Whether this iPad draws and edits an item as text: the browser's `isDrawable` for `text`. */
export function isEditableText(item: Pick<LocalItem, "type" | "payload"> | undefined): item is LocalItem & { payload: TextPayload } {
  return objectKind(item) === "text";
}

/** The kind of an item whose words are edited in place: a text or a note. */
const wordsKind = (item: Pick<LocalItem, "type" | "payload"> | undefined) => {
  const kind = objectKind(item);
  return kind === "text" || kind === "sticky" ? kind : undefined;
};

/**
 * Text as the contract accepts it (text.ts `cleanText` without its cut): LF line ends, TAB kept, other control
 * characters dropped, unpaired surrogates replaced. Never shortened: a text over the limit is refused, so that what was
 * typed is never cut silently.
 */
export function cleanText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}

export const scalarCount = (text: string) => {
  let n = 0;
  for (const _ of text) n++;
  return n;
};

/**
 * Refuses a complete payload of `kind` the server would refuse (its own validatePayload: 32 KiB of JSON, the fields and
 * their ranges), with the reason people can act on.
 */
export function checkPayload(kind: ObjectKind, payload: Record<string, unknown>) {
  if (typeof payload.text === "string" && scalarCount(payload.text) > SURFACE_LIMITS.textChars) throw refused("too_long", kind);
  const checked = validatePayload(kind, payload);
  if (!checked.ok) throw refused(checked.code === "too_large" ? "too_large" : "invalid", kind);
}

export const checkTextPayload = (payload: Record<string, unknown>) => checkPayload("text", payload);

/**
 * The patch that moves or scales a text by `m` (scale and translation), exactly as the browser's
 * geometry.ts `transformPatch` for `text`: `scale` set (a corner handle) also scales the size and the width.
 */
export function transformTextPatch(payload: TextPayload, m: Affine, scale?: number): MergePatch {
  const x = m[0] * payload.x + m[2] * payload.y + m[4];
  const y = m[1] * payload.x + m[3] * payload.y + m[5];
  const patch: MergePatch = { x, y };
  if (scale !== undefined) {
    patch.size = round(clamp(payload.size * scale, 1, 1000));
    if (typeof payload.width === "number") patch.width = round(clamp(payload.width * scale, 1, 100_000));
  }
  return patch;
}

/** A side handle: the box's new left edge and width (WhiteboardSurface.tsx `resizePatch`, mode `textWidth`). */
export function widthPatch(payload: TextPayload, x: number, width: number): MergePatch {
  return { x: round(x), width: round(Math.max(payload.size, width)) };
}

/** The patch of any kind's move or resize: geometry.ts `transformPatch`. */
function transformPatch(kind: ObjectKind, payload: Record<string, unknown>, m: Affine, scale?: number): MergePatch {
  return kind === "text" ? transformTextPatch(payload as TextPayload, m, scale) : transformObjectPatch(kind, payload, m, scale);
}

/** The payload with a merge patch applied, nested objects (a shape's `stroke`) merged as the server merges them. */
const applyPatch = (payload: Record<string, unknown>, patch: MergePatch) => applyMergePatch(payload as never, patch) as Record<string, unknown>;

/**
 * A key above `key`, as the browser's order.ts `keyAfter` (../sync/sheets.ts `keyBetweenLoose`): a key the generator
 * did not make (another client's, such as "z") still gets one above it. Undefined when none fits in 64 characters.
 */
function keyAfter(key: string | null): string | undefined {
  try {
    const next = keyBetweenLoose(key, null);
    return next.length <= 64 ? next : undefined;
  } catch {
    return undefined;
  }
}

/** The order key above everything in the scope, the iPad's own queued items included (actions.ts `keysOnTop`). */
function keyOnTop(scoped: readonly LocalItem[]): string {
  const top = scoped.at(-1)?.order ?? null;
  // Past 64 characters the protocol lets a client share the adjacent key and use the fresh ID as the tie-break.
  return keyAfter(top) ?? top ?? "a0";
}

export type TextGesture = {
  mutations: SurfaceMutation[];
  /** Shown once the gesture is journalled (a kept copy). */
  notice?: "whiteboard.textConflict";
  /** The intent that takes the gesture back (`TextHistory`), when there is one. */
  inverse?: TextIntent;
  /** The item the person now works on: a new item, or a kept copy. */
  selected?: string;
  /** The new item opens for typing at once (a note just placed, as in the browser). */
  edit?: boolean;
};

/** A new item on top of the scope, and its undo. */
function creation(view: readonly LocalItem[], scoped: readonly LocalItem[], scopeId: string, id: string, kind: ObjectKind, payload: Record<string, unknown>, order?: string): TextGesture {
  checkPayload(kind, payload);
  if (view.some((item) => item.id === id)) throw refused("invalid", kind);
  const at = order ?? keyOnTop(scoped);
  return {
    mutations: [{ op: "create", item: { id, scopeId, type: kind, order: at, payload } }],
    inverse: { type: "delete", id, expectRev: 1, expect: { payload, order: at } },
    selected: id,
  };
}

const isKind = (kind: unknown): kind is ObjectKind => kind === "text" || kind === "sticky" || kind === "shape";
const roundPoint = (p: unknown) => (Array.isArray(p) ? p.map((v) => (typeof v === "number" ? round(v) : v)) : p);

/**
 * The mutations of one gesture on a text, a note or a shape against the engine's view. Throws `TextRefused` for a
 * payload the server would refuse, before anything is queued. Returns no mutations when nothing changes.
 */
export function textMutations(view: readonly LocalItem[], scopeId: string, intent: TextIntent): TextGesture {
  const scoped = view.filter((item) => item.scopeId === scopeId).sort(compareByOrder);
  if (intent.type === "place") {
    const payload = placedPayload(intent.kind, intent.start, intent.end, intent.moved, intent.style);
    return { ...creation(view, scoped, scopeId, intent.id, intent.kind, payload), ...(intent.kind === "sticky" ? { edit: true } : {}) };
  }
  if (intent.type === "create" || intent.type === "restore") {
    const kind = intent.kind ?? "text";
    // Only the kinds this iPad makes come back: an item it cannot draw is never deleted here, so never restored.
    if (!isKind(kind)) throw refused("unknown_type", kind);
    const payload: Record<string, unknown> = { ...intent.payload };
    if (typeof payload.text === "string") payload.text = cleanText(payload.text);
    if (intent.type === "create") {
      // An empty new text is not made (WhiteboardSurface.tsx `finishEditing`); an empty note is.
      if (kind === "text" && (typeof payload.text !== "string" || !payload.text.trim())) return { mutations: [] };
      for (const key of ["x", "y", "width"] as const) if (typeof payload[key] === "number") payload[key] = round(payload[key]);
      for (const key of ["rect", "from", "to"] as const) if (payload[key] !== undefined) payload[key] = roundPoint(payload[key]);
    }
    const scope = intent.type === "restore" ? intent.scopeId : scopeId;
    return creation(view, scoped, scope, intent.id, kind, payload, intent.type === "restore" && intent.order ? intent.order : undefined);
  }

  const current = scoped.find((item) => item.id === intent.id);
  if (intent.type === "text") {
    const text = cleanText(intent.text);
    if (text === intent.initial) return { mutations: [] };
    const editing = wordsKind(current);
    const currentText = editing && typeof current!.payload.text === "string" ? current!.payload.text : undefined;
    if (text === currentText) return { mutations: [] };
    if (!editing || (current!.rev !== intent.rev && currentText !== intent.initial)) {
      // Changed or removed meanwhile (here, in the browser or on another device): theirs stays, and these words are
      // kept beside it as a new item, as the browser does.
      if (!text.trim()) return { mutations: [] };
      const kind = editing ?? intent.kind ?? "text";
      const base = editing ? current!.payload : intent.base && wordsKind({ type: kind, payload: intent.base }) ? intent.base : undefined;
      if (!base) throw refused("gone", kind);
      const copy =
        kind === "sticky"
          ? { ...base, text, rect: [(base.rect as Rect)[0] + COPY_OFFSET, (base.rect as Rect)[1] + COPY_OFFSET, (base.rect as Rect)[2], (base.rect as Rect)[3]] }
          : { ...base, text, x: (base.x as number) + COPY_OFFSET, y: (base.y as number) + COPY_OFFSET };
      return { ...creation(view, scoped, scopeId, intent.copyId, kind, copy), notice: "whiteboard.textConflict" };
    }
    const item = current!;
    // Emptied: a text goes, a note stays empty (WhiteboardSurface.tsx `finishEditing`).
    if (editing === "text" && !text.trim()) return deletion(item);
    const patch: MergePatch = { text };
    const rect = item.payload.rect as Rect | undefined;
    if (editing === "sticky" && rect && intent.grow !== undefined && intent.grow > rect[3]) patch.rect = [rect[0], rect[1], rect[2], round(Math.min(100_000, intent.grow))];
    return update(item, editing, patch);
  }

  if (!current) throw refused(intent.type === "patch" || intent.type === "delete" ? "changed" : "gone");
  if ((intent.type === "patch" || intent.type === "delete") && ((intent.expectRev !== undefined && current.rev !== intent.expectRev) || !holds(current, intent.expect)))
    throw refused("changed");
  // The iPad never changes items it does not draw (docs/SURFACE_SYNC.md "Extensibility"): a newer kind stays as it is.
  const kind = objectKind(current);
  if (!kind) throw refused("unknown_type", current.type);
  if (intent.type === "delete") return deletion(current);
  const payload = current.payload;

  if (intent.type === "order") return reorder(scoped, current, intent.where);
  if (intent.type === "patch") {
    const changed = changesOf(payload, intent.patch ?? {});
    const order = intent.order !== undefined && intent.order !== current.order ? intent.order : undefined;
    if (!Object.keys(changed).length && order === undefined) return { mutations: [] };
    if (Object.keys(changed).length) checkPayload(kind, applyPatch(payload, changed));
    const mutation: SurfaceMutation = { op: "update", id: current.id, baseRev: current.rev };
    if (Object.keys(changed).length) mutation.payload = changed;
    if (order !== undefined) mutation.order = order;
    const expect: Expected = { payload: changed, ...(order !== undefined ? { order } : {}) };
    return { mutations: [mutation], inverse: { type: "patch", id: current.id, ...(order !== undefined ? { order: current.order } : {}), patch: beforeOf(payload, changed), expectRev: current.rev + 1, expect }, selected: current.id };
  }
  if (intent.type === "duplicate") {
    // actions.ts `duplicateItems`: the payload with the moved geometry laid over it.
    const moved = { ...payload, ...transformPatch(kind, payload, [1, 0, 0, 1, DUPLICATE_OFFSET, DUPLICATE_OFFSET]) };
    return creation(view, scoped, scopeId, intent.newId, kind, moved);
  }

  let patch: MergePatch;
  if (intent.type === "transform") patch = transformPatch(kind, payload, intent.m, intent.scale);
  else if (intent.type === "width") {
    if (kind !== "text") throw refused("invalid", kind);
    patch = widthPatch(payload as TextPayload, intent.x, intent.width);
  } else if (intent.type === "end") {
    if (kind !== "shape" || (payload.shape !== "line" && payload.shape !== "arrow")) throw refused("invalid", kind);
    patch = endPatch(intent.end, intent.point);
  } else patch = stylePatch(kind, payload, intent);
  return update(current, kind, patch);
}

/** A restyle as the browser's WhiteboardSurface.tsx `restyle` makes it for each kind. */
function stylePatch(kind: ObjectKind, p: Record<string, unknown>, change: Extract<TextIntent, { type: "style" }>): MergePatch {
  const patch: MergePatch = {};
  if (kind === "text" || kind === "sticky") {
    if (change.color !== undefined && p.color !== change.color) patch.color = change.color;
    const size = kind === "sticky" ? stickySize(p) : p.size;
    if (change.size !== undefined && size !== change.size) {
      patch.size = change.size;
      // As in the browser, a note grows to fit its words at the new size, in the same change (never shrinks).
      const rect = p.rect as [number, number, number, number] | undefined;
      if (kind === "sticky" && Array.isArray(rect) && change.grow !== undefined && change.grow > rect[3])
        patch.rect = [rect[0], rect[1], rect[2], round(Math.min(100_000, change.grow))];
    }
    return patch;
  }
  const stroke = (p.stroke ?? {}) as { color?: unknown; width?: unknown };
  const strokePatch: MergePatch = {};
  if (change.color !== undefined && stroke.color !== change.color) strokePatch.color = change.color;
  if (change.width !== undefined && stroke.width !== change.width) strokePatch.width = change.width;
  if (Object.keys(strokePatch).length) patch.stroke = strokePatch;
  if (change.fill !== undefined && (p.shape === "rect" || p.shape === "ellipse") && (p.fill ?? null) !== change.fill) patch.fill = change.fill;
  return patch;
}

/** One update of an item, its undo set back to what it replaced while the item still holds what it set. */
function update(current: LocalItem, kind: ObjectKind, patch: MergePatch): TextGesture {
  const changed = changesOf(current.payload, patch);
  if (!Object.keys(changed).length) return { mutations: [] };
  checkPayload(kind, applyPatch(current.payload, changed));
  return {
    mutations: [{ op: "update", id: current.id, baseRev: current.rev, payload: changed }],
    inverse: { type: "patch", id: current.id, patch: beforeOf(current.payload, changed), expectRev: current.rev + 1, expect: { payload: changed } },
    selected: current.id,
  };
}

/** The values a patch replaces, `null` for a field it adds; nested objects field by field. */
function beforeOf(payload: Record<string, unknown>, patch: MergePatch): MergePatch {
  return Object.fromEntries(
    Object.entries(patch).map(([key, value]) => {
      const was = payload[key];
      if (isPlain(value) && isPlain(was)) return [key, beforeOf(was, value as MergePatch)];
      return [key, was === undefined ? null : was];
    }),
  ) as MergePatch;
}

/** An item deleted; its undo brings the same payload back under a fresh ID (docs/SURFACE_SYNC.md "Undo of an erase"). */
function deletion(current: LocalItem): TextGesture {
  return {
    mutations: [{ op: "delete", id: current.id, baseRev: current.rev }],
    inverse: { type: "restore", id: "", scopeId: current.scopeId, kind: current.type, payload: current.payload, order: current.order, was: { id: current.id, rev: current.rev } },
  };
}

function reorder(scoped: readonly LocalItem[], current: LocalItem, where: "front" | "back"): TextGesture {
  const others = scoped.filter((item) => item.id !== current.id);
  if (!others.length) return { mutations: [] };
  const edge = where === "front" ? others.at(-1)! : others[0]!;
  const beyond = where === "front" ? compareByOrder(current, edge) > 0 : compareByOrder(current, edge) < 0;
  if (beyond) return { mutations: [] };
  let order: string | null = null;
  if (where === "front") order = keyAfter(edge.order) ?? null;
  else
    try {
      order = keyBetween(null, edge.order);
    } catch {
      order = null;
    }
  if (!order || order.length > 64) {
    // A foreign key can be valid on the wire without being extensible: share the edge's key when the ID tie-break places it.
    const tied = { id: current.id, order: edge.order };
    if (where === "front" ? compareByOrder(tied, edge) <= 0 : compareByOrder(tied, edge) >= 0) throw refused("invalid", current.type);
    order = edge.order;
  }
  return {
    mutations: [{ op: "update", id: current.id, baseRev: current.rev, order }],
    inverse: { type: "patch", id: current.id, order: current.order, expectRev: current.rev + 1, expect: { order } },
    selected: current.id,
  };
}

/** A palette token or colour as `#rrggbbaa` for a theme: the browser's style.ts `resolveSurfaceColor`. */
export const resolveTextColor = resolveSurfaceColor;

/**
 * The items of one scope as the native layer draws them (InkTextLayer.swift `InkTextSpec`), in drawing order. Every
 * entry carries a text's fields (`x`, `y`, `text`, `size`, `color`), for a note those of its words inside the padding;
 * a note adds its box and opaque fill, a shape its geometry and stroke, and an item this iPad cannot draw is `other`:
 * a quiet placeholder over the box its payload names, never edited.
 */
export type NativeText = {
  id: string;
  rev: number;
  kind: ObjectKind | "other";
  x: number;
  y: number;
  text: string;
  size: number;
  color: string;
  width?: number;
  align?: TextAlign;
  /** A note's box; a rectangle's or an ellipse's. */
  rect?: Rect;
  /** A note's opaque colour, a closed shape's fill. */
  fill?: string;
  shape?: ShapeKind;
  from?: Point;
  to?: Point;
  heads?: "end" | "both";
  strokeWidth?: number;
  /** An item this iPad cannot draw: the box (left, top, right, bottom) its placeholder covers. */
  bounds?: [number, number, number, number];
  /** Still to be sent from this iPad. */
  pending: boolean;
};

export function nativeTexts(items: readonly LocalItem[], scopeId: string, dark: boolean, pending: ReadonlySet<string>): NativeText[] {
  const out: NativeText[] = [];
  for (const item of items) {
    if (item.scopeId !== scopeId || item.type === "stroke") continue;
    const p = item.payload;
    const base = { id: item.id, rev: item.rev, text: typeof p.text === "string" ? p.text : "", pending: pending.has(item.id) };
    const kind = objectKind(item);
    if (kind === "text") {
      out.push({
        ...base,
        kind,
        x: p.x as number,
        y: p.y as number,
        size: p.size as number,
        color: resolveSurfaceColor(p.color, dark),
        ...(typeof p.width === "number" ? { width: p.width } : {}),
        ...(p.align === "center" || p.align === "right" ? { align: p.align } : {}),
      });
    } else if (kind === "sticky") {
      const size = stickySize(p);
      const rect = p.rect as Rect;
      const [x0, y0] = rectBounds(rect);
      const box: Rect = [x0, y0, Math.abs(rect[2]), Math.abs(rect[3])];
      const inner = stickyInner(box, size);
      out.push({ ...base, kind, x: inner[0], y: inner[1], width: Math.max(1, inner[2]), size, color: resolveSurfaceColor("default", dark), rect: box, fill: noteFill(p.color, dark) });
    } else if (kind === "shape") {
      const stroke = (p.stroke ?? {}) as { color?: unknown; width?: unknown };
      const shape = p.shape as ShapeKind;
      const geometry =
        shape === "line" || shape === "arrow"
          ? { from: p.from as Point, to: p.to as Point, ...(shape === "arrow" ? { heads: p.heads === "both" ? ("both" as const) : ("end" as const) } : {}) }
          : { rect: p.rect as Rect, ...(p.fill !== undefined && p.fill !== null ? { fill: resolveSurfaceColor(p.fill, dark) } : {}) };
      out.push({
        ...base,
        kind,
        text: "",
        x: 0,
        y: 0,
        size: 0,
        color: resolveSurfaceColor(stroke.color, dark),
        shape,
        strokeWidth: typeof stroke.width === "number" && stroke.width > 0 ? stroke.width : 1,
        ...geometry,
      });
    } else {
      const bounds = placeholderBox(p);
      if (!bounds) continue;
      out.push({ ...base, kind: "other", text: "", x: bounds[0], y: bounds[1], size: 0, color: resolveSurfaceColor("default", dark), bounds });
    }
  }
  return out;
}

/**
 * What the native layer shows of a scope, as a string that changes only when one of its items does (its revision,
 * order, or whether it is still queued): a stroke drawn or acknowledged leaves it as it is, so the items are not sent
 * again.
 */
export function textSignature(items: readonly LocalItem[], scopeId: string, queued: ReadonlySet<string>): string {
  let signature = "";
  for (const item of items)
    if (item.scopeId === scopeId && item.type !== "stroke") signature += `${item.id}:${item.rev}:${item.order}:${queued.has(item.id) ? 1 : 0},`;
  return signature;
}

/**
 * A new or edited item refused before it was queued, as the operation Changes not sent lists (never sent): the create
 * (a placed note or shape with its whole payload), or the edit of the words at the revision it began at. None for
 * anything else, or an emptied text.
 */
export function refusedTextMutations(intent: TextIntent, scopeId: string): SurfaceMutation[] | undefined {
  if (intent.type === "create") return [{ op: "create", item: { id: intent.id, scopeId, type: intent.kind ?? "text", order: "a0", payload: intent.payload } }];
  if (intent.type === "place") {
    const payload = placedPayload(intent.kind, intent.start, intent.end, intent.moved, intent.style);
    return [{ op: "create", item: { id: intent.id, scopeId, type: intent.kind, order: "a0", payload } }];
  }
  if (intent.type === "text" && (intent.text.trim() || intent.kind === "sticky")) return [{ op: "update", id: intent.id, baseRev: intent.rev, payload: { text: intent.text } }];
  return undefined;
}
