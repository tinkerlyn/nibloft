import { afterEach, expect, it } from "vitest";
import { cells, follow, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const cell = async ({ f, route, kinds }) => ok(await f.browser.get(route)).row.values[kinds.number[0].id];

it.each([true, false])("uses a visible conflict's current value as the next base (another browser edit: %s)", async (again) => {
  const s = await cells(cleanup);
  const { f, model, engine, selection, route, row, kinds } = s;
  const key = kinds.number[0].id;
  ok(await f.browser.patch(route, { values: { [key]: 5 } }));
  f.skew(30_000);
  const first = await model.setCells(selection, row.id, { [key]: 2 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  if (again) ok(await f.browser.patch(route, { values: { [key]: 7 } }));
  const second = await model.setCells(selection, row.id, { [key]: 3 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await cell(s)).toBe(again ? 7 : 3);
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual(
    again
      ? [
          [first, "conflicted"],
          [second, "conflicted"],
        ]
      : [[first, "conflicted"]],
  );
});

it("holds an edit when a second iPad changes the field after the first iPad sees its receipt", async () => {
  const s = await cells(cleanup);
  const { f, model, engine, selection, row, kinds } = s;
  const key = kinds.number[0].id;
  await model.setCells(selection, row.id, { [key]: 2 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const other = await f.secondDevice();
  expect(await other.engine.sync()).toEqual({ phase: "idle" });
  await follow(other.model, selection);
  f.skew(10_000);
  await other.model.setCells(selection, row.id, { [key]: 5 });
  expect(await other.engine.sync()).toEqual({ phase: "idle" });
  f.skew(30_000);
  const id = await model.setCells(selection, row.id, { [key]: 3 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await cell(s)).toBe(5);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id }, reason: "conflicted" }]);
});

it("compares mixed receipt and frame bases field by field and leaves a multi-cell edit unapplied", async () => {
  const s = await cells(cleanup, { all: true });
  const { f, model, engine, selection, route, row, kinds } = s;
  const key = kinds.number[0].id;
  const text = kinds.text[0].id;
  const first = await model.setCells(selection, row.id, { [key]: 2 });
  f.dropReply();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  ok(await f.browser.patch(route, { values: { [key]: 5 } }));
  f.skew(30_000);
  const second = await model.setCells(selection, row.id, { [key]: 3, [text]: "second" });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toMatchObject([
    {
      command: { id: second },
      reason: "conflicted",
      outcome: { current: { fields: { ["p:" + key]: { value: 5 } } } },
    },
  ]);
  expect(Object.keys((await engine.readNotSent())[0].outcome.current.fields)).toEqual(["p:" + key]);
  expect(f.calls.flatMap(({ request }) => request.commands.map(({ id }) => id))).toEqual([first, first]);
  expect(ok(await f.browser.get(route)).row.values[text] ?? null).toBeNull();
});

it.each(["receipt observed", "reply lost"])("preserves the server edit across a restore with the first %s", async (mode) => {
  const s = await cells(cleanup);
  const { f, model, engine, selection, route, row, kinds } = s;
  const key = kinds.number[0].id;
  await model.setCells(selection, row.id, { [key]: 2 });
  if (mode === "reply lost") f.dropReply();
  expect((await engine.sync()).phase).toBe(mode === "reply lost" ? "retry" : "idle");
  ok(await f.browser.patch(route, { values: { [key]: 5 } }));
  f.skew(30_000);
  const second = await model.setCells(selection, row.id, { [key]: 3 });
  f.rotate();
  await engine.sync();
  expect(await cell(s)).toBe(5);
  expect(f.calls.flatMap(({ request }) => request.commands.map(({ id }) => id))).not.toContain(second);
});

it("uses the creation's signed receipt without a row frame after an offline row is created", async () => {
  const { f, engine, replica, model, db, selection, kinds } = await cells(cleanup);
  const id = "913fb5fa-2791-4bb3-9eb3-6050a8a980de";
  const key = kinds.number[0].id;
  await model.createRow(selection, { id, title: "Offline row", values: { [key]: 1 } });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const edit = await model.setCells(selection, id, { [key]: 2 });
  const [stored] = await replica.read("SELECT effect, command FROM sync_outbox WHERE id = ?", [edit]);
  expect(JSON.parse(stored.effect)).not.toHaveProperty("rowBase");
  expect(JSON.parse(stored.command)).toMatchObject({ base: { ["p:" + key]: expect.any(String) }, dependsOn: [] });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(ok(await f.browser.get(db + "/rows/" + id)).row.values[key]).toBe(2);
});

it("preserves a browser change after the first row edit was refused by the lock", async () => {
  const s = await cells(cleanup);
  const { f, engine, model, route, selection, row, kinds } = s;
  const key = kinds.number[0].id;
  ok(await f.browser.patch("/api/pages/" + row.id, { locked: true }));
  const first = await model.setCells(selection, row.id, { [key]: 2 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  ok(await f.browser.patch("/api/pages/" + row.id, { locked: false }));
  ok(await f.browser.patch(route, { values: { [key]: 5 } }));
  f.skew(30_000);
  const second = await model.setCells(selection, row.id, { [key]: 3 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await cell(s)).toBe(5);
  expect((await engine.readNotSent()).map(({ command, reason }) => [command.id, reason])).toEqual([
    [first, "locked"],
    [second, "conflicted"],
  ]);
});

it("requires a fresh projection after signing in again before another offline edit", async () => {
  const s = await cells(cleanup);
  const { f, engine, model, route, selection, row, kinds, credentials, transport } = s;
  const key = kinds.number[0].id;
  await model.setCells(selection, row.id, { [key]: 2 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const oldSession = await transport.session();
  await credentials.signIn();
  expect(await transport.session()).not.toBe(oldSession);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  f.instance.setOffline(true);
  ok(await f.browser.patch(route, { values: { [key]: 5 } }));
  await expect(model.setCells(selection, row.id, { [key]: 3 })).rejects.toThrow("unavailable offline");
  expect(await cell(s)).toBe(5);
  f.instance.setOffline(false);
  expect(await model.refresh(selection)).toBe("current");
  await model.setCells(selection, row.id, { [key]: 6 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await cell(s)).toBe(6);
});
