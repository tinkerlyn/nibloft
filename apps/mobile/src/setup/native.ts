import { CryptoDigestAlgorithm, digestStringAsync, getRandomValues } from "expo-crypto";
import { browserAuth } from "../../modules/browser-auth";
import { connectionKeychain } from "../../modules/connection-keychain";
import type { DeviceSetupAttempt } from "../connection/client";
import { connection, nativeConnectionCrypto, withNativeConnectionLock } from "../connection/runtime";
import { profileKey, type ServerProfile } from "../connection/types";
import { uuid7 } from "../sync/outbox";
import { deviceSetup, type BootstrapStore } from "./bootstrap";

export async function nativeSetup(profile: ServerProfile) {
  const key = "device-first-run:" + (await digestStringAsync(CryptoDigestAlgorithm.SHA256, profileKey(profile)));
  const store: BootstrapStore = {
    read: async () => {
      const value = await connectionKeychain.readCredential(key);
      return value ? (JSON.parse(value) as DeviceSetupAttempt) : undefined;
    },
    save: (attempt) => connectionKeychain.writeCredential(key, JSON.stringify(attempt)),
    clear: () => connectionKeychain.removeCredential(key),
  };
  return {
    store,
    submit: deviceSetup({
      connection,
      store,
      lock: withNativeConnectionLock,
      newKey: () => uuid7(getRandomValues(new Uint8Array(16)), Date.now()),
      newProof: nativeConnectionCrypto.randomToken,
      appVersion: browserAuth.appVersion() ?? undefined,
    }),
  };
}
