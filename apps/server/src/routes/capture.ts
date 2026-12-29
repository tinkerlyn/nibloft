import type { FastifyPluginAsync } from "fastify";
import { directedCaptureInput, captureTargetInput } from "@nibloft/shared";
import { parseBody, requireUser } from "../http.js";
import { capture, readCaptureTarget, saveCaptureTarget } from "../capture.js";
import { caller, requestRunner } from "../buttons.js";

export const captureRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  app.get("/inbox", async (req) => {
    requireUser(req);
    return { pageId: null, items: [] };
  });

  for (const path of ["/capture", "/inbox"]) {
    app.post(path, async (req) => {
      const user = requireUser(req);
      const input = parseBody(directedCaptureInput, req.body);
      return { page: await capture(db, app.collab, app.config.appUrl, user, input, caller(app, requestRunner(req).headers)) };
    });

    app.get(path + "/target", async (req) => readCaptureTarget(db, requireUser(req).id));
    app.put(path + "/target", async (req) => ({
      target: saveCaptureTarget(db, requireUser(req), parseBody(captureTargetInput, req.body).target),
    }));
  }
};
