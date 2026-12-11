import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { PageActions } from "../../src/page-actions/edits";
import { cells, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

it.each(["existing row", "new row"])("batches a fresh legacy chain on an %s", async (kind) => {
  const { f, engine, model, db, selection, row, kinds } = await cells(cleanup, { legacy: true });
  const key = kinds.number[0].id;
  f.instance.setOffline(true);
  const id = kind === "existing row" ? row.id : randomUUID();
  const first = kind === "existing row" ? await model.setCells(selection, id, { [key]: 1 }) : await model.createRow(selection, { id, title: "Offline row" });
  const second = await model.setCells(selection, id, { [key]: 2 });
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0].request.commands).toMatchObject([{ id: first }, { id: second, base: { ["p:" + key]: { commandId: first } } }]);
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await f.browser.get(db + "/rows/" + id)).row.values[key]).toBe(2);
});

it.each(["slow reply", "lost reply", "browser change"])("uses a recovered legacy base after a %s", async (mode) => {
  const { f, engine, model, route, selection, row, kinds } = await cells(cleanup, { legacy: true });
  const key = kinds.number[0].id;
  const field = "p:" + key;
  const first = await model.setCells(selection, row.id, { [key]: 1 });
  let second;
  const editAgain = async () => {
    if (mode === "browser change") ok(await f.browser.patch(route, { values: { [key]: 5 } }));
    f.skew(15_000);
    second = await model.setCells(selection, row.id, { [key]: 2 });
  };
  if (mode === "slow reply") {
    f.onReply(editAgain);
  } else {
    f.dropReply();
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    await editAgain();
  }
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const live = ok(await f.browser.get(route)).row.values[key];
  if (mode === "browser change") {
    expect(f.calls.map(({ request }) => request.commands.map(({ id }) => id))).toEqual([[first], [first]]);
    expect(await engine.readNotSent()).toMatchObject([{ command: { id: second }, reason: "conflicted", values: { [field]: { intent: 2, current: 5 } } }]);
    expect(live).toBe(5);
  } else {
    const revision = f.calls[0].response.outcomes[0].target.fields[field].revision;
    expect(f.calls.at(-1).request.commands).toMatchObject([{ id: second, base: { [field]: revision } }]);
    expect(await engine.readNotSent()).toEqual([]);
    expect(live).toBe(2);
  }
});

it("replays both original legacy envelopes after the reply to a fresh chain is lost", async () => {
  const { f, engine, model, route, selection, row, kinds } = await cells(cleanup, { legacy: true });
  const key = kinds.number[0].id;
  await model.setCells(selection, row.id, { [key]: 1 });
  await model.setCells(selection, row.id, { [key]: 2 });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(f.calls[0].request.commands).toHaveLength(2);
  ok(await f.browser.patch(route, { values: { [key]: 5 } }));
  f.skew(15_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toEqual([f.calls[0], f.calls[0]]);
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await f.browser.get(route)).row.values[key]).toBe(5);
});

it("keeps a legacy dependency out of a request that could commit the prerequisite first", async () => {
  const { f, engine, model, workspaceId, route, selection, row, kinds } = await cells(cleanup, { legacy: true });
  const key = kinds.number[0].id;
  const page = await f.browser.createPage(workspaceId, "Copy source");
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const first = await model.setCells(selection, row.id, { [key]: 1 });
  await PageActions.for(engine).duplicate(page, randomUUID());
  const second = await model.setCells(selection, row.id, { [key]: 2 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toHaveLength(2);
  expect(f.calls[0].request.commands).toMatchObject([{ id: first }, { type: "page.duplicate" }]);
  const revision = f.calls[0].response.outcomes[0].target.fields["p:" + key].revision;
  expect(f.calls[1].request.commands).toMatchObject([{ id: second, base: { ["p:" + key]: revision } }]);
  expect(ok(await f.browser.get(route)).row.values[key]).toBe(2);
});

it("holds an uncertain legacy reference when the original transaction cannot be verified", async () => {
  const { f, engine, model, route, selection, row, kinds, replica } = await cells(cleanup, { legacy: true });
  const key = kinds.number[0].id;
  const first = await model.setCells(selection, row.id, { [key]: 1 });
  const second = await model.setCells(selection, row.id, { [key]: 2 });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET effect = json_remove(effect, '$.atomicRowWire') WHERE id = ?", [second]);
  });
  ok(await f.browser.patch(route, { values: { [key]: 5 } }));
  f.skew(15_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.map(({ request }) => request.commands.map(({ id }) => id))).toEqual([[first, second], [first]]);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: second }, reason: "conflicted", values: { ["p:" + key]: { intent: 2, current: 5 } } }]);
  expect(ok(await f.browser.get(route)).row.values[key]).toBe(5);
});
