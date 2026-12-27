import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateFormula, FormulaError, parseFormula } from "../src/formula.js";

const matches = (text: string, pattern: string) =>
  evaluateFormula(parseFormula('match(prop("Text"), prop("Pattern"))'), (name) => (name === "Text" ? text : pattern));

test("patterns in formulas: simple ones run, long or nested ones are refused", () => {
  assert.deepEqual(matches("a1 b22", "[a-z]\\d+"), ["a1", "b22"]);
  assert.deepEqual(matches("ab ab", "(ab)"), ["ab", "ab"]);
  assert.deepEqual(matches("a".repeat(200), "a".repeat(200)), ["a".repeat(200)]);
  const refused = (pattern: string, message: RegExp) =>
    assert.throws(
      () => matches("aaa", pattern),
      (error) => error instanceof FormulaError && message.test(error.message),
      pattern,
    );
  for (const pattern of ["(a+)+", "(a|aa)*", "(a{2})+", "(\\(*)+", "a*b*c*d*e*", "a{1,}b{1,}c{1,}d{1,}e{1,}", "a".repeat(201), `(${"*".repeat(300)}`])
    refused(pattern, /too complex/);
  refused("(a", /invalid regular expression/);
});
