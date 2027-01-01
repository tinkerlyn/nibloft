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

it("locks a dependent link draft when access to create its row is lost", async () => {
  const s = await relatedSetup();
  const { engine, replica, browser, places, userId, targetDb, route, relation } = s;
  const { id, newId } = await newLink(s);
  ok(await browser.put("/api/workspaces/" + places + "/members", { userId, role: "viewer" }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  expect(await replica.read("SELECT command->>'type' AS type FROM sync_outbox WHERE state <> 'applied' ORDER BY sequence")).toEqual([
    { type: "row.create" },
    { type: "row.setCells" },
  ]);
  expect(await engine.discardNotSent(id)).toBe(false);
  expect((await browser.get(targetDb + "/rows/" + newId)).statusCode).toBe(404);
  expect(ok(await browser.get(route)).row.values[relation.id] ?? null).toBeNull();
});

it("recovers both commands after the replies to the new row and to its link were lost and the replica reopens", async () => {
  const s = await relatedSetup();
  const { id, newId } = await newLink(s);
  let { engine, replica } = s;
  // The link goes in a request of its own, after the one that makes the row, which may copy files of a template.
  for (const [lose, skew] of [
    [s.f.dropReply, 10_000],
    [() => s.f.onReply(s.f.dropReply), 30_000],
  ]) {
    lose();
    expect(await engine.sync()).toMatchObject({ phase: "retry" });
    await replica.close();
    ({ engine, replica } = await s.f.open(s.credentials));
    s.f.skew(skew);
  }
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(await engine.readNotSent()).toEqual([]);
  const answers = s.f.calls.map(({ response }) => response.outcomes);
  expect(answers).toMatchObject([[{ outcome: "applied" }], [{ outcome: "applied" }], [{ id, outcome: "applied" }], [{ id, outcome: "applied" }]]);
  expect(answers[1]).toEqual(answers[0]);
  expect(answers[3]).toEqual(answers[2]);
  expect(ok(await s.browser.get(s.route)).row.values[s.relation.id]).toEqual([newId]);
});
