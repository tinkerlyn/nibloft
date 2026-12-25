import { expect, it, vi } from "vitest";
import { apiError } from "../connection/errors";
import type { ClockReading } from "../connection/credentials";
import type { DeadlineHeaders } from "./deadline";
import { DevicePolicies, type ReadDevicePolicy } from "./device";

const policy = { revision: 1, instanceRevision: 0, limits: {}, features: {}, storage: null };

it.each([
  [403, "mobile_route_not_allowed"],
  [404, "not_found"],
] as const)("uses existing access and operation checks after account policy replies %i %s", async (status, error) => {
  const read = vi.fn<ReadDevicePolicy>(async () => { throw apiError(status, { error }); });
  const store = new DevicePolicies(read, Date.now);
  expect(await store.refresh("session", ["member-space"])).toEqual([]);
  await store.refresh("session", ["member-space"]);
  expect(read.mock.calls.map(([, id]) => id)).toEqual([undefined]);
});

it("reconciles workspace grants if a policy probe discovers a guest after the catalog pull", async () => {
  const read = vi.fn<ReadDevicePolicy>(async (_, id) => {
    if (id) throw apiError(403, { error: "guest_forbidden" });
    return policy;
  });
  const store = new DevicePolicies(read, Date.now);
  expect(await store.refresh("session", ["a"])).toEqual(["a"]);
  expect(await store.refresh("session", ["a"])).toEqual([]);
  expect(read.mock.calls.map(([, id]) => id)).toEqual([undefined, "a"]);
});

it("refreshes newly authorized workspaces and retries discovery after reconnect", async () => {
  const read = vi.fn<ReadDevicePolicy>(async () => policy);
  const store = new DevicePolicies(read, Date.now);
  await store.refresh("session", ["a"]);
  await store.refresh("session", ["b"]);
  await store.refresh("session", ["a"]);
  expect(read.mock.calls.map(([, id]) => id)).toEqual([undefined, "a", "b", "a"]);
  store.invalidate();
  await store.refresh("session", ["a"]);
  expect(read.mock.calls.slice(-2).map(([, id]) => id)).toEqual([undefined, "a"]);
});

it("does not keep a reply from an earlier authorization, even when workspace IDs overlap", async () => {
  const old = Promise.withResolvers<unknown>();
  const started = Promise.withResolvers<void>();
  const read = vi.fn<ReadDevicePolicy>(async (session, id) => {
    if (session === "first" && id) {
      started.resolve();
      return old.promise;
    }
    return policy;
  });
  const store = new DevicePolicies(read, Date.now);
  const first = store.refresh("first", ["shared-id"]);
  await started.promise;
  await store.refresh("second", ["shared-id"]);
  old.reject(apiError(404, { error: "not_found" }));
  expect(await first).toEqual([]);
  await store.refresh("second", ["shared-id"]);
  expect(read.mock.calls.map(([session, id]) => [session, id])).toEqual([
    ["first", undefined], ["first", "shared-id"], ["second", undefined], ["second", "shared-id"], ["second", "shared-id"],
  ]);
  expect(read.mock.calls[1]?.[2].aborted).toBe(true);
});

it("replaces a workspace allowlist even when revisions match and retains known denials until refreshed", async () => {
  const read = vi.fn<ReadDevicePolicy>(async (_, id) => id ? { ...policy, pluginAllowlist: [] } : policy);
  const store = new DevicePolicies(read, Date.now);
  await store.refresh("session", ["team"]);
  expect(store.permitsWorkspacePlugin("session", "team", "timer")).toBe(false);
  expect(store.permitsWorkspacePlugin("session", "personal", "timer")).toBe(true);
  store.invalidate();
  expect(store.permitsWorkspacePlugin("session", "team", "timer")).toBe(false);
  read.mockResolvedValue(policy);
  await store.refresh("session", ["team"]);
  expect(store.permitsWorkspacePlugin("session", "team", "timer")).toBe(true);
});

