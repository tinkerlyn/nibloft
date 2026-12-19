import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { PageActions } from "../../src/page-actions/edits";
import { cells, follow, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function setup(legacy = false) {
  const s = await cells(cleanup, { all: true, legacy });
  const { model, selection, target, row, places, twin, kinds, f, route } = s;
  const relation = kinds.relation[0].id;
  const direct = (links) => model.setCells(selection, row.id, { [relation]: links });
  const inverse = (index = 1, links = [row.id]) => model.setCells(target, places[index], { [twin]: links });
  const read = async () => ok(await f.browser.get(route)).row.values[relation];
  return { ...s, direct, inverse, read, relation };
}

it.each([false, true])(
  "reserves room for the whole two-way edit at the command limit (legacy %s)",
  async (legacy) => {
    const { f, model, engine, selection, sourceRows, kinds, direct, inverse, places, read } = await setup(legacy);
    const number = kinds.number[0].id;
    for (let i = 1; i <= 48; i++) await model.setCells(selection, sourceRows[1], { [number]: i });
    const chain = [await direct([places[0]]), await inverse(), await direct(places)];
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.calls.map(({ request }) => request.commands.length)).toEqual([48, 3]);
    expect(f.calls.at(-1).request.commands.map(({ id }) => id)).toEqual(chain);
    expect(await engine.readNotSent()).toEqual([]);
    expect(await read()).toEqual(places);
    expect(ok(await f.browser.get("/api/databases/" + selection.databaseId + "/rows/" + sourceRows[1])).row.values[number]).toBe(48);
  },
  60_000,
);

it.each(["confirmed", "lost reply", "both confirmed", "duplicate before backlink", "duplicate after backlink"])(
  "continues a relation after a committed prefix (%s)",
  async (mode) => {
    const { f, engine, workspaceId, direct, inverse, places, read, relation } = await setup();
    const page = await f.browser.createPage(workspaceId, "Copy source");
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const copy = randomUUID();
    const first = await direct([places[0]]);
    if (mode === "confirmed") expect(await engine.sync()).toEqual({ phase: "idle" });
    if (mode === "lost reply") {
      f.dropReply();
      expect(await engine.sync()).toMatchObject({ phase: "retry" });
    }
    if (mode === "duplicate before backlink") await PageActions.for(engine).duplicate(page, copy);
    await inverse();
    if (mode === "duplicate after backlink") await PageActions.for(engine).duplicate(page, copy);
    if (mode === "both confirmed") expect(await engine.sync()).toEqual({ phase: "idle" });
    await direct(places);
    f.skew(15_000);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await engine.readNotSent()).toEqual([]);
    expect(await read()).toEqual(places);
    const last = f.calls.flatMap(({ request }) => request.commands).at(-1);
    expect(last.base["p:" + relation]).toEqual({ commandId: first });
    if (mode.startsWith("duplicate")) expect(ok(await f.browser.get("/api/pages/" + copy)).page.id).toBe(copy);
  },
  60_000,
);

it.each(["stale draft", "another device", "removed backlink"])(
  "checks the receipt across requests (%s)",
  async (mode) => {
    const { f, engine, model, selection, target, row, twin, direct, inverse, places, read } = await setup();
    const removal = mode === "removed backlink";
    await direct(removal ? places.slice(0, 2) : [places[0]]);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    if (removal) {
      // Observe the link at the other end before removing it.
      expect(await model.refresh(target)).toBe("current");
    }
    await inverse(1, removal ? [] : [row.id]);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    if (mode === "another device") {
      const other = await f.secondDevice();
      expect(await other.engine.sync()).toEqual({ phase: "idle" });
      await follow(other.model, selection, target);
      await other.model.setCells(target, places[2], { [twin]: [row.id] });
      expect(await other.engine.sync()).toEqual({ phase: "idle" });
    }
    f.skew(30_000);
    const last = await direct(mode === "another device" ? [places[1]] : [places[0], places[2]]);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual(removal ? [] : [[last, "conflicted"]]);
    expect(await read()).toEqual(removal ? [places[0], places[2]] : mode === "another device" ? places : places.slice(0, 2));
  },
  60_000,
);

