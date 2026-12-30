import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseProperty } from "../src/databases.js";
import { fromOlderOptions, namedInPart, narrowDatabase, withUnsentOptions, type DatabasePart, type PartReader } from "../src/narrow-database.js";
import type { PresentationDocument, ShowWhen } from "../src/presentation.js";

type Column = [id: string, type: string, config?: object];
/** Columns named like their id. The settings a later package adds to options and ID columns are given as they will be stored. */
const columns = (...list: Column[]) => list.map(([id, type, config = {}], position) => ({ id, name: id, type, config, position }) as DatabaseProperty);
const option = (id: string, when?: ShowWhen) => ({ id, name: `Option ${id}`, color: "gray", ...(when && { when }) });
const project: Column = ["project", "relation", { databaseId: "projects" }];
/** They can read project A, and know Ann. */
const reader: PartReader = { row: (id) => id === "a", person: (id) => id === "ann", database: (id) => id === "open", gone: (id) => id === "a" || id === "ann" };
const inA = { propertyId: "project", isAnyOf: ["a"] };
const inB = { propertyId: "project", isAnyOf: ["b"] };
const narrow = (part: Partial<DatabasePart>) => narrowDatabase({ properties: [], document: null, rows: [], choosing: [], ...part }, reader);
const sent = (part: Partial<DatabasePart>) => narrow(part).properties;
const optionsOf = (properties: DatabaseProperty[], id: string) => properties.find((property) => property.id === id)?.config.options;
const names = (properties: DatabaseProperty[]) => properties.map(({ id }) => id);

test("an option is sent when a row uses it, or when it may be chosen", () => {
  const properties = columns(
    ["area", "select", { options: [option("used"), option("other")] }],
    ["tags", "multi_select", { options: [option("x"), option("y")] }],
  );
  const row = { area: "used", tags: ["y"] };
  assert.deepEqual(optionsOf(sent({ properties, rows: [row] }), "area"), [option("used")]);
  assert.deepEqual(optionsOf(sent({ properties, rows: [row] }), "tags"), [option("y")]);
  // Whoever changes the row chooses among all that are offered: here all of them.
  assert.deepEqual(sent({ properties, rows: [row], choosing: [row] }), properties);
  assert.deepEqual(optionsOf(sent({ properties }), "area"), []);
});

test("an option offered elsewhere is sent only where a row uses it, and without what it is offered for", () => {
  const properties = columns(project, ["area", "select", { options: [option("everywhere"), option("a", inA), option("b", inB)] }]);
  const of = (cells: Record<string, unknown>) => optionsOf(sent({ properties, rows: [cells as never], choosing: [cells as never] }), "area");
  assert.deepEqual(of({ project: ["a"] }), [option("everywhere"), option("a", inA)]);
  // The row moved here from B, and still has the option.
  assert.deepEqual(of({ project: ["a"], area: "b" }), [option("everywhere"), option("a", inA), option("b")]);
  // The project of the row is hidden: its options can be chosen, and say nothing of it.
  assert.deepEqual(of({ project: ["b"] }), [option("everywhere"), option("b")]);
  assert.deepEqual(of({}), [option("everywhere")]);
});

test("a condition names only what they can read", () => {
  const both = { propertyId: "project", isAnyOf: ["b", "a", "c"] };
  const properties = columns(
    project,
    ["lead", "person"],
    ["area", "select", { options: [option("x", both), option("y", { propertyId: "lead", isAnyOf: ["bob", "ann"] })] }],
  );
  const row = { project: ["a"], lead: ["ann"] };
  assert.deepEqual(optionsOf(sent({ properties, rows: [row], choosing: [row] }), "area"), [
    option("x", inA),
    option("y", { propertyId: "lead", isAnyOf: ["ann"] }),
  ]);
  assert.doesNotMatch(JSON.stringify(sent({ properties, rows: [row], choosing: [row] })), /"b"|"c"|bob/);
  // Offered because of the hidden one: they would not find it among those for A.
  const other = { project: ["b"], lead: ["ann"] };
  assert.deepEqual(optionsOf(sent({ properties, rows: [other], choosing: [other] }), "area")?.[0], option("x"));
});

