import {
  dateOrderFor,
  dayIn,
  daysIntoWeek,
  nextOccurrence,
  nextTaskDay,
  parseNaturalDate,
  parseTaskRepeat,
  recurrenceInput,
  setWeekStart,
  taskRepeatString,
  weekStartDay,
  zonedInstant,
} from "../../src/reuse/database";
import { LOCALES } from "../../src/reuse/i18n";
import { defineCorpus } from "./suite";

export const datesCorpus = defineCorpus("Dates", (test) => {
  const transitions = [
    ["Europe/Budapest", "gap", 3, 29, 2, "2026-03-29T00:30:00.000Z"],
    ["Europe/Budapest", "overlap", 10, 25, 2, "2026-10-25T01:30:00.000Z"],
    ["America/New_York", "gap", 3, 8, 2, "2026-03-08T07:30:00.000Z"],
    ["America/New_York", "overlap", 11, 1, 1, "2026-11-01T05:30:00.000Z"],
  ] as const;
  for (const [zone, transition, month, day, hour, result] of transitions) {
    test(`${zone} DST ${transition}`, () => zonedInstant(2026, month, day, hour, 30, zone).toISOString(), result);
  }

  test(
    "monthly recurrence clamps at leap month end and keeps the local hour",
    () => {
      const timeZone = "Europe/Budapest";
      const rule = recurrenceInput.parse({ frequency: "monthly", monthDay: 31, time: "08:00", timeZone, startDate: "2028-01-31" });
      const january = new Date("2028-01-31T07:00:00Z");
      const february = nextOccurrence(rule, january);
      if (!february) throw new Error("February recurrence was missing.");
      return [dayIn(february, timeZone), february.toISOString(), nextOccurrence(rule, february)?.toISOString() ?? null];
    },
    ["2028-02-29", "2028-02-29T07:00:00.000Z", "2028-03-31T06:00:00.000Z"],
  );

  test(
    "fortnightly recurrence is anchored to Monday and advances strictly",
    () => {
      const rule = recurrenceInput.parse({
        frequency: "weekly",
        interval: 2,
        weekdays: [1, 4],
        time: "08:00",
        timeZone: "America/New_York",
        startDate: "2026-03-02",
      });
      return nextOccurrence(rule, new Date("2026-03-05T13:00:00Z"))?.toISOString() ?? null;
    },
    "2026-03-16T12:00:00.000Z",
  );

  test(
    "task-repeat monthly, weekly, yearly and malformed rules",
    () => {
      return [
        ["1m:31", "2026-01-31"],
        ["1y", "2028-02-29"],
        ["2w:4,1,1", "2026-03-05"],
        ["2d", "2026-12-31"],
        ["1w:7", "2026-01-01"],
      ].map(([input, from]) => {
        const rule = parseTaskRepeat(input);
        return rule ? [taskRepeatString(rule), nextTaskDay(rule, from!)] : null;
      });
    },
    [["1m:31", "2026-02-28"], ["1y", "2029-02-28"], ["2w:1,4", "2026-03-16"], ["2d", "2027-01-02"], null],
  );

  test(
    "the instance week preference is independent of date order in all five locales",
    () => {
      const sunday = new Date(2026, 2, 8, 12);
      try {
        return LOCALES.map((locale) => {
          setWeekStart(undefined);
          const defaultWeek = [weekStartDay(), daysIntoWeek(sunday)];
          setWeekStart("sunday");
          const override = [weekStartDay(), daysIntoWeek(sunday)];
          return [defaultWeek, override, dateOrderFor(locale), dateOrderFor(locale, "dmy")];
        });
      } finally {
        setWeekStart(undefined);
      }
    },
    LOCALES.map((locale) => [[1, 6], [0, 0], locale === "en" ? "mdy" : "dmy", "dmy"]),
  );

  test(
    "natural dates honor locale defaults and account overrides",
    () => {
      const now = new Date(2026, 0, 10, 12);
      return [
        parseNaturalDate("03/04", now, dateOrderFor("en"))?.date ?? null,
        parseNaturalDate("03/04", now, dateOrderFor("fr"))?.date ?? null,
        parseNaturalDate("03/04", now, dateOrderFor("en", "dmy"))?.date ?? null,
        parseNaturalDate("demain 9h", now)?.date ?? null,
      ];
    },
    ["2026-03-04", "2026-04-03", "2026-04-03", "2026-01-11T09:00"],
  );
});
