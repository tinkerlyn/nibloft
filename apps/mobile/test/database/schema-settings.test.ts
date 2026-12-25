import { beforeEach, describe, expect, it } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import type { PageFrame } from "../../src/sync/types";
import { canWriteProperties } from "../../src/database/schema/choices";
import { parsePropertyInput, propertyChoicesPermit, type SchemaChoices } from "../../src/database/schema/definition";
import { device, fakeProjection, follow, price, property, relation, selection, target } from "./fixture";

const choices: SchemaChoices = {
  databases: [{ id: target.databaseId, title: "Places", twoWay: false }],
  relations: [{ property: relation, targets: [price] }],
};

it("accepts schema commands for an unlocked database editor and refuses row shares, viewers and lock", () => {
  expect(canWriteProperties({ kind: "database", role: "editor", locked: false })).toBe(true);
  expect(canWriteProperties({ kind: "database", role: "viewer", locked: false })).toBe(false);
  expect(canWriteProperties({ kind: "database", role: "editor", locked: true })).toBe(false);
  expect(canWriteProperties({ kind: "row", role: "full", locked: false })).toBe(false);
});

it("refuses invalid formula input and changes to a saved relation's target or twin", () => {
  expect(parsePropertyInput({ type: "formula", name: "  Cost  ", config: { expression: "2+2" } }, "formula")?.name).toBe("Cost");
  expect(parsePropertyInput({ type: "formula", name: "Cost", config: { expression: "x".repeat(5001) } }, "formula")).toBeUndefined();
  expect(parsePropertyInput({ type: "number", name: "Cost" }, "formula")).toBeUndefined();
  expect(parsePropertyInput({ type: "relation", name: "Other", config: { databaseId: "other" } }, "relation", relation)).toBeUndefined();
  expect(
    parsePropertyInput({ type: "relation", name: "Other", config: { ...relation.config, twinPropertyId: "other" } }, "relation", relation),
  ).toBeUndefined();
  expect(parsePropertyInput({ type: "relation", name: "Other", config: relation.config, twoWay: true }, "relation", relation)).toBeUndefined();
});

it("allows only readable relation and rollup targets, editable twins, and valid rollup calculations", () => {
  const oneWay = parsePropertyInput({ type: "relation", name: "Link", config: relation.config }, "relation")!;
  expect(propertyChoicesPermit(oneWay, choices)).toBe(true);
  expect(propertyChoicesPermit(oneWay, { ...choices, databases: [] })).toBe(false);
  expect(propertyChoicesPermit(oneWay, { ...choices, databases: [{ id: "another-database", title: "Another database", twoWay: true }] })).toBe(false);
  expect(propertyChoicesPermit({ ...oneWay, twoWay: true }, choices)).toBe(false);
  expect(propertyChoicesPermit({ ...oneWay, twoWay: true }, { ...choices, databases: [{ ...choices.databases[0]!, twoWay: true }] })).toBe(true);

  const rollup = parsePropertyInput(
    { type: "rollup", name: "Total", config: { relationPropertyId: relation.id, targetPropertyId: price.id, rollupFunction: "sum" } },
    "rollup",
  )!;
  expect(propertyChoicesPermit(rollup, choices)).toBe(true);
  expect(propertyChoicesPermit(rollup, { ...choices, relations: [] })).toBe(false);
  expect(propertyChoicesPermit(rollup, { ...choices, relations: [{ property: relation, targets: [] }] })).toBe(false);
  expect(propertyChoicesPermit(rollup, { ...choices, relations: [{ property: relation, targets: [property(price.id, "text")] }] })).toBe(false);
});

describe("with an open database", () => {
  const page = (id: string): PageFrame => ({
    type: "page",
    id,
    title: id,
    kind: "database",
    role: "full",
    icon: null,
    pageType: null,
    parentId: null,
    workspaceId: "workspace",
    position: 0,
    tree: null,
    locked: false,
  });
  let server: ReturnType<typeof fakeProjection>;
  let model: Awaited<ReturnType<typeof device>>["model"];
  beforeEach(async () => {
    server = fakeProjection([
      { type: "schema", ...selection, properties: [relation], role: "full" },
      { type: "relatedSchema", databaseId: target.databaseId, properties: [price] },
    ]);
    const local = await device(server.transport, undefined, { catalog: [page(selection.databaseId), page(target.databaseId)], propertyCommands: true });
    model = local.model;
    return local.close;
  });

  it("removes a fenced target from the schema pickers before a fresh catalog arrives", async () => {
    await follow(model);
    server.snapshot(target.databaseId, [{ type: "schema", ...target, properties: [price], role: "full" }]);
    expect(await follow(model, target)).toBe("current");
    expect((await model.schemaChoices(selection))?.relations[0]?.targets).toEqual([price]);
    server.fault(() => {
      throw new ConnectionError("api_error", { status: 404 });
    });
    expect(await model.refresh(target)).toBe("unavailable");
    expect(await model.schemaChoices(selection)).toEqual({
      databases: [{ id: selection.databaseId, title: selection.databaseId, twoWay: true }],
      relations: [],
    });
  });
});
