import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateDatabaseRows, type ComputedCells } from "../src/database-evaluation.js";
import type { DatabaseProperty } from "../src/databases.js";
import { computeFormula, evaluateFormula, formulaReferences, parseFormula, renameFormulaReference, type FPage, type FValue } from "../src/formula.js";
import { CELL_WORK, compareWork, PATTERNS_WORK, splitText, textFinder } from "../src/formula-work.js";

const cell = (expression: string, columns: Record<string, FValue> = {}) => {
  const taken = { units: 0 };
  const now = Date.UTC(2026, 11, 27, 12);
  let error: string | undefined;
  let value: ReturnType<typeof computeFormula> = null;
  try {
    value = computeFormula(parseFormula(expression), (name) => columns[name] ?? null, { now: () => now }, taken);
  } catch (e) {
    error = (e as Error).message;
  }
  return { value: value?.value ?? null, error, units: taken.units };
};
const formula = (expression: string, columns: Record<string, FValue> = {}) => evaluateFormula(parseFormula(expression), (name) => columns[name] ?? null);
const numbers = (length: number) => Array.from({ length }, (_, i) => i);
const TOO_MUCH = /too much to compute/;
const TOO_MUCH_FOR_PATTERNS = /regular expression .* too much work/;

function randomNumbers(seed: number) {
  return (below: number) => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    return (seed >> 8) % below;
  };
}

/** A database of tasks as the related pages of a cell. */
function tasks(length: number): FPage[] {
  const random = randomNumbers(5);
  const people = Array.from({ length: 12 }, (_, i) => `Person ${i}`);
  return Array.from({ length }, (_, i) => {
    const date = new Date(Date.UTC(2026, random(12), 1 + random(28)));
    const values: Record<string, FValue> = {
      Hours: random(80) / 4,
      Price: random(100_000) / 100,
      Due: { date, end: null, time: false },
      Owner: people[random(12)]!,
      Status: ["To do", "Doing", "Done"][random(3)]!,
      Notes: "A line about what was agreed with the client in the last meeting. ".repeat(6),
    };
    return { page: `page-${i}`, title: `Task ${i}: something to do for the project`, prop: (name) => values[name] ?? null };
  });
}

const heavy: [string, string, number][] = [
  ["total", 'sum(map(prop("Tasks"), current.prop("Hours") * current.prop("Price")))', 5_000],
  ["overdue", 'filter(prop("Tasks"), current.prop("Due") < now() && current.prop("Status") != "Done").length()', 5_000],
  ["report", 'prop("Tasks").filter(current.prop("Status") != "Done").sort(current.prop("Due")).map(current.prop("Name") + " (" + current.prop("Owner") + ", " + current.prop("Hours") + ")").join("\\n")', 5_000],
  ["search in long texts", 'prop("Tasks").filter(current.prop("Notes").lower().contains("invoice")).length()', 5_000],
  ["totals by owner", 'prop("Tasks").map(current.prop("Owner")).unique().map(let("who", current, who + ": " + prop("Tasks").filter(current.prop("Owner") == who).map(current.prop("Hours")).sum())).join(", ")', 5_000],
  ["dates as text", 'prop("Tasks").map(formatDate(current.prop("Due"), "DD MMMM YYYY")).join(", ")', 5_000],
  ["duplicates in a list", 'prop("Tasks").filter(let("one", current, prop("Tasks").filter(current == one).length() > 1)).length()', 300],
  ["running total by date", 'prop("Tasks").sort(current.prop("Due")).map(let("day", current.prop("Due"), prop("Tasks").filter(current.prop("Due") <= day).map(current.prop("Price")).sum())).join(", ")', 200],
];

test("heavy formulas that people write fit in the allowance of a cell", () => {
  for (const [name, expression, length] of heavy) {
    const { error, units } = cell(expression, { Tasks: tasks(length) });
    assert.equal(error, undefined, name);
    assert.ok(units > 100_000 && units < CELL_WORK * 0.9, `${name}: ${units}`);
  }
});