test("an option that depends on another option that is concealed is concealed too", () => {
  const properties = columns(
    project,
    ["team", "select", { options: [option("red", inB), option("blue")] }],
    [
      "area",
      "select",
      { options: [option("of-red", { propertyId: "team", isAnyOf: ["red"] }), option("of-blue", { propertyId: "team", isAnyOf: ["red", "blue"] })] },
    ],
  );
  const row = { project: ["a"], team: "blue" };
  assert.deepEqual(optionsOf(sent({ properties, rows: [row], choosing: [row] }), "area"), [option("of-blue", { propertyId: "team", isAnyOf: ["blue"] })]);
  assert.doesNotMatch(JSON.stringify(sent({ properties, rows: [row], choosing: [row] })), /red/);
});

test("options whose conditions lead back to their own column come to an end", () => {
  const properties = columns(
    ["one", "select", { options: [option("1", { propertyId: "two", isAnyOf: ["2"] })] }],
    ["two", "select", { options: [option("2", { propertyId: "one", isAnyOf: ["1"] })] }],
  );
  const row = { one: "1", two: "2" };
  assert.deepEqual(names(sent({ properties, rows: [row], choosing: [row] })), ["one", "two"]);
});

test("a condition over a column that is gone, or can't control anything, counts as met, for those who may know what it names", () => {
  const over = (...isAnyOf: string[]) =>
    columns(["note", "text"], ["area", "select", { options: [option("x", { propertyId: "gone", isAnyOf }), option("y", { propertyId: "note", isAnyOf })] }]);
  assert.deepEqual(optionsOf(sent({ properties: over("a", "b"), rows: [{}], choosing: [{}] }), "area"), [option("x"), option("y")]);
  // For the others it doesn't begin to exist because the column is gone.
  assert.deepEqual(optionsOf(sent({ properties: over("b"), rows: [{}], choosing: [{}] }), "area"), []);
  assert.deepEqual(optionsOf(sent({ properties: over("b"), rows: [{ area: "x" }], choosing: [{}] }), "area"), [option("x")]);
});

const withProperties = (properties: Record<string, ShowWhen>, layouts: PresentationDocument["layouts"] = []): PresentationDocument => ({
  format: 1,
  layouts,
  properties,
});

test("a column limited to hidden rows is left out, and so is what is worked out from it", () => {
  const properties = columns(
    ["title", "title"],
    project,
    ["secret", "text"],
    ["links", "relation", { databaseId: "other" }],
    ["count", "rollup", { relationPropertyId: "links", targetPropertyId: "t" }],
    ["sum", "formula", { expression: 'prop("secret") + 1' }],
    ["plain", "formula", { expression: 'prop("title")' }],
    ["last", "number"],
  );
  const document = withProperties({ secret: inB, links: inB, last: inA, title: inB, sum: inB });
  const result = narrow({ properties, document, rows: [{ project: ["a"] }] });
  // A title is always shown. What a formula limited to B gives is no value of the row.
  assert.deepEqual(names(result.properties), ["title", "project", "plain", "last"]);
  assert.deepEqual(
    result.properties.map(({ position }) => position),
    [0, 1, 2, 3],
  );
  assert.deepEqual(result.document, withProperties({ last: inA }));
  assert.doesNotMatch(JSON.stringify(result), /secret|links|"b"/);
});

test("a column limited to hidden rows stays where a row has a value in it, without its condition", () => {
  const properties = columns(project, ["secret", "text"], ["area", "select", { options: [option("x", { propertyId: "secret", isAnyOf: ["1"] })] }]);
  const document = withProperties({ secret: inB });
  const result = narrow({ properties, document, rows: [{ project: ["a"], secret: "kept from B" }] });
  assert.deepEqual(names(result.properties), ["project", "secret", "area"]);
  assert.equal(result.document, null);
});

test("a column meant for a row they may change is there to fill in, though they can't read what it is meant for", () => {
  const properties = columns(project, ["estimate", "number"]);
  const document = withProperties({ estimate: inB });
  const of = (cells: Record<string, unknown>, choosing = [cells as never]) => narrow({ properties, document, rows: [{}], choosing });
  // Empty, in the hidden project itself: nothing says why it is there.
  assert.deepEqual(of({ project: ["b"] }), { properties, document: null });
  assert.deepEqual(names(of({ project: ["a"] }).properties), ["project"]);
  // Whoever only reads the row has nothing to fill in.
  assert.deepEqual(names(of({ project: ["b"] }, []).properties), ["project"]);
  // Of several projects they can read some: a condition that doesn't fit their row would hide the column from them.
  const both = withProperties({ estimate: { propertyId: "project", isAnyOf: ["a", "b"] } });
  const seen = (id: string) => narrow({ properties, document: both, rows: [{}], choosing: [{ project: [id] }] }).document;
  assert.deepEqual([seen("a"), seen("b")], [withProperties({ estimate: inA }), null]);
});

