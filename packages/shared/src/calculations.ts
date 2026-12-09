import type { CellValue, DatabaseProperty, DateValue, PropertyType, RollupValue } from "./databases.js";
import type { FormulaResult } from "./formula.js";
import { t, type MessageKey } from "./i18n/index.js";

/** Calculations shown under table columns and computed by rollups. */
export const CALC_FUNCTIONS = [
  "count_all",
  "count_values",
  "count_unique",
  "count_empty",
  "count_not_empty",
  "percent_empty",
  "percent_not_empty",
  "sum",
  "average",
  "median",
  "min",
  "max",
  "range",
  "earliest",
  "latest",
  "date_range",
  "checked",
  "unchecked",
  "percent_checked",
  "percent_unchecked",
] as const;
export type CalcFunction = (typeof CALC_FUNCTIONS)[number];

/** Name of a calculation, in the current language. */
export function calcLabel(fn: CalcFunction): string {
  return t(`calc.${fn}` as MessageKey);
}

/**
 * Result of a calculation. "number" values keep the unit of the column (currency…),
 * "count" and "days" are plain integers, "percent" goes from 0 to 100.
 */
export type CalcResult =
  | { kind: "number"; value: number }
  | { kind: "count"; value: number }
  | { kind: "percent"; value: number }
  | { kind: "days"; value: number }
  | { kind: "date"; value: string };

const NUMERIC: readonly PropertyType[] = ["number", "currency", "percent"];
const DATES: readonly PropertyType[] = ["date", "created_time", "last_edited_time"];
const GENERIC: CalcFunction[] = ["count_all", "count_values", "count_unique", "count_empty", "count_not_empty", "percent_empty", "percent_not_empty"];

/** Calculations that make sense for a column of the given type. */
export function calcFunctionsFor(type: PropertyType): CalcFunction[] {
  // A formula's result type is only known per row: offer everything, results adapt.
  if (type === "formula")
    return [...GENERIC, "sum", "average", "median", "min", "max", "range", "earliest", "latest", "date_range", "checked", "percent_checked"];
  if (type === "checkbox") return ["count_all", "checked", "unchecked", "percent_checked", "percent_unchecked"];
  if (NUMERIC.includes(type)) return [...GENERIC, "sum", "average", "median", "min", "max", "range"];
  if (DATES.includes(type)) return [...GENERIC, "earliest", "latest", "date_range"];
  return GENERIC;
}

/**
 * Values of a rollup column turned into plain values: computed numbers stay numbers (typed as
 * "number"), lists of original values are flattened and keep the type of the property they come from.
 */
export function rollupCalcInput(values: CellValue[], target: DatabaseProperty | null): { values: CellValue[]; type: PropertyType } {
  const rollups = values as (RollupValue | null)[];
  if (rollups.some((v) => v && v.kind === "list")) {
    return { values: rollups.flatMap((v) => (v && v.kind === "list" ? v.values : [])), type: target?.type ?? "text" };
  }
  const first = rollups.find((v) => v);
  const type: PropertyType = first?.kind === "date" ? "date" : "number";
  return {
    values: rollups.map((v) => (!v || v.kind === "list" ? null : v.kind === "date" ? { start: v.value } : v.value)),
    type,
  };
}

/** Formula results turned into plain values, typed after the first non-empty result. */
export function formulaCalcInput(values: CellValue[]): { values: CellValue[]; type: PropertyType } {
  const results = values as (FormulaResult | null)[];
  const first = results.find((v) => v && v.kind !== "error");
  const type: PropertyType = first?.kind === "number" ? "number" : first?.kind === "boolean" ? "checkbox" : first?.kind === "date" ? "date" : "text";
  return {
    values: results.map((v): CellValue => {
      if (!v || v.kind === "error") return null;
      if (v.kind === "date") return { start: v.value };
      return v.value;
    }),
    type,
  };
}

