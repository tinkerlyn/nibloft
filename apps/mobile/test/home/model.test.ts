import { describe, expect, it } from "vitest";
import { DEFAULT_HOME_BLOCKS, greetingKey, homeBlocks, homeTasks, upcomingEvents, type UpcomingSource } from "../../src/home/model";
import type { TaskRow } from "../../src/tasks/model";
import type { DatabaseProperty, DatabaseRow } from "../../src/reuse/database";

const text = (value: string) => ({ type: "text", text: value });

describe("homeBlocks", () => {
  it("shows the server's default widgets until the page body is on the device", () => {
    expect(homeBlocks(undefined)).toBe(DEFAULT_HOME_BLOCKS);
    expect(DEFAULT_HOME_BLOCKS.map((block) => block.kind)).toEqual(["recentPages", "tasksList", "upcomingEvents", "favoritesList"]);
  });

  it("keeps the page's order, widget settings and text", () => {
    const blocks = homeBlocks({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [text("This week")] },
        { type: "favoritesList" },
        { type: "tasksList", attrs: { limit: 3 } },
        { type: "paragraph" },
        { type: "upcomingEvents", attrs: { sources: [{ databaseId: "db1", propertyId: null, color: "red" }, { bad: true }], days: 7 } },
        { type: "databaseRows", attrs: { databaseId: "db2", viewId: "v1", limit: 10 } },
        { type: "taskList", content: [{ type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph", content: [text("Done")] }] }] },
        { type: "orderedList", attrs: { start: 3 }, content: [{ type: "listItem", content: [{ type: "paragraph", content: [text("Third")] }] }] },
        { type: "clock", attrs: { timeZone: "" } },
        { type: "recentPages" },
      ],
    });
    expect(blocks.map(({ key: _key, ...rest }) => rest)).toEqual([
      { kind: "text", style: "heading2", text: "This week", depth: 0 },
      { kind: "favoritesList" },
      { kind: "tasksList", limit: 3 },
      { kind: "upcomingEvents", sources: [{ databaseId: "db1", propertyId: null, color: "red" }], days: 7 },
      { kind: "databaseRows", databaseId: "db2", viewId: "v1", limit: 10 },
      { kind: "text", style: "task", text: "Done", depth: 0, checked: true },
      { kind: "text", style: "ordered", text: "Third", depth: 0, number: 3 },
      { kind: "other", name: "clock", text: "" },
      { kind: "recentPages" },
    ]);
    expect(new Set(blocks.map(({ key }) => key)).size).toBe(blocks.length);
  });

  it("reads widget attributes stored as strings and falls back to the web defaults", () => {
    const [upcoming, tasks, rows] = homeBlocks({
      type: "doc",
      content: [
        { type: "upcomingEvents", attrs: { sources: JSON.stringify([{ databaseId: "db1", color: "blue" }]), days: "30" } },
        { type: "tasksList", attrs: { limit: "nonsense" } },
        { type: "databaseRows", attrs: {} },
      ],
    });
    expect(upcoming).toMatchObject({ sources: [{ databaseId: "db1", propertyId: null, color: "blue" }], days: 30 });
    expect(tasks).toMatchObject({ limit: 5 });
    expect(rows).toMatchObject({ databaseId: null, viewId: null, limit: 5 });
  });
});

function task(id: string, date: string | null, checked = false): TaskRow {
  return { id, pageId: "p", value: { key: id, text: id, checked, date, pageTitle: "Page" } } as unknown as TaskRow;
}

describe("homeTasks", () => {
  it("lists open to-dos, dated first and soonest first, keeping the list order otherwise", () => {
    const rows = [task("a", null), task("b", "2026-12-20"), task("c", "2026-12-14"), task("d", null, true), task("e", null), task("f", "2026-12-14")];
    const { shown, more } = homeTasks(rows, 4);
    expect(shown.map((row) => row.id)).toEqual(["c", "f", "b", "a"]);
    expect(more).toBe(1);
  });
});

describe("upcomingEvents", () => {
  const date: DatabaseProperty = { id: "when", name: "When", type: "date" } as DatabaseProperty;
  const row = (id: string, value: unknown): DatabaseRow => ({ id, title: id, values: { when: value } }) as unknown as DatabaseRow;
  const source = (rows: DatabaseRow[]): UpcomingSource => ({
    source: { databaseId: "db", propertyId: null, color: "green" },
    databaseId: "db",
    title: "Agenda",
    properties: [date],
    rows,
  });

  it("keeps rows dated within the next days, soonest first, with their time", () => {
    const events = upcomingEvents(
      [
        source([
          row("past", "2026-12-12"),
          row("later", "2026-12-20"),
          row("meeting", { start: "2026-12-13T15:30", end: null }),
          row("today", "2026-12-13"),
          row("range", { start: "2026-12-10", end: "2026-12-14" }),
          row("far", "2027-02-01"),
        ]),
      ],
      "2026-12-13",
      14,
      (iso) => iso.slice(11, 16),
    );
    expect(events.map(({ row, day, time }) => [row.id, day, time])).toEqual([
      ["today", "2026-12-13", null],
      ["range", "2026-12-13", null],
      ["meeting", "2026-12-13", "15:30"],
      ["later", "2026-12-20", null],
    ]);
    expect(events[0]).toMatchObject({ color: "green", database: "Agenda", key: "db:today" });
  });
});

it("greets by the time of day as the web does", () => {
  expect([4, 5, 11, 12, 17, 18].map(greetingKey)).toEqual(["home.evening", "home.morning", "home.morning", "home.afternoon", "home.afternoon", "home.evening"]);
});

it("keeps Home link cards distinct from recent pages, plugin embeds and database widgets", () => {
  const issuer = "https://notes.example";
  const blocks = homeBlocks(
    {
      type: "doc",
      content: [
        { type: "recentPages" },
        {
          type: "linkCards",
          attrs: {
            cards: [
              { href: "https://course.example", title: "Course", image: issuer + "/api/attachments/photo" },
              { href: "https://article.example", image: "https://cdn.example/banner.jpg" },
            ],
          },
        },
        { type: "plugin_embed__embed", attrs: { data: '{"kind":"link","image":"/file/other"}' } },
        { type: "databaseRows" },
      ],
    },
    issuer,
  );
  expect(blocks.map((block) => block.kind)).toEqual(["recentPages", "linkCards", "other", "databaseRows"]);
  expect(blocks[1]).toMatchObject({
    cards: [
      { title: "Course", attachmentId: "photo" },
      { attachmentId: null, preview: { host: "cdn.example" } },
    ],
  });
});
