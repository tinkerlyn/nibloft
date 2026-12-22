import dgram from "node:dgram";
import dns from "node:dns";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const DISCOVERY = "/.well-known/openid-configuration";
const MAX_ANSWER_BYTES = 1024 * 1024;

export class OutboundRefused extends Error {
  constructor() {
    super("outbound request refused by the interoperability fixture");
  }
}

/**
 * Cuts this process off from the network. `fetch` only reaches the test issuer, through its private socket and with
 * its certificate checked: its discovery document, then the token and key addresses that document gives, on the same
 * origin. Every other connection, name lookup and datagram fails. Returns how to undo it.
 */
export function confineOutbound(opts: { issuerOrigin: string; issuerSocket: string; ownSocket: string; ca: string }): () => void {
  const undo: (() => void)[] = [];
  const replace = (target: object, key: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(target, key)!;
    Object.defineProperty(target, key, { value, configurable: true, writable: true, enumerable: original.enumerable });
    undo.push(() => Object.defineProperty(target, key, original));
  };

  // Under http, https, tls, nodemailer and Node's own fetch alike.
  const connect = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket;
  replace(net.Socket.prototype, "connect", function (this: net.Socket, ...args: unknown[]) {
    const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const target = typeof first === "string" ? first : (first as { path?: unknown } | null)?.path;
    if (target === opts.issuerSocket || target === opts.ownSocket) return connect.apply(this, args);
    // Fails later, like a real connection: callers still set the socket up after connect() returns.
    Object.assign(this, { connecting: true });
    process.nextTick(() => this.destroy(new OutboundRefused()));
    return this;
  });

  const lookups = (target: object) => Object.getOwnPropertyNames(target).filter((name) => /^(lookup|resolve|reverse)/.test(name));
  for (const target of [dns, dns.Resolver.prototype]) {
    for (const name of lookups(target)) {
      replace(target, name, (...args: unknown[]) => {
        const callback = args.at(-1);
        if (typeof callback !== "function") throw new OutboundRefused();
        process.nextTick(callback as (err: Error) => void, new OutboundRefused());
      });
    }
  }
  for (const target of [dns.promises, dns.promises.Resolver.prototype]) {
    for (const name of lookups(target)) replace(target, name, () => Promise.reject(new OutboundRefused()));
  }
  for (const name of ["connect", "send"]) {
    replace(dgram.Socket.prototype, name, () => {
      throw new OutboundRefused();
    });
  }

  let endpoints = new Set<string>();
  replace(globalThis, "fetch", async (...args: Parameters<typeof fetch>): Promise<Response> => {
    const request = new Request(...args);
    const url = new URL(request.url);
    const discovery = request.method === "GET" && url.pathname.endsWith(DISCOVERY) && !url.search && !url.hash;
    if (url.origin !== opts.issuerOrigin || !(discovery || endpoints.has(`${request.method} ${url.href}`))) throw new OutboundRefused();
    const answer = await askIssuer(request, url);
    if (discovery && answer.ok) endpoints = readEndpoints(await answer.clone().text());
    return answer;
  });

  function readEndpoints(document: string): Set<string> {
    const found = new Set<string>();
    try {
      const { token_endpoint, jwks_uri } = JSON.parse(document) as Record<string, unknown>;
      for (const [method, address] of [
        ["POST", token_endpoint],
        ["GET", jwks_uri],
      ]) {
        const url = typeof address === "string" ? URL.parse(address) : null;
        if (url?.origin === opts.issuerOrigin) found.add(`${method} ${url.href}`);
      }
    } catch {
      // Not a discovery document: the server says so itself.
    }
    return found;
  }

  async function askIssuer(request: Request, url: URL): Promise<Response> {
    const body = Buffer.from(await request.arrayBuffer());
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      https
        .request(
          {
            socketPath: opts.issuerSocket,
            method: request.method,
            path: url.pathname + url.search,
            headers: { ...Object.fromEntries(request.headers), host: url.host, "accept-encoding": "identity", "content-length": body.length },
            servername: url.hostname,
            ca: opts.ca,
            rejectUnauthorized: true,
            agent: false,
            signal: request.signal,
          },
          resolve,
        )
        .on("error", reject)
        .end(body);
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) throw new Error("the test issuer's answer is too large");
      chunks.push(chunk);
    }
    const headers = new Headers();
    for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
    // Redirections come back as they are: nothing follows them.
    const status = res.statusCode!;
    return new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers });
  }

  // `import { lookup } from "node:dns"` sees the change too.
  syncBuiltinESMExports();
  return () => {
    for (const restore of undo.reverse()) restore();
    syncBuiltinESMExports();
  };
}
