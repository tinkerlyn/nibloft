import { expect, it } from "vitest";
import { balanceShortcutRows, shortcutGrid, shortcutsPerRow } from "../src/lib/shortcutRows";

const sum = (list: readonly number[]) => list.reduce((a, b) => a + b, 0);

it("splits the shortcuts evenly over as few rows as possible, larger rows first", () => {
  expect(balanceShortcutRows(8, 6)).toEqual([4, 4]);
  expect(balanceShortcutRows(7, 6)).toEqual([4, 3]);
  expect(balanceShortcutRows(13, 6)).toEqual([5, 4, 4]);
  expect(balanceShortcutRows(4, 6)).toEqual([4]);
  expect(balanceShortcutRows(6, 6)).toEqual([6]);
  expect(balanceShortcutRows(1, 6)).toEqual([1]);
  expect(balanceShortcutRows(0, 6)).toEqual([]);
});

it("holds for every count from 1 to 20 and every row capacity from 1 to 8", () => {
  for (let count = 1; count <= 20; count++) {
    for (let perRow = 1; perRow <= 8; perRow++) {
      const rows = balanceShortcutRows(count, perRow);
      const label = `${count} in rows of ${perRow}`;
      expect(rows, label).toHaveLength(Math.ceil(count / perRow));
      expect(sum(rows), label).toBe(count);
      expect(Math.max(...rows), label).toBeLessThanOrEqual(perRow);
      expect(Math.max(...rows) - Math.min(...rows), label).toBeLessThanOrEqual(1);
      expect(rows, label).toEqual([...rows].sort((a, b) => b - a));
      expect(Math.min(...rows), label).toBeGreaterThan(0);
    }
  }
});

it("treats an unusable capacity as one button per row", () => {
  expect(balanceShortcutRows(3, 0)).toEqual([1, 1, 1]);
  expect(balanceShortcutRows(3, -2)).toEqual([1, 1, 1]);
  expect(balanceShortcutRows(3, Number.NaN)).toEqual([1, 1, 1]);
});

it("gives every row the whole width of the grid", () => {
  for (let count = 1; count <= 20; count++) {
    for (let perRow = 1; perRow <= 8; perRow++) {
      const rows = balanceShortcutRows(count, perRow);
      const { columns, spans } = shortcutGrid(rows);
      expect(spans, `${count}/${perRow}`).toHaveLength(count);
      let at = 0;
      for (const size of rows) {
        expect(sum(spans.slice(at, at + size)), `${count}/${perRow}`).toBe(columns);
        at += size;
      }
    }
  }
  expect(shortcutGrid([4, 3])).toEqual({ columns: 12, spans: [3, 3, 3, 3, 4, 4, 4] });
  expect(shortcutGrid([5, 4, 4])).toEqual({ columns: 20, spans: [4, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5] });
  expect(shortcutGrid([])).toEqual({ columns: 1, spans: [] });
});

it("counts the buttons that fit in a row", () => {
  expect(shortcutsPerRow(240, 36, 2)).toBe(6);
  expect(shortcutsPerRow(190, 36, 2)).toBe(5);
  expect(shortcutsPerRow(10, 36, 2)).toBe(1);
  expect(shortcutsPerRow(0, 36, 2)).toBe(1);
  expect(shortcutsPerRow(100, 72, 2, 3)).toBe(3);
});
