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
    expect(node("plans", "Plans")).toEqual({ name: "pageLink", attrs: { pageId: "plans", title: "Plans" } });
    // The stored title stays empty: "Untitled" is what each reader's language calls it.
    expect(node("", "Untitled")).toEqual({ name: "pageLink", attrs: { pageId: "blank", title: " " } });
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
