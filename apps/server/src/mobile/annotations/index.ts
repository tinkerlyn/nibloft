import type { FastifyRequest } from "fastify";
import { MOBILE_ANNOTATION_BODY_LIMIT, mobileAnnotationBatch, mobileAnnotationReadQuery, mobileAnnotationWrite, t } from "@nibloft/shared";
import { HttpError, parseBody } from "../../http.js";
import type { MobileRouteScope } from "../access.js";
import { observeMobileAnnotationWatermark } from "../changes/generation.js";
import { catalogPublicationError } from "../changes/publication.js";
import type { MobileArea } from "../index.js";
import { readAnnotations } from "./read.js";
import { writeAnnotations } from "./write.js";

const scope = (method: "GET" | "POST") =>
  ({
    credentials: "device",
    kind: "account",
    target: "self",
    minimum: method === "GET" ? "viewer" : "full",
    methods: [method],
    guests: { method, route: method === "GET" ? "/api/attachments/:id/annotations" : "/api/attachments/:id/annotations/batch" },
  }) as const satisfies MobileRouteScope;

export const mobileArea: MobileArea = {
  describe: () => ({ operations: { annotations: { reconcile: true } } }),
  routes: async (app) => {
    function publish<T extends { incarnation: string }>(reply: Parameters<typeof catalogPublicationError>[0], result: T) {
      try {
        observeMobileAnnotationWatermark(app.db, result.incarnation);
      } catch (error) {
        return catalogPublicationError(reply, error);
      }
      return result;
    }

    const budget = (max: number) => ({
      max,
      timeWindow: "1 minute",
      keyGenerator: (req: FastifyRequest) => req.mobilePrincipal!.sessionId,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });
    const readLimit = app.rateLimit(budget(120));
    const writeLimit = app.rateLimit(budget(60));
    app.get("/v1/annotations", { exposeHeadRoute: false, config: { mobileScopes: [scope("GET")] } }, async (req, reply) => {
      await readLimit.call(app, req, reply);
      return publish(reply, await readAnnotations(req, reply, parseBody(mobileAnnotationReadQuery, req.query)));
    });
    const options = { bodyLimit: MOBILE_ANNOTATION_BODY_LIMIT, config: { mobileScopes: [scope("POST")] } };
    app.post("/v1/annotations", options, async (req, reply) => {
      await writeLimit.call(app, req, reply);
      const { command, ...input } = parseBody(mobileAnnotationWrite, req.body);
      const [outcome] = await writeAnnotations(req, { ...input, commands: [command] });
      return publish(reply, { incarnation: input.incarnation, outcome });
    });
    app.post("/v1/annotations/batch", options, async (req, reply) => {
      await writeLimit.call(app, req, reply);
      const input = parseBody(mobileAnnotationBatch, req.body);
      return publish(reply, { incarnation: input.incarnation, outcomes: await writeAnnotations(req, input) });
    });
  },
};