it("keeps positive ownership only for the matching live authorization and generation", async () => {
  let owned = true;
  let elapsedMs = 0;
  let bearer = 1;
  const store = new DevicePolicies(async (_, id, __, observe) => {
    observe?.({ mode: "enabled", serverTime: "1000", authorizedUntil: "1100" });
    return id === "space" && owned ? { ...policy, ownedByCurrentAccount: true } : policy;
  }, () => elapsedMs, () => ({ elapsedMs, wallMs: elapsedMs, bootId: "boot" }), () => bearer);
  const confirms = () => store.confirmsWorkspaceOwnership("session", "generation", "space");
  await store.refresh("session", ["space"], "generation");
  expect(confirms()).toBe(true);
  expect(store.confirmsWorkspaceOwnership("session", "another-generation", "space")).toBe(false);
  owned = false;
  await store.refresh("session", ["space"], "generation");
  expect(confirms()).toBe(false);
  owned = true;
  await store.refresh("session", ["space"], "generation");
  bearer++;
  expect(confirms()).toBe(false);
  await store.refresh("session", ["space"], "generation");
  elapsedMs += 100;
  expect(confirms()).toBe(false);
});

it("reports workspace access loss after a successful account probe and clears all reads on a 401", async () => {
  const read = vi.fn<ReadDevicePolicy>(async (_, id) => {
    if (id === "removed") throw apiError(404, { error: "not_found" });
    if (id === "revoked") throw apiError(401, { error: "session_revoked" });
    return policy;
  });
  const store = new DevicePolicies(read, Date.now);
  expect(await store.refresh("session", ["removed"])).toEqual(["removed"]);
  await expect(store.refresh("session", ["revoked"])).rejects.toMatchObject({ code: "session_revoked" });
  expect(read.mock.calls.every(([, , signal]) => signal.aborted)).toBe(true);
});

it("rechecks an unavailable membership without repeatedly reporting its loss", async () => {
  let now = 0;
  let allowed = false;
  const read = vi.fn<ReadDevicePolicy>(async (_, id) => {
    if (id && !allowed) throw apiError(404, { error: "not_found" });
    return policy;
  });
  const store = new DevicePolicies(read, () => now);
  expect(await store.refresh("session", ["a"])).toEqual(["a"]);
  expect(store.confirmsWorkspace("session", "a")).toBe(false);
  now += 30_000;
  expect(await store.refresh("session", ["a"])).toEqual([]);
  expect(store.confirmsWorkspace("session", "a")).toBe(false);
  now += 30_000;
  allowed = true;
  expect(await store.refresh("session", ["a"])).toEqual([]);
  expect(store.confirmsWorkspace("session", "a")).toBe(true);
  expect(read.mock.calls.map(([, id]) => id)).toEqual([undefined, "a", "a", "a"]);
});

it("honors the server's probe delay across network reconnections", async () => {
  let now = 0;
  const read = vi.fn<ReadDevicePolicy>(async () => policy);
  read.mockRejectedValueOnce(apiError(429, { error: "too_many_requests", retryAfterSeconds: 120 }));
  const store = new DevicePolicies(read, () => now);
  await store.refresh("session", ["a"]);
  store.invalidate();
  now = 119_999;
  await store.refresh("session", ["a"]);
  expect(read).toHaveBeenCalledTimes(1);
  now = 120_000;
  await store.refresh("session", ["a"]);
  expect(read.mock.calls.map(([, id]) => id)).toEqual([undefined, undefined, "a"]);
});

it("deducts request time and expires on the continuous clock despite wall clock changes", async () => {
  let elapsedMs = 100;
  let wallMs = 2_000;
  const bootId = "boot";
  const store = new DevicePolicies(async (_, __, ___, observe) => {
    elapsedMs += 20;
    observe?.({ mode: "enabled", serverTime: "1000", authorizedUntil: "1100" });
    return policy;
  }, () => wallMs, () => ({ elapsedMs, wallMs, bootId }));
  await store.refresh("session", []);
  expect(store.nextExpiry()).toBe(80);
  elapsedMs += 79;
  wallMs -= 1_000;
  expect(store.permits("session", "", false)).toBe(true);
  elapsedMs++;
  expect(store.permits("session", "", false)).toBe(false);
  elapsedMs -= 50;
  expect(store.permits("session", "", false)).toBe(false);
});

