import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { commitDatabaseCell } from "../../src/database/writes";
import { propertyDefinition, parsePropertyInput } from "../../src/database/schema/definition";
import { retainedPropertyRevisions } from "../../src/database/schema/projection";
import type { DatabaseSchema } from "../../src/database/model/types";
import { selectionKey } from "../../src/database/model/selection";
import type { ViewInfo } from "../../src/database/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { compareEdit } from "../../src/sync/editValues";
import { enqueueIn, planBatch, readOutbox } from "../../src/sync/outbox";
import type { CommandDraft, LocalEffect, NotSent, PageFrame, RevisionObservation } from "../../src/sync/types";
import {
  at,
  device,
  fakeProjection,
  follow,
  formula,
  generation,
  linkedRow,
  price,
  property,
  relation,
  rollup,
  row,
  selection,
  session,
  target,
} from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const tools = { now: () => at, randomBytes };
const context = { session, generation };
const revision = [at, at, "a".repeat(64), "b".repeat(64)].join(".");
const page = (id: string, patch: Partial<PageFrame> = {}): PageFrame => ({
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
  ...patch,
});
const input = { name: "New name", type: "formula", config: { expression: "1" } };
const create = (): Extract<CommandDraft, { type: "property.create" }> => ({
  type: "property.create",
  payload: { ...input, type: "formula", id: randomUUID(), databaseId: selection.databaseId },
  base: {},
  dependsOn: [],
});
const proofFor = (prop = formula, overrides: Partial<RevisionObservation> = {}): RevisionObservation => ({
  ...context,
  target: { id: prop.id, fields: { property: { revision, value: propertyDefinition(prop) } } },
  ...overrides,
});
const update = {
  type: "property.update",
  payload: { id: formula.id, databaseId: selection.databaseId, name: input.name },
  base: { property: revision },
  dependsOn: [],
} as const;

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function local(catalog = [page(selection.databaseId), page(target.databaseId)], supported = true) {
  const projection = fakeProjection([
    { type: "schema", ...selection, properties: [formula, relation], role: "full" },
    { type: "relatedSchema", databaseId: target.databaseId, properties: [price, relation, rollup] },
    row("source-row", null, {}),
    linkedRow,
  ]);
  projection.snapshot(target.databaseId, [{ type: "schema", ...target, properties: [price, relation, rollup], role: "full" }, row("private-target", null, {})]);
  const result = await device(projection.transport, undefined, { catalog, propertyCommands: supported });
  cleanup.push(result.close);
  await follow(result.model);
  return { ...result, projection };
}

const queueForPlanner = (replica: Awaited<ReturnType<typeof local>>["replica"], draft: CommandDraft, effect: LocalEffect = {}, sent = false) =>
  replica.write(function* (tx) {
    const id = yield* enqueueIn(tx, tools, draft, effect, context);
    if (sent) yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'sent', wire_command = command WHERE id = ?", [id]);
    return id;
  });

function planned(replica: Awaited<ReturnType<typeof local>>["replica"], supported = true) {
  const transport = { supportsPropertyCommands: () => supported, supportsViewCommands: () => true };
  return planBatch(
    replica,
    context,
    async () => true,
    new Set(),
    { ...tools, transport: transport as never },
    async () => undefined,
  );
}

it.each(["person", "relation", "date", "file"] as const)("asks for advanced validation on %s edits from the UI", async (type) => {
  const setCells = vi.fn(async () => "local");
  const prop = property(type, type);
  await commitDatabaseCell({ setCells }, selection, { canEditCells: true } as ViewInfo, true, "source-row", prop, null);
  expect(setCells).toHaveBeenCalledExactlyOnceWith(selection, "source-row", { [type]: null }, { checkAdvancedChoices: true });
});

it.each([{ session: "changed" }, { generation: "b".repeat(32) }])("rechecks the property proof lineage inside the write: %j", async (wrong) => {
  const { model, replica } = await local();
  await expect(model.saveProperty(selection, formula.id, "formula", input, formula, proofFor(formula, wrong))).rejects.toThrow("The database access changed.");
  expect(await replica.readSnapshot((tx) => readOutbox(tx))).toEqual([]);
});

it("checks that the property definition is unchanged inside the journal transaction", async () => {
  const { model, sync, replica } = await local();
  const enqueue = sync.enqueue.bind(sync);
  vi.spyOn(sync, "enqueue").mockImplementationOnce(async (...args) => {
    await replica.write(function* (tx) {
      yield* tx.run(
        { table: "database_frames" },
        "UPDATE database_frames SET body = json_set(body, '$.properties[0].name', 'Server rename') WHERE kind = 'schema'",
      );
    });
    return enqueue(...args);
  });
  await expect(model.saveProperty(selection, formula.id, "formula", input, formula, proofFor())).rejects.toThrow("The property changed.");
  expect(await replica.readSnapshot((tx) => readOutbox(tx))).toEqual([]);
});