/** Each would go through far more than a cell may, with another part of the language. */
const text = "The quick brown fox jumps over the lazy dog. ".repeat(100);
const endless: Record<string, string> = {
  "lists in lists": 'prop("List").map(prop("List").map(prop("List").map(1)))',
  "a list read again and again": 'prop("List").map(prop("List").sum())',
  "adding up what is written out": `sum(${Array(400).fill('prop("List").map(sum(prop("List")))').join(", ")})`,
  "texts in both cases": 'prop("List").map(prop("Text").upper().lower())',
  "looking for a text": 'prop("List").map(prop("Text").contains("dog, " + index))',
  "looking for a long text": 'prop("List").map(prop("Same").includes("ab".repeat(1000) + "b"))',
  "replacing in a text": 'prop("List").map(prop("Text").replaceAll("o", "0"))',
  "splitting a text": 'prop("List").map(prop("Text").split(" "))',
  "joining a list": 'prop("List").map(prop("List").join(", "))',
  "long separators": 'prop("List").map(prop("List").join(prop("Text")))',
  "building a text": 'prop("List").map(repeat("x", 100000))',
  "filling up a text": 'prop("List").map(padStart("x", 100000, "ab"))',
  "signs in a replacement": 'prop("List").map(prop("Text").replace("quick", "$`$\'$`$\'$`$\'"))',
  "sorting": 'prop("List").map(prop("List").sort(-current))',
  "sorting texts": 'prop("List").map(prop("Texts").sort())',
  "comparing texts": 'prop("List").map(prop("Same") + "a" < prop("Same") + "b")',
  "different items of a list": 'prop("List").map(prop("Texts").unique())',
  "different lists of a list": 'unique(prop("List").map([current]))',
  "looking in a list": 'prop("List").map(prop("Texts").contains("none"))',
  "the median": 'prop("List").map(prop("List").median())',
  "dates of many years": 'prop("List").map(prop("List").map(let("day", current, dateAdd(now(), current * day, "months").year())))',
  "dates as text": 'prop("List").map(prop("List").map(formatDate(now(), "DDDD D MMMM YYYY")))',
  "numbers as text": 'prop("List").map(prop("List").map(format(current / 7)))',
  "patterns": 'prop("List").map(prop("Text").replaceAllRegex("[aeiou]", "-"))',
  "numbers in texts": 'prop("List").map(toNumber(prop("Text")))',
  "dates in texts": 'prop("List").map(parseDate(prop("Text")))',
  "letters of other scripts": 'prop("List").map(prop("Greek").lower().upper())',
  "pages": 'prop("Tasks").map(prop("Tasks").map(current.prop("Hours")))',
  "titles": 'prop("Tasks").map(prop("Tasks").join(", "))',
  "variables": 'prop("List").map(let("a", current, prop("List").map(let("b", current, prop("List").map(a + b)))))',
};
const columns = (): Record<string, FValue> => ({
  List: numbers(5_000),
  Texts: numbers(5_000).map((i) => `A text with the number ${i}`),
  Text: text,
  Greek: "Η γρήγορη αλεπού. ".repeat(250),
  Same: "ab".repeat(2_400),
  Tasks: tasks(3_000),
});

test("every way to compute without end stops at the allowance, after about the same time", () => {
  const values = columns();
  for (const [name, expression] of Object.entries(endless)) {
    cell(expression, values);
    const before = process.cpuUsage();
    const { error, units } = cell(expression, values);
    const { user, system } = process.cpuUsage(before);
    // Regular expressions have a smaller allowance, within that of the cell.
    const patterns = name === "patterns";
    assert.match(error ?? "a result", patterns ? TOO_MUCH_FOR_PATTERNS : TOO_MUCH, name);
    assert.ok(units >= (patterns ? PATTERNS_WORK : CELL_WORK), name);
    // Processor time, up to 100 ms: the bound is for slow and busy computers.
    assert.ok(user + system < 1_000_000, `${name}: ${(user + system) / 1000} ms`);
  }
});