it("replays the same exact reference after a lost reverse-side reply and projection refresh", async () => {
  const { f, engine, model, selection, target, places, sourceRows, twin, relation } = await setup();
  const first = await model.setCells(target, places[0], { [twin]: [sourceRows[0]] });
  await model.setCells(selection, sourceRows[1], { [relation]: [places[0]] });
  f.onReply(async () => {
    await model.setCells(target, places[0], { [twin]: sourceRows });
    f.dropReply();
  });
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  expect(f.calls.at(-1).request.commands).toMatchObject([{ base: { ["p:" + twin]: { commandId: first } } }]);
  expect(await model.refresh(target)).toBe("current");
  f.skew(15_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.at(-1)).toEqual(f.calls.at(-2));
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await f.browser.get("/api/databases/" + target.databaseId + "/rows/" + places[0])).row.values[twin]).toEqual(sourceRows);
}, 60_000);

it("does not overwrite a backlink by timestamp on a legacy server after the first edit synced", async () => {
  const { f, engine, direct, inverse, places, read } = await setup(true);
  await direct([places[0]]);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  f.skew(30_000);
  await inverse();
  const last = await direct([places[0], places[2]]);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: last }, reason: "conflicted" }]);
  expect(await read()).toEqual(places.slice(0, 2));
}, 60_000);

it.each(["together", "duplicate", "command limit", "confirmed", "restart", "lost reply", "lost final reply"])(
  "uses the matching compact proof after refreshing the first direct edit (%s)",
  async (mode) => {
    const s = await setup();
    const { f, model, selection, row, workspaceId, sourceRows, kinds, direct, inverse, places, read, relation } = s;
    let { engine } = s;
    const page = (mode === "duplicate" || mode === "restart") && (await f.browser.createPage(workspaceId, "Copy source"));
    const first = await direct([places[0]]);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await model.refresh(selection)).toBe("current");
    expect(await s.replica.read("SELECT id FROM sync_outbox WHERE id = ?", [first])).toEqual([]);
    if (mode === "restart") {
      ok(await f.browser.patch(s.route, { title: "A new title" }));
      expect(await model.refresh(selection)).toBe("current");
    }
    if (mode !== "lost reply") f.skew(mode === "together" ? -30_000 : 15_000);
    if (mode === "command limit") {
      for (let i = 1; i <= 49; i++) await model.setCells(selection, sourceRows[1], { [kinds.number[0].id]: i });
    }
    await inverse();
    if (page) await PageActions.for(engine).duplicate(page, randomUUID());
    if (mode === "confirmed" || mode === "lost final reply") expect(await engine.sync()).toEqual({ phase: "idle" });
    if (mode === "lost reply") {
      f.dropReply();
      expect(await engine.sync()).toMatchObject({ phase: "retry" });
      f.skew(15_000);
    }
    const view = model.openView(selection);
    const visible = (await view.readRow(row.id)).row.values[relation];
    view.close();
    expect(visible).toEqual(places.slice(0, 2));
    const last = await direct([...visible, places[2]]);
    const field = "p:" + relation;
    const [queued] = await s.replica.read("SELECT command FROM sync_outbox WHERE id = ?", [last]);
    expect(JSON.parse(queued.command).base[field]).toBe(f.calls[0].response.outcomes[0].target.fields[field].revision);
    if (mode === "lost final reply") {
      f.dropReply();
      expect(await engine.sync()).toMatchObject({ phase: "retry" });
      expect(await model.refresh(selection)).toBe("current");
      f.skew(30_000);
    }
    if (mode === "restart") {
      await s.replica.close();
      ({ engine } = await f.open(s.credentials));
    }
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect((await engine.readNotSent()).map(({ reason }) => reason)).toEqual([]);
    if (mode === "command limit") expect(f.calls.map(({ request }) => request.commands.length)).toEqual([1, 50, 1]);
    if (page) expect(f.calls.map(({ request }) => request.commands.length)).toEqual([1, 2, 1]);
    if (mode === "lost reply") expect(f.calls[2].request.commands[0]).toEqual(f.calls[1].request.commands[0]);
    if (mode === "lost final reply") expect(f.calls.at(-1)).toEqual(f.calls.at(-2));
    expect(f.calls.at(-1).request.commands.at(-1)).toMatchObject({ base: { [field]: { commandId: first } }, dependsOn: [first] });
    expect(await read()).toEqual(places);
  },
  60_000,
);

