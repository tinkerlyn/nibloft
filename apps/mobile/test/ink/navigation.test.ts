import { describe, expect, it } from "vitest";
import type { NativeFindEvent } from "../../modules/study-ink";
import { countLabel, findReducer, findStatus, initialFind, nativeFind, nativeFocus, type FindAction, type FindState } from "../../src/ink/navigation/find";
import { ancestors, currentSection, destination, outlineRows, parseOutline, visibleRows, type NativeOutlineNode } from "../../src/ink/navigation/outline";

// The shape PDFNavigation.swift sends (PDFOutlineNode), as for a small textbook.
const book: NativeOutlineNode[] = [
  { title: "Preface", page: 0, y: 700, children: [] },
  {
    title: " Part\nOne ",
    page: 2,
    children: [
      { title: "Chapter 1", page: 2, x: 72, y: 500, children: [{ title: "1.1 Basics", page: 3, children: [] }] },
      { title: "Chapter 2", page: 10, children: [{ title: "2.1 More", page: 12, children: [] }] },
    ],
  },
  { title: "Website", page: null, children: [] },
  { title: "Index", page: 40, children: [] },
];

describe("PDF outline", () => {
  const rows = outlineRows(book);

  it("keeps the nesting as levels and parents, in reading order", () => {
    expect(rows.map((row) => [row.key, row.title, row.level, row.parent, row.hasChildren])).toEqual([
      ["0", "Preface", 1, null, false],
      ["1", "Part One", 1, null, true],
      ["1.0", "Chapter 1", 2, "1", true],
      ["1.0.0", "1.1 Basics", 3, "1.0", false],
      ["1.1", "Chapter 2", 2, "1", true],
      ["1.1.0", "2.1 More", 3, "1.1", false],
      ["2", "Website", 1, null, false],
      ["3", "Index", 1, null, false],
    ]);
    expect(rows[2]).toMatchObject({ page: 2, x: 72, y: 500 });
    expect(rows[6]!.page).toBeNull();
  });

  it("reads a PDF without an outline, and malformed native JSON, as no outline", () => {
    expect(outlineRows(parseOutline("[]"))).toEqual([]);
    expect(parseOutline("not json")).toEqual([]);
    expect(parseOutline('{"title":"x"}')).toEqual([]);
    expect(outlineRows([{ title: 3 as unknown as string, page: -1, children: "x" as unknown as [] }])).toEqual([
      { key: "0", title: "", level: 1, page: null, x: null, y: null, parent: null, hasChildren: false },
    ]);
  });

  it("stops at a nesting depth a malformed PDF could loop through", () => {
    let node: NativeOutlineNode = { title: "deepest", page: 0, children: [] };
    for (let level = 0; level < 30; level++) node = { title: `level ${level}`, page: 0, children: [node] };
    expect(Math.max(...outlineRows([node]).map((row) => row.level))).toBe(12);
  });

  it("marks the section the page on screen is in", () => {
    expect(currentSection(rows, 0)).toBe("0");
    expect(currentSection(rows, 1)).toBe("0");
    // Part One and Chapter 1 both start on page 2: the later, deeper one is the section.
    expect(currentSection(rows, 2)).toBe("1.0");
    expect(currentSection(rows, 5)).toBe("1.0.0");
    expect(currentSection(rows, 11)).toBe("1.1");
    expect(currentSection(rows, 39)).toBe("1.1.0");
    expect(currentSection(rows, 400)).toBe("3");
    expect(currentSection([], 3)).toBeNull();
    expect(currentSection(outlineRows([{ title: "Late", page: 5 }]), 2)).toBeNull();
  });

  it("opens the top level and the current section's parents, and what the reader toggles", () => {
    const keys = (toggled: string[], current: string | null) => visibleRows(rows, new Set(toggled), current).map((row) => row.key);
    expect(keys([], null)).toEqual(["0", "1", "1.0", "1.1", "2", "3"]);
    expect(ancestors(rows, "1.1.0")).toEqual(["1", "1.1"]);
    expect(keys([], "1.1.0")).toEqual(["0", "1", "1.0", "1.1", "1.1.0", "2", "3"]);
    expect(keys(["1.0"], null)).toEqual(["0", "1", "1.0", "1.0.0", "1.1", "2", "3"]);
    // Closing a parent hides everything below it, also an open child.
    expect(keys(["1", "1.0"], null)).toEqual(["0", "1", "2", "3"]);
    expect(keys(["1.1"], "1.1.0")).toEqual(["0", "1", "1.0", "1.1", "2", "3"]);
  });

  it("goes to an entry's page and point, and nowhere for an entry outside the file", () => {
    expect(JSON.parse(destination(rows[2]!, 4)!)).toEqual({ token: 4, page: 2, x: 72, y: 500 });
    expect(JSON.parse(destination(rows[1]!, 5)!)).toEqual({ token: 5, page: 2 });
    expect(destination(rows[6]!, 6)).toBeNull();
  });
});

