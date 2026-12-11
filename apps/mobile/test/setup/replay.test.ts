import { expect, it, vi } from "vitest";
import type { DeviceSetupAttempt } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { gateForVault } from "../../src/connection/gate";
import type { ServerProfile } from "../../src/connection/types";
import { deviceSetup } from "../../src/setup/bootstrap";
import { uuid7 } from "../../src/sync/outbox";

const profile = { issuer: "https://example.test", instanceId: "a".repeat(32) } as ServerProfile;
const signal = new AbortController().signal;
const owner = { name: "First owner", email: "owner@example.test", locale: "en" as const };
const form = { ...owner, password: "example password" };

it.each([5, 11])("retires a previously saved setup proof refused after %s minutes only once the replay window and skew have elapsed", async (minutes) => {
  const key = uuid7(new Uint8Array(16), Date.now() - minutes * 60_000);
  let pending: DeviceSetupAttempt | undefined = { key, owner, proof: "proof", device: { deviceName: "iPad", platform: "iPadOS" } };
  const store = {
    read: async () => pending,
    save: vi.fn(),
    clear: vi.fn(async () => {
      pending = undefined;
    }),
  };
  const completeDeviceSetup = vi.fn(async () => {
    throw new ConnectionError("api_error", { status: 404, serverCode: "not_found" });
  });
  const submit = deviceSetup({ connection: { completeDeviceSetup }, store, lock: gateForVault(store), newKey: vi.fn(), newProof: vi.fn() });
  await expect(submit(profile, form, key, signal)).rejects.toMatchObject({ details: { serverCode: "not_found" } });
  expect(completeDeviceSetup).toHaveBeenCalledWith(profile, expect.objectContaining({ key, proof: "proof" }), form.password, true, signal);
  expect(store.save).not.toHaveBeenCalled();
  if (minutes > 10) expect(await store.read()).toBeUndefined();
  else expect(await store.read()).toMatchObject({ key });
});
