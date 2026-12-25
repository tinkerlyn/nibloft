import { createHash } from "node:crypto";
import type { ClientRequest } from "node:http";
import { request, type RequestOptions } from "node:https";
import { Readable, Writable } from "node:stream";
import type { DetailedPeerCertificate } from "node:tls";
import { expect, it, vi } from "vitest";
import { requestBackupWebDav } from "../src/machine/backup-destination-webdav-transport.js";

vi.mock("node:https", () => ({ request: vi.fn() }));

it("dials only the pinned address, checks the HTTPS name and fingerprint, and returns redirects without following them", async () => {
  const certificate = {
    subjectaltname: "DNS:backup-dav.example.test",
    raw: Buffer.from("synthetic certificate bytes"),
  } as DetailedPeerCertificate;
  const certificateSha256 = createHash("sha256").update(certificate.raw).digest("hex");
  const address = "192.168.10.2";
  const url = new URL("https://backup-dav.example.test:8443/collection/backup.zip");
  const redirect = "https://foreign.example.test/redirect";
  const signal = new AbortController().signal;
  let dial: RequestOptions | undefined;
  vi.mocked(request).mockImplementation((options) => {
    dial = options as RequestOptions;
    const outgoing = new Writable();
    outgoing.once("finish", () => {
      outgoing.emit("response", Object.assign(Readable.from([]), { statusCode: 307, headersDistinct: { location: [redirect] } }));
    });
    return outgoing as unknown as ClientRequest;
  });

  const result = await requestBackupWebDav({ url, address, certificateSha256 }, { method: "GET", headers: {}, signal });
  try {
    expect(dial).toMatchObject({
      hostname: address,
      port: "8443",
      servername: url.hostname,
      path: url.pathname,
      headers: { host: url.host },
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      agent: false,
      signal,
    });
    const verify = dial!.checkServerIdentity!;
    expect(verify(address, certificate)).toBeUndefined();
    expect(verify(address, { ...certificate, subjectaltname: "DNS:foreign.example.test" })).toBeInstanceOf(Error);
    expect(verify(address, { ...certificate, raw: Buffer.from("different synthetic certificate") })).toBeInstanceOf(Error);
    expect(result.status).toBe(307);
    expect(result.headers.get("location")).toBe(redirect);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    result.body.destroy();
  }
});
