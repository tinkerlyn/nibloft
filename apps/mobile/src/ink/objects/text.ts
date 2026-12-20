import { keyBetweenLoose } from "../sync/sheets";
import { compareByOrder, keyBetween, PALETTE, SURFACE_LIMITS, validatePayload, type MergePatch, type SurfaceMutation } from "../../reuse/surface";
import type { LocalItem } from "../sync/surface";

/**
 * Text items on a Notebook sheet or a Whiteboard, as the browser makes and changes them
 * (apps/web/src/surface/whiteboard: WhiteboardSurface.tsx, geometry.ts, text.ts), turned into surface operations for the
 * iPad's ink engine (../sync/surface.ts). Pure: each function takes the engine's view (confirmed items with the queued
 * operations applied) and returns the mutations of one gesture. Tested against the browser's own functions in
 * test/ink/text-items.test.ts.
 *
 * A text payload is `{ x, y, text, size, color, width?, align? }` (docs/SURFACE_SYNC.md "Text"): no transform and no
 * rotation. Fields this iPad does not know are never sent and stay as they are (updates are merge patches).
 */

export type Affine = [number, number, number, number, number, number];
export type TextAlign = "left" | "center" | "right";
export type TextPayload = { x: number; y: number; text: string; size: number; color: string; width?: number; align?: TextAlign } & Record<string, unknown>;

/** What the native view or the text popover asks for. `rev` is the revision the person saw when the gesture began. */
export type TextIntent =
  | { type: "create"; id: string; payload: { x: number; y: number; text: string; size: number; color: string; width?: number } }
  /**
   * The end of an editing that began at `rev` with `initial`. `copyId` names the copy kept when someone else changed
   * the text meanwhile; `base` is the payload the editing began from, where the copy goes if the text was deleted.
   */
  | { type: "text"; id: string; rev: number; initial: string; text: string; copyId: string; base?: Record<string, unknown> }
  | { type: "transform"; id: string; m: Affine; scale?: number }
  | { type: "width"; id: string; x: number; width: number }
  | { type: "style"; id: string; color?: string; size?: number }
  | { type: "order"; id: string; where: "front" | "back" }
  | { type: "duplicate"; id: string; newId: string }
  | { type: "delete"; id: string; expectRev?: number; expect?: Expected }
  /** Undo and redo of a change: fields and order set back, only while the item is still at `expectRev` and as `expect`. */
  | { type: "patch"; id: string; patch?: MergePatch; order?: string; expectRev: number; expect?: Expected }
  /** Undo of a delete, or "Add as a copy" from Changes not sent: the saved payload again, under a fresh ID. */
  | { type: "restore"; id: string; scopeId: string; payload: Record<string, unknown>; order?: string; was?: { id: string; rev: number } };

/**
 * What a gesture set (payload fields, `null` for one it removed, and the order): its undo or redo applies only while the
 * text still holds these values. A revision alone can alias: the iPad links the revision it expects an undo to leave
 * before the server applied it, and if that undo is refused the browser's next change gets the same number.
 */
export type Expected = { payload?: Record<string, unknown>; order?: string };

