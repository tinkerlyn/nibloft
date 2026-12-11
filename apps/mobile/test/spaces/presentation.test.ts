import { expect, it } from "vitest";
import type { AccountConnection } from "../../src/connection/types";
import { catalogDate, guestView, moveDisabledReason, showAccountSpaces, spaceManagement, visibleSpaceCatalog } from "../../src/spaces/presentation";
import type { SpaceCatalog, SpaceFrame } from "../../src/sync/types";

const frame = (kind: SpaceFrame["kind"], role: SpaceFrame["role"]): SpaceFrame => ({ type: "space", id: kind, name: kind, kind, role, icon: null, order: 0 });
const catalog: SpaceCatalog = { spaces: [frame("personal", "owner")], session: "s", generation: "g", reset: null, readAt: 123 };
const account: AccountConnection = { identity: { issuer: "https://example.test", instanceId: "a".repeat(32), userId: "member" }, state: "online" };

it.each(["editor", "commenter", "viewer"] as const)("shows leave and roster settings for a shared-space %s without owner controls", (role) => {
  expect(spaceManagement(frame("shared", role))).toEqual({ rename: false, icon: false, delete: false, leave: true, members: true });
});

it("uses the owner rules for shared and personal spaces", () => {
  expect(spaceManagement(frame("shared", "owner"))).toEqual({ rename: true, icon: true, delete: true, leave: true, members: true });
  expect(spaceManagement(frame("personal", "owner"))).toEqual({ rename: false, icon: true, delete: false, leave: false, members: false });
});

it("honors the known guest role and otherwise waits for a complete catalog", () => {
  expect(guestView(true, catalog)).toBe(true);
  expect(guestView(false, { ...catalog, spaces: [] })).toBe(false);
  expect(guestView(undefined)).toBe(false);
  expect(guestView(undefined, catalog)).toBe(false);
  expect(guestView(undefined, { ...catalog, spaces: [] })).toBe(true);
});

it("distinguishes no catalog, legacy data without a timestamp and a known observation time", () => {
  expect(catalogDate()).toBeUndefined();
  expect(catalogDate({ ...catalog, readAt: undefined })).toBe("unknown");
  expect(catalogDate(catalog)).toBe(123);
});

it("does not display another account’s catalog, a replaced engine or an unsupported catalog", () => {
  const saved = { account: "a", engine: "engine-a", catalog };
  expect(visibleSpaceCatalog(true, "a", "engine-a", saved)).toBe(catalog);
  expect(visibleSpaceCatalog(true, "b", "engine-a", saved)).toBeUndefined();
  expect(visibleSpaceCatalog(true, "a", "engine-b", saved)).toBeUndefined();
  expect(visibleSpaceCatalog(false, "a", "engine-a", saved)).toBeUndefined();
  expect(visibleSpaceCatalog(true, "a", "engine-a")).toBeUndefined();
});

it("provides a separate accessibility hint for each disabled move", () => {
  expect(moveDisabledReason("offline", false, false, 1, 2)).toBe("offline");
  expect(moveDisabledReason(undefined, false, true, 1, 2)).toBe("busy");
  expect(moveDisabledReason(undefined, true, false, 1, 2)).toBe("pending");
  expect(moveDisabledReason(undefined, false, false, -1, 2)).toBe("edge");
  expect(moveDisabledReason(undefined, false, false, 2, 2)).toBe("edge");
  expect(moveDisabledReason(undefined, false, false, 1, 2)).toBeUndefined();
});

it("keeps the Account entry for a live or offline account and hides it during recovery or deletion", () => {
  expect(showAccountSpaces(account)).toBe(true);
  expect(showAccountSpaces({ ...account, state: "offline" })).toBe(true);
  expect(showAccountSpaces({ ...account, state: "signed_out" })).toBe(false);
  expect(showAccountSpaces({ ...account, recoveryPending: "sign_out" })).toBe(false);
  expect(showAccountSpaces({ ...account, deletionIntent: "pending" })).toBe(false);
  expect(showAccountSpaces()).toBe(false);
});
