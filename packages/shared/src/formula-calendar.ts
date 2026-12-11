import { calendarDay, DATE_LIMIT, DAY_MS, GREGORIAN_CYCLE_MS, parseFormulaTime } from "./formula-date-parser.js";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
// Six-day IANA windows contain at most one offset transition. The extra day on
// each side of a block covers both the UTC and wall times of that transition.
const OFFSET_BLOCK_MS = 4 * DAY_MS;
const OFFSET_BLOCKS = 8192;

function timeClip(value: number): number {
  return Math.abs(value) <= DATE_LIMIT ? value : NaN;
}

function calendarParts(wall: Date, shift = 0) {
  return {
    year: wall.getUTCFullYear() + shift,
    month: wall.getUTCMonth(),
    day: wall.getUTCDate(),
    weekday: wall.getUTCDay(),
    hour: wall.getUTCHours(),
    minute: wall.getUTCMinutes(),
    second: wall.getUTCSeconds(),
  };
}

function partsOfWall(wall: number) {
  if (wall > DATE_LIMIT) return calendarParts(new Date(wall - GREGORIAN_CYCLE_MS), 400);
  if (wall < -DATE_LIMIT) return calendarParts(new Date(wall + GREGORIAN_CYCLE_MS), -400);
  return calendarParts(new Date(wall));
}

const OFFSET_FORMAT = {
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  era: "short",
} satisfies Intl.DateTimeFormatOptions;

function readWallFields(formatter: Intl.DateTimeFormat, at: number) {
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let beforeChrist = false;
  for (const { type, value } of formatter.formatToParts(at)) {
    if (type === "year") year = Number(value);
    else if (type === "month") month = Number(value);
    else if (type === "day") day = Number(value);
    else if (type === "hour") hour = Number(value) % 24;
    else if (type === "minute") minute = Number(value);
    else if (type === "second") second = Number(value);
    else if (type === "era") beforeChrist = value === "BC";
  }
  return { year: beforeChrist ? 1 - year : year, month, day, clock: hour * HOUR_MS + minute * MINUTE_MS + second * 1000 };
}

type WallFields = ReturnType<typeof readWallFields>;
const dayOrder = ({ year, month, day }: WallFields) => (year * 12 + month) * 32 + day;
const GREGORIAN_REFORM = Date.UTC(1582, 9, 16);
let utcFormatter: Intl.DateTimeFormat | undefined;

function readOffset(formatter: Intl.DateTimeFormat, at: number): number {
  const wall = readWallFields(formatter, at);
  if (at >= GREGORIAN_REFORM) {
    return calendarDay(wall.year, wall.month - 1, wall.day) + wall.clock - Math.floor(at / 1000) * 1000;
  }

  // Older civil dates can be displayed on a Julian calendar by Intl. Compare
  // both clocks in the same display calendar and use the civil dates only to
  // tell whether the offset crosses midnight.
  utcFormatter ??= new Intl.DateTimeFormat("en-US", { ...OFFSET_FORMAT, timeZone: "UTC" });
  const utc = readWallFields(utcFormatter, at);
  return wall.clock - utc.clock + Math.sign(dayOrder(wall) - dayOrder(utc)) * DAY_MS;
}

type OffsetBlock = { before: number; after: number; transition: number; wallTransition: number };

function offsetsFor(formatter: Intl.DateTimeFormat) {
  const blocks = new Map<number, OffsetBlock>();
  return function offsetAt(time: number, local = false): number {
    const at = Math.max(-DATE_LIMIT, Math.min(time, DATE_LIMIT));
    const key = Math.floor(at / OFFSET_BLOCK_MS);
    let block = blocks.get(key);
    if (!block) {
      let left = Math.max(-DATE_LIMIT, key * OFFSET_BLOCK_MS - DAY_MS);
      let right = Math.min(DATE_LIMIT, (key + 1) * OFFSET_BLOCK_MS + DAY_MS - 1000);
      if (right < left) right = left;
      const before = readOffset(formatter, left);
      const after = readOffset(formatter, right);
      if (before !== after) {
        while (right - left > 1000) {
          const pivot = Math.floor((left + right) / 2000) * 1000;
          if (readOffset(formatter, pivot) === before) left = pivot;
          else right = pivot;
        }
      }
      block = { before, after, transition: right, wallTransition: right + Math.max(before, after) };
      // Evict old blocks in order. A long scan need not discard the whole calendar.
      if (blocks.size >= OFFSET_BLOCKS) blocks.delete(blocks.keys().next().value!);
      blocks.set(key, block);
    }
    return time < (local ? block.wallTransition : block.transition) ? block.before : block.after;
  };
}

const namedCalendars = new Map<string, ReturnType<typeof createCalendar>>();

