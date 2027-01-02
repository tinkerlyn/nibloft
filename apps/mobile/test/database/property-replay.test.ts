import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commitDatabaseCell } from "../../src/database/writes";
import type { PropertyAction } from "../../src/database/schema/writes";
import { propertyDefinition, parsePropertyInput } from "../../src/database/schema/definition";
import { mergedPropertyRevisions } from "../../src/database/schema/projection";
import type { DatabaseSchema } from "../../src/database/model/types";
import { selectionKey } from "../../src/database/model/selection";
import { declaredTaskColumnIds, type DatabaseProperty } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import type { ViewInfo } from "../../src/database/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { compareEdit } from "../../src/sync/editValues";
import { enqueueIn, planBatch, readOutbox } from "../../src/sync/outbox";
import type { CommandDraft, LocalEffect, NotSent, PageFrame, PropertyCommand } from "../../src/sync/types";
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
  proofsOf,
  relation,
  rollup,
  row,
  selection,
  session,
  target,
  opened,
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
const update = {
  type: "property.update",
  payload: { id: formula.id, databaseId: selection.databaseId, name: input.name },
  base: { property: revision },
  dependsOn: [],
} as const;

const t: Parameters<typeof describeNotSent>[2] = (key, params) => tIn("en", key, params);

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function local(catalog = [page(selection.databaseId), page(target.databaseId)], supported = true, more: readonly DatabaseProperty[] = []) {
  const projection = fakeProjection([
    { type: "schema", ...selection, database: opened, properties: [formula, relation, ...more], role: "full" },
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

function planned(replica: Awaited<ReturnType<typeof local>>["replica"], supported = true, signedIn = session) {
  const transport = { supportsPropertyCommands: () => supported, supportsViewCommands: () => true };
  return planBatch(
    replica,
    { session: signedIn, generation },
    async () => true,
    new Set(),
    { ...tools, transport: transport as never },
    async () => undefined,
  );
}

it.each(["person", "relation", "date", "file"] as const)("asks for advanced validation on %s edits from the UI", async (type) => {
  const setCells = vi.fn(async () => "local");
  const prop = property(type, type);
  await commitDatabaseCell({ setCells }, selection, { canEditCells: true, schema: { role: "editor" } } as ViewInfo, true, "source-row", prop, null);
  expect(setCells).toHaveBeenCalledExactlyOnceWith(selection, "source-row", { [type]: null }, { checkAdvancedChoices: true });
});

const queued = (replica: Awaited<ReturnType<typeof local>>["replica"]) => replica.readSnapshot((tx) => readOutbox(tx));
const rename = (name: string, expected = formula): PropertyAction => ({ kind: "update", expected, name });
const proofs = proofsOf([formula, relation]);

it("checks that the definition is unchanged inside the journal transaction", async () => {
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
  await expect(model.changeProperty(selection, rename("New name"))).rejects.toMatchObject({ reason: "changed" });
  expect(await queued(replica)).toEqual([]);
});

it("bases a change on the proof that came with the database, and says so when there is none", async () => {
  const { model, replica } = await local();
  await replica.write(function* (tx) {
    yield* tx.run({ table: "database_selections" }, "UPDATE database_selections SET state = json_remove(state, '$.propertyRevisions')");
  });
  await expect(model.changeProperty(selection, rename("New name"))).rejects.toMatchObject({ reason: "base" });
  await expect(model.changeProperty(selection, { kind: "move", order: [relation.id, formula.id] })).rejects.toMatchObject({ reason: "base" });
  expect(await queued(replica)).toEqual([]);
  // The next check asks for them, also when nothing has changed.
  expect(await model.refresh(selection)).toBe("current");
  await model.changeProperty(selection, rename("New name"));
  expect((await queued(replica))[0]?.command.base).toEqual({ property: proofs.properties[formula.id]!.property });
});

it("folds a second change into the first while that waits", async () => {
  const { model, replica } = await local();
  await model.changeProperty(selection, rename("First"));
  await model.changeProperty(selection, { kind: "update", expected: { ...formula, name: "First" }, config: { expression: "2" } });
  const entries = await queued(replica);
  expect(entries).toHaveLength(1);
  expect(entries[0]?.command).toMatchObject({
    base: { property: proofs.properties[formula.id]!.property },
    dependsOn: [],
    payload: { name: "First", config: { expression: "2" } },
  });
});

it("sends a type change after the settings changed before it, not in one with them", async () => {
  const cost = property("cost", "number", "Cost", { decimals: 1 });
  const { model, replica } = await local(undefined, true, [cost]);
  const edited = { ...cost, name: "Price", config: { decimals: 3 } };
  await model.changeProperty(selection, { kind: "update", expected: cost, name: edited.name, config: edited.config });
  await model.changeProperty(selection, { kind: "update", expected: edited, type: "text" });
  const [settings, retype, ...rest] = await queued(replica);
  expect(rest).toEqual([]);
  const at = { id: cost.id, databaseId: selection.databaseId };
  expect(settings?.command).toMatchObject({ payload: { ...at, name: "Price", config: edited.config }, dependsOn: [] });
  expect(retype?.command.payload).toEqual({ ...at, type: "text" });
  expect(retype?.command).toMatchObject({
    base: { property: { commandId: settings!.id }, cells: proofsOf([cost]).properties[cost.id]!.cells },
    dependsOn: [settings!.id],
  });
});

it("still folds a type change into a new name", async () => {
  const note = property("note", "text", "Note");
  const { model, replica } = await local(undefined, true, [note]);
  await model.changeProperty(selection, rename("First", note));
  await model.changeProperty(selection, { kind: "update", expected: { ...note, name: "First" }, type: "number" });
  const entries = await queued(replica);
  expect(entries).toHaveLength(1);
  expect(entries[0]?.command.payload).toMatchObject({ name: "First", type: "number" });
});

it("follows a change that is on its way instead of touching it", async () => {
  const { model, replica } = await local();
  const first = await model.changeProperty(selection, rename("First"));
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'sent', wire_command = command WHERE id = ?", [first!]);
  });
  await model.changeProperty(selection, { kind: "delete", expected: { ...formula, name: "First" } });
  const entries = await queued(replica);
  expect(entries.map(({ command }) => command.type)).toEqual(["property.update", "property.delete"]);
  expect(entries[1]?.command).toMatchObject({
    base: { property: { commandId: first }, cells: proofs.properties[formula.id]!.cells },
    dependsOn: [first],
  });
});

it("leaves nothing to send of a column made and deleted before it was sent", async () => {
  const { model, replica } = await local();
  const id = randomUUID();
  await model.createProperty(selection, id, { type: "text", name: "Note" });
  const note = property(id, "text", "Note");
  await model.changeProperty(selection, { kind: "update", expected: note, type: "date" });
  const [made] = await queued(replica);
  expect(made?.command).toMatchObject({ type: "property.create", payload: { id, type: "date", name: "Note" } });
  await model.changeProperty(selection, { kind: "delete", expected: { ...note, type: "date" } });
  expect(await queued(replica)).toEqual([]);
});

it("keeps the proofs of unchanged columns only, and only for the same server incarnation and session", () => {
  const schema: DatabaseSchema = { type: "schema", ...selection, database: opened, properties: [formula, relation], role: "full" };
  const previous = { ...context, schema, revisions: proofs };
  expect(mergedPropertyRevisions(undefined, schema, context, previous)).toEqual(proofs);
  const renamed = { ...schema, properties: [{ ...formula, name: "renamed" }, relation] };
  expect(mergedPropertyRevisions(undefined, renamed, context, previous)).toEqual({
    order: proofs.order,
    properties: { [relation.id]: proofs.properties[relation.id] },
  });
  const fresh = { property: "new-property", cells: "new-cells" };
  expect(mergedPropertyRevisions({ properties: { [formula.id]: fresh } }, renamed, context, previous)).toEqual({
    order: proofs.order,
    properties: { [formula.id]: fresh, [relation.id]: proofs.properties[relation.id] },
  });
  expect(mergedPropertyRevisions({ properties: { [formula.id]: fresh } }, schema, { ...context, session: "new" }, previous)).toBeUndefined();
  expect(mergedPropertyRevisions(undefined, schema, { ...context, generation: "new" }, previous)).toBeUndefined();
  expect(mergedPropertyRevisions(undefined, schema, { ...context, session: "new" }, previous)).toBeUndefined();
});

it("journals a relation rename without resending the server-owned config", async () => {
  const { model, replica } = await local();
  await model.changeProperty(selection, rename("Places", relation));
  expect((await queued(replica))[0]?.command.payload).toEqual({ id: relation.id, databaseId: selection.databaseId, name: "Places" });
});

it("records the rollup target for replay and omits relation and rollup columns from choices", async () => {
  const { model, replica } = await local();
  expect((await model.readColumns(selection))?.choices.relations[0]?.targets).toEqual([price]);
  await model.createProperty(selection, randomUUID(), { type: "rollup", name: "Total", config: rollup.config });
  expect((await queued(replica))[0]?.effect.rollupTarget).toBe(target.databaseId);
});

it("does not accept a preselected twin for a new two-way relation", () => {
  expect(parsePropertyInput({ type: "relation", name: "Sites", config: { ...relation.config, twinPropertyId: "twin" }, twoWay: true })).toBeUndefined();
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

it("says why a change to a column can't be replaced: the column is gone, or this person can't change it any more", () => {
  const base = propertyDefinition(formula);
  const command = { ...update, dependsOn: [], id: "update-command" };
  const describe = (present: ReturnType<typeof propertyDefinition> | null, source = page(selection.databaseId), reason = "conflicted") => {
    const values = compareEdit(command, { property: base }, { property: present });
    const catalog = { pages: new Map([[selection.databaseId, source]]), spaces: new Map(), siblings: new Map() };
    const { message, canRetry } = describeNotSent({ command, reason, values, outcome: null }, catalog, (key) => key);
    return [message, canRetry];
  };
  const theirs = { ...base, name: "Browser name" };
  expect(describe(null)).toEqual(["mobileProperty.deleted", false]);
  expect(describe(theirs, { ...page(selection.databaseId), role: "viewer" })).toEqual(["mobileSidebar.noPermission", false]);
  expect(describe(theirs, { ...page(selection.databaseId), locked: true })).toEqual(["error.pageLocked", false]);
  // Its base is unknown to the server: the choice is the same as after a conflict.
  expect(describe(theirs, undefined, "edit_base_requires_review")).toEqual(["mobileSidebar.reviewEditBase", true]);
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
  const projection = fakeProjection([{ type: "schema", ...selection, database: opened, properties: [relation], role: "full" }, linkedRow]);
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
    { type: "schema", ...selection, database: opened, properties: [formula], role: "full", linked: { ...owner, canEditViews: true, inherited: true } },
  ]);
  expect(await follow(model, linked)).toBe("current");
  expect(await model.readColumns(linked)).toBeUndefined();
  await expect(model.createProperty(linked, randomUUID(), input)).rejects.toThrow("does not permit property changes");
});

it.each(["applied", "conflicted", "refused"] as const)("uses the value visible after a %s row receipt as the new observation", async (outcome) => {
  const prop = property("value", "text");
  const source = fakeProjection([
    { type: "schema", ...selection, database: opened, properties: [prop], role: "full" },
    row("source-row", null, { value: "Before" }),
  ]);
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
  const source = fakeProjection([
    { type: "schema", ...selection, database: opened, properties: [prop], role: "full" },
    row("source-row", null, { value: "Before" }),
  ]);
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

it("adds an option typed into a cell, and the cell waits for it", async () => {
  const course = property("course", "select", "Course", { options: [{ id: "bio", name: "Biology", color: "green" }] });
  const projection = fakeProjection([{ type: "schema", ...selection, database: opened, properties: [course], role: "full" }, row("source-row", null, {})]);
  const { model, replica, close } = await device(projection.transport, undefined, { catalog: [page(selection.databaseId)], propertyCommands: true });
  cleanup.push(close);
  await follow(model);
  await expect(model.addOption(selection, course, "Astronomy", () => "abcdef12-3456")).resolves.toBe("abcdef12");
  await model.setCells(selection, "source-row", { [course.id]: "abcdef12" });
  const [added, cell] = await queued(replica);
  expect(added?.command).toMatchObject({
    type: "property.update",
    // Nothing is taken away, so the values in the column don't matter.
    base: { property: proofsOf([course]).properties[course.id]!.property },
    payload: { id: course.id, config: { options: [{ id: "bio" }, { id: "abcdef12", name: "Astronomy" }] } },
  });
  expect(added?.command.base).not.toHaveProperty("cells");
  expect(cell?.command.dependsOn).toEqual([added?.id]);
  // An option with the same name is reused, not added again.
  const [shown] = (await model.readColumns(selection))!.properties;
  await expect(model.addOption(selection, shown!, " biology ", () => "unused")).resolves.toBe("bio");
});

describe("what options are offered for, in changes that wait", () => {
  const when = (...isAnyOf: string[]) => ({ propertyId: relation.id, isAnyOf });
  const option = (id: string, on?: ReturnType<typeof when>) => ({ id, name: id, color: "gray" as const, ...(on && { when: on }) });
  const stage = property("stage", "select", "Stage", { options: [option("a", when("target-a")), option("b", when("target-a")), option("c")] });
  const change = async (w: Awaited<ReturnType<typeof local>>, options: object[], named?: object) => {
    const expected = (await w.model.readColumns(selection))!.properties.find(({ id }) => id === stage.id)!;
    return w.model.changeProperty(selection, { kind: "update", expected, config: { options } as never, ...(named && { named: named as never }) });
  };
  const sent = async (w: Awaited<ReturnType<typeof local>>) =>
    (await queued(w.replica)).map(({ command }) =>
      (command.payload as { config?: { options?: { id: string; when?: unknown }[] } }).config?.options?.map(({ id, when }) => [id, when]),
    );

  it("takes a limit away with null, and keeps it away in what is changed before that is sent", async () => {
    const w = await local(undefined, true, [stage]);
    await change(w, [{ ...option("a"), when: null }, option("b", when("target-a")), option("c")]);
    expect(await sent(w)).toEqual([
      [
        ["a", null],
        ["b", when("target-a")],
        ["c", undefined],
      ],
    ]);
    // As the editor has them now: no word on "a", which would keep a limit the server still has.
    await change(w, [option("c"), option("a"), option("b", when("target-a"))]);
    expect(await sent(w)).toEqual([
      [
        ["c", undefined],
        ["a", null],
        ["b", when("target-a")],
      ],
    ]);
    await change(w, [option("c"), option("a", when("target-b")), option("b", when("target-a"))]);
    expect(await sent(w)).toEqual([
      [
        ["c", undefined],
        ["a", when("target-b")],
        ["b", when("target-a")],
      ],
    ]);
  });

  it("sends nothing where there was no limit to take away", async () => {
    const w = await local(undefined, true, [stage]);
    await change(w, [option("a", when("target-a")), option("b", when("target-a")), { ...option("c"), when: null }]);
    expect(await queued(w.replica)).toEqual([]);
  });

  it("puts no null into a column that isn't made yet", async () => {
    const w = await local();
    const id = randomUUID();
    await w.model.createProperty(selection, id, { type: "select", name: "Area", config: { options: [option("a", when("target-a"))] } });
    const expected = (await w.model.readColumns(selection))!.properties.find((entry) => entry.id === id)!;
    await w.model.changeProperty(selection, { kind: "update", expected, config: { options: [{ ...option("a"), when: null }] } as never });
    const [made, ...rest] = await queued(w.replica);
    expect(rest).toEqual([]);
    expect(made!.command).toMatchObject({ type: "property.create", payload: { config: { options: [option("a")] } } });
    expect(JSON.stringify(made!.command)).not.toContain('"when"');
  });

  it("knows a row chosen here by its title until the server names it, also after another change", async () => {
    const w = await local(undefined, true, [stage]);
    const chosen = { "target-z": { title: "Zed", databaseId: target.databaseId, icon: null } };
    const names = async () => Object.values((await w.model.readColumns(selection))!.names.related).map(({ title }) => title);
    expect(await names()).toEqual(["Target A"]);
    await change(w, [option("a", when("target-a", "target-z")), option("b", when("target-a")), option("c")], chosen);
    expect((await names()).sort()).toEqual(["Target A", "Zed"]);
    await change(w, [option("a", when("target-a", "target-z")), option("b", when("target-a"))]);
    expect((await names()).sort()).toEqual(["Target A", "Zed"]);
    expect(JSON.stringify((await queued(w.replica)).map(({ command }) => command))).not.toContain("Zed");
  });
});

describe("the columns of a task list", () => {
  const [stage, phase, who, due] = [property("stage", "status"), property("phase", "status"), property("who", "person"), property("due", "date")];
  const none = { status: null, assignee: null, due: null };
  const all = { status: "stage", assignee: "who", due: "due" };
  const tasks = (columns: typeof none | typeof all): PropertyAction => ({ kind: "tasks", columns }) as PropertyAction;
  const list = async (model: Awaited<ReturnType<typeof local>>["model"]) => declaredTaskColumnIds((await model.readColumns(selection))!);
  const open = () => local(undefined, true, [stage, phase, who, due]);
  const sent = (replica: Awaited<ReturnType<typeof local>>["replica"]) =>
    queued(replica).then((entries) => entries.map(({ command }) => command.type === "properties.setTaskColumns" && command.payload));

  it("shows at once, keeps one unsent change with what the server had, and none when it is taken back", async () => {
    const { model, replica } = await open();
    await model.changeProperty(selection, tasks(all));
    expect(await list(model)).toEqual(all);
    expect([...(await model.readColumns(selection))!.unsent].sort()).toEqual(["due", "stage", "who"]);
    const moved = { status: "phase", assignee: null, due: "due" };
    await model.changeProperty(selection, tasks(moved as never));
    expect(await list(model)).toEqual(moved);
    expect(await sent(replica)).toEqual([{ id: selection.databaseId, ...moved, expected: none }]);
    await model.changeProperty(selection, tasks(moved as never));
    expect(await sent(replica)).toHaveLength(1);
    await model.changeProperty(selection, tasks(none));
    expect(await list(model)).toEqual(none);
    expect(await sent(replica)).toEqual([]);
    await expect(model.changeProperty(selection, tasks({ ...all, assignee: "due" }))).rejects.toMatchObject({ reason: "changed" });
  });

  it("follows a column that is made or given its type before it, and the columns it names wait until it is through", async () => {
    const { model, replica } = await open();
    const made = randomUUID();
    await model.createProperty(selection, made, { type: "status", name: "New" });
    await model.changeProperty(selection, tasks({ ...all, status: made }));
    const column = async (id: string) => (await model.readColumns(selection))!.properties.find((property) => property.id === id)!;
    for (const id of [made, "who", "due"]) {
      await expect(model.changeProperty(selection, rename("Mine", await column(id)))).rejects.toMatchObject({ reason: "waiting" });
      await expect(model.changeProperty(selection, { kind: "delete", expected: await column(id) })).rejects.toMatchObject({ reason: "waiting" });
    }
    // Any other column can be changed. As something came after the list, another choice is a change of its own.
    await model.changeProperty(selection, rename("Mine", await column("phase")));
    await model.changeProperty(selection, tasks({ ...all, status: "phase", due: null } as never));
    const [create, declare, renamed, again] = await queued(replica);
    expect(declare!.command.dependsOn).toEqual([create!.id]);
    expect(renamed!.command).toMatchObject({ type: "property.update", payload: { id: "phase" }, dependsOn: [] });
    expect(again!.command).toMatchObject({ payload: { status: "phase", due: null, expected: { ...all, status: made } }, dependsOn: [] });
    // One that had a part before and has none now waits too.
    await expect(model.changeProperty(selection, rename("Mine", await column("due")))).rejects.toMatchObject({ reason: "waiting" });
  });

  it("goes out after another sign-in too: it says itself what the person saw", async () => {
    const { model, replica } = await open();
    await model.changeProperty(selection, tasks(all));
    await model.changeProperty(selection, rename("New name"));
    const batch = await planned(replica, true, "another-session");
    expect(batch.map(({ command }) => command)).toMatchObject([{ type: "properties.setTaskColumns", payload: { ...all, expected: none } }]);
    expect((await queued(replica)).map(({ state, reason }) => [state, reason])).toEqual([
      ["sent", null],
      ["not_sent", "edit_base_requires_review"],
    ]);
  });

  it("says in Changes not sent what was to be the task list and what is, or why it can't be sent again", () => {
    const command: PropertyCommand = {
      id: randomUUID(),
      type: "properties.setTaskColumns",
      payload: { id: "database", ...all, expected: none },
      base: {},
      dependsOn: [],
    };
    const columns = [
      { ...stage, name: "Stage" },
      { ...phase, name: "Phase" },
      { ...who, name: "Who" },
      { ...due, name: "When" },
    ];
    const shown = (patch: Partial<NotSent> = {}, frame: PageFrame | null = page("database"), now: object = { status: "phase", assignee: null, due: null }) =>
      describeNotSent(
        {
          command,
          reason: "conflicted",
          outcome: null,
          values: compareEdit(command, {}, { taskColumns: now as never }),
          columnNames: { stage: "Stage", who: "Who", due: "When" },
          offers: { properties: columns, related: {}, people: {} },
          ...patch,
        } as NotSent,
        { pages: new Map(frame ? [["database", frame]] : []), spaces: new Map(), siblings: new Map() },
        t,
      );
    expect(shown()).toMatchObject({
      title: "database",
      label: "Use as a task list",
      message: "The task list was changed elsewhere in the meantime.",
      intent: "Status: Stage\nResponsible: Who\nDue date: When",
      current: "As it is now:\nStatus: Phase\nResponsible: No column\nDue date: No column",
      canRetry: true,
    });
    expect(shown({}, null, none).current).toBeUndefined();
    expect(shown({}, page("database"), none).current).toBe("As it is now:\nNot a task list");
    const gone = { message: "A column you chose was deleted in the meantime, so your change can only be discarded.", canRetry: false };
    const left = { properties: columns.slice(1), related: {}, people: {} };
    expect(shown({ offers: left })).toMatchObject({ ...gone, intent: "Status: Stage\nResponsible: Who\nDue date: When" });
    expect(shown({ offers: left, reason: "target_deleted", values: {} })).toMatchObject(gone);
    expect(shown({}, page("database", { locked: true }))).toMatchObject({ message: t("error.pageLocked"), canRetry: false });
    expect(shown({ reason: "no_permission" }, page("database", { role: "viewer" }))).toMatchObject({
      message: t("mobileSidebar.noPermission"),
      canRetry: false,
    });
    const stop: PropertyCommand = { ...command, payload: { id: "database", ...none, expected: all } };
    expect(shown({ command: stop })).toMatchObject({ label: "Stop using as a task list", intent: undefined });
  });
});
