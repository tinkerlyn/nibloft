import {
  formatCalc,
  formatDateString,
  formatNumber,
  formatValue,
  intlLocale,
  numberFormat,
  numberFormatOf,
  parseNaturalDate,
  parseNumberInput,
  rowKeyText,
  spokenKey,
  tIn,
  valueSchema,
  type CellValue,
  type DatabaseFormat,
  type DatabaseProperty,
  type DateOrder,
  type DateValue,
  type FormulaResult,
  type Locale,
  type MessageKey,
  type RelatedRow,
  type RollupValue,
} from "../../../reuse/database";
import type { CellMark, ViewInfo, ViewRow } from "../../model";
import { fixedCell, rightsBeside } from "../../model/rights";
import type { ProjectedProperty } from "../../schema/projection";
import { advancedCells } from "../advanced/registry";
import type { AccountConnection } from "../../../connection/types";

export type CellLabels = {
  people: Record<string, string>;
  related: Record<string, RelatedRow>;
  rollupTargets: Record<string, DatabaseProperty | null>;
};
/** `spoken`: for VoiceOver, which reads "WEB-12" as "WEB minus 12". */
export type CellFormat = CellLabels & Required<DatabaseFormat> & { spoken?: boolean };

export function cellFormat(locale: Locale, dateOrder: DateOrder, labels: CellLabels): CellFormat {
  return { ...labels, locale, numberLocale: intlLocale(locale, null), dateLocale: intlLocale(locale, dateOrder) };
}

export function cellValue(row: ViewRow, prop: DatabaseProperty): CellValue {
  return prop.type === "title" ? row.row.title : (row.row.values[prop.id] ?? null);
}

export const cellKey = (row: ViewRow, prop: DatabaseProperty) => row.row.keys?.[prop.id];

/** The text of a row's first ID column that has one: WEB-12, TASK-12. */
export function rowKey(row: ViewRow["row"], properties: readonly DatabaseProperty[]): string {
  for (const { id, type, config } of properties) {
    const text = type === "unique_id" && rowKeyText(config, row.values[id], row.keys?.[id]);
    if (text) return text;
  }
  return "";
}

export function isDateRange(value: CellValue): boolean {
  return value !== null && typeof value === "object" && "end" in value && Boolean(value.end);
}

export function editKind(prop: DatabaseProperty, value: CellValue) {
  switch (prop.type) {
    case "title":
    case "text":
    case "number":
    case "currency":
    case "percent":
    case "url":
    case "email":
    case "phone":
      return "text";
    case "date":
      return isDateRange(value) ? undefined : "text";
    case "checkbox":
      return "checkbox";
    case "select":
    case "status":
    case "multi_select":
      return "options";
    default:
      return undefined;
  }
}

export function editText(prop: DatabaseProperty, value: CellValue, format: DatabaseFormat): string {
  if (value === null) return "";
  if (prop.type === "date") return (value as DateValue).start;
  if (typeof value === "number") {
    const decimal = numberFormat(undefined, format.numberLocale)
      .formatToParts(0.5)
      .find(({ type }) => type === "decimal")?.value;
    return decimal ? String(value).replace(".", decimal) : String(value);
  }
  return String(value);
}

function parseLocaleNumber(input: string, locale: string) {
  const ordinary = parseNumberInput(input);
  if (!Number.isNaN(ordinary)) return ordinary;

  const parts = numberFormat(undefined, locale).formatToParts(1234567.5);
  const group = parts.find(({ type }) => type === "group")?.value;
  const decimal = parts.find(({ type }) => type === "decimal")?.value;
  if (!group || !decimal) return NaN;
  const [whole, fraction, ...extra] = input.trim().split(decimal);
  if (!whole || !fraction || extra.length || !/^\d+$/.test(fraction)) return NaN;
  const [lead, ...groups] = whole.split(group);
  if (!lead || !/^[+-]?\d{1,3}$/.test(lead) || !groups.length || groups.some((digits) => !/^\d{3}$/.test(digits))) return NaN;
  return parseNumberInput([lead + groups.join(""), fraction].join(decimal));
}

