import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { reviewCellReplacement } from "../../src/database/notSent";
import { emptyTree, indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { PageActions } from "../../src/page-actions/edits";
import { cells, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function setup() {
  const account = await cells(cleanup, { all: true });
  const { f, row, route, selection, model, kinds } = account;
  const edit = (values) => model.setCells(selection, row.id, values);
  const browser = async (values) => ok(await f.browser.patch(route, { values }));
  const read = async () => ok(await f.browser.get(route)).row.values;
  return { ...account, edit, browser, read, relation: kinds.relation[0].id, number: kinds.number[0].id, text: kinds.text[0].id };
}

it.each([false, true])(
  "checks a skipped number and a written relation after a split, replay and restart (browser race %s)",
  async (race) => {
    const { f, engine, replica, credentials, workspaceId, model, row, target, places, twin, edit, browser, read, relation, number } = await setup();
    const page = await f.browser.createPage(workspaceId, "Copy source");
    expect(await engine.sync()).toEqual({ phase: "idle" });
    f.skew(15_000);
    const first = await edit({ [relation]: [places[0]], [number]: 7 });
    await model.setCells(target, places[1], { [twin]: [row.id] });
    await PageActions.for(engine).duplicate(page, randomUUID());
    const last = await edit({ [relation]: places, [number]: 8 });
    await browser({ [number]: 7 });
    const revision = (await engine.revisions(row.id)).target.fields["p:" + number].revision;
    f.dropReply();
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    expect(f.calls[0].request.commands.map(({ type }) => type)).toEqual(["row.setCells", "row.setCells", "page.duplicate"]);
    const [partial] = f.calls[0].request.commands;
    expect(partial.payload.values).toEqual({ [relation]: [places[0]] });
    expect(partial.payload.exactBases).toBe(true);
    await replica.close();
    f.skew(30_000);
    const reopened = await f.open(credentials);
    if (race) f.onReply(() => f.beforeSend(() => browser({ [number]: 9 })));
    expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
    expect(f.calls[1]).toEqual(f.calls[0]);
    const [wire] = f.calls[2].request.commands;
    expect(wire.dependsOn).toEqual([first]);
    expect(wire.base).toEqual({ ["p:" + relation]: { commandId: first }, ["p:" + number]: revision });
    expect(wire.payload.exactBases).toBe(true);
    expect((await reopened.engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual(race ? [[last, "conflicted"]] : []);
    expect(await read()).toMatchObject({ [relation]: race ? places.slice(0, 2) : places, [number]: race ? 9 : 8 });
  },
  60_000,
);

it("retires a superseded relation from a failed partial edit and replays its replacement after restart", async () => {
  const { f, engine, replica, credentials, edit, browser, read, places, relation, number, text } = await setup();
  f.skew(15_000);
  const first = await edit({ [relation]: [places[0]], [number]: 7, [text]: "keep" });
  const last = await edit({ [relation]: [places[1]], [number]: 7 });
  await browser({ [number]: 7 });
  f.beforeSend(() => browser({ [relation]: [places[2]] }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const held = await engine.readNotSent();
  expect(held.map(({ command, reason }) => [command.id, reason])).toEqual([
    [first, "conflicted"],
    [last, "dependency_failed"],
  ]);
  const attempt = async () => replica.read("SELECT wire_command, receipt FROM sync_outbox WHERE id = ?", [first]);
  const original = await attempt();
  const review = await reviewCellReplacement(engine, held[1]);
  const replacement = await review.replace();
  expect(await attempt()).toEqual(original);
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
  const [wire] = f.calls.at(-1).request.commands;
  expect(wire.id).toBe(replacement);
  expect(wire.payload.values).toEqual({ [relation]: [places[1]] });
  expect(wire.payload.exactBases).toBe(true);
  await replica.close();
  f.skew(30_000);
  const reopened = await f.open(credentials);
  expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.at(-1)).toEqual(f.calls.at(-2));
  const remaining = await reopened.engine.readNotSent();
  expect(remaining).toHaveLength(1);
  expect(remaining[0].command.payload.values).toEqual({ [text]: "keep" });
  const [stored] = await reopened.replica.read("SELECT effect FROM sync_outbox WHERE id = ?", [first]);
  expect(JSON.parse(stored.effect).twinProperties).toEqual({});
  const retry = await reviewCellReplacement(reopened.engine, remaining[0]);
  await retry.replace();
  expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.at(-1).request.commands[0].payload.values).toEqual({ [text]: "keep" });
  expect(await read()).toMatchObject({ [relation]: [places[1]], [number]: 7, [text]: "keep" });
}, 60_000);

it("protects a skipped relation observed from an acknowledged partial edit when a browser races the next write", async () => {
  const { f, engine, edit, browser, read, places, relation, number } = await setup();
  await edit({ [relation]: [places[0]], [number]: 7 });
  await browser({ [relation]: [places[0]] });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls[0].request.commands[0].payload.values).toEqual({ [number]: 7 });
  f.skew(30_000);
  const last = await edit({ [relation]: places });
  f.beforeSend(() => browser({ [relation]: [places[2]] }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await read()).toMatchObject({ [relation]: [places[2]], [number]: 7 });
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: last }, reason: "conflicted" }]);
  expect(f.calls[1].request.commands[0].payload.exactBases).toBe(true);
}, 60_000);

