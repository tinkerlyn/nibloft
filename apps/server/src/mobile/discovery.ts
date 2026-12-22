import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { FastifyPluginAsync } from "fastify";
import { mobileDiscoverySchema, mobileIssuerSchema, t, type MobileDiscovery } from "@nibloft/shared";
import { getBranding } from "../branding.js";
import { HttpError } from "../http.js";
import { pageTypeCapabilities } from "../page-types.js";
import { OAUTH_SERVER_METADATA_PATH } from "../routes/oauth.js";
import { currentVersion } from "../updates.js";
import { z } from "zod";
import { operatorAdmission } from "./parity/account-admin/operator.js";

export type MobileAdvertisement = Partial<Pick<MobileDiscovery, "operations" | "oauthClient">>;

// Optional extension so version 2 clients can continue parsing their existing contract.
const discoverySchema = mobileDiscoverySchema.safeExtend({
  operatorAdmission: z.object({ requestStepUp: z.literal(1), families: z.record(z.string(), z.boolean()) }).optional(),
});

export function validateMobileDiscovery(descriptor: z.input<typeof discoverySchema>) {
  const parsed = discoverySchema.parse(descriptor);
  if (!isDeepStrictEqual(parsed.operations, descriptor.operations)) {
    throw new Error("Mobile discovery advertises an area or operation missing from the shared schema.");
  }
  return parsed;
}

export const mobileDiscoveryRoutes: FastifyPluginAsync<{ describe: () => MobileAdvertisement }> = async (app, { describe }) => {
  const readId = app.db.$client.prepare<[], string>("SELECT instance_id FROM mobile_instance WHERE id = 1").pluck();
  let instanceId = readId.get();
  if (!instanceId) {
    const result = app.db.$client
      .prepare("INSERT INTO mobile_instance (id, instance_id) VALUES (1, lower(hex(randomblob(16)))) ON CONFLICT(id) DO NOTHING")
      .run();
    if (result.changes) app.log.warn("Regenerated the missing mobile instance ID. Existing mobile profiles will need to reconnect.");
    instanceId = readId.get();
  }
  if (!instanceId) throw new Error("Missing mobile instance ID.");
  const issuer = app.config.appUrl;
  const discoveryAvailable = mobileIssuerSchema.safeParse(issuer).success;
  const unavailableMessage = "Mobile discovery requires APP_URL to be an HTTP(S) origin without a path, query or fragment.";
  if (!discoveryAvailable) app.log.warn(unavailableMessage);

  app.get(
    "/discovery",
    {
      config: { mobileScopes: [{ methods: ["GET", "HEAD"], credentials: "public" }] },
      preHandler: app.rateLimit({
        max: 120,
        timeWindow: "1 minute",
        errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
      }),
    },
    async (req, reply) => {
      if (!discoveryAvailable) {
        return reply.code(503).header("cache-control", "no-store").send({ error: "mobile_unavailable", message: unavailableMessage });
      }
      const { name, logoUrl, accentColor, signInMessage } = getBranding(app.db);
      const { pageTypes } = pageTypeCapabilities(app.db);
      const advertisement = describe();
      const descriptor = validateMobileDiscovery({
        contractVersion: 2,
        minContractVersion: 2,
        issuer,
        oauthMetadataUrl: `${issuer}${OAUTH_SERVER_METADATA_PATH}`,
        instanceId,
        version: currentVersion(),
        sourceCodeUrl: app.config.sourceCodeUrl,
        branding: { name, logoUrl, accentColor, signInMessage },
        operations: {},
        operatorAdmission,
        ...advertisement,
        pageTypes: {
          ...pageTypes,
          creatable: pageTypes.creatable.filter((type) => type !== "file" || advertisement.operations?.assets?.resumableUpload === true),
        },
      });

      const body = JSON.stringify(descriptor);
      const tag = `"${createHash("sha256").update(body).digest("hex")}"`;
      const condition = req.headers["if-none-match"];
      reply.header("cache-control", "private, no-cache").header("etag", `W/${tag}`);
      if (condition?.trim() === "*" || condition?.match(/(?:W\/)?"[^"]*"/g)?.some((candidate) => candidate === tag || candidate === `W/${tag}`)) {
        return reply.code(304).send();
      }
      return reply.type("application/json").send(body);
    },
  );
};
