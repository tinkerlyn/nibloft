import { setTimeout as delay } from "node:timers/promises";
import {
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  mobileCatalogChangesInput,
  t,
  type MobileCatalogChangesReset,
  type MobileCatalogChangesRetry,
} from "@nibloft/shared";
import { HttpError, parseBody } from "../../http.js";
import { recheckMobileAccess } from "../access.js";
import type { MobileArea } from "../index.js";
import { libraryMetadataPublisher } from "../library/metadata.js";
import { catalogPublicationError } from "./publication.js";
import { createCatalogChangesStore, type DeferredRead } from "./store.js";

export { assertMobileGeneration } from "./assert-generation.js";

const maxWaitingPerAccount = 4;

const retryMessages: Record<MobileCatalogChangesRetry["reason"], string> = {
  baseline_required: "Send the fingerprints of the last applied catalog.",
  batch_changed: "Discard this partial batch and retry from the last applied catalog.",
  batch_unavailable: "This batch expired or was replaced. Retry from the last applied catalog.",
};

export const mobileArea: MobileArea = {
  describe: () => ({ operations: { changes: { deltas: true } } }),
  routes: async (app) => {
    const flushMetadata = libraryMetadataPublisher(app.db);
    const store = createCatalogChangesStore(app.db, app.config.appSecret);
    const waiting = new Map<string, Set<AbortController>>();
    let closing = false;
    app.addHook("preClose", async () => {
      closing = true;
      for (const requests of waiting.values()) for (const request of requests) request.abort();
    });
    const cleanup = setInterval(store.expire, 60_000).unref();
    app.addHook("onClose", async () => clearInterval(cleanup));
    app.post(
      "/v1/catalog/changes",
      {
        bodyLimit: 2_600_000,
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["POST"],
              kind: "account",
              target: "self",
              minimum: "full",
              // Like the browser database query, this POST carries a read request for authorized data.
              guests: { method: "POST", route: "/api/databases/:id/query" },
            },
          ],
        },
      },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        const input = parseBody(mobileCatalogChangesInput, req.body);
        if (input.fingerprintVersion !== MOBILE_CATALOG_FINGERPRINT_VERSION) {
          return reply.code(409).send({
            error: "unsupported_catalog_fingerprint",
            fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
            message: "Use the advertised catalog fingerprint version.",
          });
        }
        let result;
        try {
          if (input.libraryMetadata) flushMetadata();
          const read = (deferred?: DeferredRead) =>
            store.read(
              (tx) => {
                recheckMobileAccess(tx, req);
                return req.mobilePrincipal!;
              },
              input,
              deferred,
            );
          result = read();
          if ("waitFor" in result) {
            const id = req.mobilePrincipal!.user.id;
            const requests = waiting.get(id) ?? new Set<AbortController>();
            if (requests.size >= maxWaitingPerAccount) {
              result = { retryAfter: Math.ceil(result.waitFor / 1000) };
            } else {
              const controller = new AbortController();
              const cancel = () => controller.abort();
              requests.add(controller);
              waiting.set(id, requests);
              // The incoming body may already be fully read. The response closes
              // when the client goes away while waiting for the server to reply.
              reply.raw.once("close", cancel);
              try {
                while ("waitFor" in result && !closing && !reply.raw.destroyed) {
                  await delay(result.waitFor, undefined, { signal: controller.signal });
                  if (controller.signal.aborted) break;
                  result = read(result);
                }
              } catch (error) {
                if (!controller.signal.aborted) throw error;
              } finally {
                reply.raw.off("close", cancel);
                requests.delete(controller);
                if (!requests.size) waiting.delete(id);
              }
              if (reply.raw.destroyed) return;
              if ("waitFor" in result) return reply.code(503).header("retry-after", "2").send({ error: "server_closing" });
            }
          }
        } catch (error) {
          return catalogPublicationError(reply, error);
        }
        if ("invalid" in result) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
        if ("retryAfter" in result) {
          reply.header("retry-after", result.retryAfter);
          throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
        }
        if ("snapshotOnly" in result) {
          const retryAfter = 300;
          return reply.code(409).header("retry-after", retryAfter).send({
            error: "catalog_snapshot_only",
            reason: result.snapshotOnly,
            generation: result.generation,
            retryAfter,
            message: "Refresh by snapshot at the indicated interval.",
          });
        }
        if ("reset" in result) {
          const error: MobileCatalogChangesReset = {
            error: "catalog_changes_reset",
            reason: result.reset,
            generation: result.generation,
            message: "Start a new catalog snapshot.",
          };
          return reply.code(409).send(error);
        }
        if ("retry" in result) {
          const error: MobileCatalogChangesRetry = { error: "catalog_changes_retry", reason: result.retry, message: retryMessages[result.retry] };
          return reply.code(409).send(error);
        }
        return result;
      },
    );
  },
};
