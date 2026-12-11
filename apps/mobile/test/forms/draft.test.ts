import { expect, it, vi } from "vitest";
import type { DatabaseSchema, DatabaseSelection } from "../../src/database/model/types";
import { parsePropertyInput, propertyDefinition, propertyChoicesPermit } from "../../src/database/schema/definition";
import { formPayload, moveFormField, splitOptions, type FormEdit } from "../../src/forms/admin/draft";
import { capturePropertyRevisions, type PropertyRevisionReader } from "../../src/database/schema/projection";
import { canConfigureForms } from "../../src/forms/admin/projection";
import type { DatabaseProperty, FormField } from "../../src/reuse/database";

const first: FormField = { id: "first", label: "Answer", required: true, type: "select", options: ["a", "b"] };
const other: FormField = { id: "second", label: "Details", required: false, type: "long_text" };
const form = { title: "Survey", fields: [first, other] };
const button: DatabaseProperty = {
  id: "button",
  position: 1,
  name: "Registration",
  type: "button",
  config: { button: { label: "Open", color: "red", steps: [{ type: "open", url: "https://example.test" }], form } },
};
const selection = { databaseId: "database" };
const schema: DatabaseSchema = {
  ...selection,
  type: "schema",
  role: "editor",
  properties: [button],
  database: { locked: false, title: "Data", icon: null },
};
const creation = (change: Partial<Extract<FormEdit, { kind: "create" }>> = {}): Extract<FormEdit, { kind: "create" }> => ({
  kind: "create",
  id: "a0b1c2d3-0000-4000-8000-0123456789ab",
  name: "Button",
  form,
  ...change,
});
const using = (fields: FormField[]) => creation({ form: { ...form, fields } });

it("validates a button form through the shared property editor without relation choices", () => {
  const value = parsePropertyInput({ type: "button", name: button.name, config: button.config }, "button");
  expect(value?.config).toEqual(button.config);
  expect(propertyChoicesPermit(value!, { databases: [], relations: [] })).toBe(true);
  expect(parsePropertyInput({ type: "button", name: button.name }, "button")).toBeUndefined();
});

it("preserves field order when moving a field", () => {
  expect(moveFormField(form.fields, 1, -1)).toEqual([other, first]);
  expect(form.fields).toEqual([first, other]);
});

it("keeps the first and last fields in bounds", () => {
  expect(moveFormField(form.fields, 0, -1)).toEqual(form.fields);
  expect(moveFormField(form.fields, 1, 1)).toEqual(form.fields);
});

it("trims choices and keeps their order", () => {
  expect(splitOptions("  green, red  , blue")).toEqual(["green", "red", "blue"]);
});

it("omits blank choices", () => {
  expect(splitOptions("red, ,,,blue,")).toEqual(["red", "blue"]);
});

it("trims field labels as the browser does", () => {
  expect(formPayload(using([{ ...first, label: " Answer " }])).config.button.form?.fields[0]?.label).toBe("Answer");
});

it("rejects a whitespace-only field label", () => {
  expect(() => formPayload(using([{ ...first, label: "   " }]))).toThrow("error.invalidField");
});

it("rejects a field label over 100 characters", () => {
  expect(() => formPayload(using([{ ...first, label: "x".repeat(101) }]))).toThrow("error.invalidField");
});

it("rejects a form title over 200 characters", () => {
  expect(() => formPayload(creation({ form: { ...form, title: "x".repeat(201) } }))).toThrow("error.invalidField");
});

it("limits a form to 30 fields", () => {
  const fields = Array.from({ length: 31 }, (_, index) => ({ ...first, id: String(index) }));
  expect(() => formPayload(using(fields.slice(0, 30)))).not.toThrow();
  expect(() => formPayload(using(fields))).toThrow("error.invalidField");
});

it("limits choices to 100 per field", () => {
  const options = Array.from({ length: 101 }, (_, index) => String(index));
  expect(() => formPayload(using([{ ...first, options: options.slice(0, 100) }]))).not.toThrow();
  expect(() => formPayload(using([{ ...first, options }]))).toThrow("error.invalidField");
});