describe("Find in the document", () => {
  const run = (state: FindState, ...actions: FindAction[]) => actions.reduce(findReducer, state);
  const native = (state: FindState, event: Partial<NativeFindEvent> = {}) =>
    findReducer(state, { type: "native", event: { token: state.token, total: 0, done: false, capped: false, hasText: true, ...event } });

  it("opens with a search that asks whether the PDF has text", () => {
    const open = run(initialFind, { type: "open" });
    expect(open).toMatchObject({ open: true, query: "", token: 1, done: false });
    expect(JSON.parse(nativeFind(open)!)).toEqual({ token: 1, query: "" });
    expect(findStatus(open)).toEqual({ kind: "idle" });
    expect(findStatus(native(open, { done: true }))).toEqual({ kind: "idle" });
    expect(run(open, { type: "open" })).toBe(open);
  });

  it("counts matches as they come and starts at the first one from the page on screen", () => {
    let state = run(initialFind, { type: "open" }, { type: "query", query: "needle" });
    expect(state.token).toBe(2);
    expect(findStatus(state)).toEqual({ kind: "searching" });
    state = native(state, { total: 2 });
    expect(state.index).toBe(-1);
    expect(countLabel(findStatus(state))).toBe("– / 2…");
    expect(nativeFocus(state)).toBeUndefined();
    state = native(state, { total: 5, start: 3 });
    expect(state.index).toBe(3);
    expect(countLabel(findStatus(state))).toBe("4 / 5…");
    expect(JSON.parse(nativeFocus(state)!)).toEqual({ token: 2, index: 3 });
    // The find bar's lower edge goes along, so native scrolls the match out from under it.
    expect(JSON.parse(nativeFocus(state, 131.4)!)).toEqual({ token: 2, index: 3, covered: 132 });
    state = native(state, { total: 7, done: true, start: 3 });
    expect(countLabel(findStatus(state))).toBe("4 / 7");
    // No match on or after the page on screen: the first one.
    expect(native(run(initialFind, { type: "query", query: "x" }), { total: 2, done: true }).index).toBe(0);
  });

  it("steps through the matches, wrapping around both ways", () => {
    let state = native(run(initialFind, { type: "query", query: "a" }), { total: 3, done: true, start: 0 });
    state = run(state, { type: "next" }, { type: "next" });
    expect(state.index).toBe(2);
    expect(run(state, { type: "next" }).index).toBe(0);
    expect(run(state, { type: "next" }, { type: "previous" }, { type: "previous" }).index).toBe(1);
    expect(run({ ...state, index: 0 }, { type: "previous" }).index).toBe(2);
  });

  it("says when nothing matches, and does nothing on next or previous", () => {
    const state = native(run(initialFind, { type: "query", query: "zebra" }), { total: 0, done: true });
    expect(findStatus(state)).toEqual({ kind: "none" });
    expect(run(state, { type: "next" }, { type: "previous" })).toBe(state);
    expect(countLabel(findStatus(state))).toBe("");
  });

  it("says a scan has no searchable text instead of no matches, once every page was read", () => {
    let state = run(initialFind, { type: "open" });
    state = native(state, { hasText: false, done: false });
    expect(state.hasText).toBeNull();
    state = native(state, { hasText: false, done: true });
    expect(findStatus(state)).toEqual({ kind: "noText" });
    state = native(run(state, { type: "query", query: "chapter" }), { hasText: false, done: true });
    expect(findStatus(state)).toEqual({ kind: "noText" });
  });

  it("caps honestly", () => {
    const state = native(run(initialFind, { type: "query", query: "e" }), { total: 1000, done: true, capped: true, start: 0 });
    expect(findStatus(state)).toMatchObject({ kind: "matches", capped: true });
    expect(countLabel(findStatus(state))).toBe("1 / 1000+");
  });

  it("drops answers to an older query once a new one started", () => {
    let state = run(initialFind, { type: "query", query: "nee" });
    const old = state.token;
    state = run(state, { type: "query", query: "needle" });
    state = findReducer(state, { type: "native", event: { token: old, total: 9, done: true, capped: false, hasText: true, start: 0 } });
    expect(state).toMatchObject({ total: 0, index: -1, done: false });
    expect(JSON.parse(nativeFind(state)!).query).toBe("needle");
    // The same text again is not a new search.
    expect(run(state, { type: "query", query: "needle" })).toBe(state);
  });

  it("keeps the current match when more arrive and clamps it when fewer do", () => {
    let state = native(run(initialFind, { type: "query", query: "a" }), { total: 4, start: 2 });
    state = native(state, { total: 9, start: 2 });
    expect(state.index).toBe(2);
    expect(native(state, { total: 2, done: true }).index).toBe(1);
  });

  it("close removes the search and its marks and keeps the words for the next time", () => {
    const found = native(run(initialFind, { type: "query", query: "needle" }), { total: 3, done: true, start: 1 });
    const closed = run(found, { type: "close" });
    expect(closed).toMatchObject({ open: false, query: "needle", total: 0, index: -1 });
    expect(nativeFind(closed)).toBeUndefined();
    expect(nativeFocus(closed)).toBeUndefined();
    // A late answer to the closed search changes nothing.
    expect(native(closed, { total: 3, done: true })).toBe(closed);
    expect(run(closed, { type: "next" })).toBe(closed);
    expect(run(closed, { type: "close" })).toBe(closed);
    const reopened = run(closed, { type: "open" });
    expect(reopened).toMatchObject({ open: true, query: "needle", token: found.token + 1, done: false });
  });
});
