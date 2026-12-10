import { pathToFileURL } from "node:url";
import { loadConfig, loadWorkerRoutes, type RelayConfig } from "./config.js";
import { Delivery, RelayStore, type EnrollmentDelivery } from "./delivery/index.js";
import { createRelayHttpServer } from "./http.js";

export { loadConfig } from "./config.js";
export { createRelayHttpServer } from "./http.js";
export * from "./delivery/index.js";

type RelayRoleOptions = Pick<NonNullable<ConstructorParameters<typeof Delivery>[0]>, "role" | "serverQuota" | "instanceLimits">;

export function createRelay(config: RelayConfig, enrollment: (store: RelayStore) => EnrollmentDelivery, options: RelayRoleOptions = {}) {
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
      ...options,
      collapseKey: config.collapseKey,
      budgetKey: config.budgetKey,
      log: (record) => console.log(JSON.stringify(record)),
    });
    return { delivery, store };
  } catch (error) {
    store.close();
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const configPath = process.env.PUSH_RELAY_CONFIG;
  if (!configPath) {
    console.info("Set PUSH_RELAY_CONFIG to run the push relay scaffold.");
  } else {
    try {
      const config = loadConfig(configPath);
      // The standalone scaffold has no enrolment adapter. P02a wires the delivery worker and HTTP routes.
      const server = createRelayHttpServer(undefined, undefined, config.ingress);
      server.on("error", () => {
        console.error("Could not listen on the push relay port.");
        process.exitCode = 1;
      });
      server.listen(config.port, "127.0.0.1");
      for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => server.close());
    } catch {
      console.error("Push relay configuration is invalid or unreadable.");
      process.exitCode = 1;
    }
  }
}
