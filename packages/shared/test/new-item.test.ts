import assert from "node:assert/strict";
import test from "node:test";
import type { CellValue, DatabaseProperty, PropertyConfig, PropertyType, SelectOption } from "../src/index.js";
import { bestTemplate, leadingColumns, listsFiles, newItemCells, templateFor, templatesFor, type NewItemTemplate } from "../src/new-item.js";
import type { PresentationDocument } from "../src/presentation.js";

const column = (id: string, type: PropertyType, config: PropertyConfig = {}): DatabaseProperty => ({ id, name: id, type, config, position: 0 });
const option = (id: string, group?: SelectOption["group"], when?: SelectOption["when"]): SelectOption => ({ id, name: id, color: "gray", ...(group && { group }), ...(when && { when }) });
const by = (propertyId: string, ...isAnyOf: string[]) => ({ propertyId, isAnyOf });
const template = (id: string, values: Record<string, CellValue> = {}): NewItemTemplate => ({ id, title: id, icon: null, pageType: "document", values });
const spaceOf = () => "space";
const relation = (id: string, meaning?: "tracker.project" | "tracker.sprint") =>
  column(id, "relation", { databaseId: "projects", single: true, ...(meaning && { meaning: [meaning] }) });

const document = (layouts: PresentationDocument["layouts"] = [], properties: PresentationDocument["properties"] = {}): PresentationDocument =>
  ({ layouts, properties }) as PresentationDocument;
const layout = (id: string, when?: ReturnType<typeof by>, items: { propertyId: string; show: "always" | "filled" | "never" }[] = []) =>
  ({
    id,
    name: id,
    ...(when && { when }),
    tabs: [{ id: "t", title: "", main: [{ id: "p", kind: "properties", title: "", folded: false, items }, { id: "x", kind: "text", title: "", folded: false }], side: [] }],
  }) as unknown as PresentationDocument["layouts"][number];

test("the meanings say which columns are the project and the type", () => {
  const properties = [relation("other"), relation("proj", "tracker.project"), column("kind", "select", { meaning: ["tracker.type"] })];
  assert.deepEqual(leadingColumns({ workspaceId: "space", properties }, null, spaceOf), { project: "proj", type: "kind" });
  // A project of another space doesn't fit its meaning.
  assert.deepEqual(leadingColumns({ workspaceId: "elsewhere", properties }, null, spaceOf), { type: "kind" });
});

test("without meanings, what numbers the items is the project and what decides the layout is the type", () => {
  const properties = [
    relation("team"),
    relation("proj"),
    column("key", "unique_id", { numberBy: { relationPropertyId: "proj", keyPropertyId: "k" } }),
    column("priority", "select", { options: [option("high")] }),
    column("kind", "select", { options: [option("bug")] }),
  ];
  assert.deepEqual(leadingColumns({ workspaceId: "space", properties }, document([layout("l", by("kind", "bug"))]), spaceOf), { project: "proj", type: "kind" });
});

test("without those, the columns that options and conditions depend on; and nothing where nothing does", () => {
  const properties = [
    relation("proj"),
    column("kind", "select", { options: [option("bug")] }),
    column("status", "status", { options: [option("open", "todo", by("proj", "a"))] }),
    column("severity", "select", { options: [option("s1", undefined, by("kind", "bug"))] }),
  ];
  assert.deepEqual(leadingColumns({ workspaceId: "space", properties }, null, spaceOf), { project: "proj", type: "kind" });
  const plain = [column("name", "text"), column("kind", "select"), relation("company")];
  assert.deepEqual(leadingColumns({ workspaceId: "space", properties: plain }, null, spaceOf), {});
});

test("a database whose projects are shared one by one names its project column", () => {
  const properties = [relation("company"), relation("proj")];
  assert.deepEqual(leadingColumns({ workspaceId: "space", properties }, null, spaceOf, "proj"), { project: "proj" });
});

const LEADING = { project: "proj", type: "kind" };

test("the template that presets what was chosen is used, and the default where none does", () => {
  const templates = [
    template("task", { kind: "task" }),
    template("bug", { kind: "bug" }),
    template("web", { proj: ["web"] }),
    template("webBug", { proj: ["web"], kind: "bug" }),
    template("blank"),
  ];
  const best = (chosen: Record<string, CellValue>, fallback: string | null = "task") => bestTemplate(templates, fallback, LEADING, chosen);
  assert.equal(best({}), "task");
  assert.equal(best({}, null), null);
  assert.equal(best({ kind: "bug" }), "bug");
  assert.equal(best({ proj: ["web"] }), "web");
  assert.equal(best({ proj: ["web"], kind: "bug" }), "webBug");
  assert.equal(best({ proj: ["app"], kind: "bug" }), "bug");
  // Nothing presets a feature.
  assert.equal(best({ kind: "feature" }), "task");
  assert.equal(best({ kind: "feature", proj: ["web"] }), "web");
  // The type counts more than the project.
  assert.equal(bestTemplate([template("web", { proj: ["web"] }), template("bug", { kind: "bug" })], null, LEADING, { proj: ["web"], kind: "bug" }), "bug");
});

test("a default that has been deleted leaves the row blank", () => {
  assert.equal(bestTemplate([template("bug", { kind: "bug" })], "gone", LEADING, {}), null);
});

