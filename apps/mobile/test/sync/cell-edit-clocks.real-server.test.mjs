import { afterEach, expect, it, vi } from "vitest";
import { cells, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

it.each([-300_000, 0, 300_000])("sends twenty online and twenty offline edits with device skew of %i ms", async (skew) => {
  const { f, engine, model, route, selection, row, kinds } = await cells(cleanup);
  const number = kinds.number[0].id;
  const wallTime = Date.now.bind(Date);
  let elapsed = 0;
  vi.spyOn(Date, "now").mockImplementation(() => wallTime() + elapsed);
  f.skew(skew);
  for (let value = 1; value <= 20; value++) {
    // Keep requests in separate server rate-limit windows without changing device skew.
    if (value % 5 === 1) elapsed += 61_000;
    await model.setCells(selection, row.id, { [number]: value });
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await engine.readNotSent()).toEqual([]);
    expect(ok(await f.browser.get(route)).row.values[number]).toBe(value);
    if (value % 2 === 0) expect(await model.refresh(selection)).toBe("current");
  }
  f.instance.setOffline(true);
  for (let value = 21; value <= 40; value++) await model.setCells(selection, row.id, { [number]: value });
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.readWriteFailures(selection)).toEqual([]);
  expect(f.calls.at(-1).response.outcomes.map(({ outcome }) => outcome)).toEqual(Array(20).fill("applied"));
  expect(ok(await f.browser.get(route)).row.values[number]).toBe(40);
});

it.each([-300_000, -1_000, 0, 1_000, 300_000])("edits again after refreshing at %i ms of device skew", async (skew) => {
  const { f, engine, model, route, selection, row, kinds } = await cells(cleanup);
  const key = kinds.number[0].id;
  f.skew(skew);
  await model.setCells(selection, row.id, { [key]: 1 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.refresh(selection)).toBe("current");
  await model.setCells(selection, row.id, { [key]: 2 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.readWriteFailures(selection)).toEqual([]);
  expect(ok(await f.browser.get(route)).row.values[key]).toBe(2);
});

it("uses normalized receipt values and accepts independent browser edits to the same row", async () => {
  const { f, engine, model, route, selection, row, kinds } = await cells(cleanup, { all: true });
  const text = kinds.text[0].id;
  const number = kinds.number[0].id;
  f.skew(30_000);
  await model.setCells(selection, row.id, { [text]: "  padded  ", [number]: 2 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  ok(await f.browser.patch(route, { title: "Renamed in the browser" }));
  await model.setCells(selection, row.id, { [text]: "after", [number]: 4 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.readWriteFailures(selection)).toEqual([]);
  expect(ok(await f.browser.get(route)).row).toMatchObject({ title: "Renamed in the browser", values: { [text]: "after", [number]: 4 } });
});

it("adopts another device's equal value with an advanced field clock without resending the edit", async () => {
  const { f, engine, model, route, selection, row, kinds } = await cells(cleanup);
  const number = kinds.number[0].id;
  await model.setCells(selection, row.id, { [number]: 7 });
  const other = await f.secondDevice();
  expect(await other.engine.sync()).toEqual({ phase: "idle" });
  await other.model.follow(selection);
  expect(await other.model.refresh(selection)).toBe("current");
  f.skew(30_000);
  await other.model.setCells(selection, row.id, { [number]: 7 });
  expect(await other.engine.sync()).toEqual({ phase: "idle" });
  const revision = (await engine.revisions(row.id)).target.fields["p:" + number].revision;
  expect(Number(revision.split(".")[0])).toBeGreaterThan(Date.parse(ok(await f.browser.get(route)).row.updatedAt));
  f.skew(0);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(f.calls).toHaveLength(1);
  const view = model.openView(selection);
  cleanup.push(() => view.close());
  expect((await view.readRow(row.id)).row.values[number]).toBe(7);
  await model.setCells(selection, row.id, { [number]: 8 });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls[1].request.commands[0].base).toEqual({ ["p:" + number]: revision });
  expect(ok(await f.browser.get(route)).row.values[number]).toBe(8);
}, 60_000);
