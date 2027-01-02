import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { FastifyInstance } from "fastify";

/** Shorter answers fit in one network packet either way. */
const MIN_BYTES = 1024;
const COMPRESSIBLE = /^(?:text\/(?!event-stream)|application\/(?:[\w.-]+\+)?json\b)/i;

/**
 * The large answers worth compressing, by route: any other route is left alone until it is added here. The size of a
 * compressed answer tells how much of it repeats, so someone who can get text of their choice into the same answer as
 * a secret could guess the secret piece by piece (the BREACH attack). So never list a route that answers with a
 * session, token, key, password or secret link. Only reads are compressed.
 */
export const COMPRESSED_ROUTES = new Set([
  "/manifest.webmanifest",
  "/api/attachments/:id/annotations",
  "/api/comments/notifications",
  "/api/databases",
  "/api/databases/:id",
  "/api/databases/:id/properties",
  "/api/databases/:id/rows/:rowId",
  "/api/favorite-views",
  "/api/favorites",
  "/api/gallery",
  "/api/groups",
  "/api/icons",
  "/api/inbox",
  "/api/notices",
  "/api/pages/:id",
  "/api/pages/:id/activity",
  "/api/pages/:id/attachments",
  "/api/pages/:id/web-links",
  "/api/pages/:id/page-links",
  "/api/pages/:id/backlinks",
  "/api/pages/:id/links",
  "/api/pages/:id/body",
  "/api/pages/:id/content",
  "/api/pages/:id/history",
  "/api/pages/:id/history/:versionId",
  "/api/pages/:id/surface",
  "/api/pages/:id/surface/scopes/:scopeId/items",
  "/api/pages/:pageId/comments",
  "/api/pages/:pageId/comments/links",
  "/api/pages/all",
  "/api/pages/graph",
  "/api/pages/shared",
  "/api/pages/templates",
  "/api/plugins",
  "/api/public/:token",
  "/api/public/:token/databases/:id",
  "/api/public/:token/pages/:pageId",
  "/api/public/:token/pages/:pageId/surface",
  "/api/public/:token/pages/:pageId/surface/scopes/:scopeId/items",
  "/api/recent",
  "/api/search",
  "/api/search/databases",
  "/api/synced-blocks",
  "/api/synced-blocks/:id",
  "/api/tasks",
  "/api/users",
  "/api/whats-new",
  "/api/workspaces",
  "/api/workspaces/:id/members",
  "/api/workspaces/:id/pages",
  "/api/workspaces/:id/trash",
]);

/**
 * Secrets that pages and databases can hold beside text of people who may not see them (answers to a public form):
 * where a button sends its webhook, and the public link in the addresses of its files.
 */
const holdsSecret = (answer: string) => answer.includes('"webhook"') || answer.includes("/api/public/");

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
 * Compresses the app's page, the answers of COMPRESSED_ROUTES, and the browser code of plugins. No other stream
 * (attached files, exports, answers a plugin streams); live events and MCP write to the connection themselves.
 *
 * Not an async hook, and successful answers only: a request refused in an onRequest hook goes on to the next one unless
 * its answer has left by then, so a refusal must not be held back, not even by a tick.
 */
export function compressAnswers(app: FastifyInstance) {
  app.addHook("onSend", (req, reply, payload, done) => {
    // No route: the app's page.
    const route = req.routeOptions.url?.replace(/(?<=.)\/$/, "");
    const plugin = !!route && PLUGIN_FILES.test(route);
    if ((req.method !== "GET" && req.method !== "HEAD") || (route && !plugin && !COMPRESSED_ROUTES.has(route))) return done(null, payload);
    // A strong ETag names exact bytes (and comes back in If-Match): its answer stays as it is.
    if (String(reply.getHeader("etag") ?? "").startsWith('"')) return done(null, payload);
    const eligible =
      reply.statusCode === 200 &&
      (typeof payload === "string" ? Buffer.byteLength(payload) >= MIN_BYTES && !holdsSecret(payload) : plugin && payload instanceof Readable) &&
      COMPRESSIBLE.test(String(reply.getHeader("content-type"))) &&
      !reply.hasHeader("content-encoding");
    // "Not modified" varies as the answer it stands for.
    if (!eligible && reply.statusCode !== 304) return done(null, payload);
    const vary = reply.getHeader("vary");
    reply.header("vary", vary ? `${String(vary)}, accept-encoding` : "accept-encoding");
    const encoding = eligible && acceptedEncoding(req.headers["accept-encoding"]?.toString());
    if (!encoding) return done(null, payload);
    const compress = (data: Buffer) => {
      const finish = (err: Error | null, compressed: Buffer) => {
        if (err) return done(err);
        // Only now: were it to fail, the error is sent as plain text.
        reply.header("content-encoding", encoding).removeHeader("content-length");
        done(null, compressed);
      };
      // Brotli's own default (11) takes hundreds of times longer, for answers used once.
      const params = { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: data.length };
      if (encoding === "br") brotliCompress(data, { params }, finish);
      else gzip(data, finish);
    };
    if (typeof payload === "string") compress(Buffer.from(payload));
    else buffer(payload as Readable).then(compress, done);
  });
}