/** Whether the item still holds what `expect` says the gesture left. */
function holds(current: LocalItem, expect: Expected | undefined): boolean {
  if (!expect) return true;
  if (expect.order !== undefined && current.order !== expect.order) return false;
  for (const [key, value] of Object.entries(expect.payload ?? {})) if (JSON.stringify(current.payload[key] ?? null) !== JSON.stringify(value ?? null)) return false;
  return true;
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

/** Why a text gesture was not queued; the message key says it in the person's language. */
export class TextRefused extends Error {
  constructor(
    readonly reason: "too_long" | "too_large" | "invalid" | "gone" | "unknown_type" | "changed",
    readonly key: "ink.textTooLong" | "ink.textTooLarge" | "ink.textInvalid" | "ink.textGone" | "whiteboard.undoDropped",
  ) {
    super(`Text not saved: ${reason}`);
  }
}

/** The browser's rounding of geometry (geometry.ts `round`). */
export const round = (value: number, places = 2) => {
  const k = 10 ** places;
  return Math.round(value * k) / k + 0;
};
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** Whether this iPad draws and edits an item as text: the browser's `isDrawable` for `text`. Anything else stays inert. */
export function isEditableText(item: Pick<LocalItem, "type" | "payload"> | undefined): item is LocalItem & { payload: TextPayload } {
  if (!item || item.type !== "text") return false;
  const p = item.payload;
  return typeof p.x === "number" && typeof p.y === "number" && typeof p.size === "number" && p.size > 0;
}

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

/** Refuses a complete text payload the server would refuse (its own validatePayload: 32 KiB of JSON and more), with the reason people can act on. */
export function checkTextPayload(payload: Record<string, unknown>) {
  if (typeof payload.text === "string" && scalarCount(payload.text) > SURFACE_LIMITS.textChars) throw new TextRefused("too_long", "ink.textTooLong");
  const checked = validatePayload("text", payload);
  if (!checked.ok) throw new TextRefused(checked.code === "too_large" ? "too_large" : "invalid", checked.code === "too_large" ? "ink.textTooLarge" : "ink.textInvalid");
}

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

function applyPatch(payload: Record<string, unknown>, patch: MergePatch): Record<string, unknown> {
  const result: Record<string, unknown> = { ...payload };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete result[key];
    else result[key] = value;
  }
  return result;
}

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
  /** The item the person now works on: a new text, or a kept copy. */
  selected?: string;
};

/**
 * The mutations of one text gesture against the engine's view. Throws `TextRefused` for a payload the server would
 * refuse, before anything is queued. Returns no mutations when nothing changes.
 */
