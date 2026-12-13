import { and, eq, gt } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { t } from "@nibloft/shared";
import { SESSION_COOKIE } from "../../auth/sessions.js";
import { hashToken } from "../../auth/tokens.js";
import { sessions } from "../../db/schema.js";
import { HttpError, notFound, requireUser, unauthorized } from "../../http.js";
import { toPublicUser } from "../../users.js";
import { ownedDevice, recheckMobileAccess } from "../access.js";
import type { MobileArea } from "../index.js";
import { droppedMobileRedirects, mobileClient } from "./client.js";
import { authorizeDevice } from "./grants.js";
import { passwordSignIn, passwordSignInAvailable, passwordSignInCode } from "./password.js";
import { passwordAllowed } from "../../routes/sso.js";
import { deviceSessions } from "./schema.js";
import { describeDevice, deviceRevocationRecorded, listDeviceActivity, listDevices, revokeDevices } from "./store.js";

const PATH = "/v1/sessions";

function sessionOwner(req: FastifyRequest) {
  const user = requireUser(req);
  if (!req.mobilePrincipal && (!req.cookies[SESSION_COOKIE] || req.tokenScope)) throw unauthorized();
  return user;
}

export const mobileArea: MobileArea = {
  describe: (app) => {
    const client = mobileClient(app.config);
    const signIn = client.redirectUris.length > 0;
    // Where only single sign-on is allowed for members, the app goes straight to the browser.
    const password = signIn && passwordSignInAvailable(app.config) && passwordAllowed(app, "member");
    return {
      oauthClient: signIn ? client : undefined,
      operations: { sessions: { signIn, refresh: true, revoke: true, ...(password && { password }) } },
    };
  },
  routes: async (app) => {
    const { db } = app;
    const dropped = droppedMobileRedirects(app.config);
    if (dropped > 0) {
      app.log.warn(
        `Dropped ${dropped} non-HTTPS iPad sign-in ${dropped === 1 ? "callback" : "callbacks"}. Set MOBILE_OAUTH_ALLOW_CUSTOM_SCHEME=true to allow custom schemes.`,
      );
    }
    app.post(
      PATH + "/authorize",
      {
        config: {
          rateLimit: { max: 30, timeWindow: "1 minute" },
        },
      },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        // A cross-origin browser cannot post JSON here without CORS. The global hook checks Origin too.
        if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
          throw new HttpError(415, "invalid_input", t("error.invalidInput"));
        return authorizeDevice(req);
      },
    );

    // Password sign-in without a browser. The per-IP limits are the browser login's own stores, shared with it, besides
    // the shared account budgets.
    app.post(PATH + "/password", { preHandler: app.passwordLoginLimit }, async (req, reply) => {
      reply.header("cache-control", "no-store");
      return passwordSignIn(req);
    });
    app.post(PATH + "/password/two-factor", { preHandler: app.twoFactorLoginLimit }, async (req, reply) => {
      reply.header("cache-control", "no-store");
      return passwordSignInCode(req);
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
          if (req.mobilePrincipal) recheckMobileAccess(tx, req);
          const now = Date.now();
          const session = ownedDevice(tx, user.id, req.params.id, now);
          if (!session) {
            if (deviceRevocationRecorded(tx, user.id, req.params.id)) return;
            throw notFound();
          }
          revokeDevices(tx, req, { userId: user.id, sessionId: session.id }, "user_revoked", now);
        },
        { behavior: "immediate" },
      );
      return reply.header("cache-control", "no-store").status(204).send();
    });
  },
};