it("limits each choice to 100 characters", () => {
  expect(() => formPayload(using([{ ...first, options: ["x".repeat(101)] }]))).toThrow("error.invalidField");
});

it("validates field types against the browser’s allowed set", () => {
  expect(() => formPayload(using([{ ...first, type: "formula" as FormField["type"] }]))).toThrow("error.invalidField");
});

it("keeps both required and optional fields", () => {
  expect(formPayload(creation()).config.button.form?.fields.map(({ required }) => required)).toEqual([true, false]);
});

it("requires a field for a new form", () => {
  expect(() => formPayload(using([]))).toThrow("mobileForm.addFieldFirst");
});

it("removes the form when its last field is removed and keeps the button", () => {
  const config = formPayload({ kind: "update", id: button.id, form: { ...form, fields: [] }, expected: button }, button).config;
  expect(config.button).toEqual({ ...button.config.button, form: null });
});

it("preserves the button’s action steps, label and color when editing its form", () => {
  const changed = { ...form, title: "Updated" };
  const config = formPayload({ kind: "update", id: button.id, form: changed, expected: button }, button).config;
  expect(config.button).toEqual({ ...button.config.button, form: changed });
});

it("keeps an opaque field setting with its ID when fields are moved or deleted", () => {
  const third: FormField = { id: "third", label: "Last", type: "text", required: false };
  const previous = {
    ...button,
    config: {
      button: {
        ...button.config.button!,
        form: {
          ...form,
          fields: [
            { ...first, description: "keep first" },
            { ...other, description: "delete second" },
            { ...third, description: "keep third" },
          ],
        },
      },
    },
  };
  const draft = { ...form, fields: [third, first] };
  const { config } = formPayload({ kind: "update", id: button.id, form: draft, expected: previous });
  expect(config.button.form?.fields).toEqual([
    { ...third, description: "keep third" },
    { ...first, description: "keep first" },
  ]);
});

it("requires the database’s editor role and an unlocked source", () => {
  expect(canConfigureForms(selection, schema)).toBe(true);
  for (const role of ["viewer", "commenter"] as const) {
    expect(canConfigureForms(selection, { ...schema, role })).toBe(false);
  }
  expect(canConfigureForms(selection, { ...schema, database: { ...schema.database!, locked: true } })).toBe(false);
});

it("requires a database-wide source rather than a linked placement or a single shared row", () => {
  const scoped: DatabaseSelection[] = [
    { ...selection, rowId: "row" },
    { ...selection, owner: { pageId: "host", blockId: "linked" } },
  ];
  for (const scope of scoped) expect(canConfigureForms(scope, schema)).toBe(false);
  expect(canConfigureForms(selection, { ...schema, database: undefined })).toBe(false);
});

it("keeps a property revision only when ID, session, generation and value match the projection", async () => {
  const context = { session: "session", generation: "current" };
  const target = {
    id: button.id,
    fields: {
      property: { revision: "exact-proof", value: propertyDefinition(button) },
    },
  };
  const observation = { ...context, target };
  const read = vi.fn<PropertyRevisionReader>();
  const capture = () => capturePropertyRevisions(async () => read, selection, context, new AbortController().signal, schema);
  read.mockResolvedValue(observation);
  expect(await capture()).toEqual({ [button.id]: "exact-proof" });
  read.mockResolvedValue({ ...observation, target: { ...target, id: "unrelated" } });
  expect(await capture()).toEqual({});
  read.mockResolvedValue({ ...observation, session: "other-session" });
  expect(await capture()).toEqual({});
  read.mockResolvedValue({ ...observation, generation: "old" });
  expect(await capture()).toEqual({});
  read.mockResolvedValue({ ...observation, target: { ...target, fields: { property: { ...target.fields.property, value: null } } } });
  expect(await capture()).toEqual({});
});
