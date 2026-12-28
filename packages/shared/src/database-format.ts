import { dateTimeFormat, numberFormat, t, tIn, type Locale } from "./i18n/index.js";
import type { CellValue, DatabaseProperty, DateValue, FileValue, PropertyType } from "./databases.js";
import { rowKeyText } from "./row-keys.js";
import type { CalcResult } from "./calculations.js";

export function formatNumber(value: number, prop: DatabaseProperty, locale?: string): string {
  const decimals = prop.config.decimals;
  const opts: Intl.NumberFormatOptions =
    decimals !== undefined ? { minimumFractionDigits: decimals, maximumFractionDigits: decimals } : { maximumFractionDigits: 10 };
  if (prop.type === "currency") return numberFormat({ style: "currency", currency: prop.config.currency ?? "EUR", ...opts }, locale).format(value);
  if (prop.type === "percent") return numberFormat({ style: "percent", ...opts }, locale).format(value / 100);
  return numberFormat(opts, locale).format(value);
}

const dateFmt = (locale?: string) => dateTimeFormat({ day: "numeric", month: "short", year: "numeric" }, locale);
const dateTimeFmt = (locale?: string) => dateTimeFormat({ day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }, locale);

export function formatDateString(iso: string, locale?: string): string {
  const hasTime = iso.length > 10;
  const d = hasTime ? new Date(iso) : new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return (hasTime ? dateTimeFmt : dateFmt)(locale).format(d);
}

const timeFmt = (locale?: string) => dateTimeFormat({ hour: "2-digit", minute: "2-digit" }, locale);

export function formatDate(v: DateValue, locale?: string): string {
  if (!v.end) return formatDateString(v.start, locale);
  // Same day with times: "14 Oct 2026, 14:00 → 15:00".
  if (v.end.length > 10 && v.start.length > 10 && v.end.slice(0, 10) === v.start.slice(0, 10)) {
    const end = new Date(v.end);
    if (!Number.isNaN(end.getTime())) return `${formatDateString(v.start, locale)} → ${timeFmt(locale).format(end)}`;
  }
  return `${formatDateString(v.start, locale)} → ${formatDateString(v.end, locale)}`;
}

export type DatabaseFormat = { numberLocale?: string; dateLocale?: string; locale?: Locale };

/** Plain-text rendering of a cell (used for copy, titles, read-only displays). `key`: the row's key in an ID column. */
export function formatValue(prop: DatabaseProperty, value: CellValue, people: Record<string, string>, format: DatabaseFormat = {}, key?: string): string {
  if (value === null || value === undefined || value === "") return "";
  switch (prop.type) {
    case "number":
    case "currency":
    case "percent":
      return typeof value === "number" ? formatNumber(value, prop, format.numberLocale) : "";
    case "date":
      return formatDate(value as DateValue, format.dateLocale);
    case "created_time":
    case "last_edited_time":
      return formatDateString(value as string, format.dateLocale);
    case "select":
    case "status":
      return prop.config.options?.find((o) => o.id === value)?.name ?? "";
    case "multi_select":
      return (value as string[])
        .map((id) => prop.config.options?.find((o) => o.id === id)?.name)
        .filter(Boolean)
        .join(", ");
    case "person":
    case "created_by":
    case "last_edited_by":
      return (value as string[]).map((id) => people[id] ?? "?").join(", ");
    case "unique_id":
      return rowKeyText(prop.config, value, key);
    case "checkbox":
      return value ? "✓" : "";
    case "file":
      return (value as FileValue[]).map((f) => f.name).join(", ");
    default:
      return String(value);
  }
}

const NUMERIC: PropertyType[] = ["number", "currency", "percent"];

/** Text of a calculation result; numbers take the format of `prop` (currency…) when it is numeric. */
/** The property whose number format applies: a formula is shown with its chosen format. */
export function numberFormatOf(prop: DatabaseProperty): DatabaseProperty {
  return prop.type === "formula" ? { ...prop, type: prop.config.formulaFormat ?? "number" } : prop;
}

export function formatCalc(r: CalcResult, prop: DatabaseProperty | null | undefined, format: DatabaseFormat = {}): string {
  const fmt = prop ? numberFormatOf(prop) : null;
  switch (r.kind) {
    case "number":
      return fmt && NUMERIC.includes(fmt.type)
        ? formatNumber(r.value, fmt, format.numberLocale)
        : numberFormat({ maximumFractionDigits: 2 }, format.numberLocale).format(r.value);
    case "count":
      return numberFormat(undefined, format.numberLocale).format(r.value);
    case "percent":
      return numberFormat({ style: "percent", maximumFractionDigits: 1 }, format.numberLocale).format(r.value / 100);
    case "days":
      return format.locale ? tIn(format.locale, "calc.days", { count: r.value }) : t("calc.days", { count: r.value });
    case "date":
      return formatDateString(r.value, format.dateLocale);
  }
}

/** Parses a typed number, with a decimal point or comma ("1 234,5", "12.5 €", "20 %"). */
export function parseNumberInput(s: string): number | null {
  const cleaned = s.replace(/[\s €$£%]/g, "").replace(",", ".");
  if (cleaned === "") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : NaN;
}
