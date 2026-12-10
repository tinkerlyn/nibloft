import type { FastifyReply } from "fastify";
import { CatalogCheckpointUnavailable } from "./generation.js";

export function catalogPublicationError(reply: FastifyReply, error: unknown) {
  if (!(error instanceof CatalogCheckpointUnavailable)) throw error;
  return reply.code(503).header("retry-after", "5").send({
    error: "catalog_checkpoint_unavailable",
    message: "The server could not save the catalog checkpoint. Retry this request.",
  });
}
