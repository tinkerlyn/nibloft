import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { mobileDiscoveryRoutes, type MobileAdvertisement } from "./discovery.js";

export interface MobileArea {
  routes: FastifyPluginAsync;
  describe: (app: FastifyInstance) => MobileAdvertisement;
}

export const mobileRoutes: FastifyPluginAsync = async (app) => {
  const areas: MobileArea[] = [
    // Each area adds one entry, e.g. (await import("./sessions/index.js")).mobileArea,
  ];
  for (const { routes } of areas) await app.register(routes);

  await app.register(mobileDiscoveryRoutes, {
    describe: () => {
      const operations: Record<string, object> = {};
      let oauthClient: MobileAdvertisement["oauthClient"];
      for (const area of areas) {
        const info = area.describe(app);
        oauthClient ??= info.oauthClient;
        for (const [name, flags] of Object.entries(info.operations ?? {})) {
          operations[name] = { ...operations[name], ...flags };
        }
      }
      return { operations, oauthClient };
    },
  });
};
