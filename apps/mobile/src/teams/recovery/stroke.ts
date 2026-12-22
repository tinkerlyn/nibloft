import { annotationColor, type AnnotationColor } from "../../design/tokens";
import { inkAnchorSchema } from "../../reuse/content";
import { base64ToBytes, decodeStroke, outlineToSvgPath, resolveStrokeColor, strokeBounds, strokeToOutline, type Stroke } from "../../reuse/surface";
import { recoveryUnavailable } from "./client";

function svgFor(stroke: Stroke, opacity: number) {
  const { minX, minY, maxX, maxY } = strokeBounds(stroke);
  const local = { ...stroke, points: stroke.points.map((point) => ({ ...point, x: point.x - minX, y: point.y - minY })) };
  const path = outlineToSvgPath(strokeToOutline(local));
  const color = resolveStrokeColor(stroke.color, false);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${maxX - minX} ${maxY - minY}"><path fill="${color}" opacity="${opacity}" d="${path}"/></svg>`;
}

export function isolatedSurfaceStroke(payload: unknown) {
  const packed = payload as { data?: unknown } | null;
  if (!packed || Object.keys(packed).length !== 1 || typeof packed.data !== "string") return;
  const bytes = base64ToBytes(packed.data);
  const result = bytes && decodeStroke(bytes);
  if (result && result.ok && result.stroke.group === undefined && ["pen", "highlighter"].includes(result.stroke.ink)) return result.stroke;
}

export function recoverySvg(kind: "surface" | "file", payload: string, itemId: string, scope: string | null) {
  if (kind === "surface") {
    const operations = JSON.parse(payload);
    const operation = Array.isArray(operations) && operations.length === 1 ? operations[0] : undefined;
    const item = operation?.item;
    if (operation?.op !== "create" || item?.type !== "stroke" || item.id !== itemId || item.scopeId !== scope) throw recoveryUnavailable();
    const stroke = isolatedSurfaceStroke(item.payload);
    if (!stroke) throw recoveryUnavailable();
    return svgFor(stroke, 1);
  }
  const value = JSON.parse(payload);
  const anchor = inkAnchorSchema.safeParse(value?.anchor);
  if (value?.kind !== "ink" || !anchor.success || anchor.data.strokes.length !== 1) throw recoveryUnavailable();
  const ink = anchor.data.strokes[0]!;
  const color = ink.color.startsWith("#") ? ink.color : annotationColor[ink.color as AnnotationColor]!;
  // Normalized PDF coordinates are converted to a standalone drawing. Neither the PencilKit
  // archive nor the original PDF, page geometry, annotation or color labels cross this boundary.
  const width = ink.width * 1000;
  const highlighter = ink.tool === "highlighter";
  return svgFor(
    {
      ink: ink.tool,
      width,
      blend: highlighter ? "multiply" : "normal",
      color: color as Stroke["color"],
      t0: 0,
      points: ink.points.map(([x, y, pressure, time]) => ({
        x: x * 1000,
        y: y * 1000,
        w: highlighter ? width : width * (0.5 + (pressure ?? 0.5)),
        dt: time ?? 0,
      })),
    },
    highlighter ? 0.4 : 1,
  );
}
