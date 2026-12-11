import { setupInput, type SetupInput } from "../reuse/account";
import type { ConnectionClient, DeviceSetupAttempt } from "../connection/client";
import { ConnectionError } from "../connection/errors";
import type { WithLock } from "../connection/gate";
import { assertActive } from "../connection/http";
import type { ServerProfile } from "../connection/types";
import { MOBILE_COMMAND_FUTURE_MS } from "../reuse/contracts";
import { commandTime } from "../sync/outbox";

const setupReplayWindow = 5 * 60_000;

function setupRefusalEndsAttempt(error: unknown, previous: DeviceSetupAttempt | undefined) {
  if (!(error instanceof ConnectionError)) return false;
  const { status, serverCode } = error.details;
  return (
    ["already_setup", "expired", "invalid_input"].includes(serverCode ?? "") ||
    (!!previous &&
      Date.now() - commandTime(previous.key) >= setupReplayWindow + MOBILE_COMMAND_FUTURE_MS &&
      ((status !== undefined && status >= 400 && status < 500 && status !== 408) || error.code === "mobile_sign_in_unavailable"))
  );
}

export type BootstrapStore = {
  read: () => Promise<DeviceSetupAttempt | undefined>;
  save: (attempt: DeviceSetupAttempt) => Promise<void>;
  clear: () => Promise<void>;
};

type Services = {
  connection: Pick<ConnectionClient, "completeDeviceSetup">;
  store: BootstrapStore;
  lock: WithLock;
  newKey: () => string;
  newProof: () => string;
  appVersion?: string;
};

export function deviceSetup({ connection, store, lock, newKey, newProof, appVersion }: Services) {
  return async (profile: ServerProfile, input: SetupInput, resume: string | undefined, signal: AbortSignal) =>
    lock("device-first-run:" + profile.instanceId, async () => {
      assertActive(signal);
      const parsed = setupInput.safeParse(input);
      if (!parsed.success) throw new ConnectionError("invalid_request");
      const { password, ...owner } = parsed.data;
      const previous = await store.read();
      if (previous?.key !== resume) throw new ConnectionError("locked");
      const attempt = previous ?? {
        key: newKey(),
        proof: newProof(),
        owner,
        device: { deviceName: "iPad", platform: "iPadOS", ...(appVersion && { appVersion }) },
      };
      if (!previous) await store.save(attempt);
      assertActive(signal);
      let identity;
      try {
        identity = await connection.completeDeviceSetup(profile, attempt, password, !!previous, signal);
      } catch (error) {
        if (setupRefusalEndsAttempt(error, previous)) {
          await store.clear();
        }
        throw error;
      }
      await store.clear().catch(() => undefined);
      return identity;
    });
}
