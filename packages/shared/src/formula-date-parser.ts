export const DAY_MS = 86_400_000;
export const DATE_LIMIT = 8.64e15;
export const GREGORIAN_CYCLE_MS = 146_097 * DAY_MS;

// A wall time can be outside the Date range while its corresponding instant is in range.
export function calendarDay(year: number, month: number, day: number): number {
  if (year >= 100 && year <= 9999 && Math.abs(month) < 1200 && Math.abs(day) < 366_000) {
    return Date.UTC(year, month, day);
  }
  const normalizedYear = year + Math.floor(month / 12);
  const cycles = Math.floor((normalizedYear - 2000) / 400);
  const anchor = Date.UTC(normalizedYear - cycles * 400, ((month % 12) + 12) % 12, 1);
  return anchor + cycles * GREGORIAN_CYCLE_MS + (day - 1) * DAY_MS;
}

const ISO = /^([+-]\d{6}|\d{4})(?:-(\d{2})(?:-(\d{2}))?)?(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))?)?$/i;
const MONTH_NAMES = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
const ZONE_HOURS: ReadonlyMap<string, number> = new Map([
  ["z", 0], ["ut", 0], ["utc", 0], ["gmt", 0],
  ["est", -5], ["edt", -4], ["cst", -6], ["cdt", -5],
  ["mst", -7], ["mdt", -6], ["pst", -8], ["pdt", -7],
]);
const DIGIT = /^\d/;
const WORD = /^[A-\uffff]/;
const ISO_YEAR = /^([+-]\d{6}|\d{4})(?!\d)/;
const DATE_COMPONENT = /^-(\d{2})(?!\d)/;
const SPACE = /\s/;
function fraction(digits: string | undefined): number {
  if (!digits) return 0;
  if (digits.length <= 9) return Number(digits.slice(0, 3).padEnd(3, "0"));
  return Math.floor(legacyNumber(digits) / 1_000_000);
}
const dayOfMonth = (n: number) => n >= 1 && n <= 31;

/**
 * The database originated on V8. Legacy Date string syntax is implementation-defined, so
 * parse those inputs here instead of passing them to a device's Date parser.
 */
