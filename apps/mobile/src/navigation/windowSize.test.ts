import { describe, expect, it } from "vitest";
import { windowSizeClass } from "./windowSize";

describe("windowSizeClass", () => {
  it.each([
    [375, "narrow"],
    [759, "narrow"],
    [760, "expanded"],
    [1180, "expanded"],
  ])("classifies a %i-point scene as %s", (width, expected) => {
    expect(windowSizeClass(width)).toBe(expected);
  });
});