test("what a formula takes depends on nothing else", () => {
  const values = columns();
  const few: Record<string, FValue> = { ...values, List: numbers(40), Texts: (values.Texts as FValue[]).slice(0, 40), Tasks: (values.Tasks as FValue[]).slice(0, 40) };
  const all = Object.values(endless);
  const first = all.map((expression) => cell(expression, few));
  assert.ok(first.filter(({ error }) => !error).length > 20);
  // In another order, and after cells that went over their allowance.
  for (let i = all.length - 1; i >= 0; i--) {
    cell(all[(i + 3) % all.length]!, values);
    assert.deepEqual(cell(all[i]!, few), first[i], all[i]);
  }
});

const column = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}): DatabaseProperty => ({ id, name: id, type, config, position: 0 });
function evaluated(expressions: Record<string, string>, rows: Record<string, number>[], cells?: ComputedCells) {
  return evaluateDatabaseRows({
    databaseId: "database",
    properties: [column("title", "title"), column("Times", "number"), ...Object.entries(expressions).map(([id, expression]) => column(id, "formula", { expression }))],
    rows: rows.map((values, i) => ({ id: `row-${i}`, title: "", values })),
    relatedDatabase: () => ({ kind: "empty" }),
    locale: "en",
    timeZone: "UTC",
    now: () => 0,
    personName: () => "",
    functions: () => undefined,
    cells,
  }).rows;
}

test("a cell of a database has the same result whatever the other rows and columns compute", () => {
  const expressions = {
    // Goes over for the rows with a high number.
    Count: 'split(repeat("x,", prop("Times"))).map(split(repeat("y,", 60)).length()).sum()',
    Reads: 'prop("Count") + 1',
    Endless: 'split(repeat("x,", 9000)).map(repeat("x", 90000)).length()',
  };
  const times = [10, 5_000, 200, 20_000, 700, 1];
  const rows = (order: number[]) => order.map((Times) => ({ Times }));
  const results = (order: number[]) => {
    const found = evaluated(expressions, rows(order));
    return new Map(order.map((n, i) => [n, found.get(`row-${i}`)!.values]));
  };
  const together = results(times);
  assert.equal(together.get(200)!.Count?.value, 201 * 61);
  // A formula that reads another has an allowance of its own.
  assert.equal(together.get(200)!.Reads?.value, 201 * 61 + 1);
  assert.match(String(together.get(20_000)!.Count?.value), TOO_MUCH);
  assert.match(String(together.get(1)!.Endless?.value), TOO_MUCH);
  const reversed = results([...times].reverse());
  for (const n of times) {
    assert.deepEqual(reversed.get(n), together.get(n));
    assert.deepEqual(results([n]).get(n), together.get(n));
  }
});

test("reading a date again takes less, whichever cell has read it before", () => {
  const Tasks = tasks(200);
  const once = 'prop("Tasks").map(current.prop("Due")).length()';
  const twice = `${once} + ${once}`;
  const first = cell(once, { Tasks }).units;
  const both = cell(twice, { Tasks }).units;
  assert.ok(both < first * 1.5, `${first}, ${both}`);
  assert.equal(cell(once, { Tasks }).units, first);
  assert.equal(cell(twice, { Tasks: tasks(200) }).units, both);
});