it.each([false, true])(
  "keeps the signed base for an acknowledged skipped cell after compaction (capability withdrawn %s)",
  async (downgrade) => {
    const { f, engine, replica, credentials, model, selection, row, edit, browser, read, places, relation, number } = await setup();
    const first = await edit({ [relation]: [places[0]], [number]: 7 });
    await browser({ [number]: 7 });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const revision = (await engine.revisions(row.id)).target.fields["p:" + number].revision;
    f.skew(30_000);
    const last = await edit({ [number]: 8 });
    expect(await model.refresh(selection)).toBe("current");
    await replica.write(function* (tx) {
      yield* tx.run({ table: "sync_command_proofs" }, "UPDATE sync_command_proofs SET expires_at = 0 WHERE id = ?", [first]);
    });
    await replica.close();
    const reopened = await f.open(credentials);
    if (downgrade) reopened.transport.supportsExactCellBases = () => false;
    else f.beforeSend(() => browser({ [number]: 9 }));
    expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
    expect(await reopened.engine.readNotSent()).toMatchObject([{ command: { id: last }, reason: downgrade ? "edit_base_requires_review" : "conflicted" }]);
    expect(await read()).toMatchObject({ [relation]: [places[0]], [number]: downgrade ? 7 : 9 });
    if (downgrade) expect(f.calls).toHaveLength(1);
    else expect(f.calls[1].request.commands).toMatchObject([{ dependsOn: [], base: { ["p:" + number]: revision }, payload: { exactBases: true } }]);
  },
  60_000,
);

it("holds an entire mixed draft across a reciprocal split when neither exact check is advertised", async () => {
  const { f, engine, transport, selection, target, row, twin, model, edit, browser, read, places, relation, number } = await setup();
  await edit({ [relation]: [places[0]] });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.refresh(selection)).toBe("current");
  transport.supportsExactCellDependencies = () => false;
  transport.supportsExactCellBases = () => false;
  f.skew(30_000);
  const inverse = await model.setCells(target, places[1], { [twin]: [row.id] });
  const values = { [relation]: [places[0], places[2]], [number]: 7 };
  const last = await edit(values);
  await browser({ [number]: 7 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toMatchObject([
    { command: { id: inverse }, reason: "edit_base_requires_review" },
    { command: { id: last, payload: { values } }, reason: "conflicted" },
  ]);
  expect(f.calls).toHaveLength(1);
  expect(await read()).toMatchObject({ [relation]: [places[0]], [number]: 7 });
}, 60_000);

it("protects a refreshed relation after rebinding a projection hint to a newer signed base", async () => {
  const { f, engine, model, selection, edit, browser, read, places, relation } = await setup();
  const link = { [relation]: [places[0]] };
  await edit(link);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.refresh(selection)).toBe("current");
  await browser({ [relation]: places.slice(0, 2) });
  await browser(link);
  f.skew(30_000);
  const last = await edit({ [relation]: places });
  f.beforeSend(() => browser({ [relation]: [places[2]] }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls[1].request.commands).toMatchObject([{ base: { ["p:" + relation]: expect.any(String) }, payload: { exactBases: true } }]);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: last }, reason: "conflicted" }]);
  expect(await read()).toMatchObject({ [relation]: [places[2]] });
}, 60_000);

it.each([
  ["race", false],
  ["race", true],
  ["unchanged", false],
  ["unchanged", true],
  ["older server", true],
])(
  "protects a signed relation after signing in again (%s, restart %s)",
  async (mode, restart) => {
    const s = await setup();
    const { f, replica, credentials, model, selection, edit, browser, read, places, relation } = s;
    await edit({ [relation]: [places[0]] });
    expect(await s.engine.sync()).toEqual({ phase: "idle" });
    expect(await model.refresh(selection)).toBe("current");
    f.skew(30_000);
    f.instance.setOffline(true);
    const values = { [relation]: places.slice(0, 2) };
    const id = await edit(values);
    f.instance.setOffline(false);
    if (restart) await replica.close();
    await credentials.signIn();
    const { engine, transport } = restart ? await f.open(credentials) : s;
    if (mode === "older server") transport.supportsExactCellBases = () => false;
    if (mode === "race") f.beforeSend(() => browser({ [relation]: [places[2]] }));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await read()).toMatchObject({ [relation]: mode === "race" ? [places[2]] : mode === "unchanged" ? values[relation] : [places[0]] });
    const held = await engine.readNotSent();
    if (mode === "unchanged") expect(held).toEqual([]);
    else expect(held).toMatchObject([{ command: { id, payload: { values } }, reason: mode === "race" ? "conflicted" : "edit_base_requires_review" }]);
    if (mode === "older server") expect(f.calls).toHaveLength(1);
    else expect(f.calls[1].request.commands).toMatchObject([{ base: { ["p:" + relation]: expect.any(String) }, payload: { values, exactBases: true } }]);
  },
  60_000,
);

