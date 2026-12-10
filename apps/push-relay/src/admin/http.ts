import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { apnsRouteSchema, instanceHandleSchema, isCanonicalBase64url } from "@nibloft/mobile-push-contract";
import type { Delivery } from "../delivery/index.js";
import { databaseBusy, type RelayStore } from "../delivery/store.js";
import type { EnrollmentService } from "../enrollment/service.js";
import type { EnrollmentStore } from "../enrollment/store.js";
import { readBody, write, type HttpMetric } from "../http.js";

type Options = {
  token: string;
  store: RelayStore;
  delivery: Delivery;
  enrollment: EnrollmentStore;
  service: EnrollmentService;
  counters: () => object;
  restartForRotation?: () => (() => void) | undefined;
  log?: (record: HttpMetric) => void;
};

const digest = (value: string) => createHash("sha256").update(value).digest();
const redactedId = (value: string) => value.length === 43 && isCanonicalBase64url(value);
const commands = /^\/servers\/([A-Za-z0-9_-]{43})\/(quota|instances|suspend|resume|revoke)$/;
const quota = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 1_000_000);

async function json(request: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const raw = await readBody(request);
  if (!raw) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // All invalid operator requests use the same coarse response.
  }
}

export function createAdminServer(options: Options) {
  const credential = digest(`Bearer ${options.token}`);
  const { delivery, enrollment, service, store } = options;
  const server = createServer({ headersTimeout: 1500, requestTimeout: 4000, connectionsCheckingInterval: 250 }, (request, response) => {
    let label = "other";
    response.once("finish", () => {
      try {
        options.log?.({ at: Date.now(), route: label, status: response.statusCode });
      } catch {
        // Telemetry is best effort.
      }
    });
    const deny = (status: number, error: string) => write(response, status, { status: error });
    const act = async () => {
      const auth = request.headersDistinct.authorization;
      if (auth?.length !== 1 || !timingSafeEqual(credential, digest(auth[0]))) {
        response.setHeader("www-authenticate", "Bearer");
        return deny(401, "unauthorized");
      }

      const url = new URL(request.url ?? "/", "http://localhost");
      const { pathname } = url;
      if (request.method === "GET" && pathname === "/health") {
        label = "health";
        const health = delivery.health();
        return write(response, health.healthy ? 200 : 503, health);
      }
      if (request.method === "GET" && pathname === "/metrics") {
        label = "metrics";
        return write(response, 200, { routes: delivery.health().routes, ingress: options.counters() });
      }
      if (request.method === "GET" && pathname === "/servers") {
        label = "servers";
        const after = url.searchParams.get("after") ?? "";
        if (after && !redactedId(after)) return deny(400, "payload_rejected");
        const servers = enrollment.listServers(after, 101, delivery.wallTime());
        const more = servers.length === 101;
        if (more) servers.pop();
        return write(response, 200, { servers, next: more ? servers.at(-1)?.id : null });
      }
      if (request.method === "PUT" && pathname === "/servers") {
        label = "register_server";
        const body = await json(request);
        const instance = instanceHandleSchema.safeParse(body?.instanceHandle);
        if (!instance.success || !body || Object.keys(body).length !== 1) return deny(400, "payload_rejected");
        const id = store.transaction(() => enrollment.ensureServer(instance.data, delivery.wallTime() + 300));
        return write(response, 200, { id });
      }
      if (request.method === "POST" && pathname === "/routes/retry") {
        label = "route_retry";
        const route = apnsRouteSchema.safeParse(await json(request));
        if (!route.success) return deny(400, "payload_rejected");
        return delivery.retryRoute(route.data) ? write(response, 200, { status: "updated" }) : deny(404, "not_found");
      }
      if (request.method === "POST" && pathname === "/rotation/restart") {
        label = "rotation_restart";
        const restart = options.restartForRotation?.();
        if (!restart) return deny(409, "rotation_unavailable");
        response.once("finish", restart);
        return write(response, 202, { status: "restarting" });
      }

      const [, id, command] = commands.exec(pathname) ?? [];
      if (id && redactedId(id)) {
        if (request.method === "PUT" && command === "quota") {
          label = "quota";
          const body = await json(request);
          if (!body || Object.keys(body).length !== 2 || !quota(body.pendingAlert) || !quota(body.acceptedAlert)) return deny(400, "payload_rejected");
          const { pendingAlert, acceptedAlert } = body;
          return store.transaction(() => enrollment.setQuota(id, pendingAlert, acceptedAlert))
            ? write(response, 200, { status: "updated" })
            : deny(404, "not_found");
        }
        if (request.method === "PUT" && command === "instances") {
          label = "instances";
          const body = await json(request);
          const instance = instanceHandleSchema.safeParse(body?.instanceHandle);
          if (!instance.success || !body || Object.keys(body).length !== 1) return deny(400, "payload_rejected");
          return store.transaction(() => enrollment.assignInstance(id, instance.data))
            ? write(response, 200, { status: "updated" })
            : deny(409, "assignment_rejected");
        }
        if (request.method === "POST" && (command === "resume" || command === "suspend" || command === "revoke")) {
          label = command;
          const state = command === "resume" ? "active" : command === "suspend" ? "suspended" : "revoked";
          return service.setServerState(id, state) ? write(response, 200, { status: "updated" }) : deny(409, "state_change_rejected");
        }
      }
      deny(404, "not_found");
    };

    void act().catch((error: unknown) => {
      if (response.headersSent) return response.destroy();
      if (databaseBusy(error)) {
        response.setHeader("retry-after", "1");
        return deny(429, "rate_limited");
      }
      return deny(503, "unavailable");
    });
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 50;
  return server;
}
