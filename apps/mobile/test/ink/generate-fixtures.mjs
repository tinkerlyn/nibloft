import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { encodeStroke, simplifyPoints, strokeBounds, strokeToOutline } from "../../src/reuse/surface.ts";
import { toShown } from "../../../web/src/reader/geometry.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
export const destination = new URL("../../modules/study-ink/ios/Resources/InkChecks.json", import.meta.url);

function fileAnchors(value) {
  if (!value || typeof value !== "object") return [];
  if (value.v === 1 && Array.isArray(value.strokes)) return [value];
  return Object.values(value).flatMap(fileAnchors);
}

export function fixtures() {
  const source = JSON.parse(read("../../../../packages/surface/test/fixtures/strokes.json"));
  const docs = read("../../../../docs/INK_FORMAT.md").split("## Golden vectors")[1];
  const documented = Array.from(docs.matchAll(/^### ([^\n]+)\n\n`([\da-f]+)`\n\n```json\n([\s\S]+?)\n```/gm), ([, name, hex, stroke]) => ({
    name,
    hex,
    stroke: JSON.parse(stroke),
  }));
  const golden = source.map(({ name, hex, stroke }) => {
    const encoded = Buffer.from(encodeStroke(stroke)).toString("hex");
    const match = documented.find((vector) => vector.name === name);
    if (encoded !== hex || match?.hex !== hex || JSON.stringify(match.stroke) !== JSON.stringify(stroke)) {
      throw new Error(`Packed vector differs from docs or codec: ${name}`);
    }
    return { name, hex, stroke };
  });
  if (golden.length !== documented.length) throw new Error("Golden stroke count differs from the docs");
  const invalid = Array.from(
    read("../../../../packages/surface/test/codec.test.ts").matchAll(/^ {4}\["([^"]+)", "([\da-f]+)", "([a-z_]+)"\],$/gm),
    ([, name, hex]) => ({ name, hex }),
  );
  const inputs = Array.from({ length: 60 }, (_, index) => ({ x: index * 1.83, y: Math.sin(index / 7) * 8, w: 2 + index / 60, dt: 8 * index }));
  const simplify = { inputs, tolerance: 0.21, expected: simplifyPoints(inputs, 0.21) };
  const visual = {
    ink: "pen",
    color: "default",
    width: 14,
    blend: "normal",
    t0: 1700000000123,
    points: Array.from({ length: 30 }, (_, index) => ({
      x: 32 + index * 6,
      y: Math.round((61 + Math.sin(index / 7) * 18) * 10) / 10,
      w: Math.round((13 + Math.cos(index / 7) * 3) * 20) / 20,
      dt: index * 8,
      force: 166,
      altitude: 230,
      azimuth: 20,
    })),
  };
  const anchors = fileAnchors(JSON.parse(read("../fixtures/page-types/file-annotations.json")));
  const surfaces = JSON.parse(read("../fixtures/page-types/surfaces.json"));
  const packedPayloads = [...surfaces.notebook.fullFirstPage.items, ...surfaces.notebook.fullLastPage.items, ...surfaces.board.items.items]
    .filter((item) => item.type === "stroke")
    .map(({ payload }) => payload);
  const point = [0.23, 0.38];
  return {
    golden,
    invalid,
    anchors,
    packedPayloads,
    simplify,
    pdf: [0, 90, 180, 270].map((rotation) => ({ rotation, point, shown: toShown(point, rotation) })),
    visual: { stroke: visual, bounds: strokeBounds(visual), rings: strokeToOutline(visual, { tolerance: 0.25 }) },
  };
}

export function fixtureText() {
  // One line per field keeps the generated resource easy to regenerate and review.
  const fields = Object.entries(fixtures()).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  return `{\n${fields.join(",\n")}\n}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) writeFileSync(destination, fixtureText());
