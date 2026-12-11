import { expect, it } from "vitest";
import { accountKey, type AccountConnection } from "../connection/types";
import { canRestoreScene, sceneAccounts, windowAccount } from "./policy";

function account(userId: string): AccountConnection {
  return { identity: { issuer: "https://nibloft.example", instanceId: "a".repeat(32), userId }, state: "online" };
}

const first = account("first");
const second = account("second");
const firstKey = accountKey(first.identity);
const secondKey = accountKey(second.identity);

it("restores each window's signed-in account instead of the last-selected account", () => {
  expect(windowAccount([first, second], secondKey, firstKey)).toBe(first);
  expect(windowAccount([first, second], firstKey, secondKey)).toBe(second);
  expect(windowAccount([first, second], secondKey)).toBe(second);
});

it("opens the account picker when the restored account is missing or has ended", () => {
  expect(windowAccount([second], secondKey, firstKey)).toBeUndefined();
  expect(windowAccount([first, second], secondKey, "")).toBeUndefined();
  expect(windowAccount([{ ...first, state: "needs_sign_in" }, second], secondKey, firstKey)).toBeUndefined();
});

it.each([
  { deletionIntent: "pending" },
  { deletionIntent: "confirmed" },
  { state: "signed_out" },
  { state: "server_identity_changed" },
  { state: "needs_sign_in", recoveryPending: "session_revoked" },
  { recoveryPending: "sign_out" },
  { recoveryPending: "account_deleted" },
  { recoveryPending: "account_deleted_recovered" },
] as const)("removes activities only for the ineligible account (%o)", (change) => {
  expect(sceneAccounts([{ ...first, ...change }, second])).toEqual([secondKey]);
});

it.each([undefined, "session_expired", "needs_sign_in"] as const)("retains but does not restore an expired account (%s)", (recoveryPending) => {
  const expired = { ...first, state: "needs_sign_in", recoveryPending } as const;
  expect(sceneAccounts([expired, second])).toEqual([firstKey, secondKey]);
  expect(canRestoreScene(expired)).toBe(false);
  expect(windowAccount([expired, second], secondKey, firstKey)).toBeUndefined();
  expect(windowAccount([{ ...first, recoveryPending }, second], secondKey, firstKey)).toEqual(recoveryPending ? undefined : first);
});

it("restores after signing in with the same issuer, instance and user", () => {
  const wrongIssuer = { ...first, identity: { ...first.identity, issuer: "https://different.example" } };
  const wrongInstance = { ...first, identity: { ...first.identity, instanceId: "b".repeat(32) } };
  expect(windowAccount([wrongIssuer, wrongInstance, second], secondKey, firstKey)).toBeUndefined();
  expect(windowAccount([wrongIssuer, wrongInstance, second, first], secondKey, firstKey)).toBe(first);
});
