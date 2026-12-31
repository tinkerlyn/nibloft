import { MOBILE_CLIENT_ID, t } from "@nibloft/shared";
import {
  MAX_PUSH_BODY_BYTES,
  eventHandleSchema,
  parsePushBody,
  pushAlertKindSchema,
  readInstallationSignature,
  registrationCommitSchema,
  registrationPrepareSchema,
} from "@nibloft/mobile-push-contract";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { HttpError, notFound } from "../../http.js";
import type { MobileRouteScope } from "../access.js";
import type { MobileArea } from "../index.js";

const prefix = "/v1/push";
const categories = registrationPrepareSchema.extend({
  categories: z
    .array(pushAlertKindSchema)
    .max(pushAlertKindSchema.options.length)
    .refine((value) => new Set(value).size === value.length),
});
const resolution = registrationPrepareSchema.extend({ eventHandle: eventHandleSchema });

function scope(method: "GET" | "POST" | "PATCH" | "DELETE"): { mobileScopes: MobileRouteScope[] } {
  return {
    mobileScopes: [
      {
        credentials: "device",
        methods: [method],
        kind: "account",
        target: "self",
        minimum: method === "GET" ? "viewer" : "full",
        guests: { method, route: method === "POST" ? "/api/comments/notifications/read" : "/api/auth/me" },
      },
    ],
  };
}

function principal(req: FastifyRequest) {
  const identity = req.mobilePrincipal;
  if (!identity || identity.clientId !== MOBILE_CLIENT_ID) throw notFound();
  return { sessionId: identity.sessionId, userId: identity.user.id };
}

/** Apps from before the kinds of version 2 read these answers strictly, so what is new is only for one that asks for it. */
const first = (req: FastifyRequest) => (req.query as { v?: string }).v !== "2";

function parse<T extends z.ZodType>(req: FastifyRequest, schema: T): z.output<T> {
  const parsed = typeof req.body === "string" && parsePushBody(schema, req.body);
  if (!parsed || !parsed.success) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  return parsed.data;
}

export const mobileArea: MobileArea = {
  describe: (app) => {
    const push = app.mobilePush.advertised();
    return push ? { operations: { push } } : {};
  },
  routes: async (app) => {
    const push = app.mobilePush;
    app.removeContentTypeParser("application/json");
    app.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: MAX_PUSH_BODY_BYTES }, (_req, body, done) => {
      try {
        done(null, new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body as Buffer));
      } catch {
        done(new HttpError(400, "invalid_input", t("error.invalidInput")));
      }
    });
    const guard = app.rateLimit({
      max: 30,
      timeWindow: "1 minute",
      keyGenerator: (req) => req.mobilePrincipal!.sessionId,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });
    const registration = prefix + "/registration";
    const options = (method: "GET" | "POST" | "PATCH" | "DELETE") => ({
      bodyLimit: MAX_PUSH_BODY_BYTES,
      exposeHeadRoute: false,
      config: scope(method),
      ...(method === "GET" ? {} : { preHandler: guard }),
    });
    app.get(registration, options("GET"), async (req) => push.state(principal(req), first(req)));

    app.post(registration + "/prepare", options("POST"), async (req, reply) => {
      const account = principal(req);
      const { installationId } = parse(req, registrationPrepareSchema);
      const result = push.prepare(account, installationId);
      if (result.status === "intent") return result.intent;
      if (result.status === "missing") throw notFound();
      if (result.status === "limit") return reply.code(409).send({ status: "registration_limit" });
      return reply.code(503).header("retry-after", "5").send({ status: "unavailable" });
    });
    app.post(registration + "/commit", options("POST"), async (req, reply) => {
      const account = principal(req);
      const body = parse(req, registrationCommitSchema);
      const signature = readInstallationSignature(req.headers);
      if (!signature) throw notFound();
      const result = push.commit(account, body, signature);
      if (result.status === "receipt") return result.receipt;
      if (result.status === "missing") throw notFound();
      if (result.status === "unavailable") return reply.code(503).header("retry-after", "5").send({ status: "unavailable" });
      if (result.status === "pending") return reply.code(202).header("retry-after", "2").send({ status: "pending" });
      if (result.rejection.status === "time_out_of_window" || result.rejection.status === "payload_rejected") {
        return reply.code(400).send(result.rejection);
      }
      return reply.code(409).send(result.rejection);
    });
    app.patch(registration, options("PATCH"), async (req) => {
      const account = principal(req);
      const { installationId, categories: wanted } = parse(req, categories);
      const result = push.updateCategories(account, installationId, wanted);
      if (!result) throw notFound();
      return result;
    });
    app.delete(registration, options("DELETE"), async (req, reply) => {
      const account = principal(req);
      const { installationId } = parse(req, registrationPrepareSchema);
      push.remove(account, installationId);
      return reply.code(204).send();
    });
    app.post(prefix + "/pending", options("POST"), async (req) => {
      const account = principal(req);
      const { installationId } = parse(req, registrationPrepareSchema);
      const result = push.pending(account, installationId, { first: first(req) });
      if (!result) throw notFound();
      return result;
    });
    app.post(prefix + "/resolve", options("POST"), async (req) => {
      const account = principal(req);
      const { installationId, eventHandle } = parse(req, resolution);
      const result = push.pending(account, installationId, { eventHandle, first: first(req) });
      if (!result) throw notFound();
      return result;
    });
  },
};
