import { MOBILE_DOCUMENT_BATCH_LIMIT, mobileDocumentChangesQuery, mobileDocumentSnapshotQuery, mobileDocumentUpdatesSchema, t } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import { HttpError, parseBody } from "../../http.js";
import { recheckMobileAccess, type MobileRouteScope } from "../access.js";
import { assertMobileGeneration } from "../changes/assert-generation.js";
import { documentClockQuery, observeMobileDocumentWatermark } from "../changes/generation.js";
import { catalogPublicationError } from "../changes/publication.js";
import { DEVICE_COLLAB_PATH } from "../collab-access.js";
import { mobileGeneration } from "../commands/generation.js";
import type { MobileArea } from "../index.js";
import { documentWriteBudget } from "./budget.js";
import { applyDocumentUpdates, documentSequence, prepareUpdates, readDocumentState, requireDocument } from "./store.js";
import { decodeVector } from "./wire.js";

export { readDocumentState, requireDocument } from "./store.js";

const clockOf = (tx: Parameters<typeof assertMobileGeneration>[0]) => ({
  incarnation: mobileGeneration(tx),
  ...tx.get<{ seq: string }>(sql.raw(documentClockQuery))!,
});
const snapshotScope = {
  credentials: "device",
  kind: "account",
  target: "self",
  minimum: "viewer",
  methods: ["GET"],
  guests: { method: "GET", route: "/api/pages/:id/content" },
} as const satisfies MobileRouteScope;

export const mobileArea: MobileArea = {
  describe: () => ({
    operations: {
      documents: { snapshot: true, updates: true, strictUpdates: true, changes: true, liveRead: true, presence: true, livePath: DEVICE_COLLAB_PATH },
    },
  }),
  routes: async (app) => {
    const { db, collab } = app;
    const charge = documentWriteBudget(app);
    const limit = app.rateLimit({
      max: 30,
      timeWindow: "1 minute",
      keyGenerator: (req) => req.mobilePrincipal!.sessionId,
      errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
    });

    app.get("/v1/documents/snapshot", { exposeHeadRoute: false, config: { mobileScopes: [snapshotScope] } }, async (req, reply) => {
      await limit.call(app, req, reply);
      const { id, incarnation, stateVector } = parseBody(mobileDocumentSnapshotQuery, req.query);
      const vector = stateVector ? decodeVector(stateVector) : undefined;
      const { clock, snapshot } = db.transaction((tx) => {
        recheckMobileAccess(tx, req);
        requireDocument(tx, req.mobilePrincipal!.user.id, id);
        if (incarnation) assertMobileGeneration(tx, incarnation);
        const clock = clockOf(tx);
        return { clock, snapshot: readDocumentState(tx, collab, id, vector) };
      });
      try {
        observeMobileDocumentWatermark(db, clock);
      } catch (error) {
        return catalogPublicationError(reply, error);
      }
      return { incarnation: clock.incarnation, ...snapshot };
    });

    app.post(
      "/v1/documents/updates",
      {
        bodyLimit: Math.ceil((MOBILE_DOCUMENT_BATCH_LIMIT * 4) / 3) + 2048,
        config: {
          mobileScopes: [{ ...snapshotScope, minimum: "full", methods: ["POST"], guests: { method: "POST", route: "/api/pages/:id/content" } }],
        },
      },
      async (req, reply) => {
        await limit.call(app, req, reply);
        const input = parseBody(mobileDocumentUpdatesSchema, req.body);
        const { id } = input;
        const updates = prepareUpdates(id, input);
        // A room may have read the old snapshot while Hocuspocus is still adding it to the room map.
        // Wait for that handoff, then keep authorization, staging, commit and broadcast in one turn.
        let loading: ReturnType<typeof collab.loadingDocuments.get>;
        while ((loading = collab.loadingDocuments.get(id))) await loading.catch(() => undefined);
        const { clock, result, author } = db.transaction(
          (tx) => {
            recheckMobileAccess(tx, req);
            const { user, sessionId } = req.mobilePrincipal!;
            assertMobileGeneration(tx, input.incarnation);
            requireDocument(tx, user.id, id, true);
            const result = applyDocumentUpdates(
              tx,
              collab,
              id,
              { userId: user.id, sessionId, incarnation: input.incarnation },
              updates,
              Date.now(),
              (bytes) => charge(user.id, sessionId, bytes, reply),
              input.strict === true,
            );
            return { clock: clockOf(tx), result, author: user.id };
          },
          { behavior: "immediate" },
        );
        if (result.stored) {
          const { update, size, version } = result.stored;
          try {
            collab.publishStoredDocument(id, update, size, version, author);
          } catch (error) {
            try {
              collab.discardDocumentRoom(id);
            } catch (discardError) {
              req.log.warn({ err: discardError, pageId: id }, "Could not finish disposing the failed Document room");
            }
            throw error;
          }
        }
        try {
          observeMobileDocumentWatermark(db, clock);
        } catch (error) {
          return catalogPublicationError(reply, error);
        }
        return { incarnation: clock.incarnation, outcomes: result.outcomes };
      },
    );

    app.post(
      "/v1/documents/changes",
      {
        bodyLimit: 16 * 1024,
        config: {
          mobileScopes: [
            {
              credentials: "device",
              kind: "account",
              target: "self",
              minimum: "full",
              methods: ["POST"],
              guests: { method: "POST", route: "/api/databases/:id/query" },
            },
          ],
        },
      },
      async (req, reply) => {
        await limit.call(app, req, reply);
        const { incarnation, documents } = parseBody(mobileDocumentChangesQuery, req.body);
        const { clock, changed, unavailable } = db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          assertMobileGeneration(tx, incarnation);
          const { user } = req.mobilePrincipal!;
          const changed: { id: string; sequence: string }[] = [];
          const unavailable: string[] = [];
          for (const { id, sequence } of documents) {
            try {
              requireDocument(tx, user.id, id);
            } catch (error) {
              if (!(error instanceof HttpError) || (error.statusCode !== 404 && error.code !== "unsupported_page_type")) throw error;
              unavailable.push(id);
              continue;
            }
            const current = documentSequence(tx, id);
            if (current !== sequence) changed.push({ id, sequence: current });
          }
          return { clock: clockOf(tx), changed, unavailable };
        });
        try {
          observeMobileDocumentWatermark(db, clock);
        } catch (error) {
          return catalogPublicationError(reply, error);
        }
        return { incarnation, changed, unavailable };
      },
    );
  },
};
