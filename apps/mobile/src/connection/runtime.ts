import { CryptoDigestAlgorithm, CryptoEncoding, digestStringAsync, getRandomValues } from "expo-crypto";
import { connectionKeychain } from "../../modules/connection-keychain";
import { decodeCatalog } from "./catalog";
import { ConnectionClient } from "./client";
import type { Credentials, CredentialVault, OwedRevocation } from "./credentials";
import { ConnectionError } from "./errors";
import { assertActive, type WireTransport } from "./http";
import { accountKey, type AccountIdentity } from "./types";

const base64url = (encoded: string) => encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function stored<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new ConnectionError("storage");
  }
}

const revocationKey = "revocations-v1";
const vault: CredentialVault = {
  loadRevocations: () =>
    stored(async () => {
      const value = await connectionKeychain.readCredential(revocationKey);
      return value === null ? [] : (JSON.parse(value) as OwedRevocation[]);
    }),
  saveRevocations: (entries) =>
    stored(() =>
      entries.length ? connectionKeychain.writeCredential(revocationKey, JSON.stringify(entries)) : connectionKeychain.removeCredential(revocationKey),
    ),
  recoverCatalog: async () => {
    const backup = await stored(() => connectionKeychain.loadCatalogBackup());
    if (backup === null) throw new ConnectionError("catalog_corrupt");
    const catalog = decodeCatalog(backup);
    await stored(() => connectionKeychain.restoreCatalog(JSON.stringify(catalog)));
  },
  loadCatalog: async () => decodeCatalog(await stored(() => connectionKeychain.loadCatalog())),
  saveCatalog: (catalog) => stored(() => connectionKeychain.saveCatalog(JSON.stringify({ ...catalog, version: 1 }))),
  read: (key) =>
    stored(async () => {
      const value = await connectionKeychain.readCredential(key);
      return value === null ? null : (JSON.parse(value) as Credentials);
    }),
  write: (key, credentials) => stored(() => connectionKeychain.writeCredential(key, JSON.stringify(credentials))),
  remove: (key) => stored(() => connectionKeychain.removeCredential(key)),
};

let requestId = 0;
const transport: WireTransport = ({ url, method, headers, body, timeoutMs, maxResponseBytes, signal }) => {
  assertActive(signal);
  const id = String(++requestId);
  return new Promise((resolve, reject) => {
    const cancel = (code: "cancelled" | "timeout") => {
      reject(new ConnectionError(code, { delivery: "unknown" }));
      void connectionKeychain.cancelRequest(id).catch(() => undefined);
    };
    const abort = () => cancel("cancelled");
    const timer = setTimeout(() => cancel("timeout"), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    const operation = connectionKeychain.request(id, url, method, headers, body ?? null, timeoutMs, maxResponseBytes);
    void operation
      .then(
        (result) => {
          if ("error" in result) reject(new ConnectionError(result.error, { delivery: result.delivery }));
          else resolve(result);
        },
        () => reject(new ConnectionError("offline")),
      )
      .finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      });
  });
};

export const createNativeConnection = () =>
  new ConnectionClient({
    vault,
    transport,
    withLock: async (key, operation) => {
      const lease = await stored(() => connectionKeychain.acquireLock(key));
      try {
        return await operation();
      } finally {
        await connectionKeychain.releaseLock(key, lease).catch(() => undefined);
      }
    },
    crypto: {
      randomToken: () => base64url(btoa(String.fromCharCode(...getRandomValues(new Uint8Array(32))))),
      pkceChallenge: async (verifier) => base64url(await digestStringAsync(CryptoDigestAlgorithm.SHA256, verifier, { encoding: CryptoEncoding.BASE64 })),
    },
    clock: () => connectionKeychain.clock(),
    allowLoopbackHttp: __DEV__,
  });

export const connection = createNativeConnection();
export const onConnectionPathChanged = (listener: (available: boolean) => void) =>
  connectionKeychain.addListener("connectionPathChanged", ({ available }) => listener(available));

/** A fixed lowercase SHA-256 key for replica directories and SQLite filenames. */
export function partitionId(identity: AccountIdentity): Promise<string> {
  return digestStringAsync(CryptoDigestAlgorithm.SHA256, accountKey(identity), { encoding: CryptoEncoding.HEX });
}