it("rejects a matching definition proof for a different property ID", async () => {
  const { model } = await local();
  const proof = proofFor();
  proof.target.id = relation.id;
  await expect(model.saveProperty(selection, formula.id, "formula", input, formula, proof)).rejects.toThrow("no matching base");
});

it("queues a second formula edit from the last committed projection before the first receipt", async () => {
  const { model, replica } = await local();
  const first = await model.saveProperty(selection, formula.id, "formula", input, formula, proofFor());
  await model.saveProperty(selection, formula.id, "formula", { ...input, config: { expression: "2" } }, formula, proofFor());
  const queued = await replica.readSnapshot((tx) => readOutbox(tx));
  expect(queued).toHaveLength(2);
  expect(queued[0]?.id).toBe(first);
  expect(queued[1]?.command).toMatchObject({ base: { property: revision }, dependsOn: [], payload: { config: { expression: "2" } } });
});

it("retains a property revision only for the same definition and server incarnation", () => {
  const schema: DatabaseSchema = { type: "schema", ...selection, properties: [formula], role: "full" };
  const previous = { ...context, schema, revisions: { [formula.id]: revision } };
  expect(retainedPropertyRevisions(schema, context, previous)).toEqual({ [formula.id]: revision });
  expect(retainedPropertyRevisions({ ...schema, properties: [{ ...formula, name: "renamed" }] }, context, previous)).toEqual({});
  expect(retainedPropertyRevisions(schema, { ...context, generation: "new" }, previous)).toEqual({});
  expect(retainedPropertyRevisions(schema, { ...context, session: "new" }, previous)).toEqual({});
});

it("journals a relation rename without resending the server-owned config", async () => {
  const { model, replica } = await local();
  await model.saveProperty(selection, relation.id, "relation", { name: "Places", type: "relation", config: relation.config }, relation, proofFor(relation));
  const [entry] = await replica.readSnapshot((tx) => readOutbox(tx));
  expect(entry?.command.payload).toEqual({ id: relation.id, databaseId: selection.databaseId, name: "Places" });
});

it("records the rollup target for replay and omits relation and rollup columns from choices", async () => {
  const { model, replica } = await local();
  expect((await model.schemaChoices(selection))?.relations[0]?.targets).toEqual([price]);
  await model.saveProperty(selection, randomUUID(), "rollup", { ...propertyDefinition(rollup), name: "Total" });
  expect((await replica.readSnapshot((tx) => readOutbox(tx)))[0]?.effect.rollupTarget).toBe(target.databaseId);
});

it("does not accept a preselected twin for a new two-way relation", () => {
  expect(
    parsePropertyInput({ type: "relation", name: "Sites", config: { ...relation.config, twinPropertyId: "twin" }, twoWay: true }, "relation"),
  ).toBeUndefined();
});

it.each(["locked source", "unreadable rollup target", "read-only twin"])("holds a first property dispatch with a %s", async (mode) => {
  const source = page(selection.databaseId, { locked: mode === "locked source" });
  const catalog = mode === "unreadable rollup target" ? [source] : [source, page(target.databaseId, { role: "viewer" })];
  const { replica } = await local(catalog);
  const draft = create();
  let effect: LocalEffect = {};
  if (mode === "unreadable rollup target") {
    draft.payload = { ...draft.payload, type: "rollup", config: rollup.config };
    effect = { rollupTarget: target.databaseId };
  }
  if (mode === "read-only twin") draft.payload = { ...draft.payload, type: "relation", config: relation.config, twoWay: true };
  const id = await queueForPlanner(replica, draft, effect);
  expect(await planned(replica)).toEqual([]);
  expect(await replica.read("SELECT id, reason FROM sync_outbox")).toEqual([{ id, reason: "access_changed" }]);
});

it("requires the property capability at enqueue and again at replay", async () => {
  const { sync, replica } = await local(undefined, false);
  await expect(sync.enqueue(create(), {}, context)).rejects.toThrow("Property commands are unavailable");
  expect(await replica.readSnapshot((tx) => readOutbox(tx))).toEqual([]);
  const id = await queueForPlanner(replica, create());
  expect(await planned(replica, false)).toEqual([]);
  expect(await replica.read("SELECT id, reason FROM sync_outbox")).toEqual([{ id, reason: "edit_base_requires_review" }]);
});

