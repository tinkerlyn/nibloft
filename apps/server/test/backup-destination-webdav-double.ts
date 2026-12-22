import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { expect } from "vitest";
import type { BackupDestinationWebDavTransport } from "../src/machine/backup-destination-webdav-transport.js";
import type { BackupDestinationWebDavSettings } from "../src/machine/backup-destination-webdav.js";

type Fault = "denied" | "lost" | "no_etag" | "weak_etag" | "redirect" | "wrong_location" | "multistatus" | "corrupt" | "truncated" | "wrong_etag" | "cancelled";
type Method = Parameters<BackupDestinationWebDavTransport>[1]["method"];
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest();

export function fakeBackupDestinationWebDav() {
  const policies = new Map<string, { settings: BackupDestinationWebDavSettings; root: string }>();
  const objects = new Map<string, Buffer>();
  const events: { root: string; key: string; method: Method }[] = [];
  const fault: { at?: (method: Method, key: string, root: string) => Fault | void } = {};
  const etag = (bytes: Buffer) => `"${sha256(bytes).toString("hex")}"`;

  function target(collection: string, generation: string) {
    const settings = {
      endpoint: `https://backup-dav.example.test/${collection}/`,
      address: "192.168.10.2",
      certificateSha256: "ab".repeat(32),
      username: `fixture-user-${collection}`,
      password: `fixture-password-${collection}`,
      verifiedProvider: true,
    } as const;
    const root = `/${collection}/${generation}/`;
    policies.set(`Basic ${Buffer.from(`${settings.username}:${settings.password}`).toString("base64")}`, { settings, root });
    return { settings, root };
  }

  function response(status: number, headers?: Record<string, string>, bytes?: Buffer) {
    return { status, headers: new Headers(headers), body: Readable.from(bytes ? [bytes] : []) };
  }

  const transport: BackupDestinationWebDavTransport = async ({ url, address, certificateSha256 }, { method, headers, signal, body }) => {
    const policy = policies.get(headers.authorization);
    if (!policy || url.origin !== new URL(policy.settings.endpoint).origin || !url.pathname.startsWith(policy.root)) return response(403);
    const key = url.pathname.slice(policy.root.length);
    expect(address).toBe(policy.settings.address);
    expect(certificateSha256).toBe(policy.settings.certificateSha256);
    expect(signal.aborted).toBe(false);
    expect(headers["accept-encoding"]).toBe("identity");
    expect(headers["cache-control"]).toContain("no-store");
    expect(url.search).toBe("");
    expect(key).toMatch(/^(?:captures\/[0-9a-f-]+|staging\/[0-9a-f-]+-[0-9a-f-]+)\.zip$/);
    events.push({ root: policy.root, key, method });
    const behavior = fault.at?.(method, key, policy.root);
    if (behavior === "denied") return response(403);
    if (behavior === "redirect") return response(307, { location: "https://foreign.example.test/private-redirect" });
    if (method === "PUT") {
      const bytes = await buffer(body!);
      expect(headers["if-none-match"]).toBe("*");
      expect(headers["content-length"]).toBe(String(bytes.length));
      expect(headers["content-digest"]).toBe(`sha-256=:${sha256(bytes).toString("base64")}:`);
      if (objects.has(url.pathname)) return response(412);
      objects.set(url.pathname, bytes);
      if (behavior === "lost") throw new Error("private fixture response details");
      if (behavior === "multistatus") return response(207);
      if (behavior === "no_etag") return response(201);
      if (behavior === "weak_etag") return response(201, { etag: `W/${etag(bytes)}` });
      if (behavior === "wrong_location") return response(201, { etag: etag(bytes), location: "/foreign/" });
      return response(201, { etag: etag(bytes), location: url.pathname });
    }

    const stored = objects.get(url.pathname);
    if (!stored) return response(404);
    if (method === "DELETE") {
      expect(key.startsWith("staging/")).toBe(true);
      expect(headers["if-match"]).toBeDefined();
    }
    if (headers["if-match"] && headers["if-match"] !== etag(stored)) return response(412);
    if (method === "DELETE") {
      objects.delete(url.pathname);
      return response(204);
    }
    const bytes = Buffer.from(stored);
    if (behavior === "corrupt") bytes[0] ^= 0xff;
    const readback = response(
      200,
      { "content-length": String(stored.length), etag: behavior === "wrong_etag" ? '"wrong"' : etag(stored) },
      behavior === "truncated" ? bytes.subarray(0, -1) : bytes,
    );
    if (behavior === "cancelled") {
      readback.body = Readable.from(
        (async function* () {
          yield bytes.subarray(0, 5);
          throw new DOMException("private fixture request cancelled", "AbortError");
        })(),
      );
    }
    return readback;
  };
  return { target, transport, objects, events, fault };
}
