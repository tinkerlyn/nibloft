import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import {
  MAX_PUSH_BODY_BYTES,
  NONCE_WINDOW_SECONDS,
  PUSH_VERSION_RANGE,
  enrollmentProofSchema,
  enrollmentRedeemSchema,
  enrollmentStartSchema,
  feedbackRequestSchema,
  installationRevokeSchema,
  parsePushBody,
  readSenderProof,
  readInstallationSignature,
  rateLimitedResponse,
  relayRejection,
  sendRequestSchema,
} from "@nibloft/mobile-push-contract";
import type { Delivery } from "./delivery/index.js";
import { databaseBusy } from "./delivery/store.js";
import type { EnrollmentService } from "./enrollment/service.js";
import { relaySource, type TrustedProxy } from "./enrollment/source.js";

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
  revoked: 200,
  nonce_invalid: 409,
  attempt_spent: 409,
  enrollment_rejected: 409,
  capability_mismatch: 409,
  route_unavailable: 409,
  installation_limit: 409,
} as const;

export function write(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

export function readBody(request: IncomingMessage): Promise<string | undefined> {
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
  trustedProxy?: TrustedProxy;
};

type AdditionalRoute = (request: IncomingMessage, response: ServerResponse, source: string | undefined) => boolean | Promise<boolean>;
export type HttpMetric = { at: number; route: string; status: number };
const routes = new Set([
  "/health",
  "/discovery",
  "/v1/nonce",
  "/v1/send",
  "/v1/feedback",
  "/v1/enrollment/start",
  "/v1/enrollment/proof",
  "/v1/enrollment/redeem",
  "/v1/installation/revoke/app",
  "/v1/installation/revoke/sender",
]);

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  delivery: Delivery | undefined,
  additionalRoute: AdditionalRoute | undefined,
  exposeRouteHealth: boolean,
  source: string | undefined,
) {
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
    if (additionalRoute && (await additionalRoute(request, response, source))) return;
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

export function createRelayHttpServer(
  delivery?: Delivery,
  additionalRoute?: AdditionalRoute,
  options: IngressOptions = {},
  record: (event: HttpMetric) => void = () => {},
) {
  const maxPerAddress = options.maxConnectionsPerAddress ?? (options.trustedProxy ? 128 : 8);
  const headersTimeout = options.headersTimeoutMs ?? 1500;
  const requestTimeout = options.requestTimeoutMs ?? 4000;
  const connections = new Map<string, number>();
  const firstHeaderTimers = new WeakMap<Socket, NodeJS.Timeout>();
  const source = relaySource(options.trustedProxy);
  const server = createServer({ headersTimeout, requestTimeout, connectionsCheckingInterval: 250 }, (request, response) => {
    clearTimeout(firstHeaderTimers.get(request.socket));
    firstHeaderTimers.delete(request.socket);
    response.once("finish", () => {
      try {
        record({ at: Date.now(), route: request.url && routes.has(request.url) ? request.url : "other", status: response.statusCode });
      } catch {
        // Telemetry is best effort.
      }
    });
    void handle(request, response, delivery, additionalRoute, options.exposeRouteHealth ?? false, source(request)).catch((error: unknown) => {
      if (response.headersSent) response.destroy();
      else if (databaseBusy(error)) {
        response.setHeader("retry-after", "1");
        write(response, 429, rateLimitedResponse(1, delivery?.wallTime() ?? Math.floor(Date.now() / 1000)));
      } else write(response, 503, relayRejection("unavailable", Math.floor(Date.now() / 1000)));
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

const enrollmentRoutes = {
  "/v1/enrollment/start": enrollmentStartSchema,
  "/v1/enrollment/proof": enrollmentProofSchema,
  "/v1/enrollment/redeem": enrollmentRedeemSchema,
  "/v1/installation/revoke/app": installationRevokeSchema,
  "/v1/installation/revoke/sender": installationRevokeSchema,
} as const;

export function createEnrollmentRoute(enrollment: EnrollmentService, delivery: Delivery): AdditionalRoute {
  return async (request, response, source) => {
    if (request.method === "GET" && request.url === "/v1/nonce") {
      if (!source) {
        write(response, 400, relayRejection("payload_rejected", delivery.wallTime()));
        return true;
      }
      const result = enrollment.nonce(source);
      if ("status" in result) response.setHeader("retry-after", result.retryAfterSeconds);
      else {
        const windowEnd = result.relayTime - (result.relayTime % NONCE_WINDOW_SECONDS) + NONCE_WINDOW_SECONDS;
        // nginx treats the absolute expiration second as usable. Expire at the last second of this window.
        response.setHeader("x-accel-expires", `@${windowEnd - 1}`);
      }
      write(response, "status" in result ? 429 : 200, result);
      return true;
    }

    if (request.method !== "POST" || !request.url || !Object.hasOwn(enrollmentRoutes, request.url)) return false;
    const path = request.url as keyof typeof enrollmentRoutes;
    const raw = await readBody(request);
    const parsed = raw === undefined ? undefined : parsePushBody(enrollmentRoutes[path], raw);
    if (!source || !parsed?.success) {
      if (!parsed?.success) response.setHeader("connection", "close");
      write(response, 400, relayRejection("payload_rejected", delivery.wallTime()));
      return true;
    }
    const body = parsed.data;
    const sender = path === "/v1/enrollment/redeem" || path === "/v1/installation/revoke/sender";
    const proof = sender ? readSenderProof(request.headers) : undefined;
    const signature = sender ? proof?.signature : readInstallationSignature(request.headers);
    if (!signature) {
      write(response, 409, relayRejection("enrollment_rejected", delivery.wallTime()));
      return true;
    }

    let result;
    if ("target" in body) result = enrollment.start(body, signature, source);
    else if ("receipt" in body) result = enrollment.proof(body, signature);
    else if ("grant" in body) result = enrollment.redeem(body, proof!);
    else result = enrollment.revoke(body, proof ? { action: "sender-revoke", proof } : { action: "app-revoke", signature }, source);

    if ("status" in result && result.status === "rate_limited") response.setHeader("retry-after", result.retryAfterSeconds);
    write(response, "status" in result ? statuses[result.status] : path === "/v1/enrollment/start" ? 202 : 200, result);
    return true;
  };
}
