import { afterEach, expect, it } from "vitest";
import { reviewCellReplacement } from "../../src/database/notSent";
import { cells, follow, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

it.each(["lost reply", "slow reply", "restart"])("holds a second edit of every editable cell kind after a %s", async (mode) => {
  const s = await cells(cleanup, { all: true });
  const { f, selection, row, route, kinds, places, target, twin } = s;
  let { engine, model } = s;
  const values = (step) => Object.fromEntries(Object.values(kinds).map(([prop, ...edits]) => [prop.id, edits[step]]));
  const firstValues = values(0);
  const browserValues = values(1);
  const draft = values(2);
  const read = async () => ok(await f.browser.get(route)).row.values;
  const first = await model.setCells(selection, row.id, firstValues, { expected: { [kinds.rating[0].id]: null }, checkAdvancedChoices: true });
  let second;
  const editAgain = async () => {
    expect(await read()).toMatchObject(firstValues);
    ok(await f.browser.patch(route, { values: browserValues }));
    f.skew(30_000);
    second = await model.setCells(selection, row.id, draft, { expected: firstValues, checkAdvancedChoices: true });
  };
  if (mode === "slow reply") {
    f.onReply(editAgain);
  } else {
    f.dropReply();
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    if (mode === "restart") {
      await s.replica.close();
      ({ engine, model } = await f.open(s.credentials));
    }
    await editAgain();
  }
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await read()).toMatchObject(browserValues);
  expect(ok(await f.browser.get("/api/databases/" + target.databaseId + "/rows/" + places[1])).row.values[twin]).toEqual([row.id]);
  expect(await model.readWriteFailures(selection)).toMatchObject([
    {
      command: { id: second },
      reason: "conflicted",
      values: Object.fromEntries(Object.keys(draft).map((id) => ["p:" + id, { intent: draft[id], current: browserValues[id] }])),
    },
  ]);
  expect(f.calls.flatMap(({ request }) => request.commands.map(({ id }) => id))).toEqual(mode === "slow reply" ? [first] : [first, first]);
});

it("protects the backlink cell when the browser edits the relation from the other side", async () => {
  const { f, engine, model, route, places, selection, target, twin, sourceRows, kinds } = await cells(cleanup, { all: true });
  const relation = kinds.relation[0].id;
  await model.setCells(target, places[0], { [twin]: [sourceRows[0]] }, { checkAdvancedChoices: true });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  const browserRow = dbRow(selection.databaseId, sourceRows[1]);
  ok(await f.browser.patch(browserRow, { values: { [relation]: [places[0]] } }));
  f.skew(30_000);
  const id = await model.setCells(target, places[0], { [twin]: [sourceRows[0], sourceRows[2]] }, { checkAdvancedChoices: true });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toMatchObject([{ command: { id }, reason: "conflicted" }]);
  expect(ok(await f.browser.get(route)).row.values[relation]).toEqual([places[0]]);
  expect(ok(await f.browser.get(browserRow)).row.values[relation]).toEqual([places[0]]);
  expect(ok(await f.browser.get(dbRow(kinds.relation[0].config.databaseId, places[0]))).row.values[twin]).toEqual(sourceRows.slice(0, 2));
});

const dbRow = (db, row) => "/api/databases/" + db + "/rows/" + row;