test("whoever makes rows in some projects only gets a template of the chosen project, or none", () => {
  const templates = [template("web", { proj: ["web"] }), template("app", { proj: ["app"], kind: "bug" })];
  const limited = { templates, defaultTemplateId: "web", leading: LEADING, createIn: ["web", "app"] };
  assert.equal(templateFor(limited, { proj: ["app"] }), "app");
  assert.equal(templateFor(limited, { proj: ["web"], kind: "bug" }), "web");
  assert.equal(templateFor(limited, {}), null);
  assert.deepEqual(templatesFor(limited, { proj: ["app"] }).map(({ id }) => id), ["app"]);
  // With the whole database, the default of another project is the default all the same.
  assert.equal(templateFor({ ...limited, createIn: undefined }, { proj: ["other"] }), "web");
});

const settings = {
  leading: LEADING,
  properties: [
    column("title", "title"),
    relation("proj"),
    column("kind", "select", { options: [option("task"), option("bug")] }),
    column("status", "status", {
      options: [option("open", "todo", by("proj", "web")), option("planned", "todo", by("proj", "app")), option("doing", "in_progress", by("proj", "web"))],
    }),
    column("area", "multi_select", { options: [option("ui", undefined, by("proj", "web")), option("api")] }),
    column("severity", "select", { options: [option("s1")] }),
    column("note", "text"),
    column("secret", "text"),
    column("added", "created_time"),
    column("blocks", "relation", { databaseId: "d", role: "blocks" }),
  ],
  presentation: document([layout("all", undefined, [{ propertyId: "note", show: "filled" }, { propertyId: "secret", show: "never" }])], {
    severity: by("kind", "bug"),
  }),
  templates: [template("task", { kind: "task", note: "from the template" })],
};
const shown = (cells: ReturnType<typeof newItemCells>) => cells.arranged.sections.flatMap((section) => section.propertyIds);

test("only the properties of this type are shown; the leading ones and the computed ones have no line", () => {
  assert.deepEqual(shown(newItemCells(settings, null, {})), ["status", "area"]);
  assert.deepEqual(shown(newItemCells(settings, null, { kind: "bug" })), ["status", "area", "severity"]);
  assert.deepEqual(
    newItemCells(settings, null, {}).arranged.hidden.map(({ propertyId, reason }) => [propertyId, reason]),
    [["severity", "condition"], ["note", "empty"], ["secret", "never"]],
  );
});

test("another project changes the status, and what was typed stays where it still fits", () => {
  const typed = { proj: ["web"], status: "doing", area: ["ui", "api"], note: "kept" };
  const web = newItemCells(settings, null, typed);
  assert.equal(web.values.status, "doing");
  assert.deepEqual(web.send, typed);
  const app = newItemCells(settings, null, { ...typed, proj: ["app"] });
  assert.equal(app.values.status, "planned");
  assert.deepEqual(app.values.area, ["api"]);
  // The status is left to the server, and the option of the other project isn't sent.
  assert.deepEqual(app.send, { proj: ["app"], area: ["api"], note: "kept" });
});

test("another project shows other properties, and a value that has no place there isn't sent", () => {
  const byProject = { ...settings, presentation: document([], { note: by("proj", "web") }) };
  const typed = { proj: ["web"], note: "only for the web" };
  assert.ok(shown(newItemCells(byProject, null, typed)).includes("note"));
  const app = newItemCells(byProject, null, { ...typed, proj: ["app"] });
  assert.ok(!shown(app).includes("note"));
  assert.deepEqual(app.send, { proj: ["app"] });
});

test("a value for a property that this type doesn't have isn't sent", () => {
  assert.deepEqual(newItemCells(settings, null, { kind: "bug", severity: "s1" }).send, { kind: "bug", severity: "s1" });
  assert.deepEqual(newItemCells(settings, null, { kind: "task", severity: "s1" }).send, { kind: "task" });
});

test("the template fills in, what was typed goes over it, and an emptied preset is sent as empty", () => {
  const filled = newItemCells(settings, "task", {});
  assert.equal(filled.values.note, "from the template");
  assert.deepEqual(filled.send, {});
  assert.deepEqual(newItemCells(settings, "task", { note: "mine" }).send, { note: "mine" });
  const emptied = newItemCells(settings, "task", { note: null, area: null });
  assert.equal(emptied.values.note, undefined);
  assert.deepEqual(emptied.send, { note: null });
});

test("a column that is gone is dropped from what was typed", () => {
  assert.deepEqual(newItemCells(settings, null, { gone: "x" }).send, {});
});

test("a page lists its files where its own layout has the section, and where that applies", () => {
  const properties = [column("kind", "select", { options: [option("task"), option("bug")] })];
  const withFiles = (id: string, when?: ReturnType<typeof by>, section?: ReturnType<typeof by>) =>
    ({ id, name: id, ...(when && { when }), tabs: [{ id: "t", name: "", main: [{ id: "f", kind: "files", title: "", folded: false, ...(section && { when: section }) }], side: [] }] }) as unknown as PresentationDocument["layouts"][number];
  const lists = (layouts: PresentationDocument["layouts"], kind: string) => listsFiles(document(layouts), properties, { kind });
  const two = [withFiles("bugs", by("kind", "bug")), layout("rest")];
  assert.deepEqual([lists(two, "bug"), lists(two, "task")], [true, false]);
  // No layout for this row: the standard page, which has no such section.
  assert.equal(lists([withFiles("bugs", by("kind", "bug"))], "task"), false);
  assert.deepEqual([lists([withFiles("all", undefined, by("kind", "bug"))], "bug"), lists([withFiles("all", undefined, by("kind", "bug"))], "task")], [true, false]);
  assert.equal(listsFiles(null, properties, {}), false);
});
