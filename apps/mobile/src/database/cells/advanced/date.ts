import type { DateValue } from "../../../reuse/database";

export type DateDraft = {
  start: string;
  startTime: string;
  end: string;
  endTime: string;
  hasEnd: boolean;
  withTime: boolean;
};

export function dateDraft(value: DateValue | null, includeTime = false): DateDraft {
  const startTime = value?.start.slice(11, 16) ?? "";
  const endTime = value?.end?.slice(11, 16) ?? "";
  return {
    start: value?.start.slice(0, 10) ?? "",
    startTime,
    end: value?.end?.slice(0, 10) ?? "",
    endTime,
    hasEnd: Boolean(value?.end),
    withTime: includeTime || Boolean(startTime || endTime),
  };
}

function join(day: string, time: string, withTime: boolean) {
  return withTime && time ? `${day}T${time}` : day;
}

/** HTML date and time inputs save wall-clock values. Apply the same rule to the native picker. */
export function dateValue(draft: DateDraft): DateValue | null {
  if (!draft.start) return null;
  const start = join(draft.start, draft.startTime, draft.withTime);
  const end = draft.hasEnd && draft.end ? join(draft.end, draft.endTime, draft.withTime) : null;
  return { start, end: end && end < start ? start : end };
}

export function changeDate(draft: DateDraft, patch: Partial<DateDraft>): DateDraft {
  const next = { ...draft, ...patch };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(next.start) || !/^\d{4}-\d{2}-\d{2}$/.test(next.end)) return next;
  const value = dateValue(next);
  return value?.end && value.end !== join(next.end, next.endTime, next.withTime) ? { ...next, end: next.start, endTime: next.startTime } : next;
}

export function todayForPicker(now = new Date()) {
  const part = (value: number) => String(value).padStart(2, "0");
  return [String(now.getFullYear()).padStart(4, "0"), part(now.getMonth() + 1), part(now.getDate())].join("-");
}

export function formatPickerDay(day: string, locale: string, order: "dmy" | "mdy") {
  const utc = new Date(day + "T00:00:00Z");
  if (Number.isNaN(utc.getTime())) return day;
  const parts = new Intl.DateTimeFormat(locale, { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" }).formatToParts(utc);
  const two = order === "dmy" ? ["day", "month"] : ["month", "day"];
  const values = two.map((type) => parts.find((part) => part.type === type)?.value ?? "");
  return parts.map((part) => (two.includes(part.type) ? values.shift() : part.value)).join("");
}
