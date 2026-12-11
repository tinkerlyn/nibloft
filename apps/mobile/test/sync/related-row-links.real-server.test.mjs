import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { inviteUser } from "../../../server/test/helpers.ts";
import { relatedRowDiscardMessage } from "../../src/database/notSent";
import { fixture, follow, ok } from "./cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function relatedSetup() {
  const f = await fixture(cleanup);
  const { browser } = f;
  const member = await inviteUser(f.instance.app, browser, { name: "Reporter", email: "reporter@example.test", password: "reporter-password" });
  const userId = await member.id();
  const space = async (name) => {
    const { workspace } = ok(await browser.post("/api/workspaces", { name }));
    ok(await browser.put("/api/workspaces/" + workspace.id + "/members", { userId, role: "editor" }));
    return workspace.id;
  };
  const makeDatabase = async (workspaceId, title) => ok(await browser.post("/api/databases", { workspaceId, parentId: null, title })).database.id;
  const selection = { databaseId: await makeDatabase(await space("Reports"), "Field reports") };
  const places = await space("Places");
  const target = { databaseId: await makeDatabase(places, "Sites") };
  const sourceDb = "/api/databases/" + selection.databaseId;
  const targetDb = "/api/databases/" + target.databaseId;
  const { property: relation } = ok(
    await browser.post(sourceDb + "/properties", {
      type: "relation",
      name: "Site",
      config: target,
      twoWay: true,
    }),
  );
  const { row: existing } = ok(await browser.post(targetDb + "/rows", { title: "Old site" }));
  const { row } = ok(await browser.post(sourceDb + "/rows", { title: "Morning log" }));
  const credentials = await f.connect(member.cookie);
  const account = await f.open(credentials);
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  await follow(account.model, selection, target);
  return { f, browser, places, userId, selection, target, targetDb, relation, row, existing, route: sourceDb + "/rows/" + row.id, credentials, ...account };
}

async function newLink(s) {
  const { model, selection, relation, row } = s;
  const newId = randomUUID();
  const id = await model.setCells(
    selection,
    row.id,
    { [relation.id]: [newId] },
    {
      checkAdvancedChoices: true,
      relatedRows: { propertyId: relation.id, rows: [{ id: newId, title: "New marsh" }] },
    },
  );
  return { id, newId };
}

it("says the related row was created before discarding its conflicted link", async () => {
  const s = await relatedSetup();
  const { f, model, engine, browser, selection, target, targetDb, route, relation, existing } = s;
  f.instance.setOffline(true);
  const { id, newId } = await newLink(s);
  ok(await browser.patch(route, { values: { [relation.id]: [existing.id] } }));
  f.instance.setOffline(false);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await model.refresh(target)).toBe("current");
  const failures = await model.readWriteFailures(selection);
  expect(failures).toMatchObject([{ command: { id }, reason: "conflicted", relatedRowCreated: true }]);
  expect(relatedRowDiscardMessage(failures[0], (key) => key)).toBe("mobileDatabase.discardCreatedRowLink");
  expect(await engine.discardNotSent(id)).toBe(true);
  expect(await engine.readNotSent()).toEqual([]);
  expect(ok(await browser.get(targetDb + "/rows/" + newId)).row.title).toBe("New marsh");
  expect(ok(await browser.get(route)).row.values[relation.id]).toEqual([existing.id]);
});

it("keeps the link draft when creation was refused and discarding the create leaves no row", async () => {
  const s = await relatedSetup();
  const { engine, browser, places, userId, targetDb, route, relation } = s;
  const { id, newId } = await newLink(s);
  ok(await browser.put("/api/workspaces/" + places + "/members", { userId, role: "viewer" }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const [create, link] = await engine.readNotSent();
  expect(create.command.type).toBe("row.create");
  expect(link).toMatchObject({ command: { id }, reason: "dependency_failed", values: { ["p:" + relation.id]: { intent: [newId] } } });
  expect(relatedRowDiscardMessage(link, (key) => key)).toBeUndefined();
  expect(await engine.discardNotSent(create.command.id)).toBe(true);
  expect(await engine.discardNotSent(id)).toBe(true);
  expect((await browser.get(targetDb + "/rows/" + newId)).statusCode).toBe(404);
  expect(ok(await browser.get(route)).row.values[relation.id] ?? null).toBeNull();
});

it("recovers both commands after the create-and-link reply was lost and the replica reopens", async () => {
  const s = await relatedSetup();
  const { id, newId } = await newLink(s);
  s.f.dropReply();
  expect(await s.engine.sync()).toMatchObject({ phase: "retry" });
  await s.replica.close();
  const { engine } = await s.f.open(s.credentials);
  s.f.skew(10_000);
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(s.f.calls[0].response.outcomes).toEqual(s.f.calls[1].response.outcomes);
  expect(s.f.calls[1].response.outcomes.at(-1)).toMatchObject({ id, outcome: "applied" });
  expect(ok(await s.browser.get(s.route)).row.values[s.relation.id]).toEqual([newId]);
});
