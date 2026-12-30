import assert from "node:assert/strict";
import { test } from "node:test";
import { MOBILE_COMMAND_BATCH_MAX_BYTES } from "../src/mobile-commands.js";
import {
  canControl,
  conditionHolds,
  hiddenProperties,
  isKnownSection,
  PRESENTATION_MAX_BYTES,
  type PresentationDocument,
  type PresentationSection,
  presentationDocumentSchema,
  presentationInput,
  showWhenSchema,
} from "../src/presentation.js";

const accepts = (document: unknown) => presentationDocumentSchema.safeParse(document).success;
const tab = (main: unknown[] = [], id = "t") => ({ id, name: "", main, side: [] });
const layout = (id: string, extra: object = {}) => ({ id, name: id, tabs: [tab()], ...extra });
const withLayouts = (...layouts: unknown[]) => ({ format: 1, layouts, properties: {} });
const withSections = (...main: unknown[]) => withLayouts(layout("l", { tabs: [tab(main)] }));
const plain = (id: string, kind: string, extra: object = {}) => ({ id, title: "", folded: false, kind, ...extra });
const properties = (id: string, ...ids: string[]) => plain(id, "properties", { items: ids.map((propertyId) => ({ propertyId, show: "always" })) });
const when = { propertyId: "type", isAnyOf: ["bug"] };

const full: PresentationDocument = {
  format: 1,
  layouts: [
    {
      id: "bug",
      name: "Bug",
      when,
      header: { icon: "beside", cover: false, pinned: ["status", "assignee"] },
      tabs: [
        {
          id: "main",
          name: "Overview",
          main: [
            { id: "s1", title: "Steps", folded: false, kind: "text" },
            { id: "s2", title: "", folded: true, when, kind: "view", databaseId: "db", viewId: "v", within: "r" },
            { id: "s3", title: "", folded: false, kind: "plugin", pluginId: "timer", name: "log", fallback: "The timer is off." },
          ],
          side: [
            {
              id: "s4",
              title: "Details",
              folded: false,
              kind: "properties",
              items: [
                { propertyId: "severity", show: "always" },
                { propertyId: "due", show: "filled" },
                { propertyId: "old", show: "never" },
              ],
            },
          ],
        },
      ],
    },
    { id: "rest", name: "", tabs: [{ id: "main", name: "", main: [], side: [] }] },
  ],
  properties: { severity: when },
};

test("a document comes back from JSON and parsing as it was", () => {
  assert.deepEqual(presentationDocumentSchema.parse(JSON.parse(JSON.stringify(full))), full);
  const empty = { format: 1, layouts: [], properties: {} };
  assert.deepEqual(presentationDocumentSchema.parse(empty), empty);
});

test("unknown keys are refused at every level, never dropped", () => {
  assert(!accepts({ ...full, extra: 1 }));
  assert(!accepts(withLayouts(layout("l", { extra: 1 }))));
  assert(!accepts(withLayouts(layout("l", { header: { icon: "none", cover: true, pinned: [], extra: 1 } }))));
  assert(!accepts(withLayouts(layout("l", { tabs: [{ ...tab(), extra: 1 }] }))));
  assert(!accepts(withSections(plain("s", "text", { extra: 1 }))));
  assert(!accepts({ ...full, properties: { severity: { ...when, extra: 1 } } }));
  assert(!accepts({ ...full, format: 2 }));
});

test("a section of an unknown kind is kept whole; a known kind has to be right", () => {
  const later = { id: "s", kind: "chart", anything: { deep: [1, null] } };
  const [section] = presentationDocumentSchema.parse(withSections(later)).layouts[0]!.tabs[0]!.main as [PresentationSection];
  assert.deepEqual(section, later);
  assert(!isKnownSection(section));
  assert(!accepts(withSections({ id: "s", kind: "view", anything: 1 })));
  // Refused, not an error in the checks of the whole document that come after.
  assert(!accepts(withSections({ id: "s", kind: "properties", title: "", folded: false })));
  assert(!accepts(withSections({ kind: "chart" })));
});

test("a condition names at least one value, each once", () => {
  assert(showWhenSchema.safeParse({ propertyId: "done", isAnyOf: ["true"] }).success);
  for (const isAnyOf of [[], ["a", "a"], [""], Array.from({ length: 501 }, (_, i) => String(i))])
    assert(!showWhenSchema.safeParse({ propertyId: "p", isAnyOf }).success);
});

test("one layout at most is without a condition, wherever it stands", () => {
  assert(accepts(withLayouts(layout("a"), layout("b", { when }))));
  assert(!accepts(withLayouts(layout("a"), layout("b"))));
});

test("ids are unique where they are looked up", () => {
  assert(!accepts(withLayouts(layout("a"), layout("a", { when }))));
  assert(!accepts(withLayouts(layout("a", { tabs: [tab([], "t"), tab([], "t")] }))));
  assert(!accepts(withLayouts(layout("a", { tabs: [tab([plain("s", "text")], "t"), tab([plain("s", "files")], "u")] }))));
  assert(accepts(withLayouts(layout("a", { tabs: [tab([plain("s", "text")])] }), layout("b", { when, tabs: [tab([plain("s", "text")])] }))));
});

