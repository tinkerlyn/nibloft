import { MOBILE_COMMAND_FUTURE_MS, mobileCatalogWatermarkSchema, t } from "@nibloft/shared";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { DbLike } from "../../db/index.js";
import { HttpError, parseBody } from "../../http.js";
import { commandTime } from "./revisions.js";
import { advanceCommandRetention } from "./store.js";

export const onlineIdempotencyKey = z.uuidv7().regex(/^[a-f0-9-]+$/);

const headers = z.object({
  "idempotency-key": onlineIdempotencyKey,
  "x-nibloft-generation": mobileCatalogWatermarkSchema.shape.incarnation,
});

export const onlineWriteHeaders = (req: FastifyRequest) => parseBody(headers, req.headers);

export function onlineWriteKey(req: FastifyRequest) {
  const { "idempotency-key": id, "x-nibloft-generation": incarnation } = onlineWriteHeaders(req);
  return { id, issuedAt: commandTime(id), incarnation };
}

export const expiredOnlineWrite = () => new HttpError(409, "expired", t("error.creationKey"));

export function assertOnlineWriteWindow(tx: DbLike, issuedAt: number, now: number) {
  const cutoff = advanceCommandRetention(tx, now);
  if (issuedAt <= cutoff) throw expiredOnlineWrite();
  if (issuedAt > now + MOBILE_COMMAND_FUTURE_MS) throw new HttpError(400, "clock_skew", t("error.creationKey"));
}
