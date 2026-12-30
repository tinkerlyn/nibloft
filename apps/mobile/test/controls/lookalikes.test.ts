import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

// React Native imitations of UIKit controls (audit 2026-12, RC-IMIT). New screens use modules/controls instead:
// SegmentedControl, MenuButton / PopUpButton, Stepper, SearchField, and the default Switch tint. The counts below are
// what main still has; they may only go down. Lower a count when you remove a lookalike.
const patterns = {
  /** A row of buttons acting as a segmented control or a radio group. (`Choices` itself is native.) */
  segmented: /accessibilityRole="(radiogroup|tablist)"/g,
  /** A pill button acting as a toggle. */
  togglePill: /accessibilityRole="togglebutton"/g,
  /** A tinted switch track; iPadOS switches keep the system tint. */
  switchTint: /\btrackColor\s*=/g,
} as const;

const baseline: Record<keyof typeof patterns, Record<string, number>> = {
  segmented: {
    "src/document/read/blocks.tsx": 1,
  },
  togglePill: {},
  switchTint: {},
};

const root = join(import.meta.dirname, "..", "..");

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

function counts(pattern: RegExp) {
  const found: Record<string, number> = {};
  for (const path of sources(join(root, "src"))) {
    const file = relative(root, path);
    let source = readFileSync(path, "utf8");
    // The inspector navigates separate panels with a scrolling tab list, and the page of an item the tabs people gave
    // it. A segmented control can't reveal off-screen tabs. Keep counting any other controls here.
    if (file === "src/shell/InspectorPane.tsx" || file === "src/database/page/TabStrip.tsx") {
      source = source.replace(/(<ScrollView\s[^>]*?\bhorizontal\s+accessible=\{false\}\s+)accessibilityRole="tablist"/, "$1");
    }
    const count = source.match(pattern)?.length ?? 0;
    if (count) found[file] = count;
  }
  return found;
}

it.each(Object.keys(patterns) as (keyof typeof patterns)[])("adds no new %s lookalike of a UIKit control in src/", (kind) => {
  const over = Object.entries(counts(patterns[kind]))
    .filter(([file, count]) => count > (baseline[kind][file] ?? 0))
    .map(([file, count]) => `${file}: ${count} (allowed ${baseline[kind][file] ?? 0})`);
  expect(over, "Use modules/controls instead (SegmentedControl, MenuButton, PopUpButton, Stepper, SearchField).").toEqual([]);
});
