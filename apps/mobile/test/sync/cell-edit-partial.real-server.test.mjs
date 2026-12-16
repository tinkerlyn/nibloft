import { afterEach, expect, it } from "vitest";
import { cells, follow, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function report(legacy = false) {
  const account = await cells(cleanup, { legacy });
  const { f, db, model, selection, kinds } = account;
  const title = ok(await f.browser.get(db)).database.properties.find((prop) => prop.type === "title").id;
  const text = ok(await f.browser.post(db + "/properties", { type: "text", name: "Notes" })).property.id;
  expect(await model.refresh(selection)).toBe("current");
  return { ...account, number: kinds.number[0].id, text, title };
}

it.each([false, true])(
  "sends only the remaining cells between earlier and later offline edits (legacy %s)",
  async (legacy) => {
    const { f, engine, model, route, selection, row, number, text, title } = await report(legacy);
    const other = await f.secondDevice();
    expect(await other.engine.sync()).toEqual({ phase: "idle" });
    await follow(other.model, selection);
    f.instance.setOffline(true);
    const first = await model.setCells(selection, row.id, { [text]: "first" });
    const middle = await model.setCells(selection, row.id, { [number]: 7, [text]: "second", [title]: row.title });
    await model.setCells(selection, row.id, { [number]: 8, [text]: "third", [title]: row.title });
    f.instance.setOffline(false);
    f.skew(30_000);
    await other.model.setCells(selection, row.id, { [number]: 7 });
    expect(await other.engine.sync()).toEqual({ phase: "idle" });
    const revision = (await engine.revisions(row.id)).target.fields["p:" + number].revision;
    expect(Number(revision.split(".")[0])).toBeGreaterThan(Date.parse(ok(await f.browser.get(route)).row.updatedAt));
    f.skew(0);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await engine.readNotSent()).toEqual([]);
    const { request, response } = f.calls.at(-1);
    expect(request.commands).toHaveLength(3);
    const [, partial, next] = request.commands;
    expect(partial.id).toBe(middle);
    expect(partial.payload.values).toEqual({ [text]: "second" });
    expect(partial.base).toEqual({ ["p:" + text]: { commandId: first } });
    expect(partial.dependsOn).toEqual([first]);
    expect(Object.keys(response.outcomes[1].target.fields)).toEqual(["p:" + text]);
    expect(next.payload.values).toEqual({ [number]: 8, [text]: "third" });
    expect(next.base).toEqual({ ["p:" + text]: { commandId: middle }, ["p:" + number]: revision });
    expect(next.dependsOn).toEqual([middle]);
    expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [number]: 8, [text]: "third" });
  },
  60_000,
);

it.each([false, true])(
  "replays the narrowed request after restart and checks both kinds of proof (intervening edit %s)",
  async (changed) => {
    const { f, engine, model, route, selection, row, number, text, credentials, replica } = await report();
    const edit = await model.setCells(selection, row.id, { [number]: 7, [text]: "second" });
    ok(await f.browser.patch(route, { values: { [number]: 7 } }));
    const before = (await engine.revisions(row.id)).target.fields;
    f.dropReply();
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    const [wire] = f.calls[0].request.commands;
    expect(wire.payload.values).toEqual({ [text]: "second" });
    expect(wire.base).toEqual({ ["p:" + text]: before["p:" + text].revision });
    const after = (await engine.revisions(row.id)).target.fields;
    expect(after["p:" + number]).toEqual(before["p:" + number]);
    const next = await model.setCells(selection, row.id, { [number]: 8, [text]: "third" });
    await replica.close();
    if (changed) ok(await f.browser.patch(route, { values: { [number]: 9 } }));
    f.skew(30_000);
    const reopened = await f.open(credentials);
    expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
    expect(f.calls[1]).toEqual(f.calls[0]);
    const [proof] = await reopened.replica.read("SELECT adopted_bases, row_revisions FROM sync_command_proofs WHERE id = ?", [edit]);
    expect(JSON.parse(proof.adopted_bases)).toEqual({ ["p:" + number]: before["p:" + number].revision });
    expect(JSON.parse(proof.row_revisions)).toEqual({ ["p:" + text]: after["p:" + text].revision });
    if (changed) {
      expect(f.calls).toHaveLength(2);
      expect(await reopened.engine.readNotSent()).toMatchObject([{ command: { id: next }, reason: "conflicted" }]);
      expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [number]: 9, [text]: "second" });
    } else {
      expect(await reopened.engine.readNotSent()).toEqual([]);
      const [later] = f.calls[2].request.commands;
      expect(later.base).toEqual({ ["p:" + number]: before["p:" + number].revision, ["p:" + text]: { commandId: wire.id } });
      expect(later.dependsOn).toEqual([wire.id]);
      expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [number]: 8, [text]: "third" });
    }
  },
  60_000,
);

