import assert from "node:assert/strict";
import { Session } from "node:inspector/promises";
import { test } from "node:test";
import { evaluateDatabaseRows } from "../src/database-evaluation.js";
import type { DatabaseProperty } from "../src/databases.js";
import { evaluateFormula, FormulaError, parseFormula, type FValue } from "../src/formula.js";
import { patternMatches, patternReplace, patternTest, PatternWorkError } from "../src/formula-pattern.js";
import { PatternSyntaxError } from "../src/formula-pattern-syntax.js";
import { endFormulaWork, formulaWork } from "../src/formula-work.js";

const formula = (expression: string, columns: Record<string, FValue> = {}) => evaluateFormula(parseFormula(expression), (name) => columns[name] ?? null);
const matches = (text: string, pattern: string) => formula('match(prop("Text"), prop("Pattern"))', { Text: text, Pattern: pattern });
const replaced = (text: string, pattern: string, by: string) => formula('replaceAllRegex(prop("Text"), prop("Pattern"), prop("By"))', { Text: text, Pattern: pattern, By: by });
const refused = (use: () => unknown, message: RegExp) => assert.throws(use, (error) => error instanceof FormulaError && message.test(error.message));

const LONGEST = 5_000;
const fill = (part: string, length = LONGEST) => part.repeat(Math.ceil(length / part.length)).slice(0, length);
/** Characters in an order that doesn't repeat, always the same. */
function randomNumbers(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function mixed(characters: string, length = LONGEST, seed = 1) {
  const random = randomNumbers(seed);
  return Array.from({ length }, () => characters[Math.floor(random() * characters.length)]).join("");
}

test("patterns in formulas: matches, tests and replacements", () => {
  assert.deepEqual(matches("a1 b22", "[a-z]\\d+"), ["a1", "b22"]);
  assert.deepEqual(matches("ab ab", "(ab)"), ["ab", "ab"]);
  assert.deepEqual(matches("a".repeat(200), "a".repeat(200)), ["a".repeat(200)]);
  assert.equal(formula('test("F-12", "^F-\\\\d+$")'), true);
  assert.equal(formula('replaceRegex("a-b-c", "-", "+")'), "a+b-c");
  assert.equal(replaced("2026-12-27", "(?<y>\\d+)-(\\d+)-(\\d+)", "$3/$2/$<y>"), "27/12/2026");
  assert.equal(replaced("the the end", "\\b(\\w+) \\1\\b", "$1"), "the end");
  // Repetitions inside repetitions, and as many as one likes.
  assert.equal(replaced("total 1234567", "\\B(?=(\\d{3})+(?!\\d))", " "), "total 1 234 567");
  assert.deepEqual(matches("10.0.0.1, a.b.c", "\\d+(\\.\\d+)*"), ["10.0.0.1"]);
  assert.deepEqual(matches("aaa", "(a+)+"), ["aaa"]);
  assert.equal(formula('test("a1b2c3d4e5", "a\\\\d+b\\\\d+c\\\\d+d\\\\d+e\\\\d+")'), true);
});

test("patterns in formulas: what is refused", () => {
  refused(() => matches("aaa", "a".repeat(201)), /too long, or takes too much work/);
  refused(() => matches("a".repeat(5001), "a"), /text too long/);
  refused(() => matches("aaa", "((a{0,99}b?){0,99}c?){0,99}"), /too much work/);
  for (const pattern of ["(a", "a)", "*", "a**", "[b-a]", "[a", "a{2,1}", "(?<n>a)(?<n>b)", "\\", "(?<=a)*", "^*", "(?x)", "(?<n>a)\\k<m>", "(?ii:a)"])
    refused(() => matches("aaa", pattern), /invalid regular expression/);
});

/**
 * Written out, because Node.js gives other results for some of these from one version to the next. They follow the
 * specification of JavaScript, and Safari's engine agrees.
 */
test("patterns: results that engines disagree about", () => {
  for (const [pattern, text, expected] of [
    ["[^]*?_^|x", "x", ["x"]],
    ["[^]*?_^|", "8", ["", ""]],
    ["(?:[^a][^])*", "kabé1Ā", ["kabé1Ā", ""]],
    ["(?:[^a][^])*", "kabé1Āx", ["kabé1Ā", "", ""]],
  ] as const)
    assert.deepEqual(patternMatches(pattern, text, formulaWork()), expected, pattern);
});

function compiles(pattern: string): boolean {
  try {
    return Boolean(new RegExp(pattern));
  } catch {
    return false;
  }
}

/** Every rule of the syntax, in random combinations, against the engine that runs this test. */
test("patterns give the results of JavaScript's regular expressions", () => {
  const random = randomNumbers(20261227);
  const pick = <T>(from: readonly T[]) => from[Math.floor(random() * from.length)]!;
  const characters = [
    ..."abcA1 _é,-{}]", ".", "\\d", "\\w", "\\s", "\\D", "\\W", "\\S", "[ab]", "[^a]", "[a-c]", "[^\\w]", "[]", "[^]", "[\\d-x]", "[a-]", "[\\b]", "[é-ü]",
    "\\x61", "\\u0062", "\\x6", "\\n", "\\0", "\\141", "\\cJ", "\\c", "[\\c1]", "\\8", "\\.", "\\-", "a{", "x{,2}", "ß", "ſ", "K",
  ];
  const counts = ["*", "+", "?", "*?", "+?", "??", "{2}", "{0,2}", "{1,3}", "{2,}", "{1,}?", "{0}", "{1,2}?", "{0,12}", "{0,9999}", "{3,1}"];
  const starts = ["(", "(", "(", "(?:", "(?:", "(?=", "(?!", "(?<=", "(?<!", "(?<n>", "(?<m>"];
  function sequence(depth: number): string {
    let out = "";
    for (let i = 1 + Math.floor(random() * 3); i > 0; i--) {
      const kind = random();
      if (kind < 0.07) {
        out += pick(["$", "\\b", "\\B"]);
        continue;
      }
      out += depth && kind < 0.5 ? pick(starts) + choice(depth - 1) + ")" : kind > 0.96 ? pick(["\\1", "\\2", "\\k<n>", "\\10"]) : pick(characters);
      if (random() < 0.4) out += pick(counts);
    }
    return out;
  }
  function choice(depth: number): string {
    let out = random() < 0.1 ? "" : sequence(depth);
    while (random() < 0.3) out += `|${random() < 0.15 ? "" : sequence(depth)}`;
    return out;
  }
  const letters = [..."ababaccA1 _é{,-xß\n\u2028ſ\0\b\\K"];
  const replacements = ["$1", "[$&]", "$2$1", "$$", "$`|$'", "<$<n>>", "$10", "$01", "$0", "$00", "$<n", "$", "$3x$<m>$<q>", "z", ""];
  // Node.js before 26 doesn't know yet when alternatives can share a name, or not exactly.
  const sharesNames = compiles("(?<n>)|(?<n>)") && !compiles("(?<n>(?<n>)|)");
  let invalid = 0;
  let found = 0;
  for (let i = 0; i < 25_000; i++) {
    const pattern = (random() < 0.1 ? "^" : "") + choice(2);
    if (!sharesNames && /\(\?<([nm])>.*\(\?<\1>/s.test(pattern)) continue;
    const text = Array.from({ length: Math.floor(random() * 9) }, () => pick(letters)).join("");
    const by = pick(replacements);
    let expected: unknown;
    try {
      const first = new RegExp(pattern);
      const all = new RegExp(pattern, "g");
      expected = [first.test(text), text.match(all) ?? [], text.replace(first, by), text.replace(all, by)];
      if (first.test(text)) found++;
    } catch {
      invalid++;
    }
    let result: unknown;
    try {
      const work = formulaWork();
      result = [patternTest(pattern, text, work), patternMatches(pattern, text, work), patternReplace(pattern, text, by, false, work), patternReplace(pattern, text, by, true, work)];
    } catch (error) {
      if (!(error instanceof PatternSyntaxError)) throw new Error(`${pattern} failed on ${JSON.stringify(text)}`, { cause: error });
    }
    assert.deepEqual(result, expected, `${JSON.stringify(pattern)} on ${JSON.stringify(text)}, replaced by ${JSON.stringify(by)}`);
  }
  assert.ok(invalid > 500 && found > 5_000, `${invalid} invalid, ${found} found`);
});

const usual: [string, string][] = [
  ["\\d+", "#"],
  ["[\\w.+-]+@[\\w-]+\\.[\\w.]+", "<$&>"],
  ["(\\d{4})-(\\d{2})-(\\d{2})", "$3/$2/$1"],
  ["^\\s+|\\s+$", ""],
  ["[^a-z0-9]+", "-"],
  ["\\B(?=(\\d{3})+(?!\\d))", " "],
  ["^[\\s\\S]{1,4999}$", ""],
  ["^.{0,100}", ""],
  ["\\b(\\w+)\\s+\\1\\b", "$1"],
  ["([\"']).*?\\1", "$&"],
  ["quick|fox|jane|total", "X"],
];

test("usual patterns work on the longest texts, and leave room for many more", () => {
  const text = fill('The quick "brown" fox, order 1234-56 for jane.doe@example.com on 2026-12-27; total total 1.250,00 EUR.\n');
  const work = formulaWork();
  const allowance = work.patternsLeft;
  for (const [pattern, by] of usual) assert.equal(patternReplace(pattern, text, by, true, work), text.replace(new RegExp(pattern, "g"), by), pattern);
  assert.ok(work.patternsLeft > allowance / 2, `${allowance - work.patternsLeft} used`);
  // One cell going through the titles of ten thousand related pages.
  const titles = Array.from({ length: 10_000 }, (_, i) => `Invoice ${i} of 2026, paid`);
  assert.equal(formula('filter(prop("Titles"), test(current, "^Invoice \\\\d*7 .*paid$")).length()', { Titles: titles }), 1_000);
});

test("patterns with references work on long lists of tags", () => {
  const words = ["invoice", "delivery", "report", "client", "meeting", "budget", "travel", "design", "review", "support", "training", "hardware"];
  const random = randomNumbers(3);
  let tags = "";
  while (tags.length < 1_200) tags += `${tags && ", "}${words[Math.floor(random() * words.length)]}${Math.floor(random() * 40)}`;
  for (const pattern of ["([^,]+), (?=.*\\1)", "([^,]+),\\s*\\1", "\\b(\\w+)\\b,?\\s*(?=.*\\b\\1\\b)", "\\b(\\w+)\\b(?=.*\\b\\1\\b)"])
    assert.equal(replaced(tags, pattern, "<$1>"), tags.replace(new RegExp(pattern, "g"), "<$1>"), pattern);
});

/** Processor time, which a busy computer hardly changes. The bounds are many times what is needed. */
function milliseconds(use: () => unknown): number {
  const before = process.cpuUsage();
  use();
  const { user, system } = process.cpuUsage(before);
  return (user + system) / 1000;
}

const x = (part: string, times: number) => part.repeat(times);
const demanding: [string, string][] = [
  [`(?:a|b)*a${x("(?:a|b)", 18)}c`, mixed("ab")],
  [`(${x("a.b|ab?a|", 20)}b)*c`, mixed("ab")],
  [`(${x("a[ab]b?", 24)}|b|a)*c`, mixed("ab")],
  [`${x("(?=.*[ae].{9}[bc])", 11)}`, mixed("abcdefgh ")],
  [`${x("(?<=[ae].{0,99})b", 11)}`, mixed("abcdefgh ")],
  [x(".{0,4999}a", 20), mixed("ab")],
  [`${x("(", 20)}a|b${x(")*", 20)}c`, mixed("ab")],
  [`${x("(?:", 20)}a?${x(")*", 20)}c`, fill("a")],
  [x("(?:|a|b)*", 20), mixed("ab")],
  ["((a{0,99}b?){0,99}c?){0,9}d", mixed("ab")],
  ["(?=(a*))a", fill("a")],
  [`(?i:${x("[^b]?", 38)})`, mixed("abcXYZé")],
  ["(.+)\\1$", mixed("ab")],
  ["(a*)*\\1b", fill("a")],
  [`(a|b)${x("(.*)\\1", 20)}c`, mixed("ab")],
];

test("no pattern takes long, whatever the text", () => {
  for (const [pattern, text] of demanding) {
    const time = milliseconds(() => {
      for (const use of [patternMatches, (p: string, t: string, work: ReturnType<typeof formulaWork>) => patternReplace(p, t, "$1$2", true, work)]) {
        try {
          use(pattern, text, formulaWork());
        } catch (error) {
          if (!(error instanceof PatternWorkError)) throw error;
        }
      }
    });
    assert.ok(time < 400, `${pattern} took ${time} ms`);
  }
});

const column = (id: string, type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}): DatabaseProperty => ({ id, name: id, type, config, position: 0 });
function evaluated(expressions: Record<string, string>, rows: Record<string, string>[]) {
  const texts = [...new Set(rows.flatMap(Object.keys))];
  return evaluateDatabaseRows({
    databaseId: "database",
    properties: [column("title", "title"), ...texts.map((id) => column(id, "text")), ...Object.entries(expressions).map(([id, expression]) => column(id, "formula", { expression }))],
    rows: rows.map((values, i) => ({ id: `row-${i}`, title: "", values })),
    relatedDatabase: () => ({ kind: "empty" }),
    locale: "en",
    timeZone: "UTC",
    now: () => 0,
    personName: () => "",
    functions: () => undefined,
  }).rows;
}

test("the patterns of a whole database have a bounded cost, however often a formula uses them", () => {
  const rows = Array.from({ length: 60 }, (_, i) => {
    const [pattern, text] = demanding[i % demanding.length]!;
    return { Text: text, Pattern: `${pattern}${i}?` };
  });
  const expression = 'map(split(repeat("x,", 2000)), test(prop("Text"), prop("Pattern") + index)).length()';
  let results: ReturnType<typeof evaluated> | undefined;
  const time = milliseconds(() => (results = evaluated({ Often: expression }, rows)));
  assert.ok([...results!.values()].every((row) => row.values.Often?.kind === "error"));
  assert.ok(time < 60 * 100, `${time} ms`);
});

test("what a pattern may cost doesn't depend on what was computed before", () => {
  const cost = (pattern: string, texts: string[]) => {
    const work = formulaWork();
    const allowance = work.left;
    for (const text of texts) {
      try {
        patternReplace(pattern, text, "$1", true, work);
      } catch (error) {
        if (!(error instanceof PatternWorkError)) throw error;
      }
    }
    const cost = allowance - work.left;
    endFormulaWork(work);
    return cost;
  };
  const text = 'The quick "brown" fox, order 1234-56 on 2026-12-27.\n';
  for (const [pattern, texts] of [...usual.map(([pattern]) => [pattern, [fill(text), text, fill("aé")]] as const), ...demanding.map(([pattern, text]) => [pattern, [text, text]] as const)]) {
    const first = cost(pattern, [...texts]);
    cost(pattern, [mixed("abcdefgh ", LONGEST, 7), mixed("ab", LONGEST, 8)]);
    assert.equal(cost(pattern, [...texts]), first, pattern);
    // Another cell computed meanwhile, as when a formula reads another formula's column.
    const work = formulaWork();
    const allowance = work.left;
    texts.forEach((text) => {
      try {
        patternReplace(pattern, text, "$1", true, work);
      } catch {
        // Counted all the same.
      }
      cost(pattern, [text]);
    });
    assert.equal(allowance - work.left, first, pattern);
  }
});

test("each formula column has an allowance of its own", () => {
  const costly = 'map(split(repeat("x,", 2000)), test(prop("Text"), "(?:a|b)*a(?:a|b){9}c" + index)).length()';
  const row = evaluated({ Reads: `prop("Text").replaceAllRegex("a", "b").length() + prop("Fine")`, Costly: costly, Fine: 'prop("Text").match("a").length() * 0' }, [{ Text: mixed("ab") }]).get("row-0")!;
  assert.deepEqual(row.values.Reads, { kind: "number", value: LONGEST });
  assert.equal(row.values.Costly?.kind, "error");
});

const sixteenAhead = Array.from({ length: 16 }, (_, i) => `(?=.{${i + 1}}a)`).join("");

test("a cell that is refused leaves the results of others as they are", () => {
  // The first rows go over the allowance after telling thousands of places apart. This text gave 18 when they were kept.
  const pattern = `${sixteenAhead}|b|(?:b|x){300}`;
  const refusedRows = Array.from({ length: 20 }, (_, i) => mixed("ab", 4_000, 102_720 + i));
  const rows = [...refusedRows, "aabbaaaaabababbaabaabbaabbbabaabbabaaabaabaab"].map((Text) => ({ Text }));
  const results = evaluated({ Count: `match(prop("Text"), ${JSON.stringify(pattern)}).length()` }, rows);
  for (let i = 0; i < 20; i++) assert.equal(results.get(`row-${i}`)!.values.Count?.kind, "error");
  assert.deepEqual(results.get("row-20")!.values.Count, { kind: "number", value: 19 });
});

test("a cell can go through any number of texts that differ in what a pattern asks", () => {
  const pattern = `${sixteenAhead}|b`;
  const work = formulaWork();
  work.left = work.patternsLeft = 1e12;
  for (let i = 0; i < 24; i++) {
    const text = mixed("ab", 1_500, 500 + i);
    assert.deepEqual(patternMatches(pattern, text, work), text.match(new RegExp(pattern, "g")));
  }
  endFormulaWork(work);
});

/**
 * What a unit stands for, counted: how often each block of the matcher's code ran, as the engine counts it for coverage,
 * and the elements that the engine's own functions went through for it. A cost that isn't in the units shows here on any
 * computer, whatever its speed.
 */
test("the units of a pattern are in proportion to what the matcher does", async () => {
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
  // Only code compiled from here on has its blocks counted: a copy of the module.
  const copy = "../src/formula-pattern.js?counted";
  const matcher = (await import(copy)) as typeof import("../src/formula-pattern.js");
  let elements = 0;
  const undo: (() => void)[] = [];
  const watch = (prototype: object, name: string, size: (self: ArrayLike<unknown>, args: number[]) => number) => {
    const methods = prototype as Record<string, (...args: unknown[]) => unknown>;
    const original = methods[name]!;
    methods[name] = function (this: ArrayLike<unknown>, ...args: unknown[]) {
      elements += size(this, args as number[]);
      return original.apply(this, args);
    };
    undo.push(() => (methods[name] = original));
  };
  for (const name of ["indexOf", "includes", "find", "findIndex", "map", "slice", "fill"]) watch(Array.prototype, name, (self) => self.length);
  const typed = Object.getPrototypeOf(Int32Array.prototype) as object;
  for (const name of ["indexOf", "slice", "set"]) watch(typed, name, (self) => self.length);
  watch(typed, "fill", (self, [, from = 0, to = self.length]) => to - from);

  const measured: [string, number][] = [];
  try {
    for (const [name, use] of Object.entries(laborious)) {
      await session.post("Profiler.takePreciseCoverage"); // Starts from zero.
      elements = 0;
      const work = formulaWork();
      const allowance = work.left;
      try {
        use(matcher, work);
      } catch (error) {
        if (!(error instanceof matcher.PatternWorkError)) throw error;
      }
      const units = allowance - work.left;
      endFormulaWork(work);
      const { result } = await session.post("Profiler.takePreciseCoverage");
      const code = result.find((script) => /formula-pattern\.[jt]s\?counted/.test(script.url));
      assert.ok(code, "the matcher's code is counted");
      const blocks = code.functions.reduce((sum, { ranges }) => sum + ranges.reduce((sum, { count }) => sum + count, 0), 0);
      measured.push([name, (blocks + elements / 8) / units]);
    }
  } finally {
    undo.forEach((restore) => restore());
    session.disconnect();
  }
  for (const [name, perUnit] of measured) assert.ok(perUnit < 1.5, `${name}: ${perUnit.toFixed(2)} a unit`);
});

/** Each stresses another part of the matcher: many repetitions, looks, groups, states, characters. */
const laborious: Record<string, (matcher: typeof import("../src/formula-pattern.js"), work: ReturnType<typeof formulaWork>) => void> = Object.fromEntries(
  (
    [
      ["counted repetitions, prepared", "(?:a{0,9}){9990}", () => ""],
      ["counted repetitions, read", "((?:a{0,9}){900})", () => "aaaa"],
      ["counted repetitions, read in what looks ahead", "(?:(?=((?:a{0,9}){9500}))){15}", () => ""],
      ["counted repetitions that prefer few", "((?:a{0,9}?){900})b", () => "aaaab"],
      ["counted repetitions on a text", "(?:a{0,30}b?){50}c", (i) => mixed("aaab", 300, i)],
      ["looks", `${sixteenAhead}|c`, (i) => mixed("ab", 300, i)],
      ["looks inside looks", "(?=(?=(?=(?=a.{9,20}b)a.{9,20}b)a.{9,20}b)a)", (i) => mixed("ab", 300, i)],
      ["groups", "(?:(a)|(b)|(c)|(d)|(e)|(f)|(g)|(h)|(i)|(j)|(k)|(l)|(m)|(n)|(o)|(p)|(q)|(r))*", (i) => mixed("abcdefghijklmnopqr", 300, i)],
      ["groups in what looks ahead", "(?=((a|b)*))", (i) => mixed("ab", 100, i)],
      ["states", "(?:a|b)*a(?:a|b){12}c", (i) => mixed("ab", 3_000, i)],
      ["short matches", "a?", (i) => mixed("ab", 3_000, i)],
      ["letters of many alphabets", "[α-ω]+|[а-я]+|é", (i) => mixed("αωдяéx", 3_000, i)],
      ["references", "(a+)(b+)\\1\\2c", (i) => mixed("aaab", 300, i)],
      ["references, far apart", "(a).*\\bz\\1", (i) => mixed("abz ", 1_000, i)],
      ["references after a word", "\\b(\\w+)\\b(?=.*?\\b\\1\\b)c", (i) => mixed("ab ", 1_000, i)],
      ["references behind", "(?<=\\1\\W*(\\w))x", (i) => mixed("ab ,", 1_000, i)],
      ["references after anything", "(.+)(?=.*\\1)x", (i) => mixed("abcd", 100, i)],
    ] as const
  ).map(([name, pattern, text]) => [
    name,
    (matcher, work) => {
      for (let i = 0; i < 40; i++) matcher.patternReplace(pattern, text(i), "$1", true, work);
    },
  ]),
);
