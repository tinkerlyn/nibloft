import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { FastifyInstance } from "fastify";

/** Shorter answers fit in one network packet either way. */
const MIN_BYTES = 1024;
const COMPRESSIBLE = /^(?:text\/(?!event-stream)|application\/(?:[\w.-]+\+)?json\b)/i;

/**
 * Routes whose answers can hold a secret: sign-in, two-factor and passkey setup, tokens and keys, invitation, public
 * and calendar links, webhook addresses, and whatever a plugin answers. They are never compressed: the size of a
 * compressed answer tells how much of it repeats, so someone who can get text of their choice into the same answer
 * could guess the secret piece by piece (the BREACH attack). A route that starts to answer with a secret belongs here.
 * The device API is left out as a whole: it hands out sessions, and counts the bytes it sends.
 */
export const SECRET_ROUTES = [
  /^\/api\/(?:admin|ai|auth|automations|calendar-feeds|invitations|machine|mobile|oauth|setup|tokens)(?:\/|$)/,
  /^\/api\/(?:pages\/:id|buttons)\/public-link$/,
  /^\/api\/pages\/:id\/guests$/,
  /^\/api\/databases\/:id\/automations$/,
  /^\/api\/plugins\/:id\/\*$/,
];

/** The browser code plugins ship: small scripts and styles, read from the disk. */
const PLUGIN_FILES = /^\/api\/plugins\/:id\/(?:client\.js|assets\/\*)$/;

/** The encoding to answer with: brotli, else gzip, else none. */
function acceptedEncoding(header: string | undefined): "br" | "gzip" | null {
  const accepted = (header ?? "")
    .toLowerCase()
    .split(",")
    .filter((part) => !/;\s*q=0(?:\.0*)?\s*$/.test(part))
    .map((part) => part.split(";", 1)[0]!.trim());
  return accepted.includes("br") ? "br" : accepted.includes("gzip") ? "gzip" : null;
}

/**
 * Compresses the JSON and text answers of the routes registered on this app, and the browser code of plugins. No other
 * stream (attached files, exports, answers a plugin streams); live events and MCP write to the connection themselves.
 *
 * Not an async hook: a request refused in an onRequest hook goes on to the next one unless its answer has left by then,
 * so an answer that is not compressed must not be held back, not even by a tick.
 */
export function compressAnswers(app: FastifyInstance) {
  app.addHook("onSend", (req, reply, payload, done) => {
    const route = req.routeOptions.url ?? "";
    if (SECRET_ROUTES.some((secret) => secret.test(route))) return done(null, payload);
    // A strong ETag names exact bytes (and comes back in If-Match): its answer stays as it is.
    if (String(reply.getHeader("etag") ?? "").startsWith('"')) return done(null, payload);
    const eligible =
      (typeof payload === "string" ? Buffer.byteLength(payload) >= MIN_BYTES : payload instanceof Readable && PLUGIN_FILES.test(route)) &&
      COMPRESSIBLE.test(String(reply.getHeader("content-type"))) &&
      !reply.hasHeader("content-encoding");
    // "Not modified" varies as the answer it stands for.
    if (!eligible && reply.statusCode !== 304) return done(null, payload);
    const vary = reply.getHeader("vary");
    reply.header("vary", vary ? `${String(vary)}, accept-encoding` : "accept-encoding");
    const encoding = eligible && acceptedEncoding(req.headers["accept-encoding"]?.toString());
    if (!encoding) return done(null, payload);
    const compress = (data: Buffer) => {
      reply.header("content-encoding", encoding).removeHeader("content-length");
      // Brotli's own default (11) takes hundreds of times longer, for answers used once.
      const params = { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: data.length };
      if (encoding === "br") brotliCompress(data, { params }, done);
      else gzip(data, done);
    };
    if (typeof payload === "string") compress(Buffer.from(payload));
    else buffer(payload as Readable).then(compress, done);
  });
}
