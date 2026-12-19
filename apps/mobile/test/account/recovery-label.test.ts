import { expect, it } from "vitest";
import { recoveryAccountLabel } from "../../src/account/recovery/label";
import type { ServerProfile } from "../../src/connection/types";

const identity = { issuer: "https://notes.example.test", instanceId: "instance", userId: "0190a3c4-1111-7000-8000-000000000001" };
const profile = (name: string) => ({
  profile: { issuer: identity.issuer, instanceId: identity.instanceId, descriptor: { branding: { name } } } as unknown as ServerProfile,
});

it("names the account and its server instead of the server address and the account ID", () => {
  const accounts = [{ identity, displayName: "Ada Lovelace" }];
  expect(recoveryAccountLabel(identity, accounts, [profile("Field Notes")])).toBe("Ada Lovelace · Field Notes (notes.example.test)");
  expect(recoveryAccountLabel(identity, accounts, [profile("Nibloft")])).toBe("Ada Lovelace · notes.example.test");
  expect(recoveryAccountLabel(identity, accounts, [])).toBe("Ada Lovelace · notes.example.test");
});

it("falls back to the account ID like the account switcher when no name was stored", () => {
  expect(recoveryAccountLabel(identity, [], [])).toBe(identity.userId + " · notes.example.test");
});
