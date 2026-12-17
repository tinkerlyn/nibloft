import { expect, it } from "vitest";
import { breakpoints, layout, layoutClass, pageGutter, settingsNavWidth } from "./tokens";

it("keeps a gutter around every page that grows with its pane", () => {
  // Open Beside in an 11 inch landscape window leaves 597 points; a third of the screen leaves about 375.
  expect(pageGutter(1024)).toBe(layout.pageGutter.regular);
  expect(pageGutter(breakpoints.medium)).toBe(layout.pageGutter.regular);
  expect(pageGutter(597)).toBe(layout.pageGutter.medium);
  expect(pageGutter(breakpoints.narrowest)).toBe(layout.pageGutter.medium);
  expect(pageGutter(375)).toBe(layout.pageGutter.compact);
  expect(pageGutter(0)).toBe(layout.pageGutter.compact);
  const { compact, medium, regular } = layout.pageGutter;
  expect(compact).toBeGreaterThan(0);
  expect(compact).toBeLessThan(medium);
  expect(medium).toBeLessThan(regular);
});

it("sizes the list of a two-column settings screen between its minimum and maximum", () => {
  const { navWidth, minNavWidth } = layout.settings;
  expect(settingsNavWidth(1366)).toBe(navWidth);
  expect(settingsNavWidth(820)).toBe(Math.round(820 * layout.settings.navFraction));
  expect(settingsNavWidth(breakpoints.medium)).toBe(minNavWidth);
  // The detail keeps at least a readable column at the narrowest two-column window.
  expect(breakpoints.medium - settingsNavWidth(breakpoints.medium)).toBeGreaterThanOrEqual(320);
  expect(layoutClass(breakpoints.medium - 1)).toBe("compact");
});