it("holds the complete draft for a genuine conflict and reports only the losing field", async () => {
  const { f, engine, model, route, selection, row, number, text, title } = await report();
  const values = { [number]: 7, [text]: "mine", [title]: "new title" };
  const id = await model.setCells(selection, row.id, values);
  ok(await f.browser.patch(route, { values: { [number]: 7, [text]: "theirs" } }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toEqual([]);
  const [held] = await engine.readNotSent();
  expect(held).toMatchObject({ command: { id, payload: { values } }, reason: "conflicted" });
  expect(Object.keys(held.outcome.current.fields)).toEqual(["p:" + text]);
  expect(ok(await f.browser.get(route)).row.title).toBe(row.title);
}, 60_000);

it("keeps the observed cell visible alongside the exact server receipt until refresh", async () => {
  const { f, engine, model, route, selection, row, number, text, replica } = await report();
  await model.setCells(selection, row.id, { [number]: 1, [text]: "first" });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const edit = await model.setCells(selection, row.id, { [number]: 7, [text]: "second" });
  ok(await f.browser.patch(route, { values: { [number]: 7 } }));
  const before = (await engine.revisions(row.id)).target.fields;
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const { request, response } = f.calls[1];
  expect(request.commands[0].payload.values).toEqual({ [text]: "second" });
  expect(request.commands[0].base).toEqual({ ["p:" + text]: before["p:" + text].revision });
  const [stored] = await replica.read("SELECT command, receipt FROM sync_outbox WHERE id = ?", [edit]);
  expect(JSON.parse(stored.command).payload.values).toEqual({ [number]: 7, [text]: "second" });
  expect(JSON.parse(stored.receipt)).toEqual(response.outcomes[0]);
  const view = model.openView(selection);
  cleanup.push(() => view.close());
  expect((await view.readRow(row.id)).row.values).toMatchObject({ [number]: 7, [text]: "second" });
  await model.setCells(selection, row.id, { [number]: 8 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls[2].request.commands[0].base).toEqual({ ["p:" + number]: before["p:" + number].revision });
  expect(await engine.readNotSent()).toEqual([]);
}, 60_000);

it("does not narrow a frozen full write when just one cell still matches after a lost reply", async () => {
  const { f, engine, model, route, selection, row, number, text } = await report();
  await model.setCells(selection, row.id, { [number]: 7, [text]: "mine" });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  ok(await f.browser.patch(route, { values: { [text]: "theirs" } }));
  f.skew(30_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toEqual([f.calls[0], f.calls[0]]);
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [number]: 7, [text]: "theirs" });
}, 60_000);

it("protects the remaining direct base when a fast device races a browser edit after preflight", async () => {
  const { f, engine, model, route, selection, row, number, text } = await report();
  f.skew(30_000);
  const values = { [number]: 7, [text]: "mine" };
  const id = await model.setCells(selection, row.id, values);
  ok(await f.browser.patch(route, { values: { [number]: 7 } }));
  f.beforeSend(async () => {
    ok(await f.browser.patch(route, { values: { [text]: "browser" } }));
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [number]: 7, [text]: "browser" });
  const [wire] = f.calls[0].request.commands;
  expect(wire.payload.values).toEqual({ [text]: "mine" });
  expect(wire.payload.exactBases).toBe(true);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id, payload: { values } }, reason: "conflicted" }]);
}, 60_000);

it("keeps the previous receipt as an exact check when the browser races the remaining cell", async () => {
  const { f, engine, model, route, selection, row, number, text, replica } = await report();
  const first = await model.setCells(selection, row.id, { [number]: 1, [text]: "first" });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  ok(await f.browser.patch(route, { values: { [number]: 7 } }));
  f.skew(30_000);
  const values = { [number]: 7, [text]: "mine" };
  const id = await model.setCells(selection, row.id, values);
  f.onReply(() =>
    f.beforeSend(async ({ commands }) => {
      expect(commands[0].payload.values).toEqual({ [text]: "mine" });
      expect(commands[0].base).toEqual({ ["p:" + text]: { commandId: first } });
      expect(commands[0].dependsOn).toEqual([first]);
      ok(await f.browser.patch(route, { values: { [text]: "theirs" } }));
    }),
  );
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls[2].response.outcomes).toMatchObject([{ outcome: "conflicted" }]);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id, payload: { values } }, reason: "conflicted" }]);
  expect(await replica.read("SELECT id FROM sync_command_proofs WHERE id = ?", [id])).toEqual([]);
  expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [number]: 7, [text]: "theirs" });
}, 60_000);