export function textMutations(view: readonly LocalItem[], scopeId: string, intent: TextIntent): TextGesture {
  const scoped = view.filter((item) => item.scopeId === scopeId).sort(compareByOrder);
  if (intent.type === "create" || intent.type === "restore") {
    const payload: Record<string, unknown> = { ...intent.payload };
    if (typeof payload.text === "string") payload.text = cleanText(payload.text);
    if (intent.type === "create") {
      // An empty new text is not made (WhiteboardSurface.tsx `finishEditing`).
      if (typeof payload.text !== "string" || !payload.text.trim()) return { mutations: [] };
      for (const key of ["x", "y", "width"] as const) if (typeof payload[key] === "number") payload[key] = round(payload[key]);
    }
    checkTextPayload(payload);
    const scope = intent.type === "restore" ? intent.scopeId : scopeId;
    if (view.some((item) => item.id === intent.id)) throw new TextRefused("invalid", "ink.textInvalid");
    const order = intent.type === "restore" && intent.order ? intent.order : keyOnTop(scoped);
    return {
      mutations: [{ op: "create", item: { id: intent.id, scopeId: scope, type: "text", order, payload } }],
      inverse: { type: "delete", id: intent.id, expectRev: 1, expect: { payload, order } },
      selected: intent.id,
    };
  }

  const current = scoped.find((item) => item.id === intent.id);
  if (intent.type === "text") {
    const text = cleanText(intent.text);
    if (text === intent.initial) return { mutations: [] };
    const currentText = isEditableText(current) ? current.payload.text : undefined;
    if (text === currentText) return { mutations: [] };
    if (!isEditableText(current) || (current.rev !== intent.rev && currentText !== intent.initial)) {
      // Changed or removed meanwhile (here, in the browser or on another device): theirs stays, and this text is kept
      // beside it as a new item, as the browser does.
      if (!text.trim()) return { mutations: [] };
      const base = isEditableText(current) ? current.payload : isEditableText({ type: "text", payload: intent.base ?? {} }) ? (intent.base as TextPayload) : undefined;
      if (!base) throw new TextRefused("gone", "ink.textGone");
      const copy = { ...base, text, x: base.x + COPY_OFFSET, y: base.y + COPY_OFFSET };
      checkTextPayload(copy);
      const id = intent.copyId;
      const order = keyOnTop(scoped);
      return {
        mutations: [{ op: "create", item: { id, scopeId, type: "text", order, payload: copy } }],
        notice: "whiteboard.textConflict",
        inverse: { type: "delete", id, expectRev: 1, expect: { payload: copy, order } },
        selected: id,
      };
    }
    if (!text.trim()) {
      // Emptied: the text goes (WhiteboardSurface.tsx `finishEditing`).
      return deletion(current);
    }
    const merged = applyPatch(current.payload, { text });
    checkTextPayload(merged);
    return {
      mutations: [{ op: "update", id: current.id, baseRev: current.rev, payload: { text } }],
      inverse: { type: "patch", id: current.id, patch: { text: current.payload.text }, expectRev: current.rev + 1, expect: { payload: { text } } },
      selected: current.id,
    };
  }

  if (!current) throw new TextRefused(intent.type === "patch" || intent.type === "delete" ? "changed" : "gone", intent.type === "patch" || intent.type === "delete" ? "whiteboard.undoDropped" : "ink.textGone");
  if ((intent.type === "patch" || intent.type === "delete") && ((intent.expectRev !== undefined && current.rev !== intent.expectRev) || !holds(current, intent.expect)))
    throw new TextRefused("changed", "whiteboard.undoDropped");
  if (intent.type === "delete") return deletion(current);
  // The iPad never sends payload patches for items it does not draw as text (docs/SURFACE_SYNC.md "Extensibility").
  if (!isEditableText(current)) throw new TextRefused("unknown_type", "ink.textInvalid");
  const payload = current.payload;

  if (intent.type === "order") return reorder(scoped, current, intent.where);
  if (intent.type === "patch") {
    const patch = intent.patch ?? {};
    const changed = Object.fromEntries(Object.entries(patch).filter(([key, value]) => (payload[key] ?? null) !== value)) as MergePatch;
    const order = intent.order !== undefined && intent.order !== current.order ? intent.order : undefined;
    if (!Object.keys(changed).length && order === undefined) return { mutations: [] };
    if (Object.keys(changed).length) checkTextPayload(applyPatch(payload, changed));
    const mutation: SurfaceMutation = { op: "update", id: current.id, baseRev: current.rev };
    if (Object.keys(changed).length) mutation.payload = changed;
    if (order !== undefined) mutation.order = order;
    const expect: Expected = { payload: changed, ...(order !== undefined ? { order } : {}) };
    return { mutations: [mutation], inverse: { type: "patch", id: current.id, ...(order !== undefined ? { order: current.order } : {}), patch: beforeOf(payload, changed), expectRev: current.rev + 1, expect }, selected: current.id };
  }
  if (intent.type === "duplicate") {
    const moved = applyPatch(payload, transformTextPatch(payload, [1, 0, 0, 1, DUPLICATE_OFFSET, DUPLICATE_OFFSET]));
    checkTextPayload(moved);
    const order = keyOnTop(scoped);
    return {
      mutations: [{ op: "create", item: { id: intent.newId, scopeId, type: "text", order, payload: moved } }],
      inverse: { type: "delete", id: intent.newId, expectRev: 1, expect: { payload: moved, order } },
      selected: intent.newId,
    };
  }

  let patch: MergePatch;
  if (intent.type === "transform") patch = transformTextPatch(payload, intent.m, intent.scale);
  else if (intent.type === "width") patch = widthPatch(payload, intent.x, intent.width);
  else {
    patch = {};
    if (intent.color !== undefined && payload.color !== intent.color) patch.color = intent.color;
    if (intent.size !== undefined && payload.size !== intent.size) patch.size = intent.size;
  }
  const changed = Object.fromEntries(Object.entries(patch).filter(([key, value]) => payload[key] !== value)) as MergePatch;
  if (!Object.keys(changed).length) return { mutations: [] };
  checkTextPayload(applyPatch(payload, changed));
  return {
    mutations: [{ op: "update", id: current.id, baseRev: current.rev, payload: changed }],
    inverse: { type: "patch", id: current.id, patch: beforeOf(payload, changed), expectRev: current.rev + 1, expect: { payload: changed } },
    selected: current.id,
  };
}

