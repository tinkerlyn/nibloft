import { afterEach, describe, expect, it, vi } from "vitest";
import { changeDate, dateDraft, dateValue, formatPickerDay, todayForPicker } from "../../src/database/cells/advanced/date";
import { parseAdvancedDraft } from "../../src/database/cells/advanced/draft";
import { personChoice } from "../../src/database/cells/advanced/people";
import { advancedCells, linkChoice, linkLimit, scopedCellReason } from "../../src/database/cells/advanced/registry";
import { cellFormat, cellWriteReason, formatCell } from "../../src/database/cells/core/value";
import { ConnectionError } from "../../src/connection/errors";
import type { ViewInfo } from "../../src/database/model";
import { relationWindowSize } from "../../src/database/model/relationChoices";
import { formatDate, intlLocale, LOCALES, tIn, valueSchema, type DatabaseProperty, type MobileDatabaseFrame } from "../../src/reuse/database";
import { dataset, device, fakeProjection, follow, linkedRow, property, relation, row, selection, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

describe.each(LOCALES)("advanced cell wire values and display in %s", (locale) => {
  it("writes the browser's day and minute strings throughout a daylight-saving transition", () => {
    const date = property("date", "date", "Starts", { includeTime: true });
    const nativeChoices = dateDraft(null, true);
    // Browser date/time input values in Amsterdam, before and after the spring shift.
    const wire = { start: "2026-03-28T22:15", end: "2026-03-29T02:30" };
    const selected = changeDate(nativeChoices, { start: "2026-03-28", startTime: "22:15", end: "2026-03-29", endTime: "02:30", hasEnd: true });
    expect(valueSchema("date").parse(dateValue(selected))).toEqual(wire);
    const format = cellFormat(locale, "dmy", { people: {}, related: {}, rollupTargets: {} });
    expect(formatCell(date, wire, format)).toBe(formatDate(wire, format.dateLocale));
    expect(dateValue(changeDate(selected, { withTime: false }))).toEqual({ start: "2026-03-28", end: "2026-03-29" });
    expect(dateValue(changeDate(selected, { endTime: "" }))).toEqual({ start: "2026-03-28T22:15", end: "2026-03-29" });
    expect(dateValue(changeDate(selected, { hasEnd: false }))).toEqual({ start: "2026-03-28T22:15", end: null });

    const language = intlLocale(locale, null);
    expect(formatPickerDay("2026-04-03", language, "dmy").match(/\d+/g)?.slice(0, 2)).toEqual(["03", "04"]);
    expect(formatPickerDay("2026-04-03", language, "mdy").match(/\d+/g)?.slice(0, 2)).toEqual(["04", "03"]);
    expect(formatPickerDay("2026-40-03", language, "dmy")).toBe("2026-40-03");
  });

  it("labels people like the browser, including an unavailable name", () => {
    const prop = property("person", "person");
    const format = cellFormat(locale, "dmy", { people: { alice: "Alice" }, related: {}, rollupTargets: {} });
    const user = { identity: { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "me" }, displayName: "Jo" };
    expect(formatCell(prop, ["alice", "gone", "me"], format, user)).toBe(["Alice", tIn(locale, "cell.unknownUser"), "Jo"].join(", "));
  });
});

it("clears, trims browser precision on edit, and clamps a date range whose end precedes its start", () => {
  expect(dateValue(dateDraft(null))).toBeNull();
  const draft = dateDraft({ start: "2026-10-25T02:25:10+02:00", end: "2026-10-25T03:30:10+01:00" });
  expect(dateValue(draft)).toEqual({ start: "2026-10-25T02:25", end: "2026-10-25T03:30" });
  const shifted = changeDate(draft, { start: "2026-10-26", startTime: "02:45" });
  expect(shifted).toMatchObject({ end: "2026-10-26", endTime: "02:45" });
  expect(dateValue(shifted)).toEqual({ start: "2026-10-26T02:45", end: "2026-10-26T02:45" });
  expect(dateValue(changeDate(draft, { end: "" }))).toEqual({ start: "2026-10-25T02:25", end: null });
  expect(todayForPicker(new Date(2026, 9, 25, 0, 30))).toBe("2026-10-25");
});

it("offers only the account with verified identity and excludes cached display-only people", () => {
  const identity = { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "me" };
  const account = { identity, displayName: "João" };
  const people = { gone: "Lea", me: "Jo" };
  expect(personChoice(undefined, people, [], "")).toBeUndefined();
  expect(personChoice(account, people, [], " Lea ")).toBeUndefined();
  expect(personChoice(account, people, ["me"], "")).toBeUndefined();
  expect(personChoice({ identity }, {}, [], "")).toBeUndefined();
  expect(personChoice(account, people, [], "JOAO")).toEqual({ id: "me", name: "João" });
  expect(personChoice({ identity }, people, [], "Jo")).toEqual({ id: "me", name: "Jo" });
});

it("uses the browser's empty and ordered list values, a single parent, and the shared property limits", () => {
  expect(linkChoice(null, "ada", 100)).toEqual(["ada"]);
  expect(linkChoice(["ada"], "bob", 100)).toEqual(["ada", "bob"]);
  expect(linkChoice(["ada"], "ada", 100)).toBeNull();
  expect(linkChoice(["ada", "bob"], "ada", 100)).toEqual(["bob"]);
  expect(linkChoice(["old"], "new", 1)).toEqual(["new"]);
  expect(linkChoice(["old"], "old", 1)).toBeNull();
  expect(
    linkChoice(
      Array.from({ length: 100 }, (_, i) => String(i)),
      "extra",
      100,
    ),
  ).toBeUndefined();
  expect(
    linkChoice(
      Array.from({ length: 500 }, (_, i) => String(i)),
      "extra",
      500,
    ),
  ).toBeUndefined();
});

it("takes one entry in a column with one entry only, and in a parent column", () => {
  const limit = (type: DatabaseProperty["type"], config: DatabaseProperty["config"] = {}) => linkLimit({ type, config });
  expect([limit("person"), limit("relation"), limit("relation", { role: "children" })]).toEqual([100, 500, 500]);
  expect([limit("person", { single: true }), limit("relation", { single: true }), limit("relation", { role: "parent" })]).toEqual([1, 1, 1]);
});

it("registers advanced editors, preserves database-lock editing, and refuses marked, read-only and single-row guest cells", () => {
  const full = {
    schema: { role: "editor", database: { locked: false } },
    canEditCells: true,
  } as ViewInfo;
  const mark = { source: "server", stale: true, partial: "unavailable" } as const;
  expect([...advancedCells]).toEqual(["date", "person", "file", "relation"]);
  for (const type of ["date", "person", "file", "relation"] as const) {
    const p = property(type, type);
    expect(cellWriteReason(full, true, p, null)).toBeUndefined();
    expect(cellWriteReason(full, true, p, null, mark)).toBe("mobileDatabase.propertyReadOnly");
    expect(cellWriteReason(full, false, p, null)).toBe("mobileDatabase.readOnly");
    expect(cellWriteReason({ ...full, canEditCells: false }, true, p, null)).toBe("mobileDatabase.readOnly");
    expect(cellWriteReason({ ...full, schema: { ...full.schema, database: { locked: true, title: "", icon: null } } }, true, p, null)).toBeUndefined();
    expect(scopedCellReason(type, true)).toBe("mobileDatabase.sharedRow");
    expect(scopedCellReason(type, false)).toBeUndefined();
  }
  expect(scopedCellReason("text", true)).toBeUndefined();
});

it("searches only source dependency labels or the target's readable root, in windows independent of saved filters", async () => {
  const sourceProjection = dataset(1, 5);
  const f = fakeProjection(sourceProjection);
  const local = await device(f.transport);
  cleanup.push(local.close);
  const { model } = local;
  expect(await model.readRelationChoices(selection, relation.id)).toBeUndefined();
  await follow(model);
  expect(await model.readRelationChoices(selection, "unknown")).toBeUndefined();
  expect((await model.readRelationChoices(selection, relation.id))?.rows).toEqual([{ id: "target-a", title: "Target A" }]);
  expect((await model.readRelationChoices(selection, relation.id, { ids: ["unseen", "target-a"] }))?.rows).toEqual([{ id: "target-a", title: "Target A" }]);
  expect((await model.readRelationChoices(selection, relation.id, { ids: ["unseen"] }))?.rows).toEqual([]);

  const goodRows = Array.from({ length: 48 }, (_, index) => {
    const id = "target-" + String(index).padStart(2, "0");
    const after = index === 0 ? null : "target-" + String(index - 1).padStart(2, "0");
    const frame = row(id, after, {});
    frame.row.title = "José " + index;
    return frame;
  });
  const targetFrames: MobileDatabaseFrame[] = [
    { type: "schema", databaseId: target.databaseId, properties: [], role: "viewer", database: { title: "Targets", locked: false, icon: null } },
    ...goodRows,
  ];
  f.snapshot(target.databaseId, targetFrames);
  await follow(model, target);
  expect(await model.readRelationChoices(selection, relation.id, { text: "JOSE 4" })).toMatchObject({
    title: "Targets",
    rows: [{ id: "target-04", title: "José 4" }, ...goodRows.slice(40).map(({ row: { id, title } }) => ({ id, title }))],
    more: false,
  });
  expect(await model.readRelationChoices(selection, relation.id, { text: "SECRET" })).toMatchObject({ rows: [], more: false });
  const first = await model.readRelationChoices(selection, relation.id);
  const second = await model.readRelationChoices(selection, relation.id, { offset: relationWindowSize });
  expect(first?.rows).toHaveLength(40);
  expect(first?.more).toBe(true);
  expect(second?.rows).toHaveLength(8);
  expect(second?.more).toBe(false);
  expect(second?.rows[0]?.id).toBe("target-40");

  // A denial of the target invalidates the pick list even before the source has pulled again.
  const updated = vi.fn();
  const unsubscribe = model.subscribeRelationChoices(updated);
  f.fault(() => {
    throw new ConnectionError("api_error", { status: 404 });
  });
  expect(await model.refresh(target)).toBe("unavailable");
  unsubscribe();
  expect(updated).toHaveBeenCalled();
  expect(await model.readRelationChoices(selection, relation.id)).toBeUndefined();
});

it("lists the rows to link in the order of their database, as the browser does, and without it by title", async () => {
  const label = (id: string, title: string): MobileDatabaseFrame => ({
    type: "relatedRow",
    databaseId: target.databaseId,
    raw: { id, title, values: {} },
    label: { title, databaseId: target.databaseId, icon: null },
  });
  const f = fakeProjection([...dataset(1, 5).filter(({ type }) => type !== "relatedRow"), label("a", "Website"), label("b", "App"), label("c", "Docs")]);
  const local = await device(f.transport);
  cleanup.push(local.close);
  const { model } = local;
  await follow(model);
  const titles = async (text = "") => (await model.readRelationChoices(selection, relation.id, { text }))!.rows.map(({ title }) => title);
  expect(await titles()).toEqual(["App", "Docs", "Website"]);
  // By hand: Website, New web shop, Docs, Web. Their ids say nothing about it.
  const places = [
    ["z", "Website"],
    ["b", "New web shop"],
    ["y", "Docs"],
    ["a", "Web"],
  ] as const;
  f.snapshot(target.databaseId, [
    { type: "schema", databaseId: target.databaseId, properties: [], role: "viewer", database: { title: "Projects", locked: false, icon: null } },
    ...places.map(([id, title], index) => {
      const frame = row(id, places[index - 1]?.[0] ?? null, {});
      return { ...frame, row: { ...frame.row, title } };
    }),
  ]);
  await follow(model, target);
  expect(await titles()).toEqual(["Website", "New web shop", "Docs", "Web"]);
  // A text: the very name, then what begins with it, then the rest, as `GET /api/databases/:id/rows/search` finds them.
  expect(await titles("web")).toEqual(["Web", "Website", "New web shop"]);
});

it("only uses related rows whose projected source matches this property", async () => {
  const frames = dataset(1, 5);
  if (linkedRow.type !== "relatedRow") throw new Error("Missing related-row fixture.");
  const f = fakeProjection([
    ...frames.filter(({ type }) => type !== "relatedRow"),
    { ...linkedRow, databaseId: "elsewhere", label: { ...linkedRow.label, databaseId: "elsewhere" } },
  ]);
  const local = await device(f.transport);
  cleanup.push(local.close);
  await follow(local.model);
  expect(await local.model.readRelationChoices(selection, relation.id)).toBeUndefined();
  f.nextFrames([linkedRow]);
  await local.model.refresh(selection);
  expect((await local.model.readRelationChoices(selection, relation.id))?.rows).toEqual([{ id: "target-a", title: "Target A" }]);
});

it("validates the date draft in the signed-in order and refuses seconds, zones and invalid days", () => {
  const date = property("date", "date");
  const parse = (start: string, order: "dmy" | "mdy") =>
    parseAdvancedDraft(
      date,
      JSON.stringify({
        ...dateDraft(null, true),
        start,
        startTime: "02:30",
        hasEnd: true,
        end: "2026-05-01",
      }),
      order,
    );
  expect(parse("04/03/2026", "dmy")).toEqual({ start: "2026-03-04T02:30", end: "2026-05-01" });
  expect(parse("04/03/2026", "mdy")).toEqual({ start: "2026-04-03T02:30", end: "2026-05-01" });
  expect(parse("2026-03-29T02:30:01", "dmy")).toBeUndefined();
  expect(parse("2026-03-29T02:30Z", "dmy")).toBeUndefined();
  expect(parse("2026-02-31", "dmy")).toBeUndefined();
  expect(
    parseAdvancedDraft(
      date,
      JSON.stringify({
        ...dateDraft(null, true),
        start: "2026-03-29",
        startTime: "02:30:01",
      }),
      "dmy",
    ),
  ).toBeUndefined();
});

it("refuses direct edits that bypass the person, one-parent and projected-row pickers", async () => {
  const who = property("who", "person");
  const parent = property("parent", "relation", "Parent", { databaseId: target.databaseId, role: "parent" });
  const f = fakeProjection([
    { type: "schema", ...selection, properties: [who, parent], role: "full" },
    row("source-row", null, { who: ["previous-member"] }),
    linkedRow,
  ]);
  const { model, close } = await device(f.transport);
  cleanup.push(close);
  await follow(model);
  await expect(model.setCells(selection, "source-row", { who: ["previous-member", "someone-unknown"] }, { checkAdvancedChoices: true })).rejects.toThrow(
    "person is unavailable",
  );
  await expect(model.setCells(selection, "source-row", { parent: ["target-a", "another"] }, { checkAdvancedChoices: true })).rejects.toThrow("one entry");
  await expect(model.setCells(selection, "source-row", { parent: ["another"] }, { checkAdvancedChoices: true })).rejects.toThrow("related row is unavailable");
  await expect(model.setCells(selection, "source-row", { parent: ["target-a"] }, { checkAdvancedChoices: true })).resolves.toBeTruthy();
});

it("orders a newly picked relation row before the offline cell write and refuses a readonly target", async () => {
  const f = fakeProjection([{ type: "schema", ...selection, properties: [relation], role: "full" }, row("source-row", null, {})]);
  const { model, replica, close } = await device(f.transport);
  cleanup.push(close);
  await follow(model);
  const remote = { type: "schema" as const, ...target, role: "viewer" as const, properties: [] };
  f.snapshot(target.databaseId, [remote]);
  await follow(model, target);
  await expect(model.createRelatedRow(selection, relation.id, "00000000-0000-4000-8000-000000000003", "Somewhere")).rejects.toThrow(
    "The related database does not permit new rows.",
  );
  f.nextFrames([{ ...remote, role: "editor" }]);
  await model.refresh(target);
  const create = await model.createRelatedRow(selection, relation.id, "00000000-0000-4000-8000-000000000003", "Somewhere");
  expect((await model.readRelationChoices(selection, relation.id, { ids: ["00000000-0000-4000-8000-000000000003"] }))?.rows).toEqual([
    { id: "00000000-0000-4000-8000-000000000003", title: "Somewhere" },
  ]);
  const edit = await model.setCells(selection, "source-row", { [relation.id]: ["00000000-0000-4000-8000-000000000003"] }, { checkAdvancedChoices: true });
  expect(
    await replica.read<{ id: string; dependencies: string }>(
      "SELECT id, json_extract(command, '$.dependsOn') AS dependencies FROM sync_outbox ORDER BY sequence",
    ),
  ).toEqual([
    { id: create, dependencies: "[]" },
    { id: edit, dependencies: JSON.stringify([create]) },
  ]);
});

it.each(["create", "link"] as const)("rechecks relation access inside the transaction before %s", async (action) => {
  const source = { type: "schema" as const, ...selection, properties: [relation], role: "full" as const };
  const f = fakeProjection([source, row("source-row", null, {})]);
  const { model, replica, sync, close } = await device(f.transport);
  cleanup.push(close);
  await follow(model);
  f.snapshot(target.databaseId, [{ type: "schema", ...target, role: "editor", properties: [] }, row("target-a", null, {})]);
  await follow(model, target);

  const enqueue = sync.enqueue.bind(sync);
  vi.spyOn(sync, "enqueue").mockImplementationOnce(async (...args) => {
    if (action === "create") {
      f.nextFrames([{ ...source, role: "viewer" }]);
      await model.refresh(selection);
    } else {
      f.fault(() => {
        throw new ConnectionError("api_error", { status: 404 });
      });
      expect(await model.refresh(target)).toBe("unavailable");
    }
    return enqueue(...args);
  });

  const edit =
    action === "create"
      ? model.createRelatedRow(selection, relation.id, "00000000-0000-4000-8000-000000000003", "Somewhere")
      : model.setCells(selection, "source-row", { [relation.id]: ["target-a"] }, { checkAdvancedChoices: true });
  await expect(edit).rejects.toThrow(action === "create" ? "The related database access changed." : "The related row is unavailable.");
  expect(await replica.read("SELECT id FROM sync_outbox")).toEqual([]);
});
