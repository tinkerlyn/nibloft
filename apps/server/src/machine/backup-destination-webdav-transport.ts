import { createHash } from "node:crypto";
import { request } from "node:https";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { checkServerIdentity } from "node:tls";

export type BackupDestinationWebDavTransport = (
  target: { url: URL; address: string; certificateSha256: string },
  operation: {
    method: "PUT" | "GET" | "DELETE";
    headers: Record<string, string>;
    signal: AbortSignal;
    body?: Readable;
  },
) => Promise<{ status: number; headers: Headers; body: Readable }>;

/** Dial the configured address directly, with the original HTTPS name for TLS and HTTP. */
export const requestBackupWebDav: BackupDestinationWebDavTransport = async ({ url, address, certificateSha256 }, { method, headers, signal, body }) => {
  const outgoing = request({
    hostname: address,
    port: url.port || 443,
    servername: url.hostname,
    path: url.pathname,
    method,
    headers: { ...headers, host: url.host },
    signal,
    agent: false,
    minVersion: "TLSv1.2",
    rejectUnauthorized: true,
    checkServerIdentity: (_hostname, certificate) =>
      checkServerIdentity(url.hostname, certificate) ??
      (createHash("sha256").update(certificate.raw).digest("hex") === certificateSha256 ? undefined : new Error("WebDAV backup peer verification failed")),
  });
  let incoming: Readable | undefined;
  const response = new Promise<Awaited<ReturnType<BackupDestinationWebDavTransport>>>((resolve, reject) => {
    outgoing.once("error", reject);
    outgoing.once("response", (message) => {
      incoming = message;
      // Upload completion can lag the response. Keep early stream errors handled until the caller consumes it.
      message.on("error", reject);
      try {
        const headers = new Headers();
        for (const [name, values] of Object.entries(message.headersDistinct)) {
          for (const value of values ?? []) headers.append(name, value);
        }
        resolve({ status: message.statusCode!, headers, body: message });
      } catch (error) {
        reject(error);
      }
    });
  });
  try {
    const sent = body ? pipeline(body, outgoing, { signal }) : outgoing.end();
    const [result] = await Promise.all([response, sent]);
    return result;
  } catch (error) {
    outgoing.destroy();
    incoming?.destroy();
    throw error;
  }
};
