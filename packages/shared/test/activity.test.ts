import assert from "node:assert/strict";
import test from "node:test";
import {
  activityCellKey,
  activityLine,
  activityParts,
  activityValues,
  type ActivityCell,
  type ActivityChange,
  type ActivityEntry,
  type ActivityValue,
} from "../src/activity.js";
import { CHANGE_SOURCES, ROW_CHANGE_KINDS } from "../src/row-events.js";
import { LOCALES, tIn, type MessageKey } from "../src/i18n/index.js";

const anna = { id: "u", name: "Anna", avatarUrl: null };
const text = (value: string): ActivityValue => ({ type: "text", text: value });
const cell = (change: ActivityCell["change"], more: Partial<ActivityCell> = {}): ActivityCell => ({
  propertyId: "p",
  name: "Status",
  type: "text",
  change,
  ...more,
});
const value = (before: string[], after: string[]) => ({ type: "value" as const, before: before.map(text), after: after.map(text) });
const list = (removed: string[], added: string[]) => ({
  type: "list" as const,
  removed: removed.map(text),
  added: added.map(text),
  moreRemoved: 0,
  moreAdded: 0,
});
const change = (more: Partial<ActivityChange>): ActivityChange => ({
  type: "change",
  id: "e",
  at: "2026-12-30T10:42:00.000Z",
  person: anna,
  kind: "row.changed",
  source: "web",
  via: null,
  cells: [],
  ...more,
});
const boxes = (checked: boolean) => cell({ type: "value", before: [], after: [{ type: "checkbox", checked }] }, { type: "checkbox" });
const cells: ActivityCell[] = [
  cell(value([], ["b"])),
  cell(value(["a"], ["b"])),
  cell(value(["a"], [])),
  cell({ type: "some" }),
  cell(list([], ["b"])),
  cell(list(["a"], [])),
  cell(list(["a"], ["b"])),
  boxes(true),
  boxes(false),
  cell(value(["a"], []), { column: "deleted", propertyId: null, type: null }),
  cell({ type: "some" }, { column: "deleted", propertyId: null, type: null }),
  cell(value(["a"], []), { column: "option" }),
  cell(value(["a"], ["b"]), { column: "type" }),
  cell(value(["a"], []), { column: "type" }),
  cell({ type: "some" }, { column: "type" }),
  cell(list(["a"], []), { column: "type" }),
];

test("every kind, source and change of a cell has its sentence in every language, with a place for all it has to say", () => {
  const entries: ActivityEntry[] = [
    ...ROW_CHANGE_KINDS.filter((kind) => kind !== "comment.deleted").flatMap((kind) =>
      CHANGE_SOURCES.flatMap((source) =>
        [anna, null].flatMap((person) => [
          change({ kind, source, person }),
          ...cells.flatMap((one) => [change({ kind, source, person, cells: [one] }), change({ kind, source, person, cells: [{ ...one, type: "title" }] })]),
          change({ kind, source, person, cells }),
        ]),
      ),
    ),
    // It always has whose comment it was, and is never without a source.
    ...[anna, null].map((person) => change({ kind: "comment.deleted", person, cells: [cell(list(["Ben"], []), { propertyId: null, name: "", type: null })] })),
    { type: "comment", id: "c", at: "", person: anna, threadId: "t", reply: true, text: "" },
    { type: "text", id: "t", at: "", person: anna, agent: "Claude", restored: false },
    { type: "text", id: "t", at: "", person: anna, agent: "", restored: false },
  ];
  for (const locale of LOCALES)
    for (const entry of entries) {
      const line = activityLine(entry);
      const say = (key: MessageKey, count = 0) => activityParts((slots) => tIn(locale, key, { ...slots, count }));
      const parts = say(line.key, line.count);
      const slots = parts.flatMap((part) => (typeof part === "string" ? [] : [part.slot]));
      const where = `${locale} ${line.key}`;
      // Whoever did it is named, and nobody is if it isn't known.
      assert.equal(slots.includes("who"), !!line.who, where);
      assert.equal(slots.includes("column") || slots.length === (line.who ? 1 : 0) || line.key.startsWith("itemActivity.title") || line.key === "itemActivity.commentDeleted", true, where);
      if (slots.some((slot) => slot !== "who")) assert.ok(line.cell, where);
      // What a sentence says of a value is there, and nothing that is there goes unsaid.
      for (const [of, at] of [...(line.cell ? [[line.cell, slots] as const] : []), ...line.cells.map((one) => [one, null] as const)]) {
        const own = at ?? say(activityCellKey(of)).flatMap((part) => (typeof part === "string" ? [] : [part.slot]));
        for (const slot of own) if (slot !== "who" && slot !== "column") assert.ok(activityValues(of, slot).values.length, `${where} ${slot}`);
      }
      for (const way of line.ways) assert.ok(tIn(locale, way.text, { name: "x" }));
      if (entry.type === "change" && entry.source === "unknown" && !entry.person) assert.equal(line.who, null, where);
    }
});