/** The values a patch replaces, `null` for a field it adds. */
const beforeOf = (payload: Record<string, unknown>, patch: MergePatch) =>
  Object.fromEntries(Object.keys(patch).map((key) => [key, payload[key] === undefined ? null : payload[key]])) as MergePatch;

/** A text deleted; its undo brings the same payload back under a fresh ID (docs/SURFACE_SYNC.md "Undo of an erase"). */
function deletion(current: LocalItem): TextGesture {
  return {
    mutations: [{ op: "delete", id: current.id, baseRev: current.rev }],
    inverse: { type: "restore", id: "", scopeId: current.scopeId, payload: current.payload, order: current.order, was: { id: current.id, rev: current.rev } },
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
    if (where === "front" ? compareByOrder(tied, edge) <= 0 : compareByOrder(tied, edge) >= 0) throw new TextRefused("invalid", "ink.textInvalid");
    order = edge.order;
  }
  return {
    mutations: [{ op: "update", id: current.id, baseRev: current.rev, order }],
    inverse: { type: "patch", id: current.id, order: current.order, expectRev: current.rev + 1, expect: { order } },
    selected: current.id,
  };
}

/** A palette token or colour as `#rrggbbaa` for a theme: the browser's style.ts `resolveSurfaceColor`. */
export function resolveTextColor(color: unknown, dark: boolean): string {
  if (typeof color === "string") {
    if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(color)) return color.length === 7 ? `${color}ff` : color;
    if (Object.hasOwn(PALETTE, color)) return PALETTE[color as keyof typeof PALETTE][dark ? 1 : 0];
  }
  return PALETTE.default[dark ? 1 : 0];
}

/** The texts of one scope as the native view draws them (InkTextLayer.swift `InkTextSpec`), in drawing order. */
export type NativeText = {
  id: string;
  rev: number;
  x: number;
  y: number;
  text: string;
  size: number;
  color: string;
  width?: number;
  align?: TextAlign;
  /** Still to be sent from this iPad. */
  pending: boolean;
};

export function nativeTexts(items: readonly LocalItem[], scopeId: string, dark: boolean, pending: ReadonlySet<string>): NativeText[] {
  const out: NativeText[] = [];
  for (const item of items) {
    if (item.scopeId !== scopeId || !isEditableText(item)) continue;
    const p = item.payload;
    out.push({
      id: item.id,
      rev: item.rev,
      x: p.x,
      y: p.y,
      text: typeof p.text === "string" ? p.text : "",
      size: p.size,
      color: resolveTextColor(p.color, dark),
      ...(typeof p.width === "number" ? { width: p.width } : {}),
      ...(p.align === "center" || p.align === "right" ? { align: p.align } : {}),
      pending: pending.has(item.id),
    });
  }
  return out;
}

/**
 * What the native text layer shows of a scope, as a string that changes only when a text does (its revision, order,
 * or whether it is still queued): a stroke drawn or acknowledged leaves it as it is, so the texts are not sent again.
 */
export function textSignature(items: readonly LocalItem[], scopeId: string, queued: ReadonlySet<string>): string {
  let signature = "";
  for (const item of items)
    if (item.scopeId === scopeId && item.type === "text") signature += `${item.id}:${item.rev}:${item.order}:${queued.has(item.id) ? 1 : 0},`;
  return signature;
}

/**
 * A new or edited text refused before it was queued, as the operation Changes not sent lists (never sent): the
 * create, or the edit of the text at the revision it began at. None for anything else, or an emptied text.
 */
export function refusedTextMutations(intent: TextIntent, scopeId: string): SurfaceMutation[] | undefined {
  if (intent.type === "create") return [{ op: "create", item: { id: intent.id, scopeId, type: "text", order: "a0", payload: intent.payload } }];
  if (intent.type === "text" && intent.text.trim()) return [{ op: "update", id: intent.id, baseRev: intent.rev, payload: { text: intent.text } }];
  return undefined;
}
