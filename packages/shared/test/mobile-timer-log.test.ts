import assert from "node:assert/strict";
import { test } from "node:test";
import { mobileTimerRequest } from "../src/mobile-commands.js";

const id = "0193cc0a-fc00-7000-8000-000000000001";
const destination = { accountId: "account-a", databaseId: "database-b", workspaceId: "space-c" };
const legacyInput = { trackerId: "work", databaseId: "database-b", fields: { project: ["option-a"] } };

const request = (input: unknown) => ({
  incarnation: "00000000000000000000000000000001",
  command: { id, type: "timer.log", base: {}, dependsOn: [], payload: { id, input } },
});

test("Timer log input preserves plugin fields and the optional exact destination", () => {
  for (const input of [legacyInput, { ...legacyInput, destination }]) {
    const body = request(input);
    assert.deepEqual(mobileTimerRequest.log.parse(body), body);
  }
});

test("a supplied Timer log destination requires all three identifiers and no extra fields", () => {
  for (const invalid of [null, { databaseId: "database-b" }, { ...destination, workspaceId: "other/space" }, { ...destination, trackerId: "work" }]) {
    assert.equal(mobileTimerRequest.log.safeParse(request({ ...legacyInput, destination: invalid })).success, false);
  }
});