test("a condition over a column left out names it nowhere", () => {
  const properties = columns(project, ["later", "text"], ["team", "select", { options: [option("red")] }], ["size", "text"]);
  const ofRed = { propertyId: "team", isAnyOf: ["red"] };
  const document = withProperties({ team: inB, size: ofRed, later: ofRed }, [{ id: "l", name: "", tabs: [tab("t", plain("kept"), plain("of-red", ofRed))] }]);
  const row = { project: ["a"], size: "L" };
  const result = narrow({ properties, document, rows: [row], choosing: [row] });
  // `size` has a value there; `later` is empty.
  assert.deepEqual(names(result.properties), ["project", "size"]);
  assert.deepEqual(result.document, withProperties({}, [{ id: "l", name: "", tabs: [tab("t", plain("kept"))] }]));
});

test("a task list whose status is left out is none for them, and nothing tells of it", () => {
  const properties = columns(
    project,
    ["stage", "status", { options: [], meaning: ["task.status"] }],
    ["who", "person", { single: true, meaning: ["task.assignee", "tracker.owner"] }],
    ["due", "date", { meaning: ["task.due"] }],
  );
  const document: PresentationDocument = { format: 1, layouts: [], properties: { stage: inB } };
  const row = { project: ["a"] };
  const config = (part: Partial<DatabasePart>) => Object.fromEntries(sent({ properties, rows: [row], ...part }).map(({ id, config }) => [id, config]));
  assert.deepEqual(config({ document }), { project: { databaseId: "projects" }, who: { single: true, meaning: ["tracker.owner"] }, due: {} });
  assert.deepEqual(config({}).due, { meaning: ["task.due"] });
  // Without due dates it is still a task list.
  assert.deepEqual(config({ document: { ...document, properties: { due: inB } } }).stage, { options: [], meaning: ["task.status"] });
});

test("a formula that names a column left out is sent without its expression", () => {
  const properties = columns(
    ["title", "title"],
    project,
    ["secret", "text"],
    ["sum", "formula", { expression: 'prop("secret")' }],
    ["odd", "formula", { expression: "((" }],
  );
  const [, , sum, odd] = sent({ properties, document: withProperties({ secret: inB }), rows: [{}] });
  assert.deepEqual([sum?.config, odd?.config], [{}, {}]);
  // Nothing left out: as it is.
  assert.deepEqual(sent({ properties, rows: [{}] }), properties);
});

test("the prefix a column had before it counted by project isn't sent, that of a plain one is", () => {
  const numberBy = { relationPropertyId: "project", keyPropertyId: "key" };
  const properties = columns(project, ["id", "unique_id", { prefix: "TASK", numberBy }], ["plain", "unique_id", { prefix: "NO" }]);
  assert.deepEqual(
    sent({ properties }).map(({ config }) => config.prefix),
    [undefined, undefined, "NO"],
  );
});

test("the prefix of the numbers of rows without a project isn't sent", () => {
  const properties = columns(project, ["id", "unique_id", { numberBy: { relationPropertyId: "project", keyPropertyId: "key", prefix: "HID" } }]);
  assert.deepEqual(sent({ properties })[1]?.config, { numberBy: { relationPropertyId: "project", keyPropertyId: "key" } });
  assert.deepEqual(sent({ properties, document: withProperties({ project: { propertyId: "id", isAnyOf: ["x"] } }) })[1]?.config, {
    numberBy: { relationPropertyId: "project", keyPropertyId: "key" },
  });
  const byTeam = columns(["team", "select", { options: [option("t", inB)] }], project, [
    "id",
    "unique_id",
    { numberBy: { relationPropertyId: "project", keyPropertyId: "key" } },
  ]);
  assert.deepEqual(names(sent({ properties: byTeam, document: withProperties({ project: { propertyId: "team", isAnyOf: ["t"] } }) })), ["team", "id"]);
  assert.deepEqual(sent({ properties: byTeam, document: withProperties({ project: { propertyId: "team", isAnyOf: ["t"] } }) })[1]?.config, {});
});

const plain = (id: string, when?: ShowWhen) => ({ id, title: id, folded: false, kind: "links" as const, ...(when && { when }) });
const tab = (id: string, ...main: PresentationDocument["layouts"][number]["tabs"][number]["main"]) => ({ id, name: id, main, side: [] });