it.each([false, true])(
  "retires creation metadata only when the related cell is superseded (keep link %s)",
  async (keepLink) => {
    const { f, engine, replica, model, selection, row, target, edit, browser, read, places, relation, text } = await setup();
    const created = randomUUID();
    const first = await model.setCells(
      selection,
      row.id,
      { [relation]: [created], [text]: "keep" },
      { checkAdvancedChoices: true, relatedRows: { propertyId: relation, rows: [{ id: created, title: "Created once" }] } },
    );
    const last = await edit(keepLink ? { [text]: "replace" } : { [relation]: [places[1]] });
    f.beforeSend(() => browser({ [relation]: [places[0]] }));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const attempt = () => replica.read("SELECT wire_command, receipt FROM sync_outbox WHERE id = ?", [first]);
    const original = await attempt();
    expect(JSON.parse(original[0].receipt).outcome).toBe("conflicted");
    const held = await engine.readNotSent();
    expect(held).toMatchObject([{ command: { id: first }, relatedRowCreated: true }, { command: { id: last } }]);
    const dependencies = held[0].command.dependsOn;
    expect(dependencies).toHaveLength(1);
    const review = await reviewCellReplacement(engine, held[1]);
    await review.replace();
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await attempt()).toEqual(original);
    const [remaining] = await engine.readNotSent();
    expect(remaining.command.payload.values).toEqual(keepLink ? { [relation]: [created] } : { [text]: "keep" });
    expect(remaining.command.dependsOn).toEqual(keepLink ? dependencies : []);
    expect(remaining.relatedRowCreated).toBe(keepLink ? true : undefined);
    const [stored] = await replica.read("SELECT effect FROM sync_outbox WHERE id = ?", [first]);
    expect(JSON.parse(stored.effect).relatedRowCreates).toEqual(keepLink ? dependencies : undefined);
    expect(ok(await f.browser.get("/api/databases/" + target.databaseId + "/rows/" + created)).row.title).toBe("Created once");
    expect(await read()).toMatchObject(keepLink ? { [text]: "replace" } : { [relation]: [places[1]] });
    expect(f.calls.flatMap(({ request }) => request.commands).filter(({ type }) => type === "row.create")).toHaveLength(1);
  },
  60_000,
);

it("rebinds a previously skipped cell exactly after signing in again", async () => {
  const { f, engine, credentials, edit, browser, read, number, text } = await setup();
  await edit({ [number]: 7, [text]: "first" });
  await browser({ [number]: 7 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls[0].request.commands[0].payload.values).toEqual({ [text]: "first" });
  f.skew(30_000);
  const values = { [number]: 8, [text]: "second" };
  const id = await edit(values);
  await credentials.signIn();
  f.beforeSend(() => browser({ [number]: 9 }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls[1].request.commands[0].payload.exactBases).toBe(true);
  expect(await read()).toMatchObject({ [number]: 9, [text]: "first" });
  expect(await engine.readNotSent()).toMatchObject([{ command: { id, payload: { values } }, reason: "conflicted" }]);
}, 60_000);

it("does not expand a narrowed write with unknown delivery on a new session", async () => {
  const { f, engine, credentials, replica, edit, browser, read, number, text } = await setup();
  const values = { [number]: 7, [text]: "first" };
  const id = await edit(values);
  await browser({ [number]: 7 });
  f.dropRequest();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  const attempt = () => replica.read("SELECT wire_command FROM sync_outbox WHERE id = ?", [id]);
  const original = await attempt();
  expect(JSON.parse(original[0].wire_command).payload.values).toEqual({ [text]: "first" });
  f.skew(30_000);
  await credentials.signIn();
  await browser({ [number]: 9 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await attempt()).toEqual(original);
  expect(f.calls).toEqual([]);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id, payload: { values } }, reason: "delivery_unconfirmed_after_reset" }]);
  expect(await read()).toMatchObject({ [number]: 9 });
}, 60_000);