test("a name can hold anything: a sentence is cut before the values are put in", () => {
  const parts = activityParts((slots) => tIn("de", "itemActivity.oneChanged", slots));
  assert.deepEqual(parts, [{ slot: "who" }, " hat ", { slot: "column" }, " von ", { slot: "before" }, " auf ", { slot: "after" }, " geändert"]);
});

test("says who and by which way", () => {
  const said = (more: Partial<ActivityChange>) => {
    const { who, ways } = activityLine(change({ cells: [cells[0]!], ...more }));
    return [
      who && ("person" in who ? who.person.name : who.text.split(".")[1]),
      ...ways.map(({ text, name }) => [text.split(".")[1], name].filter(Boolean).join(" ")),
    ];
  };
  assert.deepEqual(said({}), ["Anna"]);
  assert.deepEqual(said({ source: "ipad" }), ["Anna", "wayIpad"]);
  assert.deepEqual(said({ source: "agent", via: { type: "token", name: "Claude" } }), ["Anna", "wayToken Claude"]);
  assert.deepEqual(said({ source: "agent", via: { type: "token", name: null } }), ["Anna", "wayAgent"]);
  assert.deepEqual(said({ source: "api", via: { type: "token", name: null } }), ["Anna", "wayApi"]);
  assert.deepEqual(said({ source: "button", via: { type: "button", name: "Start" } }), ["Anna", "wayButton Start"]);
  assert.deepEqual(said({ source: "automation", via: { type: "automation", name: "Sprint" } }), ["whoAutomation", "wayFor Anna"]);
  assert.deepEqual(said({ source: "automation", via: { type: "automation", name: null }, person: null }), ["whoAnAutomation"]);
  assert.deepEqual(said({ source: "plugin", via: { type: "plugin", name: "Jira" }, person: null }), ["whoSomeone", "wayPlugin Jira"]);
  assert.deepEqual(said({ source: "github", via: { type: "github", name: null }, person: null }), ["whoGithub"]);
  assert.deepEqual(said({ source: "import" }), ["Anna", "wayImport"]);
  assert.deepEqual(said({ source: "unknown", person: null }), [null]);
  const text = (agent: string | null) => activityLine({ type: "text", id: "t", at: "", person: anna, agent, restored: false }).ways;
  assert.deepEqual(text("Claude"), [{ text: "itemActivity.wayToken", name: "Claude" }]);
  // An app wrote it, and the reader isn't told what its owner calls it.
  assert.deepEqual(text(""), [{ text: "itemActivity.wayApi" }]);
  assert.deepEqual(text(null), []);
});

test("a list that a new type emptied was emptied by that, not by hand", () => {
  const emptied = cell(list(["Ada", "Ben"], []), { column: "type" });
  const line = activityLine(change({ cells: [emptied] }));
  assert.equal(line.key, "itemActivity.oneTypeLost");
  assert.equal(activityCellKey(emptied), "itemActivity.cellTypeLost");
  // The sentence asks for what was there before.
  assert.deepEqual(activityValues(emptied, "before").values, [text("Ada"), text("Ben")]);
  assert.equal(activityLine(change({ cells: [cell(list(["Ada"], []))] })).key, "itemActivity.oneRemoved");
});
