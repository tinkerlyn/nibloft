import { t } from "@nibloft/shared";
import type { FastifyPluginAsync, FastifyRequest, RouteShorthandOptions } from "fastify";
import type { ZodType } from "zod";
import { HttpError } from "../http.js";
import { requestCredential } from "./access.js";
import { AI_BODY_LIMIT, confirmInput, modelsInput, quoteInput, statusInput } from "./provider.js";
import type { AiService } from "./service.js";

export const AI_BROWSER_PREFIX = "/api/ai/v1";
export const AI_DEVICE_PREFIX = "/api/mobile/v1/ai";
export const AI_ASSERTION_PATH = "/ai/verify-actor";

export function aiBody<T>(req: FastifyRequest, schema: ZodType<T>): T {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "unsupported_media_type", t("error.invalidInput"));
  }
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || Object.keys(req.query as object).length) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  return parsed.data;
}

export const aiRoutes: FastifyPluginAsync<{ service: AiService; device?: boolean }> = async (app, { service, device }) => {
  const options: RouteShorthandOptions = {
    bodyLimit: AI_BODY_LIMIT,
    config: device
      ? { mobileScopes: [{ credentials: "device", kind: "account", target: "self", minimum: "full", methods: ["POST"], guests: false }] as const }
      : {},
  };
  app.post("/models", options, async (req) => service.models(requestCredential(req), aiBody(req, modelsInput)));
  app.post("/quotes", options, async (req, reply) => reply.code(201).send(await service.quote(requestCredential(req), aiBody(req, quoteInput))));
  app.post("/requests", options, async (req, reply) => {
    const result = await service.confirm(requestCredential(req), aiBody(req, confirmInput));
    return reply.code(result.code).send(result.body);
  });
  app.post("/status", options, async (req, reply) => {
    const result = await service.status(requestCredential(req), aiBody(req, statusInput));
    return reply.code(result.code).send(result.body);
  });
};