it("keeps a pending row creation shared by a second relation in the remaining draft", async () => {
  const { f, db, engine, replica, model, selection, row, target, edit, browser, places, relation } = await setup();
  const other = ok(await f.browser.post(db + "/properties", { type: "relation", name: "Other", config: target })).property.id;
  expect(await model.refresh(selection)).toBe("current");
  const shared = randomUUID();
  const create = await model.createRow(target, { id: shared, title: "Shared" });
  const first = await model.setCells(selection, row.id, { [relation]: [shared], [other]: [shared] }, { checkAdvancedChoices: true });
  await edit({ [relation]: [places[1]] });
  await browser({ [relation]: [places[0]] });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.refresh(target)).toBe("current");
  expect(await replica.read("SELECT id FROM sync_outbox WHERE id = ?", [create])).toEqual([]);
  f.skew(31 * 86_400_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await replica.read("SELECT id FROM sync_command_proofs WHERE id = ?", [create])).toEqual([]);
  f.skew(0);
  const held = await engine.readNotSent();
  expect(held[0].command.dependsOn).toEqual([create]);
  const review = await reviewCellReplacement(engine, held[1]);
  await review.replace();
  const [remaining] = await engine.readNotSent();
  expect(remaining.command).toMatchObject({ id: first, dependsOn: [create] });
  expect(remaining.command.payload.values).toEqual({ [other]: [shared] });
}, 60_000);

it("protects a signed receipt from an older app without reciprocal field metadata after sign-in", async () => {
  const { f, engine, replica, credentials, edit, browser, read, places, relation } = await setup();
  await edit({ [relation]: [places[0]] });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  f.skew(30_000);
  const values = { [relation]: places.slice(0, 2) };
  const id = await edit(values);
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET effect = json_remove(effect, '$.twinFields', '$.twinProperties') WHERE id = ?", [id]);
  });
  await replica.close();
  await credentials.signIn();
  const reopened = await f.open(credentials);
  f.beforeSend(() => browser({ [relation]: [places[2]] }));
  expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
  expect(await read()).toMatchObject({ [relation]: [places[2]] });
  expect(await reopened.engine.readNotSent()).toMatchObject([{ command: { id, payload: { values } }, reason: "conflicted" }]);
  expect(f.calls[1].request.commands[0].payload.exactBases).toBe(true);
}, 60_000);

it.each([
  [0, false, "restore"],
  [30_000, true, "restore"],
  [30_000, false, "mixed"],
  [30_000, true, "mixed change"],
  [30_000, true, "pre-upgrade"],
  [30_000, true, "extension"],
  [30_000, true, "later"],
  [30_000, false, "rejected"],
])(
  "checks pending backlinks before adopting a match on sign-in (skew %i, restart %s, %s)",
  async (skew, restart, mode) => {
    const s = await setup();
    const { f, replica, credentials, model, selection, target, row, sourceRows, twin, edit, read, places, relation, number } = s;
    const link = { [relation]: [places[0]], ...(mode.startsWith("mixed") && { [number]: 7 }) };
    const inverse = (rows) => model.setCells(target, places[1], { [twin]: rows });
    const other = sourceRows[1];
    if (mode === "extension") await edit(link);
    else await s.browser(link);
    await inverse([other]);
    expect(await s.engine.sync()).toEqual({ phase: "idle" });
    expect(await model.refresh(selection)).toBe("current");
    expect(await model.refresh(target)).toBe("current");
    f.skew(skew);
    f.instance.setOffline(true);
    if (mode === "later") await edit(link);
    const first = await inverse([other, row.id]);
    const direct = mode === "extension" ? { [relation]: places } : mode === "mixed change" ? { ...link, [number]: 8 } : link;
    const last = mode === "later" ? undefined : await edit(direct);
    f.instance.setOffline(false);
    const route = "/api/databases/" + target.databaseId + "/rows/" + places[1];
    if (mode === "rejected") ok(await f.browser.patch(route, { values: { [twin]: [sourceRows[2]] } }));
    if (mode === "pre-upgrade") {
      await replica.write(function* (tx) {
        yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET effect = json_remove(effect, '$.twinFields', '$.twinProperties')");
      });
    }
    if (restart) await replica.close();
    await credentials.signIn();
    const { engine } = restart ? await f.open(credentials) : s;
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const held = await engine.readNotSent();
    const stored = await read();
    if (mode === "rejected") {
      expect(held).toMatchObject([{ command: { id: first } }]);
      expect(stored).toMatchObject(link);
      return;
    }
    if (mode === "later" || mode === "extension") {
      expect(held).toEqual([]);
      expect(stored[relation]).toEqual(mode === "later" ? places.slice(0, 2) : places);
    } else {
      expect(held).toMatchObject([{ command: { id: last, payload: { values: direct } }, reason: "conflicted" }]);
      expect(stored).toMatchObject({ ...link, [relation]: places.slice(0, 2) });
      expect(ok(await f.browser.get(route)).row.values[twin]).toEqual([other, row.id]);
      expect(f.calls.at(-1).request.commands.at(-1).payload).toMatchObject({ values: direct, exactBases: true });
    }
  },
  60_000,
);

