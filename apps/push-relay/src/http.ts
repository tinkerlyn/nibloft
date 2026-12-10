import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import {
  MAX_PUSH_BODY_BYTES,
  PUSH_VERSION_RANGE,
  feedbackRequestSchema,
  parsePushBody,
  readSenderProof,
  rateLimitedResponse,
  relayRejection,
  sendRequestSchema,
} from "@nibloft/mobile-push-contract";
import type { Delivery } from "./delivery/index.js";
import { databaseBusy } from "./delivery/store.js";

const statuses = {
  active: 200,
  accepted: 202,
  deduplicated: 200,
  rate_limited: 429,
  idempotency_conflict: 409,
  time_out_of_window: 400,
  payload_rejected: 400,
  capability_unknown: 404,
  capability_revoked: 410,
  capability_expired: 410,
  token_invalid: 410,
} as const;

function write(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

function readBody(request: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve) => {
    const buffers: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_PUSH_BODY_BYTES) buffers.push(chunk);
      else resolve(undefined);
    });
    request.once("error", () => resolve(undefined));
    request.once("aborted", () => resolve(undefined));
    request.once("end", () => {
      if (size > MAX_PUSH_BODY_BYTES) return resolve(undefined);
      try {
        resolve(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(buffers, size)));
      } catch {
        resolve(undefined);
      }
    });
  });
}

export type IngressOptions = {
  maxConnectionsPerAddress?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Enable only on a listener or ingress accessible to operators. */
  exposeRouteHealth?: boolean;
};

type AdditionalRoute = (request: IncomingMessage, response: ServerResponse) => boolean | Promise<boolean>;

async function handle(request: IncomingMessage, response: ServerResponse, delivery?: Delivery, additionalRoute?: AdditionalRoute, exposeRouteHealth = false) {
  if (request.method === "GET" && request.url === "/health") {
    const health = exposeRouteHealth ? delivery?.health() : undefined;
    write(response, health?.healthy === false ? 503 : 200, health ?? { healthy: true });
    return;
  }
  if (request.method === "GET" && request.url === "/discovery" && delivery) {
    write(response, 200, PUSH_VERSION_RANGE);
    return;
  }
  const feedback = request.url === "/v1/feedback";
  if (!delivery || request.method !== "POST" || (!feedback && request.url !== "/v1/send")) {
    if (additionalRoute && (await additionalRoute(request, response))) return;
    write(response, 404, { status: "not_found" });
    return;
  }
  const body = await readBody(request);
  const now = Math.floor(Date.now() / 1000);
  const requestSchema = feedback ? feedbackRequestSchema : sendRequestSchema;
  const parsed = body === undefined ? undefined : parsePushBody(requestSchema, body);
  if (!parsed?.success) {
    response.setHeader("connection", "close");
    write(response, 400, relayRejection("payload_rejected", now));
    return;
  }
  const proof = readSenderProof(request.headers);
  if (!proof) {
    write(response, 404, relayRejection("capability_unknown", now));
    return;
  }
  let result;
  try {
    result = "validUntil" in parsed.data ? delivery.feedback(parsed.data, proof) : delivery.submitSend(parsed.data, proof);
  } catch (error) {
    if (!databaseBusy(error)) throw error;
    result = rateLimitedResponse(1, Math.floor(Date.now() / 1000));
  }
  if (result.status === "rate_limited") response.setHeader("retry-after", result.retryAfterSeconds);
  write(response, statuses[result.status], result);
}

export function createRelayHttpServer(delivery?: Delivery, additionalRoute?: AdditionalRoute, options: IngressOptions = {}) {
  const maxPerAddress = options.maxConnectionsPerAddress ?? 8;
  const headersTimeout = options.headersTimeoutMs ?? 1500;
  const requestTimeout = options.requestTimeoutMs ?? 4000;
  const connections = new Map<string, number>();
  const firstHeaderTimers = new WeakMap<Socket, NodeJS.Timeout>();
  const server = createServer({ headersTimeout, requestTimeout, connectionsCheckingInterval: 250 }, (request, response) => {
    clearTimeout(firstHeaderTimers.get(request.socket));
    firstHeaderTimers.delete(request.socket);
    void handle(request, response, delivery, additionalRoute, options.exposeRouteHealth).catch(() => {
      if (response.headersSent) response.destroy();
      else write(response, 503, relayRejection("unavailable", Math.floor(Date.now() / 1000)));
    });
  });
  server.on("connection", (socket) => {
    const address = socket.remoteAddress ?? "";
    const count = connections.get(address) ?? 0;
    if (count >= maxPerAddress) {
      socket.destroy();
      return;
    }
    connections.set(address, count + 1);
    // Enforce an absolute initial header deadline even when a client trickles bytes.
    const headerDeadline = setTimeout(() => socket.destroy(), headersTimeout);
    headerDeadline.unref();
    firstHeaderTimers.set(socket, headerDeadline);
    socket.once("close", () => {
      clearTimeout(headerDeadline);
      const remaining = connections.get(address)! - 1;
      if (remaining === 0) connections.delete(address);
      else connections.set(address, remaining);
    });
  });
  server.maxConnections = 128;
  server.maxRequestsPerSocket = 100;
  return server;
}
