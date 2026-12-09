// From packages/shared: node --import tsx test/capture-formula-date-golden.ts <base checkout> > test/fixtures/formula-dates.json
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Formula from "../src/formula.js";

const basePath = process.argv[2];
if (!basePath) throw new Error("Pass the checkout of the original server.");
const cands: string[] = [];
const add = (...x: string[]) => cands.push(...x);
// systematic shapes
for (const d of ["2026", "2026-03", "2026-3", "2026-03-08", "2026-3-8", "2026-03-8", "20260308", "03/08/2026", "3/8/26", "8/3/2026", "2026/03/08", "2026.03.08", "Mar 8, 2026", "March 8 2026", "8 Mar 2026", "8 March 2026", "Sun Mar 08 2026", "Sunday, March 8, 2026", "March 2026", "Mar 2026", "1 Jan", "Jan 1", "12/31", "Dec 31"]) {
  add(d);
  for (const t of ["T02:30", " 02:30", "T02:30:00", " 02:30:00", "T02:30:00.5", " 2:30 AM", " 2:30 pm", "T02:30Z", " 02:30Z", "T02:30:00Z", " 02:30:00 Z", " 02:30 Z", "T02:30:00+01:00", " 02:30:00 +0100", " 02:30 +01:00", "T02:30:00 +0100", "T02:30+0100", " 02:30 GMT", " 02:30 UTC", " 02:30 PST", " 02:30 EDT", " 02:30 CEST", " 02:30 BST", " 02:30 IST", " 02:30 AEDT", " 02:30 (CET)", " 02:30 GMT+0100", " 02:30 GMT+1", " 02:30 UTC+1", " 02:30 UT", " 02:30 z", "Z", " Z", " UTC", " GMT", " +0100", " +01:00", " EST", " PST", "T00:00", "T24:00", "T00:00:60"]) add(d + t);
}
add("Tue Mar 08 2026 02:30:00 GMT+0100 (CET)", "Sun, 08 Mar 2026 02:30:00 GMT", "Sun, 08 Mar 2026 02:30:00 +0100", "2026-03-08T02:30:00.123456", "2026-03-08T02:30:00,5", "  2026-03-08T02:30  ", "2026-03-08\t02:30", "2026-03-08T02:30\n", "", " ", "x", "noon", "2026-03-08 24:00", "+002026-03-08", "+002026-03-08T02:30", "+012026-03-08T02:30", "-000001-03-08T02:30", "+275760-09-13T00:00:00.000Z", "2026-03-08T02:30:00.000-08:00", "0000-01-01", "0001-01-01", "0099-01-01T00:00", "0100-01-01T00:00");

// Include legacy forms whose classification depends on how the zone is written,
// plus strings near the valid Date range and on the two sides of clock changes.
for (const date of ["0026", "0026-3", "0026-03", "0026-03-08", "26-03-08", "99/1/2", "Jan 2 49", "2 January 50", "2026-03-08", "Sun, 08 Mar 2026"]) {
  for (const suffix of ["", "T03:04", "t03:04", "T24:00:00.0001", "T24:00:00.0000", "t00:00z", "T00:00 +00:00", " 03:04", " 03:04\tUTC", " 03:04 \t z", " 03:04z (UTC)", " 03:04 (z)", " 03:04 +1", " 03:04 -5", " 03:04 +1:3", " 03:04 +01:30", " 03:04 +0130", " 03:04 GMT-0530", " 03:04 UTC+05:30 (IST)", " 03:04 GMT +0130 (UTC)", " 03:04 uTc", " 03:04\n", "   gMt", " (GMT)", " 03:04 (a (b))", " 03:04 am", " 03::04AM", " 03:04:05.00123 Z"]) {
    add(date + suffix);
  }
}
for (const date of ["+275760-09-11", "+275760-09-12", "+275760-09-13", "-271821-04-19", "-271821-04-20", "-271821-04-21"]) {
  for (const suffix of ["", "T00:00", "T04:30:59.999", "T23:59", "T24:00", "T00:00Z", "T23:59+01:00"]) add(date + suffix);
}
add("2026-04-05T02:30", "2026-10-04T02:30", "2026-10-25T02:30", "1994-12-30T12:00", "1994-12-31T12:00", "1995-01-01T12:00", "January 31 2026", "2028-02-29", "13/02/2026", "08/03/2026", "1970-01-01 (PST)", "Janitor 1 1998", "2026-03-08 GMT +2300", "2026-03-08 +2300", "2026-03-08 +01:30", "2026-03-08 02:30 GMT+24:00", "2026-03-08 02:30 GMT+123:45", "2026-03-08 02:30 GMT+00:60");
const inputs = [...new Set(cands)];
const expressions = [
  'parseDate("2026")',
  'format(parseDate("2026-03"))',
  'timestamp(parseDate("2026-03-08 02:30:00 Z"))',
  'timestamp(parseDate("2026-03-08T02:30"))',
  'format(parseDate("+275760-09-12T23:59"))',
  'format(parseDate("+275760-09-13T04:30"))',
  'format(parseDate("-271821-04-19T23:59"))',
  'format(parseDate("-271821-04-20T00:30"))',
  'dateAdd(fromTimestamp(8640000000000000), -1, "days")',
  'dateAdd(fromTimestamp(-8640000000000000), 1, "days")',
  'dateAdd(fromTimestamp(8640000000000000), 1, "days")',
  'format(dateAdd(fromTimestamp(0), 25, "years"))',
  'formatDate(dateAdd(parseDate("1994-12-30T12:00"), 1, "days"), "YYYY-MM-DD HH:mm")',
  'formatDate(dateAdd(parseDate("1995-01-01T12:00"), -1, "days"), "YYYY-MM-DD HH:mm")',
];

const zones = ["UTC", "Europe/Amsterdam", "Australia/Sydney", "America/New_York", "Asia/Kolkata", "Pacific/Kiritimati"];
const timeZone = process.argv[3];
if (timeZone) {
  const base: typeof Formula = await import(pathToFileURL(resolve(basePath, "packages/shared/src/formula.ts")).href);
  const parsed = inputs.map((value) => {
    const date = base.makeDate(value);
    return date ? [date.date.getTime(), date.time] : null;
  });
  const results = expressions.map((expression) => {
    try {
      return base.toFormulaResult(base.evaluateFormula(base.parseFormula(expression), () => null));
    } catch (error) {
      return { thrown: (error as Error).name };
    }
  });
  console.log(JSON.stringify({ timeZone, parsed, results }));
} else {
  const cases = zones.map((zone) => {
    const result = spawnSync(process.execPath, [...process.execArgv, process.argv[1]!, basePath, zone], {
      env: { ...process.env, TZ: zone },
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  });
  console.log(JSON.stringify({ inputs, expressions, cases }));
}