test("sections, tabs and layouts for hidden rows leave no trace", () => {
  const properties = columns(["title", "title"], project, ["secret", "text"], ["open", "text"]);
  const list = (id: string, ...items: string[]) => ({
    id,
    title: id,
    folded: false,
    kind: "properties" as const,
    items: items.map((propertyId) => ({ propertyId, show: "always" as const })),
  });
  const view = (id: string, databaseId: string) => ({ id, title: "", folded: false, kind: "view" as const, databaseId, viewId: "v" });
  const document = withProperties({ secret: inB }, [
    { id: "for-b", name: "Of B", when: inB, tabs: [tab("b", plain("b1"))] },
    {
      id: "for-all",
      name: "General",
      header: { icon: "above", cover: true, pinned: ["secret", "open"] },
      tabs: [
        tab("first", plain("kept"), plain("only-b", inB), plain("both", { propertyId: "project", isAnyOf: ["b", "a"] }), list("p", "secret", "open")),
        tab("second", list("q", "secret"), plain("r", inB)),
        tab("third", view("v1", "open"), view("v2", "closed"), { id: "later", kind: "of-a-later-version", databaseId: "closed" } as never),
        tab("empty"),
      ],
    },
  ]);
  const result = narrow({ properties, document, rows: [{ project: ["a"] }], choosing: [{ project: ["a"] }] });
  assert.deepEqual(result.document, {
    format: 1,
    properties: {},
    layouts: [
      {
        id: "for-all",
        name: "General",
        header: { icon: "above", cover: true, pinned: ["open"] },
        tabs: [tab("first", plain("kept"), plain("both", inA), list("p", "open")), tab("third", view("v1", "open")), tab("empty")],
      },
    ],
  });
});

test("a layout whose column is gone is left out, and isn't the page of all rows without its rule", () => {
  const layout = (id: string, when?: object) => ({ id, name: id, ...(when && { when }), tabs: [tab(`t-${id}`, plain(`p-${id}`))] });
  const document = withProperties({}, [layout("old", { propertyId: "deleted", isAnyOf: ["x"] }), layout("rest"), layout("for-a", inA)] as never);
  const properties = columns(["title", "title"], project);
  assert.deepEqual(
    narrow({ properties, document, rows: [{ project: ["a"] }], choosing: [{ project: ["a"] }] }).document?.layouts.map(({ id, when }) => [id, !!when]),
    [
      ["rest", false],
      ["for-a", true],
    ],
  );
});