it("protects a repeated receipt value when the browser races the following edit", async () => {
  const { f, engine, model, route, selection, row, number, text } = await report();
  await model.setCells(selection, row.id, { [number]: 7 });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  f.skew(30_000);
  const middle = await model.setCells(selection, row.id, { [number]: 7, [text]: "middle" });
  const last = await model.setCells(selection, row.id, { [number]: 8 });
  f.onReply(() =>
    f.beforeSend(async () => {
      ok(await f.browser.patch(route, { values: { [number]: 9 } }));
    }),
  );
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await f.browser.get(route)).row.values[number]).toBe(9);
  expect(f.calls[1]).toEqual(f.calls[0]);
  expect(await engine.readNotSent()).toMatchObject([
    { command: { id: middle }, reason: "conflicted" },
    { command: { id: last }, reason: "dependency_failed" },
  ]);
}, 60_000);

const sentValues = (f) => f.calls.flatMap(({ request }) => request.commands.map((command) => command.payload.values));

it.each([false, true])(
  "adopts a matching link while renaming the linked row offline (number edit %s)",
  async (withNumber) => {
    const { f, engine, model, route, selection, target, row, places, kinds } = await cells(cleanup, { all: true });
    const db = "/api/databases/" + target.databaseId;
    const title = ok(await f.browser.get(db)).database.properties.find((prop) => prop.type === "title").id;
    const link = { [kinds.relation[0].id]: [places[0]] };
    const remaining = withNumber ? { [kinds.number[0].id]: 7 } : {};
    f.instance.setOffline(true);
    await model.setCells(target, places[0], { [title]: "New name" });
    await model.setCells(selection, row.id, { ...link, ...remaining });
    f.instance.setOffline(false);
    ok(await f.browser.patch(route, { values: link }));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await engine.readNotSent()).toEqual([]);
    expect(sentValues(f)).toEqual([{ [title]: "New name" }, ...(withNumber ? [remaining] : [])]);
    expect(ok(await f.browser.get(db + "/rows/" + places[0])).row.title).toBe("New name");
    expect(ok(await f.browser.get(route)).row.values).toMatchObject({ ...link, ...remaining });
  },
  60_000,
);

