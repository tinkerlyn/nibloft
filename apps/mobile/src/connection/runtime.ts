import { CryptoDigestAlgorithm, CryptoEncoding, digestStringAsync, getRandomValues } from "expo-crypto";
import { connectionKeychain, type DisplayImage, type ImageProfile } from "../../modules/connection-keychain";
import { nibloftCore } from "../../modules/nibloft-core";
import { keptCopyChanged, type AssetTransport } from "./assets";
import { decodeCatalog } from "./catalog";
import { ConnectionClient } from "./client";
import type { Credentials, CredentialVault, OwedRevocation } from "./credentials";
import { ConnectionError } from "./errors";
import { base64ToBytes } from "../reuse/surface";
import { assertActive, defaultTimeoutMs, type WireRequest, type WireResponse, type WireTransport } from "./http";
import type { SocketEvents, SocketTransport } from "./socket";
import { accountKey, type AccountIdentity } from "./types";
import { externalCardImage } from "./urls";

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
type NativeFailure = { error: ConstructorParameters<typeof ConnectionError>[0]; delivery?: "unsent" | "unknown" };

function nativeRequest<T>({ signal, timeoutMs }: Pick<WireRequest, "signal" | "timeoutMs">, send: (id: string) => Promise<T | NativeFailure>) {
  assertActive(signal);
  const id = String(++requestId);
  return new Promise<T>((resolve, reject) => {
    const cancel = (code: "cancelled" | "timeout") => {
      reject(new ConnectionError(code, { delivery: "unknown" }));
      void connectionKeychain.cancelRequest(id).catch(() => undefined);
    };
    const abort = () => cancel("cancelled");
    const timer = setTimeout(() => cancel("timeout"), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    void send(id)
      .then(
        (result) => {
          if (result && typeof result === "object" && "error" in result) reject(new ConnectionError(result.error, { delivery: result.delivery }));
          else resolve(result as T);
        },
        () => reject(new ConnectionError("offline")),
      )
      .finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      });
  });
}

