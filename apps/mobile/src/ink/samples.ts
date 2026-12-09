import { inkAnchorSchema } from "../reuse/content";
import type { StrokePayload } from "../reuse/surface";
import { uuid } from "expo";
import files from "../../test/fixtures/page-types/file-annotations.json";
import surfaces from "../../test/fixtures/page-types/surfaces.json";
import type { InkItem, InkTarget, InkUpdate } from "./store";

export const samplePages = ["Normal", "Rotated", "Cropped", "Scanned"] as const;
const fileAnchor = inkAnchorSchema.parse(files.batch.body.operations[0]?.body?.anchor);
const sample = surfaces.notebook.fullLastPage.items.find(({ type }) => type === "stroke")?.payload;
if (!sample || !("data" in sample) || typeof sample.data !== "string") throw new Error("The surface fixture has no packed sample");
const packedData = sample.data;

export function fixtureInk(target: InkTarget, page: number, index = 0): InkItem {
  const id = uuid.v4();
  if (target === "pdf") {
    const strokes = fileAnchor.strokes.map((stroke) => ({
      ...stroke,
      points: stroke.points.map((point) => {
        const translated = [...point] as typeof point;
        translated[0] += index * 0.045;
        translated[1] += index * 0.03;
        return translated;
      }),
    }));
    return { id, color: "blue", anchor: { ...fileAnchor, pages: [{ page }], strokes } };
  }
  const x = target === "board" ? -140 : 185;
  const y = target === "board" ? -85 : 260;
  // Reuse the web ink bytes. Only the enclosing transform changes so the tiny
  // fixture is legible on a full sheet and can cross the board's world origin.
  const payload: StrokePayload = { data: packedData, transform: [7, 0, 0, 7, x + 24 * index, y + 34 * index] };
  return { id, payload };
}

export function seedUpdate(target: InkTarget): InkUpdate {
  const items = target === "pdf" ? samplePages.map((_, page) => fixtureInk("pdf", page)) : [fixtureInk(target, 0)];
  return { id: uuid.v4(), clear: true, edits: [{ items }] };
}