it("adopts a matching number clear alongside a pending backlink", async () => {
  const { f, engine, model, route, selection, target, row, places, twin, kinds } = await cells(cleanup, { all: true });
  const number = kinds.number[0].id;
  ok(await f.browser.patch(route, { values: { [number]: 5 } }));
  expect(await model.refresh(selection)).toBe("current");
  f.instance.setOffline(true);
  await model.setCells(target, places[0], { [twin]: [row.id] });
  await model.setCells(selection, row.id, { [number]: null });
  f.instance.setOffline(false);
  ok(await f.browser.patch(route, { values: { [number]: null } }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(sentValues(f)).toEqual([{ [twin]: [row.id] }]);
  const stored = ok(await f.browser.get(route)).row.values;
  expect(stored[number] ?? null).toBeNull();
  expect(stored[kinds.relation[0].id]).toEqual([places[0]]);
}, 60_000);

it("adopts matching arrays when a pending backlink uses a different property pair on the same rows", async () => {
  const { f, engine, model, db, route, selection, target, row, places, twin, kinds } = await cells(cleanup, { all: true });
  const other = ok(await f.browser.post(db + "/properties", { type: "relation", name: "Destination", config: target, twoWay: true })).property;
  expect(await model.refresh(selection)).toBe("current");
  expect(await model.refresh(target)).toBe("current");
  const matching = { [other.id]: [places[0]], [kinds.multi[0].id]: ["a"] };
  f.instance.setOffline(true);
  await model.setCells(target, places[0], { [twin]: [row.id] });
  await model.setCells(selection, row.id, matching);
  f.instance.setOffline(false);
  ok(await f.browser.patch(route, { values: matching }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(sentValues(f)).toEqual([{ [twin]: [row.id] }]);
  expect(ok(await f.browser.get(route)).row.values).toMatchObject({ ...matching, [kinds.relation[0].id]: [places[0]] });
}, 60_000);

it("adopts a matching link after rejecting an earlier conflicting twin", async () => {
  const { f, engine, model, route, selection, target, row, places, sourceRows, twin, kinds } = await cells(cleanup, { all: true });
  const link = { [kinds.relation[0].id]: [places[0]] };
  const place = "/api/databases/" + target.databaseId + "/rows/" + places[1];
  f.instance.setOffline(true);
  const first = await model.setCells(target, places[1], { [twin]: [row.id] });
  await model.setCells(selection, row.id, link);
  f.instance.setOffline(false);
  ok(await f.browser.patch(place, { values: { [twin]: [sourceRows[1]] } }));
  ok(await f.browser.patch(route, { values: link }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: first }, reason: "conflicted" }]);
  expect(f.calls).toEqual([]);
  expect(ok(await f.browser.get(route)).row.values).toMatchObject(link);
  expect(ok(await f.browser.get(place)).row.values[twin]).toEqual([sourceRows[1]]);
}, 60_000);

it("ignores a reciprocal field omitted from a frozen retry", async () => {
  const { f, engine, model, route, selection, target, row, places, twin, kinds } = await cells(cleanup, { all: true });
  const relation = kinds.relation[0].id;
  const remaining = { [kinds.number[0].id]: 7 };
  await model.setCells(selection, row.id, { [relation]: [places[0]], ...remaining });
  ok(await f.browser.patch(route, { values: { [relation]: [places[0]] } }));
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  expect(await model.refresh(target)).toBe("current");
  await model.setCells(target, places[0], { [twin]: null });
  ok(await f.browser.patch(route, { values: { [relation]: null } }));
  f.skew(30_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(sentValues(f)).toEqual([remaining, remaining]);
  expect(f.calls[1]).toEqual(f.calls[0]);
}, 60_000);

async function restartPreUpgrade({ replica, f, credentials }) {
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET effect = json_remove(effect, '$.twinProperties')");
  });
  await replica.close();
  return (await f.open(credentials)).engine;
}

it.each([false, true])(
  "holds the complete replacement when an earlier twin adds a link after preflight (pre-upgrade queue %s)",
  async (upgrade) => {
    const account = await cells(cleanup, { all: true });
    const { f, model, route, selection, target, row, places, twin, kinds } = account;
    const relation = kinds.relation[0].id;
    const number = kinds.number[0].id;
    const link = { [relation]: [places[0]] };
    const values = { ...link, [number]: 7 };
    f.instance.setOffline(true);
    await model.setCells(target, places[1], { [twin]: [row.id] });
    const last = await model.setCells(selection, row.id, values);
    const engine = upgrade ? await restartPreUpgrade(account) : account.engine;
    f.instance.setOffline(false);
    ok(await f.browser.patch(route, { values: link }));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const stored = ok(await f.browser.get(route)).row.values;
    expect(stored[relation]).toEqual(places.slice(0, 2));
    expect(stored[number] ?? null).toBeNull();
    expect(await engine.readNotSent()).toMatchObject([{ command: { id: last, payload: { values } }, reason: "conflicted" }]);
    expect(sentValues(f)).toEqual([{ [twin]: [row.id] }]);
  },
  60_000,
);

it.each([false, true])(
  "adopts a matching link before a later twin adds another link (pre-upgrade queue %s)",
  async (upgrade) => {
    const account = await cells(cleanup, { all: true });
    const { f, model, route, selection, target, row, places, twin, kinds } = account;
    const relation = kinds.relation[0].id;
    const link = { [relation]: [places[0]] };
    f.instance.setOffline(true);
    await model.setCells(selection, row.id, link);
    await model.setCells(target, places[1], { [twin]: [row.id] });
    const engine = upgrade ? await restartPreUpgrade(account) : account.engine;
    f.instance.setOffline(false);
    ok(await f.browser.patch(route, { values: link }));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(ok(await f.browser.get(route)).row.values[relation]).toEqual(places.slice(0, 2));
    expect(await engine.readNotSent()).toEqual([]);
    expect(sentValues(f)).toEqual([{ [twin]: [row.id] }]);
  },
  60_000,
);

async function linkedReport() {
  const account = await cells(cleanup, { all: true });
  const { f, model, selection, target, route, kinds, places } = account;
  const relation = kinds.relation[0].id;
  ok(await f.browser.patch(route, { values: { [relation]: [places[0]] } }));
  expect(await model.refresh(selection)).toBe("current");
  expect(await model.refresh(target)).toBe("current");
  f.instance.setOffline(true);
  return { ...account, relation, number: kinds.number[0].id };
}

it("honors a removal after an offline twin addition or holds the complete row draft", async () => {
  const { f, engine, model, route, selection, target, row, places, twin, relation, number } = await linkedReport();
  await model.setCells(target, places[1], { [twin]: [row.id] });
  const values = { [relation]: [places[0]], [number]: 7 };
  const last = await model.setCells(selection, row.id, values);
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const stored = ok(await f.browser.get(route)).row.values;
  const held = await engine.readNotSent();
  if (held.length) {
    expect(held).toMatchObject([{ command: { id: last, payload: { values } }, reason: "conflicted" }]);
    expect(stored[number] ?? null).toBeNull();
    expect(stored[relation]).toEqual(places.slice(0, 2));
  } else {
    expect(stored).toMatchObject(values);
    const inverse = ok(await f.browser.get("/api/databases/" + target.databaseId + "/rows/" + places[1])).row.values[twin];
    expect(inverse ?? []).toEqual([]);
  }
}, 60_000);

it.each([false, true])(
  "preserves the relation receipt across a twin addition and a later extension (pre-upgrade queue %s)",
  async (upgrade) => {
    const account = await linkedReport();
    const { f, model, route, selection, target, row, places, twin, relation, number } = account;
    const first = await model.setCells(selection, row.id, { [relation]: [places[0]], [number]: 7 });
    await model.setCells(target, places[1], { [twin]: [row.id] });
    await model.setCells(selection, row.id, { [relation]: places });
    const device = upgrade ? await restartPreUpgrade(account) : account.engine;
    f.instance.setOffline(false);
    expect(await device.sync()).toEqual({ phase: "idle" });
    expect(await device.readNotSent()).toEqual([]);
    expect(f.calls[0].request.commands[2].base).toEqual({ ["p:" + relation]: { commandId: first } });
    expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [relation]: places, [number]: 7 });
  },
  60_000,
);

