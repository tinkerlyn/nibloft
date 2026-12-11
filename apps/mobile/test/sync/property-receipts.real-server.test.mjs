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
  const { f, db, model, engine, selection, credentials, workspaceId } = await cells(cleanup, { member: change === "demoted" });
  const { property: original } = ok(await f.browser.post(db + "/properties", { name: "Original", type: "formula", config: { expression: "1" } }));
  expect(await model.refresh(selection)).toBe("current");
  const proof = await model.schemaRevision(selection, original);
  const id = await model.saveProperty(selection, original.id, "formula", { ...original, name: "Renamed" }, original, proof);
  if (delivery === "applied") f.dropReply();
  else f.dropRequest();
  expect(await engine.sync()).toMatchObject({ phase: "retry" });
  if (change === "renamed") ok(await f.browser.patch(db + "/properties/" + original.id, { name: "Browser" }));
  if (change === "locked") ok(await f.browser.patch("/api/pages/" + selection.databaseId, { locked: true }));
  if (change === "demoted") ok(await f.browser.put("/api/workspaces/" + workspaceId + "/members", { userId: credentials.identity.userId, role: "viewer" }));
  f.skew(5_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const expected = change === "renamed" ? "Browser" : delivery === "applied" ? "Renamed" : "Original";
  expect(ok(await f.browser.get(db)).database.properties.find((prop) => prop.id === original.id).name).toBe(expected);
  const [receipt] = f.calls.at(-1).response.outcomes;
  expect(receipt.id).toBe(id);
  if (delivery === "applied") {
    expect(receipt.outcome).toBe("applied");
    expect(f.calls[1]).toEqual(f.calls[0]);
  } else {
    expect(receipt.outcome).toBe(change === "renamed" ? "conflicted" : "refused");
  }
});

it("refuses a property update whose revision has an invalid signature", async () => {
  const { f, db, model, engine, selection } = await cells(cleanup);
  const { property: original } = ok(await f.browser.post(db + "/properties", { name: "Original", type: "formula", config: { expression: "1" } }));
  expect(await model.refresh(selection)).toBe("current");
  const proof = await model.schemaRevision(selection, original);
  const revision = proof.target.fields.property.revision;
  proof.target.fields.property.revision = revision.replace(/[0-9a-f]$/, (digit) => (digit === "0" ? "1" : "0"));
  const id = await model.saveProperty(selection, original.id, "formula", { ...original, name: "Forged" }, original, proof);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(f.calls.at(-1).response.outcomes).toMatchObject([{ id, outcome: "refused", reason: "validation" }]);
  expect(await engine.readNotSent()).toMatchObject([{ command: { id }, reason: "validation" }]);
  expect(ok(await f.browser.get(db)).database.properties.find((prop) => prop.id === original.id).name).toBe(original.name);
});
