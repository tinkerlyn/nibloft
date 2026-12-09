import { readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type { CellValue, DatabaseData, DatabaseProperty, DatabaseRow } from "@nibloft/shared";
import { databaseProperties, pages } from "../src/db/schema.js";
import { makeApp, setupAdmin } from "./helpers.js";

const fixture = new URL("../../../packages/shared/test/fixtures/database-calendar.json", import.meta.url);
const clock = "2026-03-29T00:55:12.000Z";
const locale = "fr";
const dates = {
  "Europe/Amsterdam": [
    "2026-03-29T01:59",
    "2026-03-29T02:30",
    "2026-03-29T03:01",
    "2026-10-25T01:59",
    "2026-10-25T02:30",
    "2026-10-25T03:01",
    "2026-10-25T02:30:00+01:00",
  ],
  "Australia/Sydney": [
    "2026-04-05T01:59",
    "2026-04-05T02:30",
    "2026-04-05T03:01",
    "2026-04-05T02:30:00+10:00",
    "2026-10-04T01:59",
    "2026-10-04T02:30",
    "2026-10-04T03:01",
    "2026-10-15T02:30",
  ],
  "Australia/Lord_Howe": [
    "2026-04-05T01:29",
    "2026-04-05T01:45",
    "2026-04-05T02:01",
    "2026-04-05T01:45:00+10:30",
    "2026-10-04T01:59",
    "2026-10-04T02:15",
    "2026-10-04T02:31",
    "2026-10-15T02:15",
  ],
  "Asia/Kolkata": ["2026-01-01T00:01", "2026-03-29T02:30", "2026-10-25T02:30", "2026-06-15T12:00:00+05:30"],
  UTC: ["2026-03-29T02:30", "2026-10-25T02:30", "2026-12-31T23:59:59.999"],
};
const common = ["2026-01-31", "2028-01-31", "2028-02-29", "2026-03-31T00:30", "2026-12-31T23:30", "2026-06-15T12:00:00Z"];
const expressions = {
  parsed: 'timestamp(dateStart(prop("Date")))',
  fields: 'formatDate(prop("Date"), "YYYY-MM-DD HH:mm:ss")',
  plusHours: 'dateAdd(prop("Date"), 1, "hours")',
  minusHours: 'dateSubtract(prop("Date"), 1, "hours")',
  plusDay: 'dateAdd(prop("Date"), 1, "days")',
  plusMonth: 'dateAdd(prop("Date"), 1, "months")',
  minusMonth: 'dateSubtract(prop("Date"), 1, "months")',
  plusTwoYears: 'dateAdd(prop("Date"), 24, "months")',
  plusYear: 'dateAdd(prop("Date"), 1, "years")',
  isoWeek: 'week(prop("Date"))',
  elapsed: 'dateBetween(dateAdd(prop("Date"), 1, "days"), prop("Date"), "hours")',
  today: 'dateBetween(prop("Date"), today(), "days")',
  now: 'formatDate(now(), "YYYY-MM-DD HH:mm:ss")',
};
const properties: DatabaseProperty[] = [
  { id: "zone.date", name: "Date", type: "date", config: {}, position: 0 },
  ...Object.entries(expressions).map(([name, expression], i): DatabaseProperty => ({
    id: `zone.${name}`,
    name,
    type: "formula",
    config: { expression },
    position: i + 1,
  })),
];

// NIBLOFT_CALENDAR_GOLDEN_OUT records candidate bytes from the real read route.
it("matches the original server calendar in five time zones", async () => {
  const priorTimeZone = process.env.TZ;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(clock));
  const app = await makeApp();
  try {
    const owner = await setupAdmin(app);
    const workspaceId = await owner.personalWorkspace();
    const res = await owner.post("/api/databases", { workspaceId, title: "Calendar" });
    expect(res.statusCode, res.body).toBe(200);
    const databaseId = (res.json().database as DatabaseData).id;
    app.db
      .insert(databaseProperties)
      .values(properties.map((property) => ({ ...property, databaseId })))
      .run();

    const cases: { timeZone: string; starts: string[]; results: Record<string, CellValue>[] }[] = [];
    for (const [timeZone, starts] of Object.entries(dates)) {
      process.env.TZ = timeZone;
      const all = [...starts, ...common];
      app.db
        .insert(pages)
        .values(
          all.map((start, position) => ({
            id: `calendar.${cases.length}.${position}`,
            parentId: databaseId,
            workspaceId,
            kind: "row" as const,
            title: start,
            props: { "zone.date": { start } },
            position: cases.length * 100 + position,
          })),
        )
        .run();
      const response = await owner.get(`/api/databases/${databaseId}`);
      expect(response.statusCode, response.body).toBe(200);
      const rows = response.json().database.rows as DatabaseRow[];
      cases.push({
        timeZone,
        starts: all,
        results: rows.slice(-all.length).map(({ values }) => Object.fromEntries(properties.slice(1).map(({ id }) => [id, values[id] ?? null]))),
      });
    }
    const bytes = JSON.stringify({ clock, locale, properties, cases }, null, 2) + "\n";
    const out = process.env.NIBLOFT_CALENDAR_GOLDEN_OUT;
    if (out) writeFileSync(out, bytes);
    else expect(bytes).toBe(readFileSync(fixture, "utf8"));
  } finally {
    await app.close();
    vi.useRealTimers();
    if (priorTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = priorTimeZone;
  }
}, 30_000);