it.each([false, true])(
  "keeps the whole draft on a server without exact cell bases (changed number %s)",
  async (changed) => {
    const { f, engine, model, route, selection, row, number, text, transport } = await report();
    transport.supportsExactCellBases = () => false;
    const values = { [number]: changed ? 7 : null, [text]: "mine" };
    const id = await model.setCells(selection, row.id, values);
    if (changed) ok(await f.browser.patch(route, { values: { [number]: 7 } }));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    if (changed) {
      expect(f.calls).toEqual([]);
      expect(await engine.readNotSent()).toMatchObject([{ command: { id, payload: { values } }, reason: "conflicted" }]);
    } else {
      expect(await engine.readNotSent()).toEqual([]);
      expect(f.calls[0].request.commands[0].payload).toEqual({ id: row.id, databaseId: selection.databaseId, values });
    }
  },
  60_000,
);

it.each(["same batch", "restart", "older server", "legacy restart"])(
  "guards the signed revision of a skipped cell against a fast device clock (%s)",
  async (mode) => {
    const { f, engine, model, route, selection, row, number, text, title, replica, credentials, transport } = await report();
    const restart = mode === "restart" || mode === "legacy restart";
    if (mode === "legacy restart") transport.supportsExactCellDependencies = () => false;
    const values = { [number]: 7, [text]: "mine" };
    const first = await model.setCells(selection, row.id, mode === "older server" ? { ...values, [title]: row.title } : values);
    ok(await f.browser.patch(route, { values: mode === "older server" ? values : { [number]: 7 } }));
    const revision = (await engine.revisions(row.id)).target.fields["p:" + number].revision;
    if (restart) {
      f.dropReply();
      expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    }
    f.skew(30_000);
    const last = await model.setCells(selection, row.id, { [number]: 8, [text]: "later" });
    const race = () =>
      f.beforeSend(async () => {
        ok(await f.browser.patch(route, { values: { [number]: 9 } }));
      });
    let device = engine;
    if (restart) {
      await replica.close();
      if (mode === "legacy restart") {
        const old = await f.open(credentials);
        old.transport.supportsExactCellDependencies = () => false;
        old.transport.supportsExactCellBases = () => false;
        expect(await old.engine.sync()).toEqual({ phase: "idle" });
        expect(f.calls).toHaveLength(1);
        expect(f.calls[0].request.commands[0].payload.exactBases).toBe(true);
        expect(await old.engine.readNotSent()).toMatchObject([{ command: { id: first, payload: { values } }, reason: "exact_cell_bases_unavailable" }]);
        await old.replica.close();
      }
      device = (await f.open(credentials)).engine;
      f.onReply(race);
    } else if (mode === "older server") {
      transport.supportsExactCellBases = () => false;
    } else race();
    expect(await device.sync()).toEqual({ phase: "idle" });
    if (restart) expect(f.calls[1]).toEqual(f.calls[0]);
    if (mode === "older server") {
      expect(f.calls).toHaveLength(0);
      expect(await device.readNotSent()).toMatchObject([{ command: { id: last }, reason: "edit_base_requires_review" }]);
      expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [number]: 7, [text]: "mine" });
      return;
    }
    const { request, response } = f.calls.at(-1);
    expect(request.commands.at(-1)).toMatchObject({
      dependsOn: [first],
      base: { ["p:" + number]: revision, ["p:" + text]: { commandId: first } },
      payload: { exactBases: true },
    });
    expect(response.outcomes.at(-1)).toMatchObject({ outcome: "conflicted", current: { fields: { ["p:" + number]: { value: 9 } } } });
    expect(await device.readNotSent()).toMatchObject([{ command: { id: last }, reason: "conflicted" }]);
    expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [number]: 9, [text]: "mine" });
    expect(await transport.commands(request, await transport.session())).toEqual(response);
  },
  60_000,
);