// The d9a6e7a2 model persisted only rowBase for an existing row. A cell
// with an applied receipt kept its signature, a projected cell only its value.
async function queueLegacy({ engine, selection, row, replica }, values) {
  const [prior] = await replica.read(
    "SELECT session, generation, receipt FROM sync_outbox WHERE state = 'applied' AND command->>'$.payload.id' = ? ORDER BY sequence DESC LIMIT 1",
    [row.id],
  );
  const { fields } = JSON.parse(prior.receipt).target;
  const base = {};
  const originals = {};
  for (const key of Object.keys(values)) {
    const field = "p:" + key;
    originals[field] = fields[field] ? fields[field].value : (row.values[key] ?? null);
    if (fields[field]) base[field] = fields[field].revision;
  }
  return engine.enqueue(
    { type: "row.setCells", payload: { ...selection, id: row.id, values }, base, dependsOn: [] },
    { rowBase: { createdAt: Date.parse(row.createdAt), values: originals } },
    { session: prior.session, generation: prior.generation },
  );
}

it.each([
  [0, "receipt"],
  [30_000, "receipt"],
  [30_000, "unchanged"],
  [0, "no proof"],
  [30_000, "no proof"],
  [30_000, "no exact dependencies"],
  [30_000, "clear"],
  [30_000, "mixed"],
])(
  "protects an undispatched d9a6e7a2 draft on an old server after restart (skew %i, %s)",
  async (skew, mode) => {
    const account = await setup();
    const { f, engine, replica, credentials, edit, browser, read, places, relation, number, text } = account;
    const initial = await edit({ [relation]: [places[0]] });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    f.skew(skew);
    const values = { [relation]: mode === "clear" ? null : places.slice(0, 2), ...(mode === "mixed" && { [text]: "keep together" }) };
    const id = await queueLegacy(account, values);
    const safe = await queueLegacy(account, { [number]: 7 });
    const [saved] = await replica.read("SELECT state, wire_command, command, effect FROM sync_outbox WHERE id = ?", [id]);
    expect(saved).toMatchObject({ state: "queued", wire_command: null });
    expect(JSON.parse(saved.effect)).toEqual({ rowBase: { createdAt: Date.parse(account.row.createdAt) } });
    expect(JSON.parse(saved.command).base).toEqual({ ["p:" + relation]: f.calls[0].response.outcomes[0].target.fields["p:" + relation].revision });
    const hasProof = mode === "receipt" || mode === "unchanged";
    if (!hasProof && mode !== "no exact dependencies") {
      await replica.write(function* (tx) {
        yield* tx.run({ table: "sync_command_proofs" }, "UPDATE sync_command_proofs SET expires_at = 0 WHERE id = ?", [initial]);
      });
    }
    await replica.close();
    const next = await f.open(credentials);
    next.transport.supportsExactCellBases = () => false;
    if (mode === "no exact dependencies") next.transport.supportsExactCellDependencies = () => false;
    // The safe edit ensures a POST even when the relation must stay local.
    if (mode !== "unchanged") f.beforeSend(() => browser({ [relation]: [places[2]] }));
    expect(await next.engine.sync()).toEqual({ phase: "idle" });
    const commands = f.calls[1].request.commands;
    expect(commands).toHaveLength(hasProof ? 2 : 1);
    expect(commands.at(-1)).toMatchObject({ id: safe, payload: { values: { [number]: 7 } } });
    expect(commands.every(({ payload }) => !Object.hasOwn(payload, "exactBases"))).toBe(true);
    if (hasProof) expect(commands[0]).toMatchObject({ dependsOn: [initial], base: { ["p:" + relation]: { commandId: initial } } });
    const stored = await read();
    expect(stored).toMatchObject({ [relation]: mode === "unchanged" ? values[relation] : [places[2]], [number]: 7 });
    expect(stored[text] ?? null).toBeNull();
    const held = await next.engine.readNotSent();
    if (mode === "unchanged") expect(held).toEqual([]);
    else expect(held).toMatchObject([{ command: { id, payload: { values } }, reason: hasProof ? "conflicted" : "edit_base_requires_review" }]);
    if (mode === "mixed") {
      const review = await reviewCellReplacement(next.engine, held[0]);
      expect(review.values["p:" + relation]).toMatchObject({ current: [places[2]], intent: values[relation] });
      next.transport.supportsExactCellBases = () => true;
      await review.replace();
      expect(await next.engine.sync()).toEqual({ phase: "idle" });
      expect(f.calls.at(-1).request.commands[0].payload).toMatchObject({ values, exactBases: true });
      expect(await read()).toMatchObject(values);
      expect(await next.engine.readNotSent()).toEqual([]);
    }
  },
  60_000,
);