test("cells computed before are used instead of computing them", () => {
  const kept = new Map<string, Parameters<ComputedCells["keep"]>[2]>();
  let computed = 0;
  const cells: ComputedCells = {
    known: (row, property) => kept.get(`${row.id} ${property}`),
    keep: (row, property, cell, units) => {
      computed++;
      assert.ok(units > 0);
      kept.set(`${row.id} ${property}`, cell);
    },
  };
  const expressions = { Double: 'prop("Times") * 2', Reads: 'prop("Double") + 1', Wrong: '1 / prop("Zero")', Zero: 'prop("Times") * 0' };
  const rows = [{ Times: 1 }, { Times: 2 }];
  const first = evaluated(expressions, rows, cells);
  assert.equal(computed, 8);
  assert.deepEqual(evaluated(expressions, rows, cells), first);
  assert.equal(computed, 8);
  assert.deepEqual(first, evaluated(expressions, rows));
  assert.equal(first.get("row-1")!.values.Reads?.value, 5);
  assert.equal(first.get("row-1")!.values.Wrong?.kind, "error");
});

test("texts are searched, split and replaced as in JavaScript, however long what is looked for", () => {
  const random = randomNumbers(9);
  for (let i = 0; i < 4_000; i++) {
    const letters = i % 2 ? "ab" : "abc$";
    const word = (length: number) => Array.from({ length }, () => letters[random(letters.length)]).join("");
    const needle = i % 3 ? word(random(4)) : word(1 + random(2)).repeat(40) + word(random(3));
    const parts = Array.from({ length: random(8) }, () => (random(2) ? needle : word(random(100))));
    const input = parts.join(random(2) ? needle.slice(0, -1) : "");
    const by = ["x", "", "$$", "[$&]", "$`$'", "$1$", needle][random(7)]!;
    const values = { Text: input, Needle: needle, By: by };
    const message = JSON.stringify(values);
    assert.equal(formula('replace(prop("Text"), prop("Needle"), prop("By"))', values), input.replace(needle, by), message);
    assert.equal(formula('replaceAll(prop("Text"), prop("Needle"), prop("By"))', values), input.split(needle).join(by), message);
    assert.deepEqual(formula('split(prop("Text"), prop("Needle"))', values), input.split(needle), message);
    assert.deepEqual(splitText(input, needle), input.split(needle), message);
    assert.equal(formula('includes(prop("Text"), prop("Needle"))', values), input.includes(needle), message);
    const from = random(input.length + 1);
    assert.equal(textFinder(input, needle)(from), input.indexOf(needle, from), message);
  }
});

test("lists are sorted as in JavaScript, and equal items stay in order", () => {
  const random = randomNumbers(11);
  for (let i = 0; i < 300; i++) {
    const list = Array.from({ length: random(70) }, (_, at) => `${random(12)}.${at}`);
    const key = (s: string) => Number(s.split(".")[0]);
    assert.deepEqual(formula('sort(prop("List"), toNumber(at(split(current, "."), 0)))', { List: list }), list.toSorted((a, b) => key(a) - key(b)));
    const collator = new Intl.Collator("en", { numeric: true });
    assert.deepEqual(formula('sort(prop("List"))', { List: list }), list.toSorted(collator.compare));
  }
  assert.deepEqual(formula("sort([3, 0/1, 10, 2])"), [0, 2, 3, 10]);
  assert.deepEqual(formula('sort(["b", "", "a"])'), ["a", "b", ""]);
});

test("the different items of a list", () => {
  const page = (id: string, title: string): FPage => ({ page: id, title, prop: () => null });
  const [one, same, other] = [page("1", "One"), page("1", "One"), page("2", "One")];
  const day = (n: number): FValue => ({ date: new Date(n), end: null, time: false });
  const unique = (List: FValue[]) => formula('unique(prop("List"))', { List });
  assert.deepEqual(unique([2, 1, 2, "2", true, 1, false, true]), [2, 1, "2", true, false]);
  assert.deepEqual(unique([one, same, other]), [one, other]);
  // A page equals its title, whichever comes first.
  assert.deepEqual(unique(["One", one, other, "Two"]), ["One", "Two"]);
  assert.deepEqual(unique([one, "One", other]), [one]);
  assert.deepEqual(unique([day(1), day(2), day(1)]), [day(1), day(2)]);
  assert.deepEqual(unique(["a", "", null, "b", "", "a"]), ["a", "", "b"]);
  assert.deepEqual(unique([[1], [2], [1], [1, 2]]), [[1], [2], [1, 2]]);
});

