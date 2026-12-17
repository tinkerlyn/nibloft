import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, describe, expect, it } from "vitest";

import { classifyFetchError, isLoopback, normalizeUrl, probe, type Fetch } from "../src/servers/probe.js";

const nodeFetch: Fetch = (url, init) => fetch(url, init);
const servers: http.Server[] = [];

/** A tiny HTTP server answering every request with `body`, and the user agent it last saw. */
async function serve(body: string, status = 200): Promise<{ port: number; seen: { userAgent?: string } }> {
  const seen: { userAgent?: string } = {};
  const server = http.createServer((req, res) => {
    seen.userAgent = req.headers["user-agent"];
    res.writeHead(status, { "content-type": "application/json" }).end(body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, seen };
}

afterAll(() => servers.forEach((s) => s.close()));

describe("normalizeUrl", () => {
  const n = (s: string) => {
    const r = normalizeUrl(s);
    return r.ok ? r.origin : r.code;
  };

  it("keeps only the origin, https by default", () => {
    expect(n("notes.example.org")).toBe("https://notes.example.org");
    expect(n(" https://notes.example.org/some/page?x=1 ")).toBe("https://notes.example.org");
    expect(n("http://192.168.1.20:3000/")).toBe("http://192.168.1.20:3000");
    expect(n("HTTPS://Notes.Example.org:443")).toBe("https://notes.example.org");
    expect(n("http://[::1]:3000")).toBe("http://[::1]:3000");
  });

  it("refuses what isn't a web address", () => {
    expect(n("")).toBe("invalid_url");
    expect(n("   ")).toBe("invalid_url");
    expect(n("ftp://x.org")).toBe("invalid_url");
    expect(n("javascript:alert(1)")).toBe("invalid_url");
    expect(n("file:///etc/passwd")).toBe("invalid_url");
    expect(n("https://")).toBe("invalid_url");
  });
});

describe("isLoopback", () => {
  it("knows this computer", () => {
    expect(isLoopback("http://localhost:3000")).toBe(true);
    expect(isLoopback("http://nibloft.localhost")).toBe(true);
    expect(isLoopback("http://127.0.0.1:3000")).toBe(true);
    expect(isLoopback("http://127.1")).toBe(true);
    expect(isLoopback("http://[::1]:3000")).toBe(true);
    expect(isLoopback("http://192.168.1.20")).toBe(false);
    expect(isLoopback("http://localhost.example.org")).toBe(false);
    expect(isLoopback("http://128.0.0.1")).toBe(false);
  });
});

describe("classifyFetchError", () => {
  it("reads Chromium's and Node's errors", () => {
    expect(classifyFetchError(new Error("net::ERR_CERT_AUTHORITY_INVALID"))).toBe("tls");
    expect(classifyFetchError(new Error("net::ERR_SSL_PROTOCOL_ERROR"))).toBe("tls");
    expect(classifyFetchError(new Error("net::ERR_CONNECTION_REFUSED"))).toBe("unreachable");
    expect(classifyFetchError(new Error("net::ERR_NAME_NOT_RESOLVED"))).toBe("unreachable");
    expect(classifyFetchError(new Error("net::ERR_TIMED_OUT"))).toBe("timeout");
    expect(classifyFetchError(new DOMException("The operation timed out.", "TimeoutError"))).toBe("timeout");
    const node = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: { code } });
    expect(classifyFetchError(node("DEPTH_ZERO_SELF_SIGNED_CERT"))).toBe("tls");
    expect(classifyFetchError(node("CERT_HAS_EXPIRED"))).toBe("tls");
    expect(classifyFetchError(node("ECONNREFUSED"))).toBe("unreachable");
    expect(classifyFetchError(node("UND_ERR_CONNECT_TIMEOUT"))).toBe("timeout");
  });
});