it("holds a projected two-way clear while allowing known nonrelation arrays and clears on the same row", async () => {
  const { f, engine, transport, selection, model, edit, browser, read, places, relation, kinds, number } = await setup();
  const tag = kinds.multi[0].id;
  await browser({ [relation]: [places[0]], [number]: 9 });
  expect(await model.refresh(selection)).toBe("current");
  const clear = await edit({ [relation]: null });
  const safe = await edit({ [tag]: ["a"], [number]: null });
  transport.supportsExactCellBases = () => false;
  f.beforeSend(() => browser({ [relation]: [places[2]] }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls[0].request.commands.map(({ id }) => id)).toEqual([safe]);
  expect(f.calls[0].request.commands[0].payload.exactBases).toBeUndefined();
  expect(await engine.readNotSent()).toMatchObject([{ command: { id: clear }, reason: "edit_base_requires_review" }]);
  const stored = await read();
  expect(stored).toMatchObject({ [relation]: [places[2]], [tag]: ["a"] });
  expect(stored[number] ?? null).toBeNull();
}, 60_000);

it("adopts an already matching relation on an older server without writing it again", async () => {
  const { f, engine, transport, selection, model, edit, browser, places, relation } = await setup();
  const values = { [relation]: [places[0]] };
  await browser(values);
  expect(await model.refresh(selection)).toBe("current");
  transport.supportsExactCellBases = () => false;
  await edit(values);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls).toEqual([]);
  expect(await engine.readNotSent()).toEqual([]);
}, 60_000);

it.each(["dropped request", "lost reply", "unchanged", "old server", "never dispatched"])(
  "recovers a pre-upgrade relation envelope after restart (%s)",
  async (mode) => {
    const account = await setup();
    const { f, engine, replica, transport, credentials, edit, browser, read, places, relation } = account;
    await edit({ [relation]: [places[0]] });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    f.skew(30_000);
    const values = { [relation]: places.slice(0, 2) };
    const id = await queueLegacy(account, values);
    if (mode !== "never dispatched") {
      // d9a6e7a2 froze this signed command unchanged, before attempting the POST.
      await replica.write(function* (tx) {
        yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'sent', wire_command = command WHERE id = ?", [id]);
      });
    }
    const [saved] = await replica.read("SELECT wire_command FROM sync_outbox WHERE id = ?", [id]);
    const wire = JSON.parse(saved.wire_command);
    if (mode === "never dispatched") expect(wire).toBeNull();
    else {
      expect(wire).toMatchObject({ id, base: { ["p:" + relation]: expect.any(String) }, payload: { values } });
      expect(wire.payload.exactBases).toBeUndefined();
      if (mode === "lost reply") {
        const { generation, session } = await engine.revisions(account.row.id);
        await transport.commands({ incarnation: generation, commands: [wire] }, session);
      }
    }
    await replica.close();
    const newer = { [relation]: [places[2]] };
    if (mode !== "unchanged") await browser(newer);
    const reopened = await f.open(credentials);
    if (mode === "old server") reopened.transport.supportsExactCellBases = () => false;
    expect(await reopened.engine.sync()).toEqual({ phase: "idle" });
    expect(await read()).toMatchObject(mode === "unchanged" ? values : newer);
    const held = await reopened.engine.readNotSent();
    if (mode === "lost reply" || mode === "unchanged") {
      expect(held).toEqual([]);
      expect(f.calls.at(-1).response.outcomes[0].outcome).toBe("applied");
      if (mode === "lost reply") expect(f.calls[2]).toEqual(f.calls[1]);
    } else {
      expect(held).toMatchObject([{ command: { id, payload: { values } }, reason: mode === "old server" ? "edit_base_requires_review" : "conflicted" }]);
    }
    if (mode === "old server" || mode === "never dispatched") expect(f.calls).toHaveLength(1);
    else expect(f.calls.at(-1).request.commands).toEqual([wire]);
  },
  60_000,
);

