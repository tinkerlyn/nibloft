import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { isPrivateAddress, outboundRequest, PrivateAddressError } from "../src/net.js";
import { selfSignedLocalhost } from "./self-signed.js";

describe("outbound requests", () => {
  it("tell local addresses from the internet, however they are written", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "192.168.1.10",
      "172.16.0.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "fd00::1",
      "fe80::1",
      "fec0::1",
      "ff02::1",
      // IPv4 addresses inside IPv6 ones: mapped (dotted and hexadecimal), compatible, NAT64, 6to4.
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:c0a8:10a",
      "::7f00:1",
      "64:ff9b::7f00:1",
      "2002:7f00:1::",
      "2002:c0a8:101::1",
      "not an address",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808", "2002:808:808::1"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("refuse the local network, also behind a redirection or a name, unless allowed", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/go") return res.writeHead(302, { location: "/there" }).end();
      res.end("hello");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      await expect(outboundRequest(`http://127.0.0.1:${port}/`)).rejects.toBeInstanceOf(PrivateAddressError);
      await expect(outboundRequest(`http://[::ffff:7f00:1]:${port}/`)).rejects.toBeInstanceOf(PrivateAddressError);
      // The name is checked as the connection is made.
      await expect(outboundRequest(`http://localhost:${port}/`)).rejects.toBeInstanceOf(PrivateAddressError);
      await expect(outboundRequest("ftp://example.com/")).rejects.toThrow("http or https only");

      const res = await outboundRequest(`http://127.0.0.1:${port}/go`, { allowPrivate: true, maxRedirects: 2, maxBytes: 100 });
      expect(res.ok).toBe(true);
      expect(res.url.pathname).toBe("/there");
      expect(res.body.toString()).toBe("hello");
      // Redirections aren't followed unless asked.
      expect((await outboundRequest(`http://127.0.0.1:${port}/go`, { allowPrivate: true })).status).toBe(302);
    } finally {
      server.close();
    }
  });

  it("send a stream, and give up when connecting takes too long or nothing moves", async () => {
    // Accepts the certificate below, for this test's own server.
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    const secure = https.createServer(selfSignedLocalhost(), (req, res) => {
      if (req.url === "/silent") return;
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => setTimeout(() => res.end(`${req.method} ${req.headers["content-length"]} ${Buffer.concat(chunks)}`), 400));
    });
    // Takes the connection and never speaks TLS.
    const mute = net.createServer((socket) => socket.on("error", () => {}));
    const port = async (server: net.Server) => {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return (server.address() as AddressInfo).port;
    };
    const [good, bad] = [await port(secure), await port(mute)];
    const limits = { allowPrivate: true, connectMs: 300, idleMs: 2_000 };
    try {
      const res = await outboundRequest(`https://localhost:${good}/`, {
        ...limits,
        method: "PUT",
        headers: { "content-length": "11" },
        body: Readable.from([Buffer.from("hello "), Buffer.from("world")]),
        maxBytes: 100,
      });
      expect(res.body.toString()).toBe("PUT 11 hello world");
      await expect(outboundRequest(`https://localhost:${bad}/`, limits)).rejects.toThrow("timeout");
      await expect(outboundRequest(`https://localhost:${good}/silent`, { ...limits, idleMs: 200 })).rejects.toThrow("timeout");
      await expect(outboundRequest(`https://localhost:${good}/silent`, { ...limits, signal: AbortSignal.timeout(100) })).rejects.toThrow("aborted");
      const broken = Readable.from(
        (async function* () {
          yield Buffer.from("hello ");
          throw new Error("unreadable");
        })(),
      );
      await expect(
        outboundRequest(`https://localhost:${good}/`, { ...limits, method: "PUT", headers: { "content-length": "11" }, body: broken }),
      ).rejects.toThrow("unreadable");
    } finally {
      vi.unstubAllEnvs();
      secure.closeAllConnections();
      secure.close();
      mute.close();
    }
  });
});