test("who may change none of the rows gets their layouts alone, and nothing of what is called after other options", () => {
  const type = (...isAnyOf: string[]) => ({ propertyId: "type", isAnyOf });
  const properties = columns(
    ["title", "title"],
    ["type", "select", { options: ["bug", "layoff", "idea", "other"].map((id) => option(id)) }],
    ["notes", "text"],
  );
  const list = (title: string, when?: ShowWhen) => ({
    ...plain(title),
    title,
    kind: "properties" as const,
    items: [{ propertyId: "notes", show: "always" as const }],
    ...(when && { when }),
  });
  const document = withProperties({}, [
    { id: "l1", name: "Layoffs", when: type("layoff"), tabs: [{ ...tab("t1", plain("p1")), name: "Dismissal" }] },
    {
      id: "l2",
      name: "Bugs and layoffs",
      when: type("bug", "layoff"),
      tabs: [
        tab("t2", plain("p2"), list("Lawyer", type("layoff")), plain("c", type("layoff"))),
        { ...tab("t3", list("Severance", type("layoff"))), name: "Pay" },
      ],
    },
    { id: "l3", name: "Second for bugs", when: type("bug"), tabs: [tab("t4", plain("p4"))] },
    { id: "l4", name: "The rest", tabs: [tab("t5", plain("p5"))] },
  ]);
  const got = (kinds: string[], choosing: object[] = []) =>
    narrow({ properties, document, rows: kinds.map((kind) => ({ type: kind })), choosing: choosing as never }).document!;
  const bug = got(["bug"]);
  assert.deepEqual(bug.layouts, [
    {
      id: "l2",
      name: "",
      tabs: [
        tab("t2", plain("p2"), { ...list("Lawyer", type("layoff")), title: "" }),
        { ...tab("t3", { ...list("Severance", type("layoff")), title: "" }), name: "" },
      ],
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(bug.layouts.map(({ tabs }) => tabs.map(({ name, main }) => [name, main.map(({ title }) => title)]))),
    /Lawyer|Severance|Pay/,
  );
  assert.deepEqual(
    got(["idea"]).layouts.map(({ id }) => id),
    ["l4"],
  );
  // Of several rows, those of each, and which is whose.
  assert.deepEqual(
    got(["idea", "bug"]).layouts.map(({ id, name, when }) => [id, name, !!when]),
    [
      ["l2", "", true],
      ["l4", "", false],
    ],
  );
  // Whoever may choose every option can bring about each layout.
  assert.deepEqual(got(["bug"], [{ type: "bug" }]), document);
});

test("a header stays for a reader who gets none of the layout's sections, with the columns they get", () => {
  const properties = columns(["title", "title"], project, ["secret", "text"], ["open", "text"]);
  const header = { icon: "beside" as const, cover: false, pinned: ["secret", "open"] };
  const layout = (id: string, more: object = {}) => ({
    id,
    name: id,
    ...more,
    tabs: [{ id: "tab", name: "", main: [plain("m", inB)], side: [plain("s", inB)] }],
  });
  const document = withProperties({ secret: inB }, [layout("without"), layout("with", { header })]);
  assert.deepEqual(narrow({ properties, document, rows: [{ project: ["a"] }] }).document?.layouts, [
    { id: "with", name: "", header: { ...header, pinned: ["open"] }, tabs: [{ id: "tab", name: "", main: [], side: [] }] },
  ]);
  // One for rows they can't read is no more there than before.
  const hidden = withProperties({}, [layout("with", { header, when: inB })]);
  assert.equal(narrow({ properties, document: hidden, rows: [{ project: ["a"] }] }).document, null);
});

test("the reader is asked for what the settings and the layout name", () => {
  const properties = columns(
    project,
    ["lead", "person"],
    ["area", "select", { options: [option("x", inB), option("y", { propertyId: "lead", isAnyOf: ["bob"] })] }],
  );
  const document = withProperties({ area: inA }, [
    {
      id: "l",
      name: "",
      when: { propertyId: "area", isAnyOf: ["x"] },
      tabs: [tab("t", { id: "v", title: "", folded: false, kind: "view", databaseId: "d", viewId: "v" })],
    },
  ]);
  assert.deepEqual(namedInPart({ properties, document }), { rows: new Set(["b", "a"]), people: new Set(["bob"]), databases: new Set(["d"]) });
});

test("nothing given is changed", () => {
  const properties = columns(project, ["area", "select", { options: [option("a", { propertyId: "project", isAnyOf: ["a", "b"] })] }], ["secret", "text"]);
  const document = withProperties({ secret: inB });
  const before = JSON.stringify([properties, document]);
  narrow({ properties, document, rows: [{ project: ["a"] }], choosing: [{ project: ["a"] }] });
  assert.equal(JSON.stringify([properties, document]), before);
});

test("a list made from an older one takes away only what its author had", () => {
  const color = "gray" as const;
  const one = (id: string, when?: ShowWhen) => ({ id, name: id, color, ...(when && { when }) });
  const inBoth = { propertyId: "project", isAnyOf: ["a", "b"] };
  const save = (
    stored: ReturnType<typeof one>[],
    had: ReturnType<typeof one>[],
    given: (ReturnType<typeof one> | { when: null; id: string; name: string; color: "gray" })[],
  ) => {
    const { sent, saved } = fromOlderOptions(stored, given, had);
    return withUnsentOptions(stored, sent, saved);
  };
  const now = [one("a", inA), one("b", inB), one("both", inBoth), one("all")];
  const had = [one("a", inA), one("both", inA), one("all")];
  // Left alone, what they had stays as it is now, and what they hadn't stays where it is.
  assert.deepEqual(save(now, had, had), now);
  assert.deepEqual(save(now, had, had.slice(1)), now.slice(1));
  assert.deepEqual(save(now, had, []), [one("b", inB)]);
  // A condition they changed keeps what they didn't know of; taken off, it is gone.
  assert.deepEqual(
    save(now, had, [one("a", inA), one("both", { propertyId: "project", isAnyOf: ["c"] }), one("all")])[2],
    one("both", { propertyId: "project", isAnyOf: ["c", "b"] }),
  );
  assert.deepEqual(save(now, had, [one("a", inA), { ...one("both"), when: null }, one("all")])[2], one("both"));
  // Without any conditions as well: somebody added one meanwhile.
  assert.deepEqual(save([one("x"), one("new"), one("y")], [one("x"), one("y")], [one("y")]), [one("new"), one("y")]);
  // Somebody took the condition off, or put one on, since: that stands.
  assert.deepEqual(save([one("a")], [one("a", inA)], [one("a", inA)]), [one("a")]);
  assert.deepEqual(save([one("a", inA)], [one("a")], [one("a")]), [one("a", inA)]);
});