it.each(["view.create", "property.create"] as const)("replays the exact %s bytes after a lost reply and loss of writable access", async (type) => {
  const { replica } = await local([page(selection.databaseId, { role: "viewer" })]);
  const draft: CommandDraft =
    type === "view.create"
      ? { type, payload: { databaseId: selection.databaseId, id: randomUUID(), name: "List", type: "list" }, base: {}, dependsOn: [] }
      : create();
  const id = await queueForPlanner(replica, draft, {}, true);
  expect((await planned(replica)).map(({ command }) => command)).toEqual([{ ...draft, id }]);
  expect(await replica.read("SELECT id, state, reason FROM sync_outbox")).toEqual([{ id, state: "sent", reason: null }]);
});

it("records the intended property name and offers Replace only for a conflicted update", () => {
  const base = propertyDefinition(formula);
  const command = { ...update, dependsOn: [], id: "update-command" };
  const values = compareEdit(command, { property: base }, { property: { ...base, name: "Browser name" } });
  expect(values.property?.intent).toEqual({ ...base, name: input.name });
  const catalog = { pages: new Map([[selection.databaseId, page(selection.databaseId)]]), spaces: new Map(), siblings: new Map() };
  const describe = (command: NotSent["command"], reason: string) => describeNotSent({ command, reason, values, outcome: null }, catalog, (key) => key);
  expect(describe(command, "conflicted").canRetry).toBe(true);
  expect(describe(command, "validation").canRetry).toBe(false);
  expect(describe({ ...create(), id: "create-command" }, "conflicted").canRetry).toBe(false);
});

it("shows the server's validation message on a refused property draft", () => {
  const command = { ...update, dependsOn: [], id: "refused-command" };
  const message = "A linked column cannot be edited.";
  const catalog = { pages: new Map([[selection.databaseId, page(selection.databaseId)]]), spaces: new Map(), siblings: new Map() };
  const outcome = { id: command.id, outcome: "refused", reason: "validation", message } as const;
  expect(describeNotSent({ command, reason: "validation", values: {}, outcome }, catalog, (key) => key)).toMatchObject({ message, canRetry: false });
});

it.each(["session", "generation"] as const)("ignores a target projection with a different %s", async (field) => {
  const { model, replica } = await local();
  await follow(model, target);
  expect((await model.readRelationChoices(selection, relation.id))?.rows.map(({ id }) => id)).toEqual(["private-target"]);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "database_selections" }, `UPDATE database_selections SET ${field} = ? WHERE key = ?`, ["old", selectionKey(target)]);
  });
  expect((await model.readRelationChoices(selection, relation.id))?.rows.map(({ id }) => id)).toEqual(["target-a"]);
});

it("withholds relation choices when account access ends during the read", async () => {
  let canRead = true;
  const projection = fakeProjection([{ type: "schema", ...selection, properties: [relation], role: "full" }, linkedRow]);
  const { model, replica, close } = await device(projection.transport, undefined, { canRead: () => canRead });
  cleanup.push(close);
  await follow(model);
  expect((await model.readRelationChoices(selection, relation.id))?.rows).toHaveLength(1);
  const read = replica.readSnapshot.bind(replica);
  vi.spyOn(replica, "readSnapshot").mockImplementationOnce(async (callback) => {
    const result = await read(callback);
    canRead = false;
    return result;
  });
  expect(await model.readRelationChoices(selection, relation.id)).toBeUndefined();
});

it("withholds schema commands from a readable linked placement", async () => {
  const { model, projection } = await local();
  const owner = { pageId: "host", blockId: "linked" };
  const linked = { ...selection, owner };
  projection.snapshot(selection.databaseId, [
    { type: "schema", ...selection, properties: [formula], role: "full", linked: { ...owner, canEditViews: true, inherited: true } },
  ]);
  expect(await follow(model, linked)).toBe("current");
  expect(await model.schemaChoices(linked)).toBeUndefined();
  await expect(model.saveProperty(linked, randomUUID(), "formula", input)).rejects.toThrow("does not permit property changes");
});