it("uses the original receipt through projection refresh and confirms a deliberate retry", async () => {
  const { f, engine, model, route, selection, row, kinds, replica } = await cells(cleanup);
  const key = kinds.number[0].id;
  const field = "p:" + key;
  const first = await model.setCells(selection, row.id, { [key]: 1 });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  f.skew(24_000);
  const second = await model.setCells(selection, row.id, { [key]: 3 });
  f.onReply(async () => {
    ok(await f.browser.patch(route, { values: { [key]: 2 } }));
  });
  // Stop the pass after it stores the receipt. Then cover the visible receipt
  // with the newer projection before the dependent edit can be prepared.
  const realWrite = replica.write.bind(replica);
  const laterReads = [];
  replica.write = async (work) => {
    const result = await realWrite(work);
    const [proof] = await replica.read("SELECT id FROM sync_command_proofs WHERE id = ?", [first]);
    if (proof && !laterReads.length) {
      laterReads.push(first);
      expect(await model.refresh(selection)).toBe("current");
    }
    return result;
  };
  expect(await engine.sync()).toEqual({ phase: "idle" });
  replica.write = realWrite;
  expect(laterReads).toEqual([first]);
  expect(await replica.read("SELECT id FROM sync_outbox WHERE id = ?", [first])).toEqual([]);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: second }, reason: "conflicted", values: { [field]: { intent: 3, current: 2 } } }]);
  expect(f.calls.flatMap(({ request }) => request.commands.map(({ id }) => id))).toEqual([first, first]);
  await expect(engine.resubmitNotSent(second)).rejects.toThrow("confirm overwrite");
  const replacement = await engine.resubmitNotSent(second, { overwrite: true });
  expect(replacement).not.toBe(second);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await f.browser.get(route)).row.values[key]).toBe(3);
});

it("handles a server conflict when the browser wins after the local receipt comparison", async () => {
  const { f, engine, model, route, selection, row, kinds, transport } = await cells(cleanup);
  const key = kinds.number[0].id;
  const field = "p:" + key;
  const first = await model.setCells(selection, row.id, { [key]: 1 });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  f.skew(30_000);
  const second = await model.setCells(selection, row.id, { [key]: 3 });
  f.onReply(() =>
    f.beforeSend(async ({ commands }) => {
      expect(commands).toMatchObject([{ id: second, base: { [field]: { commandId: first } } }]);
      ok(await f.browser.patch(route, { values: { [key]: 2 } }));
    }),
  );
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const { request, response } = f.calls.at(-1);
  expect(response.outcomes).toMatchObject([{ id: second, outcome: "conflicted", current: { fields: { [field]: { value: 2 } } } }]);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: second }, reason: "conflicted", values: { [field]: { intent: 3, current: 2 } } }]);
  ok(await f.browser.patch(route, { values: { [key]: 4 } }));
  const replay = await transport.commands(request, await transport.session());
  expect(replay).toEqual(response);
});

it.each([false, true])("replays a dependent's lost reply before checking a third edit (legacy %s)", async (legacy) => {
  const { f, engine, model, route, selection, row, kinds } = await cells(cleanup, { legacy });
  const key = kinds.number[0].id;
  const first = await model.setCells(selection, row.id, { [key]: 1 });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  f.skew(10_000);
  const second = await model.setCells(selection, row.id, { [key]: 2 });
  f.onReply(() => f.dropReply());
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(f.calls[1]).toEqual(f.calls[0]);
  expect(f.calls[2].request.commands).toMatchObject([{ id: second, dependsOn: [first] }]);
  expect(ok(await f.browser.get(route)).row.values[key]).toBe(2);
  ok(await f.browser.patch(route, { values: { [key]: 5 } }));
  f.skew(20_000);
  const third = await model.setCells(selection, row.id, { [key]: 3 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toHaveLength(4);
  expect(f.calls[3]).toEqual(f.calls[2]);
  expect(ok(await f.browser.get(route)).row.values[key]).toBe(5);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: third }, reason: "conflicted", values: { ["p:" + key]: { intent: 3, current: 5 } } }]);
});

it("settles a queued prerequisite with an old wire envelope before sending its dependent", async () => {
  const { f, engine, model, replica, route, selection, row, kinds } = await cells(cleanup);
  const key = kinds.number[0].id;
  const first = await model.setCells(selection, row.id, { [key]: 1 });
  f.dropRequest();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'queued' WHERE id = ? AND wire_command IS NOT NULL", [first]);
  });
  const second = await model.setCells(selection, row.id, { [key]: 2 });
  f.skew(10_000);
  f.onReply(async () => {
    ok(await f.browser.patch(route, { values: { [key]: 3 } }));
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.map(({ request }) => request.commands.map(({ id }) => id))).toEqual([[first]]);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: second }, reason: "conflicted" }]);
});

