import assert from "node:assert/strict";
import { test } from "node:test";
import { accountManagementDestination } from "../src/account-management.js";
import { cellFromText, fillTemplate } from "../src/buttons.js";
import { evaluateFormula, parseFormula, renameFormulaReference } from "../src/formula.js";
import { normalizeHref } from "../src/links.js";
import { mobileRedirectUriSchema } from "../src/mobile.js";

/**
 * The server is one process: while it reads a text it answers nobody else, so the time must stay in proportion to the
 * text. Each reader gets awkward texts twice as long each time. What is measured is processor time, which a busy
 * computer hardly changes, and the bound is many times what is needed. A reader that takes four times as long for
 * twice the text goes over it at an early length, so that this fails within seconds instead of running on.
 */
const LONGEST = 1_024_000;
const MOST_MS = 1000;

function staysQuick(name: string, read: (length: number) => unknown) {
  test(name, () => {
    for (let length = 1000; length <= LONGEST; length *= 2) {
      const before = process.cpuUsage();
      read(length);
      const { user, system } = process.cpuUsage(before);
      assert.ok((user + system) / 1000 < MOST_MS, `${length} characters took ${Math.round((user + system) / 1000)} ms`);
    }
  });
}

const columns = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`row.Column ${i}`, "x"]));
staysQuick("a placeholder that is never closed", (n) => fillTemplate(`{{${" ".repeat(n)}`, {}));
staysQuick("a placeholder with many spaces", (n) => fillTemplate(`{{${" a".repeat(n / 2)}}`, {}));
staysQuick("many opening braces", (n) => fillTemplate("{{ ".repeat(n / 3), {}));
staysQuick("many placeholders and many columns", (n) => fillTemplate("{{a}}".repeat(n / 5), columns));
staysQuick("a formula that is never closed", (n) => fillTemplate(`{{${" ".repeat(n)}={{=${" ".repeat(n)}`, {}, undefined, String));
staysQuick("a long text for a date", (n) => {
  for (const text of ["remind a ", "a la 1", "1 "])
    assert.throws(() => cellFromText("date", text.repeat(n / text.length), { now: new Date(2026, 11, 27), userId: "u" }));
});
staysQuick("an address that is almost an e-mail address", (n) => normalizeHref(`a@${".".repeat(n)}@`));
staysQuick("a scheme that is almost an app's", (n) => mobileRedirectUriSchema.safeParse(`a${".a".repeat(n / 2)}+:/x`));
staysQuick("a host name with many dots", (n) => accountManagementDestination(`https://${".".repeat(n)}a/`, "https://notes.example"));

staysQuick("a formula with many spaces whose column is renamed", (n) => renameFormulaReference(`${" ".repeat(n)}prop("A")`, "A", "B"));

const matching = parseFormula('test("a", prop("Pattern"))');
for (const part of ["*", "\\(*"])
  staysQuick(`a long pattern in a formula: ${part}`, (n) => assert.throws(() => evaluateFormula(matching, () => `(${part.repeat(n / part.length)}`)));