describe("probe", () => {
  it("finds a Nibloft server over http without a scheme, on this computer without a warning", async () => {
    const { port, seen } = await serve(JSON.stringify({ ok: true, version: "3.4.0" }));
    const result = await probe(`127.0.0.1:${port}`, nodeFetch, "1.2.3");
    expect(result).toEqual({ ok: true, url: `http://127.0.0.1:${port}`, version: "3.4.0", insecure: false });
    expect(seen.userAgent).toBe("Nibloft-Desktop/1.2.3");
  });

  it("refuses another server", async () => {
    for (const [body, status] of [
      ["<html>hello</html>", 200],
      [JSON.stringify({ ok: false }), 200],
      [JSON.stringify({ ok: "yes" }), 200],
      [JSON.stringify({ ok: true, version: 3 }), 200],
      [JSON.stringify({ ok: true }), 404],
    ] as const) {
      const { port } = await serve(body, status);
      expect(await probe(`http://127.0.0.1:${port}`, nodeFetch, "1.0.0")).toMatchObject({ ok: false, code: "not_nibloft" });
    }
  });

  it("says when nothing answers", async () => {
    expect(await probe("http://127.0.0.1:9", nodeFetch, "1.0.0")).toMatchObject({ ok: false, code: "unreachable" });
  });

  const answering = (answers: Record<string, () => Response | Promise<Response>>): Fetch & { calls: string[] } => {
    const calls: string[] = [];
    const f: Fetch = async (url) => {
      calls.push(url);
      const answer = answers[new URL(url).origin];
      if (!answer) throw new Error("net::ERR_CONNECTION_REFUSED");
      return answer();
    };
    return Object.assign(f, { calls });
  };
  const healthy =
    (url: string, body: object = { ok: true }) =>
    () =>
      Object.defineProperty(Response.json(body), "url", { value: url });

  it("tries http after https only without a scheme, and only when https was unreachable or failed its certificate", async () => {
    const both = answering({ "http://nas.lan:3000": healthy("http://nas.lan:3000/api/health") });
    expect(await probe("nas.lan:3000", both, "1.0.0")).toMatchObject({ ok: true, url: "http://nas.lan:3000", insecure: true });
    expect(both.calls).toEqual(["https://nas.lan:3000/api/health", "http://nas.lan:3000/api/health"]);

    const typed = answering({ "http://nas.lan:3000": healthy("http://nas.lan:3000/api/health") });
    expect(await probe("https://nas.lan:3000", typed, "1.0.0")).toMatchObject({ ok: false, code: "unreachable" });
    expect(typed.calls).toHaveLength(1);

    const slow = answering({
      "https://slow.example": () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
      "http://slow.example": healthy("http://slow.example/api/health"),
    });
    expect(await probe("slow.example", slow, "1.0.0")).toMatchObject({ ok: false, code: "timeout" });
    expect(slow.calls).toHaveLength(1);

    const notOurs = answering({ "https://shop.example": () => new Response("<html>", { status: 200 }) });
    expect(await probe("shop.example", notOurs, "1.0.0")).toMatchObject({ ok: false, code: "not_nibloft" });
    expect(notOurs.calls).toHaveLength(1);
  });

  it("reports the https error when the http attempt fails too", async () => {
    const tls = answering({
      "https://self-signed.example": () => {
        throw new Error("net::ERR_CERT_AUTHORITY_INVALID");
      },
    });
    expect(await probe("self-signed.example", tls, "1.0.0")).toMatchObject({ ok: false, code: "tls" });
  });

  it("saves the address a redirect led to, and warns about http to another machine", async () => {
    const moved = answering({ "https://old.example": healthy("https://new.example/api/health", { ok: true, version: "0.2.0" }) });
    expect(await probe("old.example", moved, "1.0.0")).toEqual({ ok: true, url: "https://new.example", version: "0.2.0", insecure: false });

    const downgraded = answering({ "https://notes.example": healthy("http://notes.example/api/health") });
    expect(await probe("notes.example", downgraded, "1.0.0")).toMatchObject({ ok: true, url: "http://notes.example", insecure: true });
  });

  it("refuses an invalid address without a request", async () => {
    const none = answering({});
    expect(await probe("javascript:alert(1)", none, "1.0.0")).toEqual({ ok: false, code: "invalid_url" });
    expect(none.calls).toHaveLength(0);
  });
});
