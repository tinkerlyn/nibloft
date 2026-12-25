import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { outboundRequest, type OutboundOptions } from "../net.js";

/**
 * What the S3 driver needs of `fetch`, through the server's guard for addresses that other people choose (net.ts): only
 * public ones, checked as each connection is made. A redirection is never followed, only answered.
 */
export function publicFetch(options: Pick<OutboundOptions, "allowPrivate"> = {}): typeof fetch {
  return async (input, init = {}) => {
    const { body, headers, method, signal } = init;
    const answer = await outboundRequest(String(input), {
      ...options,
      method: method as OutboundOptions["method"],
      headers: Object.fromEntries(new Headers(headers)),
      body: body ? Readable.fromWeb(body as ReadableStream) : undefined,
      signal: signal ?? undefined,
      stream: true,
      // As patient as fetch. The driver's own signal limits the whole request.
      connectMs: 10_000,
      idleMs: 300_000,
      timeoutMs: 30 * 60_000,
    });
    const stream = answer.stream!;
    stream.on("error", () => {});
    try {
      const received = new Headers();
      for (const [name, values] of Object.entries(stream.headersDistinct)) for (const value of values ?? []) received.append(name, value);
      // The driver reads nothing else.
      const wanted = method === "GET" && answer.status === 200;
      if (!wanted) stream.destroy();
      return new Response(wanted ? (Readable.toWeb(stream) as BodyInit) : null, { status: answer.status, headers: received });
    } catch (error) {
      stream.destroy();
      throw error;
    }
  };
}
