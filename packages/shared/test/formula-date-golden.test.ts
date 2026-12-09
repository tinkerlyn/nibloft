import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compareFormulaDates, type FormulaDateFixture } from "./formula-date-check.js";

const golden = JSON.parse(readFileSync(new URL("./fixtures/formula-dates.json", import.meta.url), "utf8")) as FormulaDateFixture;

for (const fixture of golden.cases) {
  test(`matches original server Date parsing and arithmetic in ${fixture.timeZone}`, () => {
    const { differences } = compareFormulaDates(golden, fixture);
    assert.equal(differences.length, 0, JSON.stringify(differences.slice(0, 20), null, 2));
  });
}