/** A named zone is independent of the runtime's local zone. Unscoped formula APIs retain native Date behavior. */
export function formulaCalendar(timeZone?: string) {
  if (timeZone === undefined) return createCalendar();
  let calendar = namedCalendars.get(timeZone);
  if (!calendar) {
    calendar = createCalendar(timeZone);
    if (namedCalendars.size >= 8) namedCalendars.delete(namedCalendars.keys().next().value!);
    namedCalendars.set(timeZone, calendar);
  }
  return calendar;
}

function createCalendar(timeZone?: string) {
  const local = timeZone === undefined;
  const formatter = local ? undefined : new Intl.DateTimeFormat("en-US", { ...OFFSET_FORMAT, timeZone });
  const offsetAt = formatter && formatter.resolvedOptions().timeZone !== "UTC" ? offsetsFor(formatter) : undefined;
  const wallTime = offsetAt
    ? (time: number) => Number.isFinite(time) ? time + offsetAt(time) : NaN
    : (time: number) => time;

  const instant = offsetAt
    ? (target: number) => {
        if (Math.abs(target) > DATE_LIMIT + DAY_MS || !Number.isFinite(target)) return NaN;
        // Before the later wall time of a transition, the old offset both chooses
        // the earlier instant in an overlap and advances through a gap.
        return timeClip(target - offsetAt(target, true));
      }
    : timeClip;

  // Keep the current and previous batches of common date strings. Rotating batches
  // lets a large scan keep streaming without evicting every entry at once.
  let parsed = new Map<string, number>();
  let previous = new Map<string, number>();
  function parseTime(value: string): number {
    if (local) return Date.parse(value);
    const cached = parsed.get(value) ?? previous.get(value);
    if (cached !== undefined) return cached;
    const time = timeClip(parseFormulaTime(value, instant));
    if (value.length <= 40) {
      if (parsed.size >= 32_768) {
        previous = parsed;
        parsed = new Map();
      }
      parsed.set(value, time);
    }
    return time;
  }

  return {
    parse: (value: string) => new Date(parseTime(value)),
    parseTime,
    parts(at: Date) {
      if (local)
        return {
          year: at.getFullYear(),
          month: at.getMonth(),
          day: at.getDate(),
          weekday: at.getDay(),
          hour: at.getHours(),
          minute: at.getMinutes(),
          second: at.getSeconds(),
        };
      return partsOfWall(wallTime(at.getTime()));
    },
    add(at: Date, n: number, unit: string): Date {
      const months = unit === "years" ? 12 * n : unit === "quarters" ? 3 * n : unit === "months" ? n : 0;
      if (local) {
        const date = new Date(at);
        if (months) {
          const day = date.getDate();
          date.setDate(1);
          date.setMonth(date.getMonth() + months);
          date.setDate(Math.min(day, new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()));
        } else if (unit === "weeks") date.setDate(date.getDate() + 7 * n);
        else if (unit === "days") date.setDate(date.getDate() + n);
        else if (unit === "hours") date.setHours(date.getHours() + n);
        else date.setMinutes(date.getMinutes() + n);
        return date;
      }

      const wall = wallTime(at.getTime());
      const shift = wall > DATE_LIMIT ? GREGORIAN_CYCLE_MS : wall < -DATE_LIMIT ? -GREGORIAN_CYCLE_MS : 0;
      const date = new Date(wall - shift);
      const day = date.getUTCDate();
      if (months) {
        const firstWall = wall - (day - 1) * DAY_MS;
        const first = wallTime(instant(firstWall));
        const firstParts = first === firstWall
          ? { year: date.getUTCFullYear() + Math.sign(shift) * 400, month: date.getUTCMonth(), day: 1 }
          : partsOfWall(first);
        const month = Math.trunc(firstParts.month + months);
        const start = calendarDay(firstParts.year, month, firstParts.day) + ((first % DAY_MS) + DAY_MS) % DAY_MS;
        const next = wallTime(instant(start));
        const nextParts = partsOfWall(next);
        // Preserve the local Date constructor's 1900 adjustment for years 0–99.
        const year = nextParts.year >= 0 && nextParts.year < 100 ? nextParts.year + 1900 : nextParts.year;
        const lastWall = calendarDay(year, nextParts.month + 1, 0);
        const last = partsOfWall(wallTime(instant(lastWall))).day;
        return new Date(instant(next + (Math.min(day, last) - nextParts.day) * DAY_MS));
      }

      // Each setter truncates the sum with the current field, not the delta on its own.
      if (unit === "weeks") return new Date(instant(wall + (Math.trunc(day + 7 * n) - day) * DAY_MS));
      if (unit === "days") return new Date(instant(wall + (Math.trunc(day + n) - day) * DAY_MS));
      if (unit === "hours") {
        const hour = date.getUTCHours();
        return new Date(instant(wall + (Math.trunc(hour + n) - hour) * HOUR_MS));
      }
      const minute = date.getUTCMinutes();
      return new Date(instant(wall + (Math.trunc(minute + n) - minute) * MINUTE_MS));
    },
  };
}