it.each(["web change", "web change and restore", "stale draft", "expired", "legacy"])(
  "does not advance an unproven compact relation base (%s)",
  async (mode) => {
    const { f, engine, model, replica, selection, route, direct, inverse, places, read, relation } = await setup(mode === "legacy");
    const first = await direct([places[0]]);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await model.refresh(selection)).toBe("current");
    await inverse();
    expect(await engine.sync()).toEqual({ phase: "idle" });
    f.skew(15_000);
    const last = await direct(mode === "stale draft" ? [places[0], places[2]] : places);
    if (mode.startsWith("web")) {
      ok(await f.browser.patch(route, { values: { [relation]: [places[1]] } }));
      if (mode === "web change and restore") ok(await f.browser.patch(route, { values: { [relation]: places.slice(0, 2) } }));
    }
    if (mode === "expired") {
      await replica.write(function* (tx) {
        yield* tx.run({ table: "sync_command_proofs" }, "UPDATE sync_command_proofs SET expires_at = 0 WHERE id = ?", [first]);
      });
    }
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await engine.readNotSent()).toMatchObject([{ command: { id: last }, reason: "conflicted" }]);
    expect(await read()).toEqual(mode === "web change" ? [places[1]] : places.slice(0, 2));
    if (mode === "expired" || mode === "legacy") expect(f.calls).toHaveLength(2);
    else expect(f.calls.at(-1).response.outcomes).toMatchObject([{ outcome: "conflicted" }]);
  },
  60_000,
);

it.each([
  [0, "queued"],
  [15_000, "queued"],
  [0, "refresh"],
  [15_000, "refresh"],
  [15_000, "restart"],
  [15_000, "refresh and restart"],
  [15_000, "new session"],
  [15_000, "missing provenance"],
])(
  "preserves a browser removal after an offline edit with a signed base (skew %i, %s)",
  async (skew, mode) => {
    const s = await setup();
    const { f, model, selection, route, direct, places, read, relation } = s;
    let { engine } = s;
    const [C, , D] = places;
    const field = "p:" + relation;
    const first = await direct([C]);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    if (mode === "missing provenance") expect(await model.refresh(selection)).toBe("current");
    f.skew(skew);
    f.instance.setOffline(true);
    const last = await direct([C, D]);
    f.instance.setOffline(false);
    const [queued] = await s.replica.read("SELECT command FROM sync_outbox WHERE id = ?", [last]);
    expect(JSON.parse(queued.command).base[field]).toBe(f.calls[0].response.outcomes[0].target.fields[field].revision);
    if (mode === "missing provenance") {
      await s.replica.write(function* (tx) {
        yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET effect = json_remove(effect, '$.projectedTwinFields') WHERE id = ?", [last]);
      });
    }
    ok(await f.browser.patch(route, { values: { [relation]: [C, D] } }));
    ok(await f.browser.patch(route, { values: { [relation]: [C] } }));
    if (mode.startsWith("refresh")) expect(await model.refresh(selection)).toBe("current");
    if (mode.endsWith("restart")) {
      await s.replica.close();
      ({ engine } = await f.open(s.credentials));
    }
    if (mode === "new session") await s.credentials.signIn();
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await read()).toEqual([C]);
    if (mode === "new session") {
      expect(await engine.readNotSent()).toMatchObject([{ command: { id: last }, reason: "edit_base_requires_review" }]);
      expect(f.calls).toHaveLength(1);
      return;
    }
    expect(await engine.readNotSent()).toMatchObject([{ command: { id: last }, reason: "conflicted" }]);
    expect(f.calls.at(-1).request.commands).toMatchObject([{ id: last, base: { [field]: { commandId: first } } }]);
  },
  60_000,
);

it("drops the compact observation when a refreshed projection already includes a web edit", async () => {
  const { f, engine, model, selection, route, direct, places, read, relation } = await setup();
  await direct([places[0]]);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.refresh(selection)).toBe("current");
  ok(await f.browser.patch(route, { values: { [relation]: [places[1]] } }));
  expect(await model.refresh(selection)).toBe("current");
  await direct(places.slice(1));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(f.calls.at(-1).request.commands[0].dependsOn).toEqual([]);
  expect(await read()).toEqual(places.slice(1));
}, 60_000);