const isEmpty = (v: CellValue) => v === null || v === undefined || v === "" || v === false || (Array.isArray(v) && v.length === 0);

function dateOf(v: CellValue): string | null {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "start" in v) return (v as DateValue).start;
  return null;
}

function percent(count: number, total: number): CalcResult {
  return { kind: "percent", value: total ? (count / total) * 100 : 0 };
}

function numbers(values: CellValue[]) {
  return values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
}

/** Computes a calculation over the values of a column (or of related rows, for rollups). */
export function computeCalc(fn: CalcFunction, values: CellValue[], _type: PropertyType, parseDate: (value: string) => number = Date.parse): CalcResult | null {
  const total = values.length;
  switch (fn) {
    case "count_all":
      return { kind: "count", value: total };
    case "count_values": {
      let count = 0;
      for (const v of values) if (!isEmpty(v)) count += Array.isArray(v) ? v.length : 1;
      return { kind: "count", value: count };
    }
    case "count_unique": {
      const seen = new Set<string>();
      for (const v of values) if (!isEmpty(v)) for (const item of Array.isArray(v) ? v : [v]) seen.add(JSON.stringify(item));
      return { kind: "count", value: seen.size };
    }
    case "count_empty":
    case "count_not_empty":
    case "percent_empty":
    case "percent_not_empty": {
      let filled = 0;
      for (const v of values) if (!isEmpty(v)) filled++;
      const count = fn === "count_empty" || fn === "percent_empty" ? total - filled : filled;
      return fn === "count_empty" || fn === "count_not_empty" ? { kind: "count", value: count } : percent(count, total);
    }
    case "checked":
    case "unchecked":
    case "percent_checked":
    case "percent_unchecked": {
      const checked = fn === "checked" || fn === "percent_checked";
      const count = values.reduce<number>((n, value) => ((value === true) === checked ? n + 1 : n), 0);
      return fn === "checked" || fn === "unchecked" ? { kind: "count", value: count } : percent(count, total);
    }
  }
  if (fn === "earliest" || fn === "latest" || fn === "date_range") {
    let earliest: string | null = null;
    let latest: string | null = null;
    let lo = Infinity;
    let hi = -Infinity;
    for (const v of values) {
      const original = dateOf(v);
      if (original === null) continue;
      const time = parseDate(original);
      if (Number.isNaN(time)) continue;
      // Preserve the first original spelling on a tie, including date-only values.
      if (earliest === null || time < lo) {
        earliest = original;
        lo = time;
      }
      if (latest === null || time > hi) {
        latest = original;
        hi = time;
      }
    }
    if (earliest === null || latest === null) return null;
    if (fn === "date_range") return { kind: "days", value: Math.round((hi - lo) / 86_400_000) };
    return { kind: "date", value: fn === "earliest" ? earliest : latest };
  }
  const nums = numbers(values);
  if (!nums.length) return fn === "sum" ? { kind: "number", value: 0 } : null;
  let value: number;
  switch (fn) {
    case "sum":
      value = nums.reduce((a, b) => a + b, 0);
      break;
    case "average":
      value = nums.reduce((a, b) => a + b, 0) / nums.length;
      break;
    case "median": {
      nums.sort((a, b) => a - b);
      const mid = nums.length >> 1;
      value = nums.length % 2 ? nums[mid]! : (nums[mid - 1]! + nums[mid]!) / 2;
      break;
    }
    case "min":
    case "max":
    case "range": {
      let lo = nums[0]!;
      let hi = lo;
      for (const n of nums) {
        if (n < lo) lo = n;
        // A stable sort takes the last tied maximum, including signed zero.
        if (n >= hi) hi = n;
      }
      value = fn === "min" ? lo : fn === "max" ? hi : hi - lo;
      break;
    }
    default:
      return null;
  }
  // Floating point noise from sums of amounts (0.1 + 0.2).
  return { kind: "number", value: Math.round(value * 1e9) / 1e9 };
}
