import {
  base64ToBytes,
  strokeBounds,
  transformBounds,
  validatePayload,
  type Affine,
  type Bounds,
  type KnownItemType,
  type ShapePayload,
  type StickyPayload,
  type StrokeError,
  type SurfaceBounds,
  type TextPayload,
  type Validation,
} from "@nibloft/surface";

type Payload = Record<string, unknown>;
type StoredPayload = { payload: Payload; data: Buffer | null; bounds: SurfaceBounds };
export type PayloadProblem = Extract<Validation<never>, { ok: false }> | { ok: false; path: string; code: "invalid_stroke"; strokeError: StrokeError };

export function packedStroke(data: string): { ok: true; value: Packed } | PayloadProblem {
  // Payload validation checks size/form before the codec inspects the decoded bytes.
  const bytes = base64ToBytes(data);
  if (!bytes?.length) return { ok: false, path: "data", message: "Expected padded base64." };
  return inspectStroke(Buffer.from(bytes));
}

type Packed = { data: Buffer; bounds: Bounds };

export function inspectStroke(data: Buffer): { ok: true; value: Packed } | PayloadProblem {
  const result = strokeBounds(data);
  if (!result.ok) return { ok: false, path: "data", code: "invalid_stroke", strokeError: result.error };
  return { ok: true, value: { data, bounds: result.bounds } };
}

export function validatedPayload(type: KnownItemType, payload: Payload, packed?: Packed): { ok: true; value: StoredPayload } | PayloadProblem {
  const checked = validatePayload(type, packed ? { ...payload, data: "AA==" } : payload);
  if (!checked.ok) return checked;
  if (type !== "stroke") return { ok: true, value: { payload, data: null, bounds: objectBounds(type, payload) } };
  const { data, ...metadata } = payload;
  if (!packed) {
    const decoded = packedStroke(data as string);
    if (!decoded.ok) return decoded;
    packed = decoded.value;
  }
  return { ok: true, value: { payload: metadata, data: packed.data, bounds: transformBounds(packed.bounds, metadata.transform as Affine | undefined) } };
}

function objectBounds(type: Exclude<KnownItemType, "stroke">, payload: Payload): SurfaceBounds {
  if (type === "text") {
    const { x, y, text, size, width } = payload as TextPayload;
    let maxWidth = 0;
    let lines = 0;
    for (const part of text.split("\n")) {
      let count = 0;
      for (const scalar of part) count += scalar === "\t" ? 4 : 1;
      const estimate = count * size * 0.6;
      maxWidth = Math.max(maxWidth, estimate);
      lines += width ? Math.max(1, Math.ceil(estimate / width)) : 1;
    }
    return rectangle(x, y, x + (width ?? maxWidth), y + lines * size * 1.2);
  }
  if (type === "sticky") {
    const [x, y, w, h] = (payload as StickyPayload).rect;
    return rectangle(x, y, x + w, y + h);
  }
  const shape = payload as ShapePayload;
  const padding = shape.stroke.width * (shape.shape === "arrow" ? 4 : 0.5);
  if (shape.from && shape.to) {
    const [x1, y1] = shape.from;
    const [x2, y2] = shape.to;
    return rectangle(Math.min(x1, x2) - padding, Math.min(y1, y2) - padding, Math.max(x1, x2) + padding, Math.max(y1, y2) + padding);
  }
  const [x, y, w, h] = shape.rect!;
  return rectangle(x - padding, y - padding, x + w + padding, y + h + padding);
}

const rectangle = (minX: number, minY: number, maxX: number, maxY: number): SurfaceBounds => [
  Math.floor(minX),
  Math.floor(minY),
  Math.ceil(maxX),
  Math.ceil(maxY),
];

export function itemStorageBytes(payload: Payload | null, data: Buffer | null) {
  return payload === null ? 0 : Buffer.byteLength(JSON.stringify(payload)) + (data?.length ?? 0) + 128;
}

export function isMeteredSurfaceItem(type: string) {
  return type !== "text" && type !== "sticky";
}