it.each([
  ["backlink", "", 0],
  ["backlink", "", 15_000],
  ["web", "", 0],
  ["web", "", 15_000],
  ["web after refresh", "", 15_000],
  ["backlink", "command limit", 15_000],
  ["backlink", "duplicate", 15_000],
  ["backlink", "restart", 15_000],
  ["backlink", "lost reply", 15_000],
  ["web", "lost reply", 0],
])(
  "starts from the live revision after a refreshed relation returns to its value (%s %s, skew %i)",
  async (change, extra, skew) => {
    const s = await setup();
    const { f, model, selection, target, route, row, workspaceId, sourceRows, kinds, direct, inverse, places, read, relation } = s;
    let { engine } = s;
    const [C, B] = places;
    const field = "p:" + relation;
    const page = extra === "duplicate" && (await f.browser.createPage(workspaceId, "Copy source"));
    const first = await direct([C]);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await model.refresh(selection)).toBe("current");
    if (change === "backlink") {
      await inverse(1, [row.id]);
      expect(await engine.sync()).toEqual({ phase: "idle" });
      expect(await model.refresh(target)).toBe("current");
      await inverse(1, []);
      expect(await engine.sync()).toEqual({ phase: "idle" });
    } else {
      ok(await f.browser.patch(route, { values: { [relation]: [C, B] } }));
      if (change === "web after refresh") expect(await model.refresh(selection)).toBe("current");
      ok(await f.browser.patch(route, { values: { [relation]: [C] } }));
    }
    expect(await model.refresh(target)).toBe("current");
    expect(await model.refresh(selection)).toBe("current");
    const view = model.openView(selection);
    expect((await view.readRow(row.id)).row.values[relation]).toEqual([C]);
    view.close();
    const sent = f.calls.length;
    f.skew(skew);
    if (extra === "command limit") for (let i = 1; i <= 50; i++) await model.setCells(selection, sourceRows[1], { [kinds.number[0].id]: i });
    if (page) await PageActions.for(engine).duplicate(page, randomUUID());
    const last = await direct([C, B]);
    if (extra === "restart") {
      await s.replica.close();
      ({ engine } = await f.open(s.credentials));
    }
    if (extra === "lost reply") {
      f.dropReply();
      expect(await engine.sync()).toMatchObject({ phase: "retry" });
      expect(await model.refresh(selection)).toBe("current");
      f.skew(skew + 15_000);
    }
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await engine.readNotSent()).toEqual([]);
    expect(await read()).toEqual([C, B]);
    const requests = f.calls.slice(sent).map(({ request }) => request.commands.length);
    expect(requests).toEqual(extra === "command limit" ? [50, 1] : extra === "duplicate" ? [1, 1] : extra === "lost reply" ? [1, 1] : [1]);
    if (extra === "lost reply") expect(f.calls.at(-1).request).toEqual(f.calls.at(-2).request);
    const sentEdit = f.calls.at(-1).request.commands.at(-1);
    expect(sentEdit.id).toBe(last);
    expect(sentEdit.base[field]).not.toEqual({ commandId: first });
    expect(sentEdit.dependsOn).toEqual([]);
  },
  60_000,
);

it("keeps the original proof for a later queued backlink after a refreshed round trip", async () => {
  const { f, engine, model, selection, target, row, workspaceId, direct, inverse, places, read, relation } = await setup();
  const [C, B, D] = places;
  const page = await f.browser.createPage(workspaceId, "Copy source");
  const first = await direct([C]);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.refresh(selection)).toBe("current");
  await inverse(1, [row.id]);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await inverse(1, []);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.refresh(target)).toBe("current");
  expect(await model.refresh(selection)).toBe("current");
  const sent = f.calls.length;
  f.skew(15_000);
  await inverse(1, [row.id]);
  await PageActions.for(engine).duplicate(page, randomUUID());
  const view = model.openView(selection);
  expect((await view.readRow(row.id)).row.values[relation]).toEqual([C, B]);
  view.close();
  await direct([C, B, D]);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(await read()).toEqual([C, B, D]);
  expect(f.calls.slice(sent).map(({ request }) => request.commands.length)).toEqual([2, 1]);
  expect(f.calls.at(-1).request.commands[0]).toMatchObject({ base: { ["p:" + relation]: { commandId: first } }, dependsOn: [first] });
}, 60_000);