it.each(["applied", "conflicted", "refused"] as const)("uses the value visible after a %s row receipt as the new observation", async (outcome) => {
  const prop = property("value", "text");
  const source = fakeProjection([{ type: "schema", ...selection, properties: [prop], role: "full" }, row("source-row", null, { value: "Before" })]);
  const { model, replica, close } = await device(source.transport);
  cleanup.push(close);
  await follow(model);
  const first = await model.setCells(selection, "source-row", { value: "Authored text" });
  const seen = outcome === "refused" ? "Before" : "Authoritative text";
  const clock = outcome === "refused" ? at : at + 100;
  const revision = [clock, at, "a".repeat(64), "b".repeat(64)].join(".");
  const observed = { id: "source-row", revision, fields: { "p:value": { revision, value: seen } } };
  const receipt =
    outcome === "applied"
      ? { id: first, outcome, target: observed }
      : outcome === "conflicted"
        ? { id: first, outcome, current: observed }
        : { id: first, outcome, reason: "validation" };
  await replica.write(function* (tx) {
    // A server receipt follows a dispatched command. A missing wire instead
    // represents a locally adopted observation, which requires exact bases.
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = ?, wire_command = command, receipt_visible = 1, receipt = ? WHERE id = ?", [
      outcome === "applied" ? "applied" : "not_sent",
      JSON.stringify(receipt),
      first,
    ]);
  });
  const view = model.openView(selection);
  try {
    expect((await view.readRow("source-row"))?.row.values.value).toBe(seen);
  } finally {
    view.close();
  }
  const second = await model.setCells(selection, "source-row", { value: "New edit" });
  const journal = (await replica.readSnapshot((tx) => readOutbox(tx))).find(({ id }) => id === second);
  expect(journal).toMatchObject({
    command: { base: outcome === "refused" ? {} : { "p:value": revision }, dependsOn: [] },
    base_values: { "p:value": seen },
    effect: { rowBase: { createdAt: at } },
  });
  const [delivery] = await planBatch(
    replica,
    context,
    async () => true,
    new Set(),
    tools,
    async () => observed,
  );
  expect(delivery?.command.base).toEqual({ "p:value": revision });
});

it("refuses to queue an edit from a receipt belonging to an earlier creation of the row", async () => {
  const prop = property("value", "text");
  const source = fakeProjection([{ type: "schema", ...selection, properties: [prop], role: "full" }, row("source-row", null, { value: "Before" })]);
  const { model, replica, close } = await device(source.transport);
  cleanup.push(close);
  await follow(model);
  const first = await model.setCells(selection, "source-row", { value: "First" });
  const revision = [at, at - 1, "a".repeat(64), "b".repeat(64)].join(".");
  const receipt = { id: first, outcome: "applied", target: { id: "source-row", revision, fields: { "p:value": { revision, value: "First" } } } };
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied', receipt_visible = 1, receipt = ? WHERE id = ?", [
      JSON.stringify(receipt),
      first,
    ]);
  });
  await expect(model.setCells(selection, "source-row", { value: "Second" })).rejects.toThrow("The row changed");
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([{ id: first }]);
});

it("sends the cells revision with an added option, which the server needs for any options change", async () => {
  const course = property("course", "select", "Course", { options: [{ id: "bio", name: "Biology", color: "green" }] });
  const projection = fakeProjection([{ type: "schema", ...selection, properties: [course], role: "full" }, row("source-row", null, {})]);
  const { model, replica, close } = await device(projection.transport, undefined, { catalog: [page(selection.databaseId)], propertyCommands: true });
  cleanup.push(close);
  await follow(model);
  const cells = [at, at, "c".repeat(64), "d".repeat(64)].join(".");
  const proof = (withCells: boolean): RevisionObservation => ({
    ...context,
    target: {
      id: course.id,
      fields: { property: { revision, value: propertyDefinition(course) }, ...(withCells && { cells: { revision: cells, value: [0, 0] } }) },
    },
  });
  const revisionSpy = vi.spyOn(model, "schemaRevision").mockResolvedValueOnce(proof(false));
  await expect(model.addOption(selection, course, "Astronomy", () => "abcdef12-3456")).rejects.toThrow("no matching base");
  expect(await replica.readSnapshot((tx) => readOutbox(tx))).toEqual([]);

  revisionSpy.mockResolvedValueOnce(proof(true));
  await expect(model.addOption(selection, course, "Astronomy", () => "abcdef12-3456")).resolves.toBe("abcdef12");
  const [queued] = await replica.readSnapshot((tx) => readOutbox(tx));
  expect(queued?.command).toMatchObject({
    type: "property.update",
    base: { property: revision, cells },
    payload: { id: course.id, config: { options: [{ id: "bio" }, { id: "abcdef12", name: "Astronomy" }] } },
  });
  // An option with the same name is reused, not added again.
  await expect(model.addOption(selection, course, " biology ", () => "unused")).resolves.toBe("bio");
});
