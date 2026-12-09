import {
  applyView,
  computeCalc,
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