it("counts the wall clock once the device was restarted, and locks when that clock went back", async () => {
  const start = { elapsedMs: 5_000, wallMs: 100_000, bootId: "boot" };
  let clock: ClockReading = start;
  const store = new DevicePolicies(async (_, __, ___, observe) => {
    observe?.({ mode: "enabled", serverTime: "1000", authorizedUntil: "11000" });
    return policy;
  }, () => 0, () => clock);
  const restarted = (wallMs: number, elapsedMs = 10) => ({ elapsedMs, wallMs, bootId: "after a restart" });
  await store.refresh("session", []);
  clock = restarted(104_000);
  expect(store.nextExpiry()).toBe(6_000);
  // The continuous clock counts again from here on.
  clock = restarted(50_000, 1_010);
  expect(store.nextExpiry()).toBe(5_000);
  clock = { ...restarted(49_999), bootId: "after another restart" };
  expect(store.permits("session", "", false)).toBe(false);
  clock = restarted(50_000, 1_010);
  expect(store.permits("session", "", false)).toBe(false);
  clock = start;
  await store.refresh("session", []);
  clock = { ...start, bootId: null };
  expect(store.permits("session", "", false)).toBe(false);
});

it.each([
  ["no mode or time, as from an older server", {}, Infinity],
  ["a time without a mode, as from a server of unreleased version", { serverTime: "1000", authorizedUntil: "2000" }, Infinity],
  ["that there is no limit", { mode: "disabled" }, Infinity],
  ["a limit", { mode: "enabled", serverTime: "1000", authorizedUntil: "2000" }, 1_000],
  ["a limit that has passed", { mode: "enabled", serverTime: "1000", authorizedUntil: "1000" }, undefined],
  ["a limit without a time", { mode: "enabled" }, undefined],
  ["a limit with half a time", { mode: "enabled", authorizedUntil: "2000" }, undefined],
  ["a mode this app doesn't know", { mode: "later" }, undefined],
])("takes the server's latest answer, whatever it said before, when it states %s", async (_, headers, left) => {
  let answer: DeadlineHeaders;
  const store = new DevicePolicies(async (_session, _id, _signal, observe) => {
    observe?.(answer);
    return policy;
  }, () => 0, () => ({ elapsedMs: 0, wallMs: 0, bootId: "boot" }));
  for (const before of [undefined, { mode: "disabled" }, { mode: "enabled", serverTime: "0", authorizedUntil: "500" }, { mode: "enabled" }]) {
    if (before) {
      answer = before;
      store.invalidate();
      await store.refresh("session", ["space"]);
    }
    answer = headers;
    store.invalidate();
    await store.refresh("session", ["space"]);
    for (const scope of ["", "space"]) {
      expect(store.permits("session", scope, false)).toBe(left !== undefined);
      expect(store.confirmsDocumentScope("session", scope)).toBe(left !== undefined);
      expect(store.hasLimit(scope)).toBe(left !== Infinity);
    }
    expect(store.nextExpiry()).toBe(left ?? Infinity);
  }
});

it("keeps the existing deadline during outages and requires fresh authorization after renewal", async () => {
  let elapsedMs = 0;
  let bearer = 1;
  const read = vi.fn<ReadDevicePolicy>(async (_, __, ___, observe) => {
    observe?.({ mode: "enabled", serverTime: "1000", authorizedUntil: "151000" });
    return policy;
  });
  const store = new DevicePolicies(read, () => elapsedMs, () => ({ elapsedMs, wallMs: 0, bootId: "boot" }), () => bearer);
  await store.refresh("session", ["membership"]);
  bearer++;
  expect(store.permits("session", "", true)).toBe(false);
  read.mockRejectedValueOnce(apiError(429, { error: "too_many_requests", retryAfterSeconds: 30 }));
  await store.refresh("session", ["membership"]);
  expect(store.permits("session", "", false)).toBe(true);
  expect(store.permits("session", "", true)).toBe(false);
  elapsedMs += 30_000;
  await store.refresh("session", ["membership"]);
  expect(store.permits("session", "membership", true)).toBe(true);
  read.mockImplementationOnce(async (_, __, ___, observe) => {
    observe?.({ mode: "enabled", serverTime: "1050", authorizedUntil: "1050" });
    return policy;
  });
  await store.refresh("session", ["membership"]);
  expect(store.permits("session", "", false)).toBe(false);
  read.mockImplementationOnce(async (_, __, ___, observe) => {
    observe?.({ mode: "enabled", serverTime: "1050", authorizedUntil: "1.1e3" });
    return policy;
  });
  await store.refresh("session", ["membership"]);
  expect(store.hasLimit("")).toBe(true);
  expect(store.permits("session", "", false)).toBe(false);
});