export function parseCellText(prop: DatabaseProperty, input: string, locale: string, order: DateOrder, now?: Date) {
  if (editKind(prop, null) !== "text") return undefined;
  let value: CellValue = prop.type === "title" ? input : input.trim() || null;
  if (prop.type === "number" || prop.type === "currency" || prop.type === "percent") value = parseLocaleNumber(input, locale);
  if (prop.type === "date" && value !== null) {
    const dateText = input.trim();
    const isoTime = /^\d{4}-\d{2}-\d{2}T/.test(dateText);
    const date = isoTime
      ? /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(dateText) && parseNaturalDate(dateText.slice(0, 10), now, order)?.date === dateText.slice(0, 10)
        ? dateText
        : undefined
      : parseNaturalDate(dateText, now, order)?.date;
    if (!date) return undefined;
    value = { start: date, end: null };
  }
  const parsed = valueSchema(prop.type).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function formatCell(
  prop: DatabaseProperty,
  value: CellValue,
  format: CellFormat,
  account?: Pick<AccountConnection, "identity" | "displayName">,
  /** The row's key in an ID column (`cellKey`). */
  key?: string,
): string {
  if (value == null) return "";
  switch (prop.type) {
    case "person":
      return (value as string[])
        .map((id) => format.people[id] ?? (id === account?.identity.userId ? account?.displayName : undefined) ?? tIn(format.locale, "cell.unknownUser"))
        .join(", ");
    case "checkbox":
      return value ? "☑" : "☐";
    case "relation":
      return (value as string[])
        .map((id) => {
          const row = format.related[id];
          const rowKey = Object.values(row?.keys ?? {})[0];
          return [rowKey && (format.spoken ? spokenKey(rowKey) : rowKey), row?.title?.trim() || tIn(format.locale, "common.untitled")].filter(Boolean).join(" ");
        })
        .join(", ");
    case "unique_id": {
      const text = formatValue(prop, value, format.people, format, key);
      return format.spoken ? spokenKey(text) : text;
    }
    case "formula": {
      const result = value as FormulaResult;
      switch (result.kind) {
        case "number":
          return formatNumber(result.value, numberFormatOf(prop), format.numberLocale);
        case "boolean":
          return result.value ? "☑" : "☐";
        case "date":
          return formatDateString(result.value, format.dateLocale);
        case "list":
          return result.value.join(", ");
        case "error":
          return "⚠ " + result.value;
        default:
          return result.value;
      }
    }
    case "rollup": {
      const result = value as RollupValue;
      const target = format.rollupTargets[prop.id];
      if (result.kind !== "list") return formatCalc(result, target, format);
      return target
        ? result.values
            .map((entry) => formatCell(target, entry, format))
            .filter(Boolean)
            .join(", ")
        : "";
    }
    case "button":
      return "";
    default:
      return formatValue(prop, value, format.people, format);
  }
}

export function editDisposition(initial: CellValue, current: CellValue, candidate: CellValue | undefined) {
  if (candidate === undefined) return "invalid";
  const original = JSON.stringify(initial);
  const candidateText = JSON.stringify(candidate);
  const currentText = JSON.stringify(current);
  if (candidateText === original || candidateText === currentText) return "unchanged";
  return currentText === original ? "commit" : "conflict";
}

export function markLabel(mark: CellMark): MessageKey {
  return mark.source === "missing" ? "mobileDatabase.missing" : mark.stale ? "mobileDatabase.stale" : "mobileDatabase.partial";
}

/** Whether a row can be edited, which somebody with a part of the database can do in some of its rows. Without one: in any. */
export function writeReason(info: ViewInfo, rowCanEdit = true): MessageKey | undefined {
  if (!info.canEditCells || !rowCanEdit) return "mobileDatabase.readOnly";
}

export function cellWriteReason(info: ViewInfo, rowCanEdit: boolean, prop: DatabaseProperty, value: CellValue, mark?: CellMark): MessageKey | undefined {
  return (
    writeReason(info, rowCanEdit) ??
    (mark || (prop as ProjectedProperty).pending || fixedCell(info.schema, prop.id) || (!advancedCells.has(prop.type) && !editKind(prop, value)) ? "mobileDatabase.propertyReadOnly" : undefined)
  );
}

export function createReason(info: ViewInfo): MessageKey | undefined {
  return writeReason(info) ?? (info.canCreate ? undefined : rightsBeside(info.schema) ? "mobileDatabase.noNewRows" : "mobileDatabase.sharedRow");
}

/**
 * What a view says about its rows when this iPad cannot filter and sort it itself (archive issue 246): shown from the
 * server's list as of the last sync, or every row in manual order when there is no list. A calendar says the latter
 * with its own note.
 */
export function orderingNotice(info: ViewInfo): MessageKey | undefined {
  if (info.ordering === "server") return "mobileDatabase.viewFromServer";
  if (info.ordering !== "disabled") return undefined;
  if (info.orderingLimit === "too_large") return "mobileDatabase.viewTooLarge";
  return info.view?.type === "calendar" ? undefined : "mobileDatabase.viewNotExact";
}

export function reorderReason(info: ViewInfo): MessageKey | undefined {
  return (
    writeReason(info) ??
    (info.ordering !== "local"
      ? "mobileDatabase.orderingUncertain"
      : info.view?.config.sorts?.length
        ? "order.sortedBy"
        : !info.canReorder
          ? "mobileDatabase.reorderUnavailable"
          : undefined)
  );
}