it.each([false, true])(
  "retires a superseded creation after proof expiry with an unrelated multi-select still held (legacy %s)",
  async (legacy) => {
    const { f, db, engine, replica, model, selection, row, target, edit, browser, places, relation, kinds } = await setup();
    const created = randomUUID();
    // A UUID-valued tag also looks like a row link. New drafts know the create's target.
    const option = legacy ? "a" : randomUUID();
    const tag = legacy
      ? kinds.multi[0].id
      : ok(
          await f.browser.post(db + "/properties", {
            type: "multi_select",
            name: "Labels",
            config: { options: [{ id: option, name: "Keep", color: "gray" }] },
          }),
        ).property.id;
    expect(await model.refresh(selection)).toBe("current");
    const tags = { [tag]: [option] };
    const standalone = randomUUID();
    const separate = legacy ? undefined : await model.createRow(target, { id: standalone, title: "Separate" });
    const first = await model.setCells(
      selection,
      row.id,
      { [relation]: separate ? [standalone, created] : [created], ...tags },
      { checkAdvancedChoices: true, relatedRows: { propertyId: relation, rows: [{ id: created, title: "Keep me" }] } },
    );
    await edit({ [relation]: [places[1]] });
    f.beforeSend(() => browser({ [relation]: [places[0]] }));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const held = await engine.readNotSent();
    expect(held[0].relatedRowCreated).toBe(true);
    const dependencies = held[0].command.dependsOn;
    expect(dependencies).toHaveLength(legacy ? 1 : 2);
    if (separate) expect(dependencies).toContain(separate);
    const attempt = () => replica.read("SELECT wire_command, receipt FROM sync_outbox WHERE id = ?", [first]);
    const original = await attempt();
    expect(await model.refresh(target)).toBe("current");
    f.skew(31 * 86_400_000);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    for (const create of dependencies) {
      expect(await replica.read("SELECT id FROM sync_outbox WHERE id = ? UNION SELECT id FROM sync_command_proofs WHERE id = ?", [create, create])).toEqual([]);
    }
    f.skew(0);
    if (legacy) {
      await replica.write(function* (tx) {
        yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET effect = json_remove(effect, '$.relatedRowTargets') WHERE id = ?", [first]);
      });
    }
    await (await reviewCellReplacement(engine, held[1])).replace();
    const [remaining] = await engine.readNotSent();
    expect(remaining.command.payload.values).toEqual(tags);
    expect(remaining.command.dependsOn).toEqual([]);
    expect(remaining.relatedRowCreated).toBeUndefined();
    const [stored] = await replica.read("SELECT effect FROM sync_outbox WHERE id = ?", [first]);
    expect(JSON.parse(stored.effect).relatedRowCreates).toBeUndefined();
    expect(JSON.parse(stored.effect).relatedRowTargets).toBeUndefined();
    expect(await attempt()).toEqual(original);
    expect(ok(await f.browser.get("/api/databases/" + target.databaseId + "/rows/" + created)).row.title).toBe("Keep me");
  },
  60_000,
);