it("compares a recovered row creation's cell revision before posting the dependent edit", async () => {
  const { f, engine, model, replica, selection, kinds } = await cells(cleanup);
  const id = "913fb5fa-2791-4bb3-9eb3-6050a8a980de";
  const key = kinds.number[0].id;
  const field = "p:" + key;
  const first = await model.createRow(selection, { id, title: "Offline row" });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  ok(await f.browser.patch(dbRow(selection.databaseId, id), { values: { [key]: 5 } }));
  f.skew(10_000);
  const second = await model.setCells(selection, id, { [key]: 2 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.map(({ request }) => request.commands.map(({ id }) => id))).toEqual([[first], [first]]);
  expect(await replica.read("SELECT row_revisions->>? AS revision FROM sync_command_proofs WHERE id = ?", [field, first])).toEqual([
    { revision: f.calls[0].response.outcomes[0].target.fields[field].revision },
  ]);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: second }, reason: "conflicted", values: { [field]: { intent: 2, current: 5 } } }]);
});

it("prevents a conflicted prerequisite from overwriting its replacement", async () => {
  const { f, engine, model, route, selection, row, kinds } = await cells(cleanup);
  const key = kinds.number[0].id;
  await model.setCells(selection, row.id, { [key]: 1 });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  ok(await f.browser.patch(route, { values: { [key]: 5 } }));
  f.skew(15_000);
  const second = await model.setCells(selection, row.id, { [key]: 2 });
  const third = await model.setCells(selection, row.id, { [key]: 3 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toMatchObject([
    { command: { id: second }, reason: "conflicted" },
    { command: { id: third }, reason: "dependency_failed", values: { ["p:" + key]: { intent: 3 } } },
  ]);
  const [earlier, held] = await engine.readNotSent();
  const review = await reviewCellReplacement(engine, held);
  expect(review.values["p:" + key]).toMatchObject({ intent: 3, current: 5 });
  ok(await f.browser.patch(route, { values: { [key]: 6 } }));
  await expect(review.replace()).rejects.toThrow("changed");
  expect(await engine.readNotSentCount()).toBe(2);
  const stale = await reviewCellReplacement(engine, earlier);
  const next = await reviewCellReplacement(engine, held);
  expect(next.values["p:" + key].current).toBe(6);
  const replacement = await next.replace();
  await expect(stale.replace()).rejects.toThrow("no longer available");
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.at(-1).request.commands).toMatchObject([{ id: replacement, base: { ["p:" + key]: expect.any(String) }, dependsOn: [] }]);
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await f.browser.get(route)).row.values[key]).toBe(3);
});

it("keeps the original order when a replacement conflicts again under a fresh command ID", async () => {
  const { f, engine, model, route, selection, row, kinds } = await cells(cleanup);
  const key = kinds.number[0].id;
  await model.setCells(selection, row.id, { [key]: 1 });
  const later = await model.setCells(selection, row.id, { [key]: 2 });
  ok(await f.browser.patch(route, { values: { [key]: 5 } }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  for (const value of [6, 7]) {
    const older = (await engine.readNotSent()).find(({ command }) => command.id !== later);
    const review = await reviewCellReplacement(engine, older);
    const retry = await review.replace();
    ok(await f.browser.patch(route, { values: { [key]: value } }));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect((await engine.readNotSent()).map(({ command }) => command.id)).toEqual([later, retry]);
  }
  const review = await reviewCellReplacement(engine, (await engine.readNotSent())[0]);
  await review.replace();
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await f.browser.get(route)).row.values[key]).toBe(2);
});

