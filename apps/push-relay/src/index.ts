import type { Server } from "node:http";
import { pathToFileURL } from "node:url";
import { createAdminServer } from "./admin/http.js";
import { configNonceKey, loadAdminToken, loadConfig, loadWorkerRoutes, MissingRevocationsPath, type RelayConfig } from "./config.js";
import { Delivery, RelayStore, defaultDeliveryLimits, type EnrollmentDelivery } from "./delivery/index.js";
import { EnrollmentService } from "./enrollment/service.js";
import { EnrollmentUnavailable } from "./delivery/types.js";
import { RevocationList, type RevocationLog } from "./enrollment/revocations.js";
import { EnrollmentStore } from "./enrollment/store.js";
import { createEnrollmentRoute, createRelayHttpServer, type HttpMetric } from "./http.js";

export { loadConfig } from "./config.js";
export { createRelayHttpServer } from "./http.js";
export * from "./delivery/index.js";

type RelayOptions = Pick<
  ConstructorParameters<typeof Delivery>[0],
  "role" | "serverQuota" | "instanceLimits" | "now" | "monotonic" | "connect" | "log" | "challengeRenewalReserve"
>;
const jsonLog = (record: object) => console.log(JSON.stringify(record));

export function createRelay(config: RelayConfig, enrollment: (store: RelayStore) => EnrollmentDelivery, options: RelayOptions = {}) {
  const store = new RelayStore(config.databasePath);
  try {
    const delivery = new Delivery({
      store,
      enrollment: enrollment(store),
      routes:
        options.role === "admission"
          ? config.routes.map(({ topic, environment, confirmTokenErrors }) => ({ topic, environment, confirmTokenErrors }))
          : loadWorkerRoutes(config.routes),
      limits: config.limits,
      stopTimeoutMs: config.stopTimeoutMs,
      share: config.share,
      log: jsonLog,
      ...options,
      collapseKey: config.collapseKey,
      budgetKey: config.budgetKey,
    });
    return { delivery, store };
  } catch (error) {
    store.close();
    throw error;
  }
}

export function createEnrolledRelay(
  config: RelayConfig,
  {
    policyLog = jsonLog,
    ...options
  }: Omit<RelayOptions, "serverQuota" | "challengeRenewalReserve"> & {
    policyLog?: (event: RevocationLog) => void;
  } = {},
) {
  if (!config.revocationsPath?.trim()) throw new MissingRevocationsPath();
  const revocations = new RevocationList(config.revocationsPath, policyLog);
  let enrollment!: EnrollmentStore;
  const { delivery, store } = createRelay(
    config,
    (store) => (enrollment = new EnrollmentStore(store, config.budgetKey, () => Math.floor((options.now ?? Date.now)() / 1000), revocations)),
    {
      ...options,
      serverQuota: (instance) => enrollment.quota(instance),
      challengeRenewalReserve:
        config.challengeRenewalReserve ?? Math.max(1, Math.floor((config.limits?.challengeRecords ?? defaultDeliveryLimits.challengeRecords) / 5)),
    },
  );
  const service = new EnrollmentService(store, enrollment, delivery, config.budgetKey, configNonceKey(config), revocations);
  try {
    service.applyRevocations();
    return { delivery, store, enrollment, service };
  } catch (error) {
    store.close();
    throw error;
  }
}

function run(configPath: string) {
  const role = process.env.PUSH_RELAY_ROLE ?? "combined";
  if (role !== "combined" && role !== "admission" && role !== "worker") throw new Error("Invalid relay role");
  const config = loadConfig(configPath);
  const adminToken = config.admin && role !== "admission" ? loadAdminToken(config.admin.tokenPath) : undefined;
  const { delivery, store, enrollment, service } = createEnrolledRelay(config, { role: role === "admission" ? "admission" : "worker" });

  const ingress: Record<string, Record<number, number>> = {};
  const record = (event: HttpMetric) => {
    const statuses = (ingress[event.route] ??= {});
    statuses[event.status] = (statuses[event.status] ?? 0) + 1;
    jsonLog({ event: "public_request", ...event });
  };
  const servers: Server[] = [];
  let stopping = false;
  const close = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(cleanup);
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    await delivery.stop();
    store.close();
  };
  const shutdown = () => {
    void close().catch(() => {
      jsonLog({ event: "shutdown_failed" });
      process.exitCode = 1;
    });
  };

  if (role !== "worker") {
    const publicServer = createRelayHttpServer(delivery, createEnrollmentRoute(service, delivery), config.ingress, record);
    servers.push(publicServer);
    publicServer.listen(config.port, config.host ?? "127.0.0.1");
  }
  if (config.admin && adminToken) {
    const admin = createAdminServer({
      token: adminToken,
      store,
      delivery,
      enrollment,
      service,
      counters: () => ingress,
      log: (event) => jsonLog({ event: "operator_request", ...event }),
      restartForRotation: () => {
        if (stopping) return undefined;
        try {
          const candidate = loadConfig(configPath);
          if (
            candidate.databasePath !== config.databasePath ||
            candidate.revocationsPath !== config.revocationsPath ||
            !Buffer.from(candidate.budgetKey).equals(config.budgetKey) ||
            !Buffer.from(candidate.collapseKey).equals(config.collapseKey) ||
            !Buffer.from(configNonceKey(candidate)).equals(configNonceKey(config))
          ) {
            return undefined;
          }
          loadWorkerRoutes(candidate.routes);
          if (candidate.admin) loadAdminToken(candidate.admin.tokenPath);
        } catch {
          return undefined;
        }
        // The supervisor restarts the process from the updated configuration after the worker drains.
        return shutdown;
      },
    });
    servers.push(admin);
    admin.listen(config.admin.port, "127.0.0.1");
  }
  for (const server of servers) {
    server.on("error", () => {
      jsonLog({ event: "listen_failed" });
      process.exitCode = 1;
      shutdown();
    });
  }
  const cleanup = setInterval(() => {
    try {
      service.cleanup();
    } catch {
      jsonLog({ event: "enrollment_cleanup_failed" });
    }
  }, 1000);
  if (role !== "admission") delivery.start();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, shutdown);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const configPath = process.env.PUSH_RELAY_CONFIG;
  try {
    if (!configPath) throw new Error("Missing relay configuration");
    run(configPath);
  } catch (error) {
    if (error instanceof MissingRevocationsPath) jsonLog({ event: "startup_failed", cause: error.message });
    else if (!(error instanceof EnrollmentUnavailable)) jsonLog({ event: "startup_failed" });
    process.exitCode = 1;
  }
}
