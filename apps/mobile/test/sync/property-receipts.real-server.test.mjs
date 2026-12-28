import { afterEach, expect, it } from "vitest";
import { cells, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

it.each([
  ["applied", "renamed"],
  ["applied", "locked"],
  ["applied", "demoted"],
  ["unsent", "renamed"],
  ["unsent", "locked"],
  ["unsent", "demoted"],
])("preserves the original property command envelope after an %s attempt when the database was %s", async (delivery, change) => {
  const { f, db, model, engine, selection, credentials, workspaceId, replica } = await cells(cleanup, { member: change === "demoted" });
  const { property: original } = ok(await f.browser.post(db + "/properties", { name: "Original", type: "formula", config: { expression: "1" } }));
  expect(await model.refresh(selection)).toBe("current");
  const id = await model.changeProperty(selection, { kind: "update", expected: original, name: "Renamed" });
  const wire = () => replica.read("SELECT wire_command FROM sync_outbox WHERE id = ?", [id]);
  if (delivery === "applied") f.dropReply();
  else f.dropRequest();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  const frozen = await wire();
  if (change === "renamed") ok(await f.browser.patch(db + "/properties/" + original.id, { name: "Browser" }));
  if (change === "locked") ok(await f.browser.patch("/api/pages/" + selection.databaseId, { locked: true }));
  if (change === "demoted") ok(await f.browser.put("/api/workspaces/" + workspaceId + "/members", { userId: credentials.identity.userId, role: "viewer" }));
  f.skew(5_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const expected = change === "renamed" ? "Browser" : delivery === "applied" ? "Renamed" : "Original";
  expect(ok(await f.browser.get(db)).database.properties.find((prop) => prop.id === original.id).name).toBe(expected);
  if (change === "demoted") {
    expect(await engine.readNotSent()).toEqual([]);
    expect(await engine.discardNotSent(id)).toBe(false);
    expect(await wire()).toEqual(frozen);
    expect(f.calls).toHaveLength(delivery === "applied" ? 1 : 0);
    ok(await f.browser.put("/api/workspaces/" + workspaceId + "/members", { userId: credentials.identity.userId, role: "editor" }));
    expect(await engine.sync()).toEqual({ phase: "idle" });
  }
  const [receipt] = f.calls.at(-1).response.outcomes;
  expect(receipt.id).toBe(id);
  if (delivery === "applied") {
    expect(receipt.outcome).toBe("applied");
    expect(f.calls[1]).toEqual(f.calls[0]);
  } else {
    expect(receipt.outcome).toBe(change === "renamed" ? "conflicted" : change === "locked" ? "refused" : "applied");
  }
});

it("refuses a property update whose revision has an invalid signature", async () => {
  const { f, db, model, engine, selection, replica } = await cells(cleanup);
  const { property: original } = ok(await f.browser.post(db + "/properties", { name: "Original", type: "formula", config: { expression: "1" } }));
  expect(await model.refresh(selection)).toBe("current");
  const id = await model.changeProperty(selection, { kind: "update", expected: original, name: "Forged" });
  const [{ command }] = await replica.read("SELECT command FROM sync_outbox WHERE id = ?", [id]);
  const forged = JSON.parse(command);
  forged.base.property = forged.base.property.replace(/[0-9a-f]$/, (digit) => (digit === "0" ? "1" : "0"));
  await replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET command = ? WHERE id = ?", [JSON.stringify(forged), id]);
  });
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.at(-1).response.outcomes).toMatchObject([{ id, outcome: "refused", reason: "validation" }]);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id }, reason: "validation" }]);
  expect(ok(await f.browser.get(db)).database.properties.find((prop) => prop.id === original.id).name).toBe(original.name);
});