test("functions take long lists, and the one option of a multi-select as a unit", () => {
  const List = numbers(120_000);
  assert.equal(formula('max(prop("List"))', { List }), 119_999);
  assert.equal(formula('min(prop("List"))', { List }), 0);
  assert.equal(formula('dateBetween(parseDate("2026-12-27"), parseDate("2026-12-20"), prop("Unit"))', { Unit: ["days"] }), 7);
  assert.throws(() => formula('dateAdd(now(), 1, prop("Unit"))', { Unit: ["days", "weeks"] }), /days, weeks/);
  assert.throws(() => formula('dateAdd(now(), 1, "constructor")'), /constructor/);
});

test("variables: the nearest one counts, and definitions see those before them", () => {
  assert.equal(formula('let("a", 1, let("a", a + 1, a * 10) + a)'), 21);
  assert.equal(formula('lets("a", 2, "b", a * 3, "a", b + 1, a + b)'), 13);
  assert.deepEqual(formula('map([1, 2], map([10, 20], current + index))'), [[10, 21], [10, 21]]);
  assert.deepEqual(formula('map([1, 2], let("one", current, map([10, 20], one * current)))'), [[10, 20], [20, 40]]);
});

test("comparing texts: a different letter settles it, an accent or a digit may not", () => {
  const start = "x".repeat(1_000);
  assert.ok(compareWork(`a${start}`, `b${start}`) < 200);
  assert.ok(compareWork(`é${start}`, `e${start}`) > 5_000);
  assert.ok(compareWork(`${start}1`, `${start}2`) > 5_000);
  // Up to the first letters that differ, whatever their case and place.
  const random = randomNumbers(13);
  for (let i = 0; i < 500; i++) {
    const same = Array.from({ length: random(900) }, () => "abcé1"[random(5)]).join("");
    const other = random(2) ? same : same.replace(/[ab]/g, (c) => (random(20) ? c : c.toUpperCase()));
    assert.equal(compareWork(`${same}x${start}`, `${other}Y${start}`), 150 + 5 * same.length);
    assert.equal(compareWork(same, other), 150 + 5 * same.length);
  }
});

test("renaming a column renames it in formulas, whatever signs its names have", () => {
  const names = ["Price", "$1", "$&", "$`$'$$", 'The "real" price', "C:\\new\\", "\\", "a.b*(c)", "It's", "«Prix»", "“Preis”", "prop", "$<n>"];
  for (const from of names) {
    const written = `prop(${JSON.stringify(from)})`;
    for (const to of names) {
      const src = `${written} * 2 + prop( ${JSON.stringify(from)} ) + sum(map(prop("Other"), current.prop(${JSON.stringify(from)})))`;
      const renamed = renameFormulaReference(src, from, to);
      assert.deepEqual(formulaReferences(parseFormula(renamed)), [...new Set([to, "Other"])], renamed);
      // The column of another database keeps its name, and nothing else is touched.
      assert.ok(renamed.endsWith(` + sum(map(prop("Other"), current.prop(${JSON.stringify(from)})))`), renamed);
      // And back again.
      assert.equal(renameFormulaReference(renamed, to, from), src.replace(/prop\( (.*?) \)/, "prop($1)"));
    }
  }
  assert.equal(renameFormulaReference("prop('Price') + 1", "Price", "$1"), 'prop("$1") + 1');
  assert.equal(renameFormulaReference('"prop(\'Price\')" + prop("Price")', "Price", "Cost"), '"prop(\'Price\')" + prop("Cost")');
  // Not a formula that can be read: left alone.
  assert.equal(renameFormulaReference('prop("Price") + "', "Price", "Cost"), 'prop("Price") + "');
});