it("retires only older drafts on the same row when the chosen value already matches", async () => {
  const { f, engine, model, route, selection, row, kinds, sourceRows } = await cells(cleanup, { all: true });
  const key = kinds.number[0].id;
  const edit = (id, value) => model.setCells(selection, id, { [key]: value });
  const other = await edit(sourceRows[1], 9);
  const text = kinds.text[0].id;
  const unrelated = await model.setCells(selection, row.id, { [text]: "keep" });
  await edit(row.id, 1);
  const chosen = await edit(row.id, 2);
  const later = await edit(row.id, 3);
  ok(await f.browser.patch(route, { values: { [key]: 5, [text]: "browser" } }));
  ok(await f.browser.patch(dbRow(selection.databaseId, sourceRows[1]), { values: { [key]: 6 } }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const held = await engine.readNotSent();
  expect(held).toHaveLength(5);
  ok(await f.browser.patch(route, { values: { [key]: 2 } }));
  const review = await reviewCellReplacement(
    engine,
    held.find(({ command }) => command.id === chosen),
  );
  expect(await review.replace()).toBeNull();
  expect((await engine.readNotSent()).map(({ command }) => command.id)).toEqual([other, unrelated, later]);
  expect(f.calls).toEqual([]);
});

it("keeps the other cells and their shared prerequisite through replacement, restart and a lost reply", async () => {
  const { f, engine, model, route, selection, row, kinds, replica, credentials } = await cells(cleanup, { all: true });
  const key = kinds.number[0].id;
  const text = kinds.text[0].id;
  const first = await model.setCells(selection, row.id, { [key]: 1, [text]: "old" });
  const second = await model.setCells(selection, row.id, { [key]: 2, [text]: "keep" });
  await model.setCells(selection, row.id, { [key]: 3 });
  ok(await f.browser.patch(route, { values: { [key]: 5, [text]: "browser" } }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const held = await engine.readNotSent();
  const review = await reviewCellReplacement(engine, held[2]);
  const write = replica.write.bind(replica);
  replica.write = (work) =>
    write(function* (tx) {
      yield* work(tx);
      throw new Error("Interrupted before commit");
    });
  await expect(review.replace()).rejects.toThrow("Interrupted before commit");
  replica.write = write;
  expect(await engine.readNotSent()).toEqual(held);
  const replacement = await review.replace();
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  await replica.close();
  const reopened = await f.open(credentials);
  f.skew(10_000);
  expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.map(({ request }) => request.commands.map(({ id }) => id))).toEqual([[replacement], [replacement]]);
  const remaining = await reopened.model.readWriteFailures(selection);
  expect(remaining.map(({ command }) => [command.id, command.payload.values])).toEqual([
    [first, { [text]: "old" }],
    [second, { [text]: "keep" }],
  ]);
  expect(remaining[1].command.base).toEqual({ ["p:" + text]: { commandId: first } });
  expect(remaining[1].command.dependsOn).toEqual([first]);
  const retry = await reviewCellReplacement(reopened.engine, remaining[1]);
  expect(Object.keys(retry.values)).toEqual(["p:" + text]);
  await retry.replace();
  expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.at(-1).request.commands[0].payload.values).toEqual({ [text]: "keep" });
  expect(await reopened.engine.readNotSent()).toEqual([]);
  expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [key]: 3, [text]: "keep" });
});

it("rejects a stale confirmation when a concurrent replacement removes one cell and its only dependency", async () => {
  const { f, engine, model, route, selection, row, kinds, transport, replica } = await cells(cleanup, { all: true });
  const key = kinds.number[0].id;
  const text = kinds.text[0].id;
  await model.setCells(selection, row.id, { [key]: 1 });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  f.skew(10_000);
  const mixed = await model.setCells(selection, row.id, { [key]: 2, [text]: "keep" });
  await model.setCells(selection, row.id, { [key]: 3 });
  f.onReply(() => f.beforeSend(async () => ok(await f.browser.patch(route, { values: { [key]: 5 } }))));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const attempt = () => replica.read("SELECT wire_command, receipt FROM sync_outbox WHERE id = ?", [mixed]);
  const original = await attempt();
  expect(JSON.parse(original[0].wire_command).payload.values).toEqual({ [key]: 2, [text]: "keep" });
  const held = await engine.readNotSent();
  const stale = await reviewCellReplacement(engine, held[0]);
  const latest = await reviewCellReplacement(engine, held[1]);
  const revisions = transport.revisions;
  transport.revisions = async (...args) => {
    transport.revisions = revisions;
    const observed = await revisions(...args);
    await latest.replace();
    return observed;
  };
  await expect(stale.replace()).rejects.toThrow("no longer available");
  await expect(stale.replace()).rejects.toThrow("edit changed");
  expect(await attempt()).toEqual(original);
  const [remaining] = await engine.readNotSent();
  expect(remaining.command).toMatchObject({ id: mixed, dependsOn: [] });
  expect(remaining.command.payload.values).toEqual({ [text]: "keep" });
  expect(remaining.values).toEqual({ ["p:" + text]: { intent: "keep", base: null } });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await f.browser.get(route)).row.values[key]).toBe(3);
});

