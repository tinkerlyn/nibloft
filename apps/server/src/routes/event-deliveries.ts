import { t } from "@nibloft/shared";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { dismissDelivery, isOffThere, listGivenUp, retryDelivery } from "../event-delivery.js";
import { HttpError, notFound, requireAdmin } from "../http.js";

/** Reactions to changes that were given up, for administrators: the list, "try again" and "dismiss". With it, the link providers that don't answer. */
export const eventDeliveryRoutes: FastifyPluginAsync = async (app) => {
  const { db, eventDelivery } = app;
  app.addHook("preHandler", async (req) => {
    requireAdmin(req);
  });
  type ById = FastifyRequest<{ Params: { id: string } }>;
  const idOf = (req: ById) => {
    if (!/^\d{1,15}$/.test(req.params.id)) throw notFound();
    return Number(req.params.id);
  };

  app.get("/", async () => ({ deliveries: listGivenUp(db, eventDelivery.handlers), linkProviders: app.linkProviders.failing() }));

  app.post("/:id/retry", async (req: ById) => {
    const id = idOf(req);
    if (isOffThere(db, eventDelivery.handlers, id)) throw new HttpError(409, "feature_off", t("error.featureOffThere"));
    if (!retryDelivery(db, id)) throw notFound();
    eventDelivery.look();
    return { ok: true };
  });

  app.delete("/:id", async (req: ById) => {
    if (!dismissDelivery(db, idOf(req))) throw notFound();
    return { ok: true };
  });
};