it.each(["dropped request", "lost reply", "clear", "during planning", "cached dropped request", "cached lost reply", "cached failed discovery"])(
  "holds a frozen exact request across a downgrade and recovers after upgrade (%s)",
  async (mode) => {
    const account = await setup();
    const { f, engine, replica, credentials, edit, browser, read, places, relation, number, model, selection } = account;
    if (mode === "clear") {
      await browser({ [relation]: [places[0]] });
      expect(await model.refresh(selection)).toBe("current");
    }
    f.skew(30_000);
    const values = { [relation]: mode === "clear" ? null : [places[1]] };
    const id = await edit(values);
    const applied = mode.endsWith("lost reply");
    if (applied) f.dropReply();
    else f.dropRequest();
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    const attempt = (db) => db.read("SELECT command, wire_command, receipt, effect, base_values FROM sync_outbox WHERE id = ?", [id]);
    const original = await attempt(replica);
    const wire = JSON.parse(original[0].wire_command);
    expect(wire.payload).toMatchObject({ values, exactBases: true });
    const sent = f.calls.length;
    const saved = f.calls.at(-1);
    const cached = mode.startsWith("cached");
    if (cached) {
      f.skew(40_000);
      f.advertiseExactBases(false);
    }
    const scalar = await edit({ [number]: 7 });
    if (!cached) await replica.close();
    const newer = { [relation]: [places[2]] };
    await browser(newer);
    const old = cached ? account : await f.open(credentials);
    const downgrade = async () => {
      f.advertiseExactBases(false);
      await credentials.client.checkServerProfile(credentials.identity);
      expect(old.transport.supportsExactCellBases()).toBe(false);
    };
    if (cached) {
      expect(old.transport.supportsExactCellBases()).toBe(true);
      if (mode === "cached failed discovery") {
        const check = credentials.client.checkServerProfile.bind(credentials.client);
        credentials.client.checkServerProfile = async () => {
          credentials.client.checkServerProfile = check;
          throw new ConnectionError("timeout");
        };
      }
    } else if (mode === "during planning") {
      // The first base the pass reads, one row at a time or batched, triggers the downgrade.
      const { revisions, revisionsBatch } = old.transport;
      let planned = false;
      const plan = async () => {
        if (planned) return;
        planned = true;
        old.transport.revisions = revisions;
        old.transport.revisionsBatch = revisionsBatch;
        await downgrade();
      };
      old.transport.revisions = async (...args) => (await plan(), revisions(...args));
      old.transport.revisionsBatch = async (...args) => (await plan(), revisionsBatch(...args));
    } else await downgrade();
    expect(await old.engine.sync()).toEqual({ phase: "idle" });
    expect(await old.engine.sync()).toEqual({ phase: "idle" });
    const rejected = cached ? 1 : 0;
    if (cached) {
      expect(f.calls[sent].response).toMatchObject({ error: "invalid_input" });
      expect(f.calls[sent].request.commands).toEqual([wire, expect.objectContaining({ id: scalar })]);
      expect(old.transport.supportsExactCellBases()).toBe(false);
    }
    expect(f.calls.slice(sent + rejected).flatMap(({ request }) => request.commands.map((command) => command.id))).toEqual([scalar]);
    expect(await attempt(old.replica)).toEqual(original);
    expect(await read()).toMatchObject({ ...newer, [number]: 7 });
    const held = await old.engine.readNotSent();
    expect(held).toMatchObject([{ command: { id, payload: { values } }, reason: "exact_cell_bases_unavailable" }]);
    expect(describeNotSent(held[0], indexCatalog(emptyTree), (key) => key)).toMatchObject({
      canRetry: true,
      canReplaceCell: false,
      message: "mobileDatabase.retryAfterUpdate",
    });
    await expect(old.engine.resubmitNotSent(id)).rejects.toMatchObject({ code: "update_server" });
    expect(await attempt(old.replica)).toEqual(original);
    await old.replica.close();
    f.advertiseExactBases(true);
    const back = await f.open(credentials);
    if (applied || cached) {
      expect(await back.engine.readNotSent()).toEqual([]);
      await back.engine.refreshSpaceCatalog(true);
      expect(await back.engine.resubmitNotSent(id)).toBe(id);
    } else await credentials.client.checkServerProfile(credentials.identity);
    expect(back.transport.supportsExactCellBases()).toBe(true);
    expect(await back.engine.sync()).toEqual({ phase: "idle" });
    expect(f.calls).toHaveLength(sent + rejected + 2);
    expect(JSON.stringify(f.calls.at(-1).request.commands)).toBe("[" + original[0].wire_command + "]");
    expect(await read()).toMatchObject({ ...newer, [number]: 7 });
    if (applied) {
      expect(f.calls.at(-1)).toEqual(saved);
      expect(await back.engine.readNotSent()).toEqual([]);
    } else {
      const conflicts = await back.engine.readNotSent();
      expect(conflicts).toMatchObject([{ command: { id }, reason: "conflicted" }]);
      const review = await reviewCellReplacement(back.engine, conflicts[0]);
      expect(review.values["p:" + relation]).toMatchObject({ current: newer[relation], intent: values[relation] });
      await review.replace();
      expect(await back.engine.sync()).toEqual({ phase: "idle" });
      expect(f.calls.at(-1).request.commands[0].payload).toMatchObject({ values, exactBases: true });
      expect(await back.engine.readNotSent()).toEqual([]);
    }
  },
  60_000,
);

it("keeps a genuine invalid_input terminal when fresh discovery confirms exact bases", async () => {
  const { f, engine, edit, places, relation, transport } = await setup();
  const id = await edit({ [relation]: [places[1]] });
  f.beforeSend(({ commands }) => {
    expect(commands).toMatchObject([{ id, payload: { exactBases: true } }]);
    throw new ConnectionError("api_error", { status: 400, serverCode: "invalid_input" });
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(transport.supportsExactCellBases()).toBe(true);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toMatchObject([{ command: { id }, reason: "invalid_input" }]);
  expect(f.calls).toEqual([]);
}, 60_000);

it("retains a clock-skew refusal and the frozen request when exact bases disappear", async () => {
  const { f, engine, replica, credentials, edit, browser, read, places, relation } = await setup();
  f.skew(10 * 60_000);
  const id = await edit({ [relation]: [places[1]] });
  expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "receipt_deferred" });
  const saved = (db) => db.read("SELECT wire_command, receipt FROM sync_outbox WHERE id = ?", [id]);
  const attempt = await saved(replica);
  expect(JSON.parse(attempt[0].wire_command).payload.exactBases).toBe(true);
  expect(JSON.parse(attempt[0].receipt)).toMatchObject({ outcome: "refused", reason: "clock_skew" });
  await replica.close();
  f.skew(0);
  await browser({ [relation]: [places[2]] });
  f.advertiseExactBases(false);
  await credentials.client.checkServerProfile(credentials.identity);
  const old = await f.open(credentials);
  expect(await old.engine.sync()).toEqual({ phase: "idle" });
  expect(await saved(old.replica)).toEqual(attempt);
  expect(f.calls).toHaveLength(1);
  const [held] = await old.engine.readNotSent();
  expect(held).toMatchObject({ command: { id }, reason: "edit_base_requires_review" });
  expect(describeNotSent(held, indexCatalog(emptyTree), (key) => key)).toMatchObject({ canRetry: true, canReplaceCell: true });
  expect(await read()).toMatchObject({ [relation]: [places[2]] });
}, 60_000);