export function parseFormulaTime(value: string, resolveLocal: (wall: number) => number): number {
  // Date treats a NUL in a string as the end of the input.
  const nul = value.indexOf("\0");
  if (nul >= 0) value = value.slice(0, nul);
  const iso = ISO.exec(value);
  // A JavaScript regex '$' can match before a final line break. The date-time grammar cannot.
  if (iso && iso[0].length === value.length && iso[1] !== "-000000") {
    const year = Number(iso[1]);
    const month = Number(iso[2] ?? 1);
    const day = Number(iso[3] ?? 1);
    if (month >= 1 && month <= 12 && dayOfMonth(day)) {
      const hour = Number(iso[4] ?? 0);
      const minute = Number(iso[5] ?? 0);
      const second = Number(iso[6] ?? 0);
      const offsetHour = Number(iso[10] ?? 0);
      const offsetMinute = Number(iso[11] ?? 0);
      if (hour > 24 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return NaN;
      if (hour === 24 && (minute || second || /[1-9]/.test(iso[7] ?? ""))) return NaN;
      const wall = calendarDay(year, month - 1, day) + ((hour * 60 + minute) * 60 + second) * 1000 + fraction(iso[7]);
      if (iso[9]) return wall - (iso[9] === "-" ? -1 : 1) * (offsetHour * 60 + offsetMinute) * 60_000;
      return iso[4] && !iso[8] ? resolveLocal(wall) : wall;
    }
  }
  return parseLegacy(value, resolveLocal);
}

// Scan legacy separators without collapsing comments or whitespace, since they affect
// whether a word can touch a number and where a time is allowed to end.
function legacyTokens(value: string, start: number): string[] {
  const tokens: string[] = [];
  for (let i = start; i < value.length;) {
    const first = value[i]!;
    if (first === "(") {
      let depth = 1;
      while (++i < value.length && depth) {
        if (value[i] === "(") depth++;
        if (value[i] === ")") depth--;
        if (!depth) break;
      }
      tokens.push("(");
      i++;
    } else if (DIGIT.test(first)) {
      const at = i++;
      while (i < value.length && DIGIT.test(value[i]!)) i++;
      tokens.push(value.slice(at, i));
    } else if (WORD.test(first) && !SPACE.test(first)) {
      const at = i++;
      while (i < value.length && WORD.test(value[i]!) && !SPACE.test(value[i]!)) i++;
      tokens.push(value.slice(at, i).toLowerCase());
    } else {
      tokens.push(first);
      i++;
    }
  }
  return tokens;
}

function legacyNumber(token: string): number {
  // Ignore leading zeroes when limiting the digits consumed by the legacy parser.
  return Number(token.replace(/^0+/, "").slice(0, 9));
}

function parseLegacy(value: string, resolveLocal: (wall: number) => number): number {
  const date: number[] = [];
  const clock: number[] = [];
  let start = 0;
  let monthName = 0;
  let period: number | undefined;
  let sign = 1;
  let offsetHour: number | undefined;
  let offsetMinute: number | undefined;

  // A partial ISO date at the front still contributes its fields to legacy parsing.
  const prefix = ISO_YEAR.exec(value)?.[0];
  if (prefix === "-000000") {
    start = prefix.length;
  } else if (prefix) {
    date.push(Number(prefix));
    start = prefix.length;
    for (const limit of [12, 31]) {
      if (value[start] !== "-") break;
      const component = DATE_COMPONENT.exec(value.slice(start))?.[1];
      start++;
      if (!component || Number(component) < 1 || Number(component) > limit) break;
      date.push(Number(component));
      start += component.length;
    }
  }
  let hasDigits = date.length > 0;
  const tokens = legacyTokens(value, start);

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const next = tokens[i + 1] ?? "";
    if (DIGIT.test(token)) {
      const number = legacyNumber(token);
      const expectingClock = clock.length > 0 && clock.length < 4 && number < (clock.length === 3 ? 1000 : 60);
      hasDigits = true;
      if (next === ":") {
        i++;
        if (tokens[i + 1] === ":") {
          if (clock.length) return NaN;
          clock.push(number, 0);
          i++;
        } else {
          if (clock.length === 4) return NaN;
          clock.push(number);
          if (tokens[i + 1] === ".") i++;
        }
      } else if (next === "." && expectingClock) {
        const digits = tokens[i + 2] ?? "";
        if (!DIGIT.test(digits)) return NaN;
        clock.push(number, fraction(digits));
        clock.length = 4;
        i += 2;
      } else if (offsetHour !== undefined && offsetMinute === undefined && number < 60) {
        offsetMinute = number;
        if (next === ".") i++;
      } else if (expectingClock) {
        const end = next === "." ? tokens[++i + 1] ?? "" : next;
        if (end && !SPACE.test(end) && end !== "z" && end !== "+" && end !== "-") return NaN;
        clock.push(number);
        clock.length = 4;
      } else {
        if (date.length === 3) return NaN;
        date.push(number);
        if (next === ".") i++;
        if (tokens[i + 1] === "-") i++;
      }
    } else if (WORD.test(token) && !SPACE.test(token)) {
      const month = MONTH_NAMES.indexOf(token.slice(0, 3)) + 1;
      const offset = ZONE_HOURS.get(token);
      if ((token === "am" || token === "pm") && clock.length) {
        period = token === "pm" ? 12 : 0;
      } else if (month) {
        monthName = month;
        if (next === "-") i++;
      } else if (offset !== undefined && hasDigits) {
        sign = offset < 0 ? -1 : 1;
        offsetHour = Math.abs(offset);
        offsetMinute = 0;
      } else if (hasDigits || DIGIT.test(next)) {
        return NaN;
      }
    } else if ((token === "+" || token === "-") && ((offsetHour === 0 && offsetMinute === 0) || clock.length)) {
      sign = token === "-" ? -1 : 1;
      const digits = DIGIT.test(next) ? tokens[++i]! : "";
      const number = legacyNumber(digits);
      hasDigits = true;
      if (tokens[i + 1] === ":") {
        offsetHour = number;
        offsetMinute = undefined;
      } else if (digits.length === 1 || digits.length === 2) {
        offsetHour = number;
        offsetMinute = 0;
      } else if (digits.length === 3 || digits.length === 4) {
        offsetHour = Math.floor(number / 100);
        offsetMinute = number % 100;
      } else {
        return NaN;
      }
    } else if (hasDigits && (token === "+" || token === "-" || token === ")")) {
      return NaN;
    }
  }

  if (!date.length) return NaN;
  const [a = 1, b = 1, c = 1] = date;
  const [y, month, day] = monthName ? (dayOfMonth(a) ? [b, monthName, a] : [a, monthName, b]) : (dayOfMonth(a) ? [c, a, b] : [a, b, c]);
  const year = y >= 0 && y <= 99 ? y + (y < 50 ? 2000 : 1900) : y;
  const [unadjustedHour = 0, minute = 0, second = 0, ms = 0] = clock;
  let hour = unadjustedHour;
  if (period !== undefined) {
    if (hour > 12) return NaN;
    hour = (hour % 12) + period;
  }
  if (month < 1 || month > 12 || !dayOfMonth(day) || hour > 24 || minute > 59 || second > 59 || ms > 999) return NaN;
  if (hour === 24 && (minute || second || ms)) return NaN;
  const wall = calendarDay(year, month - 1, day) + ((hour * 60 + minute) * 60 + second) * 1000 + ms;
  if (offsetHour === undefined) return resolveLocal(wall);
  const seconds = (offsetHour * 3600 + (offsetMinute ?? 0) * 60) >>> 0;
  if (seconds > 0x3fffffff) return NaN;
  return wall - sign * seconds * 1000;
}
