import { base64ToBytes, SURFACE_LIMITS, validatePayload, validateStrokeBytes } from "@nibloft/surface";
import { compareByOrder } from "../order";
import type { Bounds, SurfaceItem, SurfacePayload, TextPayload } from "../types";
import { canTransform, transformPatch, translation, unionAll } from "./geometry";
import { TEXT_SIZES } from "./style";
import { isBoardItemType } from "./write";
import { cleanText, fitPayloadText, type Measure } from "./text";

/**
 * Copy and paste of board items, within a board and between boards of the same app: the items' types and payloads
 * (no ids, no order keys) as JSON under a type of our own, the same JSON in an attribute of the HTML flavour for
 * browsers that drop unknown types, and their text as plain text for other apps. Pasting plain text makes a text box.
 */

export const CLIP_TYPE = "application/x-nibloft-board+json";
const MARKER = "nibloft-board";

export interface Clip {
  items: { type: string; payload: SurfacePayload }[];
  /** The box the copied items covered, for placing them. */
  box: Bounds;
}

export function makeClip(items: readonly SurfaceItem[], boxOf: (item: SurfaceItem) => Bounds): Clip | null {
  const copied = [...items].filter(canTransform).sort(compareByOrder);
  const box = unionAll(copied.map(boxOf));
  if (!copied.length || !box) return null;
  return { items: copied.map((i) => ({ type: i.type, payload: i.payload })), box };
}

export const clipJson = (clip: Clip) => JSON.stringify({ [MARKER]: 1, ...clip });

/** The plain text of the copied items: their texts in reading order (top to bottom, then left to right). */
export function clipText(items: readonly SurfaceItem[], boxOf: (item: SurfaceItem) => Bounds): string {
  return items
    .filter((i) => (i.type === "text" || i.type === "sticky") && typeof (i.payload as { text?: unknown }).text === "string")
    .map((i) => ({ text: (i.payload as { text: string }).text, box: boxOf(i) }))
    .sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0])
    .map((i) => i.text)
    .join("\n\n");
}

const escapeAttribute = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const escapeText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const clipHtml = (clip: Clip, text: string) =>
  `<div data-${MARKER}="${escapeAttribute(clipJson(clip))}">${escapeText(text).replace(/\n/g, "<br>")}</div>`;

const isBounds = (b: unknown): b is Bounds =>
  Array.isArray(b) && b.length === 4 && b.every((v) => typeof v === "number" && Number.isFinite(v)) && b[0] <= b[2] && b[1] <= b[3];

/** A clip from pasted JSON (ours, from any board of this app), or null. */
export function parseClip(json: string | null | undefined): Clip | null {
  if (!json || json.length > SURFACE_LIMITS.requestBytes) return null;
  try {
    const value = JSON.parse(json) as Record<string, unknown>;
    if (!value || value[MARKER] !== 1 || !Array.isArray(value.items) || !isBounds(value.box)) return null;
    const items = (value.items as Clip["items"]).filter((i) => {
      if (!i || !isBoardItemType(i.type) || !validatePayload(i.type, i.payload).ok) return false;
      if (i.type !== "stroke") return true;
      const bytes = base64ToBytes((i.payload as { data: string }).data);
      return !!bytes && validateStrokeBytes(bytes).ok;
    });
    return items.length ? { items, box: value.box } : null;
  } catch {
    return null;
  }
}

/** Our clip inside pasted HTML (the attribute `clipHtml` writes). */
export function clipFromHtml(html: string | null | undefined): Clip | null {
  if (!html || !html.includes(`data-${MARKER}`)) return null;
  const fragment = document.createElement("template");
  fragment.innerHTML = html;
  return parseClip(fragment.content.querySelector(`[data-${MARKER}]`)?.getAttribute(`data-${MARKER}`));
}

/** The pasted items, moved so that the centre of what was copied lands on (x, y). */
export function placeClip(clip: Clip, x: number, y: number): { type: string; payload: SurfacePayload }[] {
  const m = translation(Math.round(x - (clip.box[0] + clip.box[2]) / 2), Math.round(y - (clip.box[1] + clip.box[3]) / 2));
  const out: { type: string; payload: SurfacePayload }[] = [];
  for (const { type, payload } of clip.items) {
    const probe = { id: "", scopeId: "", type, order: "a0", rev: 1, payload, bounds: [0, 0, 0, 0], createdAt: "", updatedAt: "" } as SurfaceItem;
    const patch = transformPatch(probe, m);
    if (patch) out.push({ type, payload: { ...(payload as Record<string, unknown>), ...patch } as SurfacePayload });
  }
  return out;
}

/** Longest line, in ink units, that a pasted text box keeps on one line before it gets a wrapping width. */
export const PASTE_WRAP = 600;

/**
 * A text box for pasted plain text, centred on (x, y): the default text size, wrapping at 600 units when a line is
 * longer than that. Text beyond the contract's 10,000 characters is cut; refused control characters are dropped.
 */
export function textFromPaste(text: string, x: number, y: number, measure: Measure, style: { color: string; size?: number }): TextPayload | null {
  const clean = cleanText(text).replace(/\s+$/, "");
  if (!clean.trim()) return null;
  const size = style.size ?? TEXT_SIZES[1];
  const longest = Math.max(...clean.split("\n").map((l) => measure(l.replace(/\t/g, "    "), size)));
  const width = longest > PASTE_WRAP ? PASTE_WRAP : undefined;
  const lines = clean.split("\n").length;
  const w = width ?? longest;
  const payload: TextPayload = { x: Math.round(x - w / 2), y: Math.round(y - (lines * size * 1.2) / 2), text: clean, size, color: style.color };
  if (width) payload.width = width;
  return fitPayloadText(payload, clean);
}
