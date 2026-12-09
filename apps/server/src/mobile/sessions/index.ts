import { and, eq, gt } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { t } from "@nibloft/shared";
import { SESSION_COOKIE } from "../../auth/sessions.js";
import { hashToken } from "../../auth/tokens.js";
import { sessions } from "../../db/schema.js";
import { HttpError, notFound, requireUser, unauthorized } from "../../http.js";
import { toPublicUser } from "../../users.js";
import type { MobileArea } from "../index.js";
import { mobileClient } from "./client.js";
import { authorizeDevice } from "./grants.js";
import { deviceSessions } from "./schema.js";
import { describeDevice, deviceRevocationRecorded, listDeviceActivity, listDevices, revokeDevices } from "./store.js";

const PATH = "/v1/sessions";
const API = "/api/mobile" + PATH;

/**
 * S03: a mobile principal carries the user's full account permissions. Every admitted handler must
 * enforce current resource permissions, locks and lifecycle rules. Match registered routes and methods here.
 */
export function mobileRouteAllowed(method: string, route: string | null) {
  if (method === "GET") {
    return route === API || route === API + "/current" || route === "/api/mobile/discovery" || route === "/api/capabilities";
  }
  return method === "DELETE" && route === API + "/:id";
}

function sessionOwner(req: FastifyRequest) {
  const user = requireUser(req);
  if (!req.mobilePrincipal && (!req.cookies[SESSION_COOKIE] || req.tokenScope)) throw unauthorized();
  return user;
}

export const mobileArea: MobileArea = {
  describe: (app) => ({
    oauthClient: mobileClient(app.config),
    operations: { sessions: { signIn: true, refresh: true, revoke: true } },
  }),
  routes: async (app) => {
    const { db } = app;
    app.post(PATH + "/authorize", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
      reply.header("cache-control", "no-store");
      // A cross-origin browser cannot post JSON here without CORS. The global hook checks Origin too.
      if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
        throw new HttpError(415, "invalid_input", t("error.invalidInput"));
      return authorizeDevice(req);
    });

    app.get(PATH, async (req, reply) => {
      reply.header("cache-control", "no-store");
      const user = sessionOwner(req);
      const devices = listDevices(db, user.id);
      if (req.mobilePrincipal) return { sessions: devices };
      const browserHash = hashToken(req.cookies[SESSION_COOKIE]!);
      const browsers = db
        .select({ hash: sessions.tokenHash, createdAt: sessions.createdAt, expiresAt: sessions.expiresAt })
        .from(sessions)
        .where(and(eq(sessions.userId, user.id), gt(sessions.expiresAt, new Date())))
        .all();
      return {
        sessions: devices,
        activity: listDeviceActivity(db, user.id),
        browserSessions: browsers.map(({ hash, createdAt, expiresAt }) => ({ current: hash === browserHash, createdAt, expiresAt })),
      };
    });

    app.get(PATH + "/current", async (req, reply) => {
      reply.header("cache-control", "no-store");
      const principal = req.mobilePrincipal;
      if (!principal) throw unauthorized();
      const session = db.select().from(deviceSessions).where(eq(deviceSessions.id, principal.sessionId)).get();
      if (!session) throw notFound();
      return { user: toPublicUser(principal.user), session: describeDevice(session) };
    });

    app.delete<{ Params: { id: string } }>(PATH + "/:id", async (req, reply) => {
      const user = sessionOwner(req);
      db.transaction(
        (tx) => {
          const session = tx
            .select({ id: deviceSessions.id })
            .from(deviceSessions)
            .where(and(eq(deviceSessions.id, req.params.id), eq(deviceSessions.userId, user.id)))
            .get();
          if (!session) {
            if (deviceRevocationRecorded(tx, user.id, req.params.id)) return;
            throw notFound();
          }
          revokeDevices(tx, req, { userId: user.id, sessionId: session.id }, "user_revoked");
        },
        { behavior: "immediate" },
      );
      return reply.header("cache-control", "no-store").status(204).send();
    });
  },
};
