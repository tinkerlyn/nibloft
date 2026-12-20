import { listProperties } from "../../../databases.js";
import type { FastifyRequest } from "fastify";
import { captureTargetInput } from "@nibloft/shared";
import { presettable, readCaptureTarget, saveCaptureTarget } from "../../../capture.js";
import { notFound, parseBody, requireUser } from "../../../http.js";
import { deleteAccount } from "./delete-account.js";
import { deviceActionBody } from "./inputs.js";
import type { MobileArea } from "../../index.js";
import { recheckMobileAccess, type MobileRouteScope } from "../../access.js";
import { createRevisions } from "../../commands/revisions.js";
import { mobileGeneration } from "../../commands/generation.js";
import { preferencesTarget } from "./preferences.js";
import { exchangeStepUp, startStepUp, stepUpBrowser } from "./step-up.js";
import { endBrowserSession, endOtherSessions, listBrowserSessions } from "./sessions.js";

const PATH = "/v1/account";

function self(method: "GET" | "POST"): MobileRouteScope {
  return {
    credentials: "device",
    methods: [method],
    kind: "account",
    minimum: method === "GET" ? "viewer" : "full",
    target: "self",
    guests: { method, route: method === "GET" ? "/api/auth/me" : "/api/auth/2fa/setup" },
  };
}

export const mobileArea: MobileArea = {
  describe: () => ({
    operations: {
      accountAdmin: {
        preferences: true,
        readerPreferences: true,
        deletion: true,
        security: true,
        administration: true,
        captureTarget: true,
        otherSessions: true,
      },
    },
  }),
  routes: async (app) => {
    const { db } = app;
    app.get(PATH + "/preferences", { exposeHeadRoute: false, config: { mobileScopes: [self("GET")] } }, async (req) =>
      db.transaction((tx) => {
        recheckMobileAccess(tx, req);
        const { sessionId, user } = req.mobilePrincipal!;
        const incarnation = mobileGeneration(tx);
        const revisions = createRevisions({ sessionId, userId: user.id, incarnation }, app.config.appSecret);
        return { incarnation, ...preferencesTarget(tx, user.id, revisions).snapshot() };
      }),
    );

    for (const method of ["GET", "PUT"] as const) {
      app.route({
        method,
        url: PATH + "/capture-target",
        exposeHeadRoute: false,
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: [method],
              kind: "account",
              minimum: method === "GET" ? "viewer" : "full",
              target: "self",
              guests: { method, route: "/api/capture/target" },
            },
          ],
        },
        handler: async (req) =>
          db.transaction((tx) => {
            recheckMobileAccess(tx, req);
            const user = requireUser(req);
            if (method === "PUT") saveCaptureTarget(tx, user, parseBody(captureTargetInput, req.body).target);
            const info = readCaptureTarget(tx, user.id);
            const presets =
              info.page?.kind === "database" && info.target
                ? listProperties(tx, info.page.id).flatMap((column) => {
                    const value = info.target?.values[column.id];
                    return value && presettable(column) ? [{ id: column.id, column: column.name, value }] : [];
                  })
                : [];
            return { ...info, presets };
          }),
      });
    }

    app.delete(
      PATH,
      {
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["DELETE"],
              kind: "account",
              minimum: "full",
              target: "self",
              stepUp: "account-deletion",
              guests: { method: "DELETE", route: "/api/auth/me" },
            },
          ],
        },
      },
      async (req) => {
        deleteAccount(req, requireUser(req), (tx) => {
          recheckMobileAccess(tx, req);
          deviceActionBody(req);
        });
        return { ok: true, purgeLocalData: true };
      },
    );

    // The account's browser sessions and the calling device's "sign out everywhere else". See the README's Sessions section.
    app.get(PATH + "/browser-sessions", { exposeHeadRoute: false, config: { mobileScopes: [self("GET")] } }, async (req) =>
      db.transaction((tx) => {
        recheckMobileAccess(tx, req);
        return { browserSessions: listBrowserSessions(tx, app.config.appSecret, requireUser(req).id) };
      }),
    );

    app.delete<{ Params: { id: string } }>(
      PATH + "/browser-sessions/:id",
      {
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["DELETE"],
              kind: "account",
              minimum: "full",
              target: { browserSessionParam: "id" },
              stepUp: "account-security",
              guests: { method: "DELETE", route: "/api/auth/me" },
            },
          ],
        },
      },
      async (req, reply) => {
        const user = requireUser(req);
        db.transaction(
          (tx) => {
            recheckMobileAccess(tx, req);
            if (!endBrowserSession(tx, req, user.id, req.params.id)) throw notFound();
          },
          { behavior: "immediate" },
        );
        app.collab.closeEndedSessions(user.id);
        return reply.status(204).send();
      },
    );

    app.post(
      PATH + "/end-other-sessions",
      {
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["POST"],
              kind: "account",
              minimum: "full",
              target: "self",
              stepUp: "account-security",
              guests: { method: "POST", route: "/api/auth/logout-everywhere" },
            },
          ],
        },
      },
      async (req) => {
        const user = requireUser(req);
        const ended = db.transaction(
          (tx) => {
            recheckMobileAccess(tx, req);
            deviceActionBody(req);
            return endOtherSessions(tx, req, user.id, req.mobilePrincipal!.sessionId);
          },
          { behavior: "immediate" },
        );
        app.collab.closeEndedSessions(user.id);
        return { ok: true, ended };
      },
    );

    for (const [action, handle] of [
      ["start", startStepUp],
      ["exchange", exchangeStepUp],
    ] as const) {
      app.post(PATH + "/step-up/" + action, { config: { mobileScopes: [self("POST")] } }, async (req: FastifyRequest) =>
        db.transaction(
          (tx) => {
            recheckMobileAccess(tx, req);
            return handle(req, tx, req.mobilePrincipal!);
          },
          { behavior: "immediate" },
        ),
      );
    }

    app.post(PATH + "/step-up/browser", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => stepUpBrowser(req, reply));
  },
};
