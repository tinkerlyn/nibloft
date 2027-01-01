import type { FastifyPluginAsync } from "fastify";
import { updatePluginInput } from "@nibloft/shared";
import { audit } from "../audit.js";
import { notFound, parseBody, requireUser } from "../http.js";
import { requireOwner, spaceTarget } from "./workspaces.js";

/** The features an owner can switch on in their space (space-features.ts). Members read which are on with the list of spaces. */
export const spaceFeatureRoutes: FastifyPluginAsync = async (app) => {
  app.get<{ Params: { id: string } }>("/:id/features", async (req) => {
    requireOwner(app.db, requireUser(req).id, req.params.id);
    return { features: app.spaceFeatures.list(app.db, req.params.id) };
  });

  app.patch<{ Params: { id: string; feature: string } }>("/:id/features/:feature", async (req) => {
    const user = requireUser(req);
    const { id, feature } = req.params;
    return app.db.transaction(
      (tx) => {
        const space = requireOwner(tx, user.id, id);
        if (!app.spaceFeatures.list(tx, id).some((found) => found.id === feature)) throw notFound();
        const details = app.spaceFeatures.update(tx, id, feature, parseBody(updatePluginInput, req.body));
        if ("enabled" in details || details.settings?.length)
          audit(tx, req, { action: "workspace.feature_set", target: spaceTarget(space), details }, { atomic: true });
        return { features: app.spaceFeatures.list(tx, id) };
      },
      { behavior: "immediate" },
    );
  });
};
