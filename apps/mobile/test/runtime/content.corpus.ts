import { annotationInput, distanceToStroke, drawingHeight, drawingStrokes, fileQuoteAttrs } from "../../src/reuse/content";
import {
  base64ToBytes,
  bytesToBase64,
  compareByOrder,
  decodeStroke,
  derivedItemId,
  encodeStroke,
  isStrictBase64,
  keyBetween,
  strokeBounds,
  validateOperation,
  validatePaper,
  validatePayload,
  validateStrokeBytes,
  type Stroke,
} from "../../src/reuse/surface";
import vectors from "../../../../packages/surface/test/fixtures/strokes.json";
import { defineCorpus, fromHex, toHex } from "./suite";

export const contentCorpus = defineCorpus("Content and surface", (test) => {
  test("annotation anchor validation, PencilKit base64 and File quote cleanup", () => {
    const ink = { tool: "pen", color: "#234567", width: 0.02, points: [[0.1, 0.2, 0.5, 10]] };
    const native = { format: "pencilkit", data: "AO+/vQ==" };
    const annotation = { kind: "ink", color: "blue", baseRev: 3, anchor: { v: 1, pages: [{ page: 0 }], strokes: [ink], native } };
    const highlight = { kind: "highlight", color: "yellow", anchor: { v: 1, pages: [{ page: 0, rects: [[0.1, 0.2, 0.3, 0.4]] }], text: { quote: "É雪" } } };
    return [
      annotationInput.parse(annotation),
      annotationInput.parse(highlight),
      annotationInput.safeParse({ ...annotation, anchor: { ...annotation.anchor, native: { ...native, data: "!" } } }).success,
      annotationInput.safeParse({ ...annotation, anchor: { ...annotation.anchor, strokes: [{ ...ink, points: [[-0.1, 0.2]] }] } }).success,
      fileQuoteAttrs({ attachmentId: "file-1", annotationId: "bad", page: -1, quote: "É雪", color: "bad" })?.color ?? null,
    ];
  });

  test(
    "drawing sanitizes stored points and preserves line geometry",
    () => {
      const [stroke] = drawingStrokes([
        { tool: "line", points: [0, 0, "10", 0], color: "unknown", size: 5 },
        { tool: "line", points: [0, Infinity] },
        { tool: "text", points: [0, 0], text: " " },
      ]);
      if (!stroke) throw new Error("Expected a line.");
      return [stroke.points, stroke.color, stroke.size, distanceToStroke(stroke, 4, 3), drawingHeight(99999)];
    },
    [[0, 0, 10, 0], "default", 5, 3, 3000],
  );

  for (const { name, hex, stroke } of vectors) {
    test(
      `canonical ink fixture ${name}`,
      () => {
        const bytes = fromHex(hex);
        const decoded = decodeStroke(bytes);
        const base64Bytes = base64ToBytes(bytesToBase64(bytes));
        if (!base64Bytes) throw new Error("Canonical base64 did not decode.");
        return {
          encoded: toHex(encodeStroke(stroke as Stroke)),
          decoded: decoded.ok ? toHex(encodeStroke(decoded.stroke)) : decoded.error.code,
          base64RoundTrip: toHex(base64Bytes),
          validated: validateStrokeBytes(bytes).ok,
          boundsMatch: JSON.stringify(strokeBounds(bytes)) === JSON.stringify({ ok: true, bounds: strokeBounds(stroke as Stroke) }),
        };
      },
      { encoded: hex, decoded: hex, base64RoundTrip: hex, validated: true, boundsMatch: true },
    );
  }

  test(
    "strict padded base64 and codec UTF-8 validate independently of browser globals",
    () => {
      const valid = ["AA==", "AAA=", "AAAA", "Zg==", "Zm8=", "Zm9v"];
      const invalid = ["AA", "AB==", "AAB=", "AA==\n", "_w==", "AA-A", "====", " AA="];
      const malformedInk = ["4e490100ff02c0af", "4e490100ff03eda080", "4e490100ff04f4908080"];
      return [
        valid.every((data) => isStrictBase64(data) && base64ToBytes(data) !== null),
        invalid.every((data) => !isStrictBase64(data) && base64ToBytes(data) === null),
        malformedInk.map((hex) => {
          const result = decodeStroke(fromHex(hex));
          return result.ok ? null : result.error.code;
        }),
      ];
    },
    [true, true, ["invalid_ink", "invalid_ink", "invalid_ink"]],
  );

  test(
    "fractional order keys, ties and derived item IDs",
    () => {
      const id = "0193a8f3-0a41-7e52-b133-4d8e3f607182";
      const scope = "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60";
      return [
        keyBetween(null, null),
        keyBetween("a0", "a1"),
        keyBetween("a0", "a0V"),
        keyBetween("az", null),
        keyBetween(null, "a0"),
        compareByOrder({ order: "a0", id }, { order: "a0", id: scope }),
        derivedItemId(scope, id),
      ];
    },
    ["a0", "a0V", "a0G", "b00", "Zz", 1, "0caba8eb-271d-832a-8e36-d9246115aafe"],
  );

  test(
    "request validators reject duplicate writes, missing revision, bad UTF-8 and paper",
    () => {
      const id = "0193a8f3-0a41-7e52-b133-4d8e3f607182";
      const scopeId = "0193a8f2-6c1e-7a3b-9f10-2b6c1d4e5f60";
      const create = { op: "create", item: { id, scopeId, type: "stroke", order: "a0", payload: { data: "AA==" } } };
      const operation = { opId: id, incarnation: "a".repeat(32), generation: 1, baseSeq: 0, mutations: [create] };
      const results = [
        validateOperation(operation),
        validateOperation({ ...operation, mutations: [create, create] }),
        validateOperation({ ...operation, mutations: [{ op: "update", id, payload: { data: "BA==" } }] }),
        validatePayload("text", { x: 0, y: -3, text: "雪😀", size: 12, color: "#123abcd0" }),
        validatePayload("text", { x: 0, y: -3, text: "\ud800", size: 12, color: "#123abcd0" }),
        validatePaper({ kind: "grid", margin: 4 }),
      ];
      return results.map((result) => (result.ok ? true : result.path));
    },
    [true, "mutations.1.item.id", "mutations.0.baseRev", true, "text", "margin"],
  );
});
