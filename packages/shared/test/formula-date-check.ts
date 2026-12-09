import { formulaOperations, parseFormula } from "../src/formula";

export interface FormulaDateFixture {
  inputs: string[];
  expressions: string[];
  cases: { timeZone: string; parsed: unknown[]; results: unknown[] }[];
}

export function compareFormulaDates(fixture: FormulaDateFixture, { timeZone, parsed, results }: FormulaDateFixture["cases"][number]) {
  const ops = formulaOperations("en", timeZone);
  const differences: { input: string; actual: unknown; expected: unknown }[] = [];
  function compare(input: string, actual: unknown, expected: unknown) {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) differences.push({ input, actual, expected });
  }
  fixture.inputs.forEach((value, i) => {
    const date = ops.makeDate(value);
    compare(value, date ? [date.date.getTime(), date.time] : null, parsed[i]);
  });
  fixture.expressions.forEach((expression, i) => {
    let result: unknown;
    try {
      result = ops.toFormulaResult(ops.evaluateFormula(parseFormula(expression), () => null));
    } catch (error) {
      result = { thrown: (error as Error).name };
    }
    compare(expression, result, results[i]);
  });
  return { count: fixture.inputs.length + fixture.expressions.length, differences };
}