/** No bearer client, custom headers, redirects or retry. Recheck the exact host shown on the button. */
export async function requestCardImage(issuer: string, preview: { url: string; host: string }, signal: AbortSignal, profile: ImageProfile) {
  const target = externalCardImage(preview.url, issuer);
  if (!target || target.host !== preview.host) throw new ConnectionError("invalid_url");
  const { base64, mime, width, height } = await nativeRequest<DisplayImage>({ signal, timeoutMs: defaultTimeoutMs }, (id) =>
    connectionKeychain.requestCardImage(id, target.url, target.host, defaultTimeoutMs, profile),
  );
  assertActive(signal);
  if ((mime !== "image/jpeg" && mime !== "image/png") || !base64 || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
    throw new ConnectionError("malformed");
  return { uri: `data:${mime};base64,${base64}`, width, height };
}

export const nativeWireTransport: WireTransport = (request) => {
  const { url, method, headers, body, timeoutMs, maxResponseBytes } = request;
  return nativeRequest<WireResponse>(request, (id) => connectionKeychain.request(id, url, method, headers, body ?? null, timeoutMs, maxResponseBytes));
};

const assetTransport: AssetTransport = async (request) => {
  const { url, headers, timeoutMs, asset } = request;
  if (asset.kind === "import") {
    const { directory, workspaceId, parentId, files, limit, dispatch } = asset.upload;
    const nativeFiles = files.map(({ name, size, hash }) => ({ name, size: String(size), hash: hash ?? "" }));
    const prepared = await connectionKeychain.prepareImport(directory, workspaceId, parentId, nativeFiles, limit).catch(() => {
      throw new ConnectionError("storage", { delivery: "unsent" });
    });
    if ("error" in prepared) throw new ConnectionError("storage", { delivery: "unsent", serverCode: prepared.error });
    const { path, contentType } = prepared;
    let listener: { remove(): void } | undefined;
    let started = false;
    try {
      await dispatch();
      assertActive(request.signal);
      return await nativeRequest<WireResponse>(request, (id) => {
        if (asset.upload.progress) {
          listener = connectionKeychain.addListener("importUploadProgress", (event) => {
            if (event.id === id) asset.upload.progress?.(event.percent);
          });
        }
        started = true;
        return connectionKeychain.requestImport(id, url, headers, path, contentType, timeoutMs);
      });
    } finally {
      listener?.remove();
      // The upload task removes its body on completion, including cancellation.
      // Also remove it if the signal was already aborted before the native call.
      if (!started || request.signal?.aborted) await nibloftCore.replicaRemove(path).catch(() => undefined);
    }
  }
  if (asset.kind === "cover" || asset.kind === "filePage") {
    const file = { ...asset.upload, size: String(asset.upload.size) };
    const prepared = asset.kind === "filePage"
      ? await connectionKeychain.prepareFilePage(file, asset.fields)
      : await connectionKeychain.prepareCoverMultipart(file);
    if ("error" in prepared) {
      throw new ConnectionError("storage", { delivery: "unsent", serverCode: prepared.error });
    }
    try {
      return await nativeRequest<WireResponse>(request, (id) =>
        connectionKeychain.requestCoverMultipart(id, url, headers, prepared.path, prepared.contentType, timeoutMs),
      );
    } finally {
      // The native upload removes the spool after completion. This also covers cancellation before it starts.
      await nibloftCore.replicaRemove(prepared.path).catch(() => undefined);
    }
  }
  if (asset.kind === "chunk") {
    const { path, offset, length } = asset.upload;
    const result = await nativeRequest<WireResponse | { copyChanged: true }>(request, (id) =>
      connectionKeychain.requestUploadChunk(id, url, headers, path, offset, length, timeoutMs),
    );
    if ("copyChanged" in result) throw new ConnectionError("storage", { delivery: "unsent", serverCode: keptCopyChanged });
    return result;
  }
  if (asset.kind === "multipart") {
    const { file, fields = {} } = asset.upload;
    return nativeRequest<WireResponse>(request, (id) => connectionKeychain.requestMultipart(id, url, headers, file, fields, timeoutMs));
  }
  const { base64, ...response } = await nativeRequest<WireResponse & { base64?: string }>(request, (id) =>
    connectionKeychain.requestBinary(id, url, headers, timeoutMs),
  );
  return base64 === undefined
    ? response
    : { ...response, asset: { base64, contentType: response.headers["content-type"] ?? "", contentRange: response.headers["content-range"] } };
};

const openSockets = new Map<string, SocketEvents>();
let watchingSockets = false;

function watchSockets() {
  if (watchingSockets) return;
  watchingSockets = true;
  connectionKeychain.addListener("socketOpened", ({ id }) => openSockets.get(id)?.open());
  connectionKeychain.addListener("socketMessage", ({ id, base64 }) => {
    const bytes = base64ToBytes(base64);
    if (bytes) openSockets.get(id)?.message(bytes);
  });
  connectionKeychain.addListener("socketClosed", ({ id, code, reason, error }) => {
    const events = openSockets.get(id);
    openSockets.delete(id);
    events?.closed({ code, reason, error: error ?? undefined });
  });
}

export const nativeSocketTransport: SocketTransport = (url, events) => {
  watchSockets();
  const id = String(++requestId);
  openSockets.set(id, events);
  if (!connectionKeychain.openSocket(id, url)) {
    openSockets.delete(id);
    throw new ConnectionError("invalid_url");
  }
  return {
    // The server takes no frame over 4.5 KiB from a device, so the bytes fit one call's arguments.
    send: (bytes) => {
      if (openSockets.has(id)) connectionKeychain.sendSocket(id, btoa(String.fromCharCode(...bytes)));
    },
    close: () => {
      if (openSockets.delete(id)) connectionKeychain.closeSocket(id);
    },
  };
};

export const nativeConnectionCrypto = {
  randomToken: () => base64url(btoa(String.fromCharCode(...getRandomValues(new Uint8Array(32))))),
  pkceChallenge: async (verifier: string) => base64url(await digestStringAsync(CryptoDigestAlgorithm.SHA256, verifier, { encoding: CryptoEncoding.BASE64 })),
};

export const withNativeConnectionLock = async <T>(key: string, operation: () => Promise<T>) => {
  const lease = await stored(() => connectionKeychain.acquireLock(key));
  try {
    return await operation();
  } finally {
    await connectionKeychain.releaseLock(key, lease).catch(() => undefined);
  }
};

export const createNativeConnection = () =>
  new ConnectionClient({
    vault,
    transport: nativeWireTransport,
    assetTransport,
    socketTransport: nativeSocketTransport,
    withLock: withNativeConnectionLock,
    crypto: nativeConnectionCrypto,
    clock: () => connectionKeychain.clock(),
    allowLoopbackHttp: __DEV__,
  });

export const connection = createNativeConnection();
export const downloadNetwork = () => connectionKeychain.downloadNetwork();
export const onConnectionPathChanged = (listener: (available: boolean) => void) =>
  connectionKeychain.addListener("connectionPathChanged", ({ available }) => listener(available));

/** A fixed lowercase SHA-256 key for replica directories and SQLite filenames. */
export function partitionId(identity: AccountIdentity): Promise<string> {
  return digestStringAsync(CryptoDigestAlgorithm.SHA256, accountKey(identity), { encoding: CryptoEncoding.HEX });
}