it.each(["source", "twin", "stale draft"])(
  "checks an intervening offline backlink (%s)",
  async (mode) => {
    const { f, engine, model, selection, target, places, sourceRows, twin, kinds } = await cells(cleanup, { all: true });
    const relation = kinds.relation[0].id;
    const [a, b, row, links, direct, inverse] =
      mode === "twin" ? [target, selection, places[0], sourceRows, twin, relation] : [selection, target, sourceRows[0], places, relation, twin];
    const options = { checkAdvancedChoices: true };
    f.instance.setOffline(true);
    await model.setCells(a, row, { [direct]: [links[0]] }, options);
    await model.setCells(b, links[1], { [inverse]: [row] }, options);
    const view = model.openView(a);
    cleanup.push(() => view.close());
    const visible = (await view.readRow(row)).row.values[direct];
    expect(visible).toEqual(links.slice(0, 2));
    const draft = mode === "stale draft" ? [links[0], links[2]] : [...visible, links[2]];
    const last = await model.setCells(a, row, { [direct]: draft }, options);
    f.instance.setOffline(false);
    if (mode === "twin") {
      f.dropReply();
      expect(await engine.sync()).toMatchObject({ phase: "retry" });
      f.skew(15_000);
    }
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const failures = (await engine.readNotSent()).map(({ command, reason }) => [command.id, reason]);
    expect(failures).toEqual(mode === "stale draft" ? [[last, "conflicted"]] : []);
    const expected = mode === "stale draft" ? links.slice(0, 2) : links;
    expect(ok(await f.browser.get(dbRow(a.databaseId, row))).row.values[direct]).toEqual(expected);
    for (const id of expected) expect(ok(await f.browser.get(dbRow(b.databaseId, id))).row.values[inverse]).toEqual([row]);
  },
  60_000,
);

it("does not extend a replayed relation receipt through another iPad's backlink", async () => {
  const { f, engine, transport, model, route, selection, target, row, places, twin, kinds } = await cells(cleanup, { all: true });
  const relation = kinds.relation[0].id;
  const other = await f.secondDevice();
  expect(await other.engine.sync()).toEqual({ phase: "idle" });
  await follow(other.model, selection, target);
  await model.setCells(selection, row.id, { [relation]: [places[0]] });
  await model.setCells(target, places[1], { [twin]: [row.id] });
  const last = await model.setCells(selection, row.id, { [relation]: places.slice(0, 2) });
  f.beforeSend(async ({ incarnation, commands }) => {
    // Simulate a committed prefix. Replaying the first command in the batch
    // must not let its old receipt attest to changes since that commit.
    const result = await transport.commands({ incarnation, commands: [commands[0]] }, await transport.session());
    expect(result.outcomes[0].outcome).toBe("applied");
    await other.model.setCells(target, places[2], { [twin]: [row.id] });
    expect(await other.engine.sync()).toEqual({ phase: "idle" });
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: last }, reason: "conflicted" }]);
  expect(ok(await f.browser.get(route)).row.values[relation]).toEqual([places[0], places[2], places[1]]);
}, 60_000);
