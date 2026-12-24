import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import { deviceClientPolicyRoutes } from "../client-policy.js";
import { deviceDraftRecoveryRoutes } from "../routes/team-draft-recovery.js";
import { deviceTeamDirectoryRoutes } from "../routes/team-groups.js";
import { deviceTeamDiscoveryRoutes } from "../routes/team-discovery.js";
import { deviceTeamInvitationRoutes } from "../routes/team-invitations.js";
import { mobileDiscoveryRoutes, type MobileAdvertisement } from "./discovery.js";

export interface MobileArea {
  routes: FastifyPluginAsync;
  describe: (app: FastifyInstance) => MobileAdvertisement;
}

export const mobileRoutes: FastifyPluginAsync = async (app) => {
  const areas: MobileArea[] = [
    (await import("./sessions/index.js")).mobileArea,
    (await import("./catalog/index.js")).mobileArea,
    (await import("./library/index.js")).mobileArea,
    (await import("./changes/index.js")).mobileArea,
    (await import("./commands/index.js")).mobileArea,
    (await import("./documents/index.js")).mobileArea,
    (await import("./assets/index.js")).mobileArea,
    (await import("./annotations/index.js")).mobileArea,
    (await import("./database/index.js")).mobileArea,
    (await import("./surfaces/index.js")).mobileArea,
    (await import("./personal/index.js")).mobileArea,
    (await import("./push/index.js")).mobileArea,
    (await import("./parity/sharing/index.js")).mobileArea,
    (await import("./parity/space-admin/index.js")).mobileArea,
    (await import("./parity/content-admin/index.js")).mobileArea,
    (await import("./parity/account-admin/index.js")).mobileArea,
    (await import("./parity/actions/index.js")).mobileArea,
  ];
  for (const { routes } of areas) await app.register(routes);
  await app.register(deviceClientPolicyRoutes);
  await app.register(deviceDraftRecoveryRoutes);
  await app.register(deviceTeamInvitationRoutes);
  await app.register(deviceTeamDiscoveryRoutes);
  await app.register(deviceTeamDirectoryRoutes);

  await app.register(mobileDiscoveryRoutes, {
    describe: () => {
      const operations: Record<string, object> = { access: { scopedRequests: true } };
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
