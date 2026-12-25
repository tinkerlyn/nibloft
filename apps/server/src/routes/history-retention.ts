import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { findSessionUser, SESSION_COOKIE } from "../auth/sessions.js";
import { DEFAULT_HISTORY_RETENTION_GRACE_DAYS } from "../config.js";
import type { DbLike } from "../db/index.js";
import { applyHistoryRetention, beginHistoryRetentionReview, invalidateChangedHistoryRetentionGrace, previewHistoryRetention } from "../history-retention.js";
import { parseBody, requireUser, unauthorized } from "../http.js";

type RetentionRequest = FastifyRequest<{ Params: { id: string } }>;

const empty = z.strictObject({}).optional();
const approval = z.strictObject({ previewId: z.uuid(), confirmed: z.literal(true) });

/** Recheck the browser session under the same write lock as the review, including for destructive approval. */
function withOwnerSession<T>(req: RetentionRequest, reply: FastifyReply, run: (db: DbLike, workspaceId: string, userId: string) => T) {
  reply.header("cache-control", "private, no-store");
  const user = requireUser(req);
  const cookie = req.cookies[SESSION_COOKIE];
  if (!cookie || req.headers.authorization || req.tokenScope || req.mobilePrincipal) throw unauthorized();
  return req.server.db.transaction(
    (tx) => {
      if (findSessionUser(tx, cookie)?.id !== user.id) throw unauthorized();
      return run(tx, req.params.id, user.id);
    },
    { behavior: "immediate" },
  );
}

export function historyRetentionRoutes(app: FastifyInstance) {
  const graceDays = app.config.historyRetentionGraceDays ?? DEFAULT_HISTORY_RETENTION_GRACE_DAYS;
  const timing = { graceDays };
  app.addHook("onReady", async () => {
    invalidateChangedHistoryRetentionGrace(app.db, graceDays);
  });

  app.post<{ Params: { id: string } }>("/:id/history-retention/review", async (req, reply) =>
    withOwnerSession(req, reply, (db, id, userId) => {
      parseBody(empty, req.body);
      return beginHistoryRetentionReview(db, id, userId, timing);
    }),
  );

  app.post<{ Params: { id: string } }>("/:id/history-retention/preview", async (req, reply) =>
    withOwnerSession(req, reply, (db, id, userId) => {
      parseBody(empty, req.body);
      return previewHistoryRetention(db, id, userId, timing);
    }),
  );

  app.post<{ Params: { id: string } }>("/:id/history-retention/apply", async (req, reply) =>
    withOwnerSession(req, reply, (db, id, userId) => applyHistoryRetention(db, id, userId, parseBody(approval, req.body), timing)),
  );
}
