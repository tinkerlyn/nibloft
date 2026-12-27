import {
  applyView,
  computeCalc,
  computeFormula,
  evaluateFormula,
  formulaReferences,
  groupRows,
  makeDate,
  parseFormula,
  toFormulaResult,
  type DatabaseProperty,
  type DatabaseRow,
  type FValue,
  type ViewContext,
} from "../../src/reuse/database";
import { setLocaleResolver } from "../../src/reuse/i18n";
import { defineCorpus, type Value } from "./suite";

export const databaseCorpus = defineCorpus("Database", (test) => {
  // Goldens from apps/server/test/formula.test.ts and formula-advanced.test.ts.
  const formulas: [string, Value, Record<string, FValue>?][] = [
    ['prop("HT") * 1.2', { kind: "number", value: 120 }, { HT: 100 }],
    ["1 + 2 * 3 ^ 2", { kind: "number", value: 19 }],
    ["0.1 + 0.2", { kind: "number", value: 0.3 }],
    ['"Facture " + prop("N") + " : " + 12.5', { kind: "text", value: "Facture F-12 : 12,5" }, { N: "F-12" }],
    ['dateAdd(prop("D"), 1, "months")', { kind: "date", value: "2026-02-28" }, { D: makeDate("2026-01-31") }],
    ['formatDate(prop("D"), "DD MMMM YYYY")', { kind: "text", value: "31 janvier 2026" }, { D: makeDate("2026-01-31") }],
    ['dateEnd(dateRange(parseDate("2026-01-01"), parseDate("2026-01-15")))', { kind: "date", value: "2026-01-15" }],
    ['week(parseDate("2026-12-31"))', { kind: "number", value: 53 }],
    ['join(sort(["b", "c", "a"]), "")', { kind: "text", value: "abc" }],
    ['join(sort(["z", "é", "a"]), "")', { kind: "text", value: "aéz" }],
    ["map([[1, 2], [3]], sum(map(current, current * 10)))", { kind: "list", value: ["30", "30"] }],
  ];
  for (const [src, expected, props = {}] of formulas) {
    test(
      `formula ${src}`,
      () => {
        setLocaleResolver(() => "fr");
        try {
          return toFormulaResult(evaluateFormula(parseFormula(src), (name) => props[name] ?? null));
        } finally {
          setLocaleResolver(() => "en");
        }
      },
      expected,
    );
  }
  // The app's engine has regular expressions of its own: formulas must not use them.
  const patterns: [string, string, string, Value][] = [
    ["Invoice 1234567", "\\B(?=(\\d{3})+(?!\\d))", " ", { kind: "text", value: "Invoice 1 234 567" }],
    ["2026-12-27", "(?<y>\\d+)-(\\d+)-(\\d+)", "$3/$2/$<y>", { kind: "text", value: "27/12/2026" }],
    ["the the end", "\\b(\\w+) \\1\\b", "$1", { kind: "text", value: "the end" }],
    ["Été ÉTÉ été", "(?i:É)t", "[$&]", { kind: "text", value: "[Ét]é ÉTÉ [ét]é" }],
    ["aéb\u2028c d", "[^\\w\\s]|^b|\\s$", "<$`|$'>", { kind: "text", value: "a<a|b\u2028c d>b\u2028c d" }],
    ["ab", "(z)?(?:(a)|b)*?$", "$1-$2", { kind: "text", value: "--" }],
    ["x8", "[^]*?_^|x", "y", { kind: "text", value: "y8" }],
    ["a".repeat(5000), "(a*)*b", "", { kind: "text", value: "a".repeat(5000) }],
    ["a".repeat(5000), "(?=(a*))a", "$1", { kind: "error", value: "replaceAllRegex(): this regular expression is too long, or takes too much work on this text." }],
    ["a", "(a", "", { kind: "error", value: "replaceAllRegex(): invalid regular expression “(a”." }],
  ];
  for (const [text, pattern, by, expected] of patterns) {
    test(
      `formula pattern ${pattern}`,
      () => {
        const columns: Record<string, FValue> = { Text: text, Pattern: pattern, By: by };
        try {
          return toFormulaResult(evaluateFormula(parseFormula('replaceAllRegex(prop("Text"), prop("Pattern"), prop("By"))'), (name) => columns[name] ?? null));
        } catch (error) {
          return { kind: "error", value: (error as Error).message };
        }
      },
      expected,
    );
  }
  // What a cell may compute is counted the same everywhere: these are just within the allowance, and just beyond.
  const demanding: [string, Value][] = [
    ['split(repeat("x,", 1092), ",").map(split(repeat("y,", 200), ",").length()).sum()', { kind: "number", value: 219_693 }],
    ['split(repeat("x,", 1093), ",").map(split(repeat("y,", 200), ",").length()).sum()', { kind: "error", value: "This formula has too much to compute in one cell: its lists or texts are too long." }],
    ['sort(split(repeat("éa,ea,", 3), ","))', { kind: "list", value: ["ea", "ea", "ea", "éa", "éa", "éa", ""] }],
    ['replace("a-b-c", "-", "[$&$$$`]")', { kind: "text", value: "a[-$a]b-c" }],
    [`replaceAll("${"ab".repeat(80)}", "${"ab".repeat(40)}", "$&")`, { kind: "text", value: "$&$&" }],
    ['replaceAllRegex("red, blue1, green, blue1, red", "([^,]+), (?=.*\\\\1)", "")', { kind: "text", value: "green, blue1, red" }],
  ];
  for (const [expression, expected] of demanding) {
    test(
      `formula within the allowance ${expression.slice(0, 60)}`,
      () => {
        try {
          return computeFormula(parseFormula(expression), () => null);
        } catch (error) {
          return { kind: "error", value: (error as Error).message };
        }
      },
      expected,
    );
  }
  test("formula property references", () => formulaReferences(parseFormula('prop("Net") * (1 + prop("Tax"))')), ["Net", "Tax"]);

  test(
    "view filters, natural sorts and groups, and aggregates the visible rows",
    () => {
      const name: DatabaseProperty = { id: "name", name: "Nom", type: "title", config: {}, position: 0 };
      const amount: DatabaseProperty = { id: "amount", name: "Montant", type: "number", config: {}, position: 1 };
      const team: DatabaseProperty = { id: "team", name: "Équipe", type: "text", config: {}, position: 2 };
      const row = (id: string, title: string, total: number, group: string | null): DatabaseRow => ({
        id,
        title,
        pageType: "document",
        icon: null,
        cover: null,
        coverPosition: 0,
        createdAt: "2026-01-31",
        updatedAt: "2026-01-31",
        createdBy: null,
        values: { amount: total, team: group },
      });
      const ctx: ViewContext = {
        properties: [name, amount, team],
        rows: [row("a", "Étape 10", 10, "z"), row("b", "étape 2", 4, "é"), row("c", "Etape 2", 6, "é"), row("d", "Étape 1", 1, null)],
        people: {},
        related: {},
        rollupTargets: {},
      };
      setLocaleResolver(() => "fr");
      try {
        const visible = applyView(ctx, { filters: [{ propertyId: amount.id, operator: "gte", value: 4 }], sorts: [{ propertyId: name.id, direction: "asc" }] });
        return {
          ids: visible.map(({ id }) => id),
          groups: groupRows(team, visible, ctx).map(({ key, rows }) => ({ key, ids: rows.map(({ id }) => id) })),
          sum: computeCalc(
            "sum",
            visible.map(({ values }) => values.amount!),
            "number",
          ),
        };
      } finally {
        setLocaleResolver(() => "en");
      }
    },
    {
      ids: ["b", "c", "a"],
      groups: [
        { key: "é", ids: ["b", "c"] },
        { key: "z", ids: ["a"] },
        { key: "", ids: [] },
      ],
      sum: { kind: "number", value: 20 },
    },
  );
});
