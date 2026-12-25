import assert from "node:assert/strict";
import { test } from "node:test";
import { nextTaskDay, parseTaskRepeat, storedDay, type TaskRepeat } from "../src/taskRepeat.js";
import { checkTaskInput } from "../src/tasks.js";

// What the rules give on ordinary days is in apps/web/test/taskRepeat.test.ts.

/** The rule, counting how often it is read; a search for its next day that reads it more than 30 times is ended. */
function counted(text: string): TaskRepeat {
  const rule = parseTaskRepeat(text)!;
  let read = 0;
  const step = () => {
    if (++read > 30) throw new Error(`the next day of ${text} takes more than 30 steps`);
  };
  const every = { valueOf: () => (step(), rule.every) } as unknown as number;
  const includes = (day: number) => (step(), rule.weekdays.includes(day));
  return { ...rule, every, weekdays: Object.assign([...rule.weekdays], { includes }) };
}
const next = (rule: string, from: string) => nextTaskDay(counted(rule), from);
const RULES = ["1d", "99d", "1w", "99w", "2w:1,4", ...[0, 1, 2, 3, 4, 5, 6].map((day) => `1w:${day}`), "1m", "99m", "1m:1", "1m:31", "1y", "99y"];

test("on the first day a to-do can have, each rule gives its next day", () => {
  // 0001-01-01 is a Monday.
  const days = {
    "1d": "0001-01-02",
    "99d": "0001-04-10",
    "1w": "0001-01-08",
    "2w:1,4": "0001-01-04",
    "1w:1": "0001-01-08",
    "1w:2": "0001-01-02",
    "1w:3": "0001-01-03",
    "1w:4": "0001-01-04",
    "1w:5": "0001-01-05",
    "1w:6": "0001-01-06",
    "1w:0": "0001-01-07",
    "1m": "0001-02-01",
    "99m": "0009-04-01",
    "1m:1": "0001-02-01",
    "1m:31": "0001-01-31",
    "1y": "0002-01-01",
    "99y": "0100-01-01",
  };
  for (const [rule, day] of Object.entries(days)) assert.equal(next(rule, "0001-01-01"), day, rule);
});

test("the last day a to-do can have is given, and after it there is none, by any rule", () => {
  // 9999-12-31 is a Friday.
  for (const [rule, from] of [
    ["1d", "9999-12-30"],
    ["1w", "9999-12-24"],
    ["1w:5", "9999-12-24"],
    ["2w:5", "9999-12-17"],
    ["1m", "9999-11-30"],
    ["1m:31", "9999-12-01"],
    ["1y", "9998-12-31"],
  ] as const) {
    // A month after the 30th is the 30th.
    assert.equal(next(rule, from), rule === "1m" ? "9999-12-30" : "9999-12-31", rule);
  }
  for (const rule of RULES) assert.equal(next(rule, "9999-12-31"), null, rule);
});

test("from what is no day of the calendar there is no next day, by any rule", () => {
  for (const from of ["2026-02-31", "2026-13-01", "0000-12-31", "10000-01-01", "2026-1-1", "soon", ""]) {
    assert.equal(storedDay(from), null, from);
    for (const rule of RULES) assert.equal(next(rule, from), null, `${rule} from "${from}"`);
  }
});

test("a stored date gives its day, with or without a time", () => {
  assert.equal(storedDay("2028-02-29"), "2028-02-29");
  assert.equal(storedDay("2026-11-20T09:00"), "2026-11-20");
  for (const date of ["2027-02-29", "2026-11-20T24:00", "2026-11-20T9:00", "2026-11-20 09:00", " 2026-11-20", "2026-11-20\n", null, undefined, 20261120]) {
    assert.equal(storedDay(date), null, String(date));
  }
});

test("the day a tick is sent with is one of the calendar", () => {
  const tick = { pageId: "p", key: "i:0", text: "Water", checked: true };
  for (const today of [undefined, "2026-11-15", "2020-02-29", "0001-01-01", "9999-12-31"]) {
    assert.equal(checkTaskInput.safeParse({ ...tick, today }).success, true, today);
  }
  for (const today of ["2026-02-31", "2026-13-01", "0000-01-01", "2026-11-15T09:00", "tomorrow", ""]) {
    assert.equal(checkTaskInput.safeParse({ ...tick, today }).success, false, today);
  }
});
