import { parseNaturalDate, valueSchema, type CellValue, type DatabaseProperty, type DateOrder, type DateValue, type FileValue } from "../../../reuse/database";
import type { DraftInput } from "../core/drafts";
import { parseCellText } from "../core/value";
import type { RelatedRowDraft } from "../../model/types";
import { dateDraft, dateValue, type DateDraft } from "./date";

export function encodeAdvancedDraft(prop: DatabaseProperty, value: CellValue) {
  return JSON.stringify(prop.type === "date" ? dateDraft(value as DateValue | null, prop.config.includeTime) : value);
}

function decode(input: DraftInput): unknown {
  if (typeof input !== "string") return;
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return;
  }
}

export function readDateDraft(input: DraftInput, prop: DatabaseProperty, order: DateOrder): DateDraft | undefined {
  const value = decode(input) as Partial<DateDraft> | undefined;
  if (
    !value ||
    typeof value.start !== "string" ||
    typeof value.end !== "string" ||
    typeof value.startTime !== "string" ||
    typeof value.endTime !== "string" ||
    typeof value.hasEnd !== "boolean" ||
    typeof value.withTime !== "boolean"
  ) {
    if (typeof input !== "string" || (input.trim() && (!/\d{4}/.test(input) || /^[{[]/.test(input.trim())))) return;
    const previous = parseCellText(prop, input, "en", order);
    if (previous !== undefined) return dateDraft(previous as DateValue | null, prop.config.includeTime);
    return;
  }
  return value as DateDraft;
}

export function readRelationDraft(input: DraftInput): { value: string[] | null; relatedRows: RelatedRowDraft[] } | undefined {
  const parsed = decode(input);
  const draft = parsed && typeof parsed === "object" && !Array.isArray(parsed) && "value" in parsed && "relatedRows" in parsed ? parsed : undefined;
  const value = valueSchema("relation").safeParse(draft ? draft.value : parsed);
  if (!value.success) return;
  const rows = draft?.relatedRows;
  if (draft && !Array.isArray(rows)) return;
  const relatedRows: RelatedRowDraft[] = (Array.isArray(rows) ? rows : []).filter(
    (row): row is RelatedRowDraft =>
      !!row &&
      typeof row.id === "string" &&
      typeof row.title === "string" &&
      !!row.title.trim() &&
      row.title.length <= 500 &&
      ((value.data as string[] | null)?.includes(row.id) ?? false),
  );
  return { value: value.data as string[] | null, relatedRows };
}

export function pickerDay(input: string, order: DateOrder) {
  const day = parseNaturalDate(input.trim(), undefined, order)?.date;
  return day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined;
}

const minute = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export function parseAdvancedDraft(prop: DatabaseProperty, input: DraftInput, order: DateOrder): CellValue | undefined {
  if (prop.type !== "date") {
    if (prop.type === "relation") return readRelationDraft(input)?.value;
    const value = valueSchema(prop.type).safeParse(decode(input));
    return value.success ? value.data : undefined;
  }
  const draft = readDateDraft(input, prop, order);
  if (!draft) return;
  const start = draft.start.trim() ? pickerDay(draft.start, order) : "";
  const end = draft.hasEnd && draft.end.trim() ? pickerDay(draft.end, order) : "";
  if (start === undefined || end === undefined || (!start && end)) return;
  if (draft.withTime && [draft.startTime, ...(draft.hasEnd ? [draft.endTime] : [])].some((time) => !!time && !minute.test(time))) return;
  // Time uses wall-clock components, including minutes skipped or repeated by the device time zone.
  return dateValue({ ...draft, start, end });
}

/**
 * A file cell's draft as a change to the cell's current value: what the person removed from the value the draft started
 * from is removed, what they added is added, and everything else in the current value stays (files a browser added,
 * files this iPad queued while the editor was open).
 */
export function mergeFileDraft(base: CellValue, draft: CellValue, current: CellValue): CellValue {
  const files = (value: CellValue) => (Array.isArray(value) ? (value as FileValue[]) : []);
  const ids = (value: CellValue) => new Set(files(value).map(({ id }) => id));
  const before = ids(base);
  const kept = ids(draft);
  const removed = new Set([...before].filter((id) => !kept.has(id)));
  const next = files(current).filter(({ id }) => !removed.has(id));
  const present = new Set(next.map(({ id }) => id));
  for (const file of files(draft)) if (!before.has(file.id) && !present.has(file.id) && !removed.has(file.id)) next.push(file);
  return next.length ? next : null;
}