test("the text and each property have one place in a layout", () => {
  assert(!accepts(withSections(plain("a", "text"), plain("b", "text"))));
  // It is never missing.
  assert(!accepts(withSections(plain("a", "text", { when }))));
  assert(accepts(withSections(plain("a", "links", { when }))));
  assert(accepts(withSections(plain("a", "files"), plain("b", "files"))));
  assert(!accepts(withSections(properties("a", "p"), properties("b", "p"))));
  assert(!accepts(withSections(properties("a", "p", "p"))));
});

test("a property with a condition controls nothing", () => {
  const chained = { propertyId: "severity", isAnyOf: ["high"] };
  assert(!accepts({ ...full, properties: { severity: when, note: chained } }));
  assert(!accepts({ ...full, properties: { severity: chained } }));
  assert(!accepts({ ...withLayouts(layout("l", { when: chained })), properties: { severity: when } }));
  assert(!accepts({ ...withSections(plain("s", "links", { when: chained })), properties: { severity: when } }));
});

test("the limits hold", () => {
  const many = (count: number, make: (i: number) => unknown) => Array.from({ length: count }, (_, i) => make(i));
  const conditional = (i: number) => layout(`l${i}`, { when });
  assert(accepts(withLayouts(...many(20, conditional))));
  assert(!accepts(withLayouts(...many(21, conditional))));
  assert(!accepts(withLayouts(layout("l", { tabs: [] }))));
  assert(accepts(withLayouts(layout("l", { tabs: many(20, (i) => tab([], `t${i}`)) }))));
  assert(!accepts(withLayouts(layout("l", { tabs: many(21, (i) => tab([], `t${i}`)) }))));
  assert(accepts(withSections(...many(50, (i) => plain(`s${i}`, "files")))));
  assert(!accepts(withSections(...many(51, (i) => plain(`s${i}`, "files")))));
  const pinned = (count: number) => withLayouts(layout("l", { header: { icon: "none", cover: true, pinned: many(count, String) } }));
  assert(accepts(pinned(15)));
  assert(!accepts(pinned(16)));
});

test("the size counts in bytes and fits into a device's command", () => {
  const sized = (text: string) => withSections({ id: "s", kind: "later", text });
  const rest = JSON.stringify(sized("")).length;
  assert(accepts(sized("a".repeat(PRESENTATION_MAX_BYTES - rest))));
  assert(!accepts(sized("a".repeat(PRESENTATION_MAX_BYTES - rest + 1))));
  assert(!accepts(sized("é".repeat(PRESENTATION_MAX_BYTES / 2))));
  assert(PRESENTATION_MAX_BYTES < MOBILE_COMMAND_BATCH_MAX_BYTES);
});

test("saving names the version it is based on, and can go back to the standard page", () => {
  assert(presentationInput.safeParse({ baseVersion: 0, document: full }).success);
  assert(presentationInput.safeParse({ baseVersion: 3, document: null }).success);
  for (const input of [{ document: full }, { baseVersion: 1 }, { baseVersion: -1, document: null }, { baseVersion: 1, document: null, force: true }])
    assert(!presentationInput.safeParse(input).success);
});

test("a condition holds when the cell has one of its values, whatever the type of the column", () => {
  const holds = (type: string, value: unknown, ...isAnyOf: string[]) => conditionHolds({ propertyId: "p", isAnyOf }, type, { p: value }, false);
  assert(holds("select", "bug", "task", "bug"));
  assert(!holds("select", "idea", "task", "bug"));
  for (const type of ["multi_select", "relation", "person"]) {
    assert(holds(type, ["a", "b"], "b", "c"));
    assert(!holds(type, ["a"], "b"));
    for (const empty of [[], null, undefined]) assert(!holds(type, empty, "a"));
  }
  for (const empty of [null, undefined, ""]) assert(!holds("status", empty, "a"));
  // A box never ticked has no cell.
  assert(holds("checkbox", true, "true"));
  for (const off of [false, null, undefined]) {
    assert(holds("checkbox", off, "false"));
    assert(!holds("checkbox", off, "true"));
  }
});

test("a column that is gone, or can't control anything, answers as the caller says", () => {
  assert(!canControl("text") && !canControl("title") && !canControl("formula") && canControl("select"));
  for (const type of [undefined, "text"])
    for (const gone of [true, false]) assert.equal(conditionHolds({ propertyId: "p", isAnyOf: ["bug"] }, type, { p: "bug" }, gone), gone);
});

test("a condition hides its own column only, and never the title", () => {
  const columns = [
    { id: "name", type: "title" },
    { id: "type", type: "select" },
    { id: "severity", type: "select" },
    { id: "constructor", type: "text" },
  ];
  const document = { properties: { severity: when, name: when, lost: when } };
  assert.deepEqual([...hiddenProperties(document, columns, { type: "idea" })], ["severity"]);
  assert.deepEqual([...hiddenProperties(document, columns, { type: "bug" })], []);
  assert.deepEqual([...hiddenProperties(null, columns, {})], []);
  const without = columns.filter(({ id }) => id !== "type");
  assert.deepEqual([...hiddenProperties(document, without, {})], []);
  assert.deepEqual([...hiddenProperties(document, without, {}, false)], ["severity"]);
});