it.each([
  [0, "extension"],
  [30_000, "extension"],
  [30_000, "lost reply"],
  [30_000, "browser race"],
  [30_000, "browser restore"],
  [30_000, "stale draft"],
])(
  "checks an inverse-first offline link before a direct edit (skew %i, %s)",
  async (skew, mode) => {
    const { f, engine, direct, inverse, places, read, relation, route, replica, credentials } = await setup();
    f.skew(skew);
    f.instance.setOffline(true);
    await inverse(0);
    const links = mode === "stale draft" ? [places[1]] : places.slice(0, 2);
    const last = await direct(links);
    f.instance.setOffline(false);
    if (mode.startsWith("browser")) {
      f.beforeSend(async () => {
        ok(await f.browser.patch(route, { values: { [relation]: [places[2]] } }));
        if (mode === "browser restore") ok(await f.browser.patch(route, { values: { [relation]: null } }));
      });
    }
    if (mode === "lost reply") {
      f.dropReply();
      expect(await engine.sync()).toMatchObject({ phase: "retry" });
      await replica.close();
      f.skew(45_000);
      const reopened = await f.open(credentials);
      expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
      expect(f.calls[1]).toEqual(f.calls[0]);
      expect(await reopened.engine.readNotSent()).toEqual([]);
      expect(await read()).toEqual(links);
      return;
    }
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await read()).toEqual(mode === "extension" ? links : mode === "browser race" ? [places[2], places[0]] : [places[0]]);
    expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual(mode === "extension" ? [] : [[last, "conflicted"]]);
    expect(f.calls[0].request.commands[1].payload.exactBases).toBe(true);
  },
  60_000,
);

// Archive issue 380, item 1: the same split chains, started from the related database's side.
it.each(["confirmed", "both confirmed", "lost reply", "duplicate", "command limit"])(
  "continues a relation started from the other side across requests (%s)",
  async (mode) => {
    const { f, engine, model, workspaceId, selection, target, places, sourceRows, twin, kinds, relation } = await setup();
    const [A, B, C] = sourceRows;
    const place = places[0];
    const page = mode === "duplicate" && (await f.browser.createPage(workspaceId, "Copy source"));
    if (page) expect(await engine.sync()).toEqual({ phase: "idle" });
    const sent = f.calls.length;
    const first = await model.setCells(target, place, { [twin]: [A] });
    if (mode === "confirmed" || mode === "both confirmed") expect(await engine.sync()).toEqual({ phase: "idle" });
    if (mode === "lost reply") {
      f.dropReply();
      expect(await engine.sync()).toMatchObject({ phase: "retry" });
    }
    // The fillers sit inside the chain, so the 50-command limit has to split it.
    if (mode === "command limit") for (let i = 1; i <= 48; i++) await model.setCells(selection, C, { [kinds.number[0].id]: i });
    await model.setCells(selection, B, { [relation]: [place] });
    if (page) await PageActions.for(engine).duplicate(page, randomUUID());
    if (mode === "both confirmed") expect(await engine.sync()).toEqual({ phase: "idle" });
    const view = model.openView(target);
    const visible = (await view.readRow(place)).row.values[twin];
    view.close();
    expect(visible).toEqual([A, B]);
    const last = await model.setCells(target, place, { [twin]: [...visible, C] });
    f.skew(15_000);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await engine.readNotSent()).toEqual([]);
    expect(ok(await f.browser.get("/api/databases/" + target.databaseId + "/rows/" + place)).row.values[twin]).toEqual(sourceRows);
    for (const id of sourceRows)
      expect(ok(await f.browser.get("/api/databases/" + selection.databaseId + "/rows/" + id)).row.values[relation]).toEqual([place]);
    const commands = f.calls.slice(sent).flatMap(({ request }) => request.commands);
    expect(commands.at(-1)).toMatchObject({ id: last, base: { ["p:" + twin]: { commandId: first } } });
    if (mode === "command limit") expect(f.calls.slice(sent).map(({ request }) => request.commands.length)).toEqual([50, 1]);
    if (page) expect(f.calls.slice(sent).map(({ request }) => request.commands.length)).toEqual([3, 1]);
  },
  60_000,
);
