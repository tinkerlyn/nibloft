import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { inkAnchorSchema } from "../../src/reuse/content";
import { validatePayload } from "../../src/reuse/surface";
import fixture from "../../modules/study-ink/ios/Resources/InkChecks.json";
// @ts-expect-error The Node fixture generator is a plain ESM script.
import { destination, fixtureText } from "./generate-fixtures.mjs";

describe("StudyInk native fixtures", () => {
  it("match the published packed vectors, web output, and F00 captures", () => {
    expect(readFileSync(destination, "utf8")).toBe(fixtureText());
    expect(fixture.golden).toHaveLength(7);
    expect(fixture.invalid.length).toBeGreaterThan(12);
    expect(fixture.anchors.length).toBeGreaterThan(0);
    expect(fixture.packedPayloads.length).toBeGreaterThan(0);
  });

  it("uses the same validation as the web and accepts optional PencilKit bytes", () => {
    for (const anchor of fixture.anchors) expect(inkAnchorSchema.parse(anchor)).toEqual(anchor);
    for (const payload of fixture.packedPayloads) expect(validatePayload("stroke", payload).ok).toBe(true);
    const native = { format: "pencilkit", data: "AQIDBA==" };
    expect(inkAnchorSchema.parse({ ...fixture.anchors[0], native }).native).toEqual(native);
  });
});