it.each(["bases", "dependencies", "both", "bases with stale discovery"])(
  "preserves a frozen skipped-cell revision and its receipt dependency when discovery loses %s",
  async (missing) => {
    const { f, engine, replica, credentials, model, route, selection, row, number, text } = await report();
    const first = await model.setCells(selection, row.id, { [number]: 7, [text]: "first" });
    ok(await f.browser.patch(route, { values: { [number]: 7 } }));
    f.dropReply();
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    f.skew(15_000);
    const second = await model.setCells(selection, row.id, { [number]: 8, [text]: "second" });
    f.onReply(() => f.dropReply());
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    const applied = f.calls.at(-1);
    expect(applied.request.commands).toMatchObject([
      {
        dependsOn: [first],
        base: { ["p:" + number]: expect.any(String), ["p:" + text]: { commandId: first } },
        payload: { exactBases: true },
      },
    ]);
    expect(applied.response.outcomes[0].outcome).toBe("applied");
    const saved = (db) => db.read("SELECT wire_command, command, effect, receipt FROM sync_outbox WHERE id = ?", [second]);
    const original = await saved(replica);
    await replica.close();
    ok(await f.browser.patch(route, { values: { [number]: 9, [text]: "browser" } }));
    const old = await f.open(credentials);
    const cached = missing === "bases with stale discovery";
    if (cached) f.advertiseExactBases(false);
    else {
      if (missing !== "dependencies") old.transport.supportsExactCellBases = () => false;
      if (missing !== "bases") old.transport.supportsExactCellDependencies = () => false;
    }
    expect(await old.engine.sync()).toEqual({ phase: "idle" });
    expect(f.calls).toHaveLength(cached ? 4 : 3);
    if (cached) expect(f.calls.at(-1)).toMatchObject({ request: applied.request, response: { error: "invalid_input" } });
    expect(await old.engine.readNotSent()).toMatchObject([{ command: { id: second, dependsOn: [first] }, reason: "exact_cell_bases_unavailable" }]);
    await expect(old.engine.resubmitNotSent(second)).rejects.toMatchObject({ code: "update_server" });
    expect(await saved(old.replica)).toEqual(original);
    await old.replica.close();
    if (cached) {
      f.advertiseExactBases(true);
      await credentials.client.checkServerProfile(credentials.identity);
    }
    const upgraded = await f.open(credentials);
    expect(await upgraded.engine.sync()).toEqual({ phase: "idle" });
    expect(f.calls).toHaveLength(cached ? 5 : 4);
    expect(f.calls.at(-1)).toEqual(applied);
    expect(await upgraded.engine.readNotSent()).toEqual([]);
    expect(ok(await f.browser.get(route)).row.values).toMatchObject({ [number]: 9, [text]: "browser" });
  },
  60_000,
);
