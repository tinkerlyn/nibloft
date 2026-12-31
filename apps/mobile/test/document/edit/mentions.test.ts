import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { mentionChoices, type MentionSources } from "../../../src/document/edit/mentions";

/** What the "@" list offers and in which order, and the node each entry puts in the text. */

const people = ["Ann Example", "Åsa Beck", "Bo Stone", "Cara Hill", "Dan Reed", "Eve Marsh", "Hanna Lake"].map((name, index) => ({ id: `u${index}`, name }));
const groups = ["Choir", "Hiking", "Annual fair"].map((name, index) => ({ id: `g${index}`, name }));
const pages = new Map(
  (
    [
      ["here", { title: "Ann's page, being edited" }],
      ["plans", { title: "Plans" }],
      ["blank", { title: " " }],
      ["list", { title: "Annual list", kind: "database" }],
      ["row", { title: "Ann, a row", kind: "row" }],
    ] as const
  ).map(([id, page]) => [id, page]),
);
const sources: MentionSources = {
  directory: { users: people, groups },
  pages,
  pageId: "here",
  userId: "me",
  untitled: "Untitled",
  now: new Date(2026, 10, 14, 10, 0),
  locale: "en",
  dateOrder: "mdy",
};
const offered = (query: string, given: Partial<MentionSources> = {}) =>
  mentionChoices(query, { ...sources, ...given }).map(({ kind, title }) => `${kind}: ${title}`);

describe("what is offered", () => {
  it("right after the @: a few people and groups, then pages, then today", () => {
    expect(offered("")).toEqual([
      "person: Ann Example",
      "person: Åsa Beck",
      "person: Bo Stone",
      "group: Choir",
      "group: Hiking",
      "page: Plans",
      "page: Untitled",
      "page: Annual list",
      "date: Today",
    ]);
  });

  it("what matches the word after it, without the page itself and without database rows", () => {
    expect(offered("ann")).toEqual(["person: Ann Example", "person: Hanna Lake", "group: Annual fair", "page: Annual list"]);
    expect(offered("asa")).toEqual(["person: Åsa Beck"]);
    expect(offered("ann ex")).toEqual(["person: Ann Example"]);
    expect(offered("nobody at all")).toEqual([]);
  });

  it("in a comment, what the web's comments offer: people but oneself, pages and rows, and neither groups nor dates", () => {
    const comment = { comment: "all" as const, userId: "u0" };
    expect(offered("", comment)).toEqual(["person: Åsa Beck", "person: Bo Stone", "person: Cara Hill", "page: Plans", "page: Untitled", "page: Annual list"]);
    const rows = [{ id: "r1", databaseId: "db", icon: null, pageType: "document" as const, title: "Annual report", database: "Work", item: { key: "WEB-12" } }];
    expect(offered("ann", { ...comment, rows })).toEqual(["person: Hanna Lake", "page: Annual list", "row: Annual report"]);
    expect(offered("tomorrow", comment)).toEqual([]);
    // Where a comment can only be text.
    expect(offered("ann", { ...comment, comment: "people", rows })).toEqual(["person: Hanna Lake"]);
  });

  it("the database rows that were found, after the pages, each with its key and database, and never the page itself", () => {
    const item = { databaseId: "db", icon: null, pageType: "document" as const };
    const rows = [
      { ...item, id: "r1", title: "Annual report", database: "Work", item: { key: "WEB-12" } },
      { ...item, id: "here", title: "Ann's page, being edited", database: "Work" },
      { ...item, id: "r2", title: " " },
    ];
    expect(offered("ann", { rows }).slice(-3)).toEqual(["page: Annual list", "row: Annual report", "row: Untitled"]);
    const [report, blank] = mentionChoices("ann", { ...sources, rows }).filter(({ kind }) => kind === "row");
    expect(report).toMatchObject({ hint: "WEB-12 · Work", spoken: "WEB 12, Work" });
    expect(report!.node(() => "new")).toEqual({ name: "pageLink", attrs: { pageId: "r1" } });
    expect(blank).not.toHaveProperty("hint");
  });

  it("a date that was typed comes first", () => {
    expect(offered("tomorrow")).toEqual(["date: Tomorrow"]);
    expect(offered("11/20")[0]).toMatch(/^date: .*20/);
    // The account's order of day and month: the 11th of December, not the 12th of November.
    const [date] = mentionChoices("11/12", { ...sources, dateOrder: "dmy" });
    expect(date!.node(() => "new").attrs.date).toBe("2026-12-11");
  });

  it("a limited number of each", () => {
    const many = (count: number, of: string) => Array.from({ length: count }, (_, index) => ({ id: `${of}${index}`, name: `${of} ${index}` }));
    const crowd = { users: many(20, "Same"), groups: many(20, "Same") };
    const shelf = new Map(many(40, "Same").map(({ id, name }) => [id, { title: name }]));
    const counts = (query: string) => {
      const kinds = mentionChoices(query, { ...sources, directory: crowd, pages: shelf }).map(({ kind }) => kind);
      return ["person", "group", "page", "date"].map((kind) => kinds.filter((other) => other === kind).length);
    };
    expect(counts("")).toEqual([3, 2, 12, 1]);
    expect(counts("same")).toEqual([5, 3, 12, 0]);
  });

  it("pages and dates also while the people are not known, as offline on a page where they were never read", () => {
    expect(offered("", { directory: undefined })).toEqual(["page: Plans", "page: Untitled", "page: Annual list", "date: Today"]);
    expect(offered("", { directory: undefined, pages: undefined })).toEqual(["date: Today"]);
  });
});

describe("what a choice puts in the text", () => {
  const node = (query: string, title: string) =>
    mentionChoices(query, sources)
      .find((choice) => choice.title === title)!
      .node(() => "new");

  it("a person, a group and a page, by their IDs", () => {
    expect(node("ann", "Ann Example")).toEqual({ name: "userMention", attrs: { id: "new", userId: "u0", groupId: null, name: "Ann Example", by: "me" } });
    expect(node("choir", "Choir")).toEqual({ name: "userMention", attrs: { id: "new", userId: null, groupId: "g0", name: "Choir", by: "me" } });
    expect(node("plans", "Plans")).toEqual({ name: "pageLink", attrs: { pageId: "plans" } });
    expect(node("", "Untitled")).toEqual({ name: "pageLink", attrs: { pageId: "blank" } });
  });

  it("a date without a reminder, and one with a reminder for the person who writes", () => {
    expect(node("tomorrow", "Tomorrow")).toEqual({
      name: "dateMention",
      attrs: { id: "new", date: "2026-11-15", reminder: null, remindAt: null, remindUser: null },
    });
    const [remind] = mentionChoices("remind tomorrow", sources);
    expect(remind).toMatchObject({ kind: "date", reminds: true });
    expect(remind!.node(() => "new").attrs).toMatchObject({ id: "new", date: expect.stringMatching(/^2026-11-15/), reminder: 0, remindUser: "me" });
  });

  it("a new ID each time, so that every mention tells its person", () => {
    let count = 0;
    const [ann] = mentionChoices("ann", sources);
    const ids = [1, 2].map(() => ann!.node(() => `id${count++}`).attrs.id);
    expect(ids).toEqual(["id0", "id1"]);
  });
});

it("the list's choices need the app's shared code alone, not its database or storage: the web's tests load them too", () => {
  const source = readFileSync(new URL("../../../src/document/edit/mentions.ts", import.meta.url), "utf8");
  const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)].map(([, path]) => path);
  expect(imports.length).toBeGreaterThan(0);
  expect(imports.filter((path) => !path!.startsWith("../../reuse/"))).toEqual([]);
});