it("ignores a superseded deadline from an overlapping read for the same session", async () => {
  const late = Promise.withResolvers<void>();
  const read = vi.fn<ReadDevicePolicy>(async (_, __, ___, observe) => {
    observe?.({ mode: "enabled", serverTime: "1000", authorizedUntil: "1100" });
    return policy;
  }).mockImplementationOnce(async (_, __, ___, observe) => {
    await late.promise;
    observe?.({ mode: "enabled", serverTime: "1000", authorizedUntil: "999999999" });
    return policy;
  });
  const store = new DevicePolicies(read, () => 0, () => ({ elapsedMs: 0, wallMs: 0, bootId: "boot" }));
  const stale = store.refresh("session", []);
  await store.refresh("session", []);
  late.resolve();
  await stale;
  expect(store.nextExpiry()).toBe(100);
});

it("ignores a refusal from the preceding bearer while keeping its deadline in force", async () => {
  let bearer = 1;
  const refusal = Promise.withResolvers<never>();
  const read = vi.fn<ReadDevicePolicy>(async (_, __, ___, observe) => {
    observe?.({ mode: "enabled", serverTime: "1000", authorizedUntil: "1100" });
    return policy;
  });
  const store = new DevicePolicies(read, () => 0, () => ({ elapsedMs: 0, wallMs: 0, bootId: "boot" }), () => bearer);
  await store.refresh("session", []);
  read.mockReturnValueOnce(refusal.promise);
  const stale = store.refresh("session", []);
  bearer++;
  refusal.reject(apiError(401, { error: "session_revoked" }));
  expect(await stale).toEqual([]);
  expect(store.permits("session", "", false)).toBe(true);
  expect(store.permits("session", "", true)).toBe(false);
  await store.refresh("session", []);
  expect(store.permits("session", "", true)).toBe(true);
});

it("takes a guest's refusal as confirmation of the account scope alone, for the session and credential that received it", async () => {
  let bearer = 1;
  let guest = true;
  const read = vi.fn<ReadDevicePolicy>(async () => {
    if (guest) throw apiError(403, { error: "guest_forbidden" });
    return policy;
  });
  const store = new DevicePolicies(read, Date.now, undefined, () => bearer);
  expect(store.confirmsDocumentScope("session", "")).toBe(false);
  await store.refresh("session", []);
  expect(store.confirmsDocumentScope("session", "")).toBe(true);
  expect(store.confirmsDocumentScope("session", "space")).toBe(false);
  expect(store.confirmsDocumentScope("other", "")).toBe(false);
  expect(store.confirmsAccount("session", "generation")).toBe(false);
  // A guest is in no space: a catalog that lists one shows that the refusal is out of date.
  await store.refresh("session", ["space"]);
  expect(store.confirmsDocumentScope("session", "")).toBe(false);
  await store.refresh("session", []);
  bearer++;
  expect(store.confirmsDocumentScope("session", "")).toBe(false);
  await store.refresh("session", []);
  expect(store.confirmsDocumentScope("session", "")).toBe(true);
  store.invalidate();
  expect(store.confirmsDocumentScope("session", "")).toBe(false);
  guest = false;
  await store.refresh("session", []);
  expect(store.confirmsDocumentScope("session", "")).toBe(true);
  expect(store.confirmsDocumentScope("other", "")).toBe(false);
});
