import { setImmediate } from "node:timers/promises";
import {
  MOBILE_DOCUMENT_BATCH_LIMIT,
  MOBILE_DOCUMENT_CHANGES_PER_MINUTE,
  MOBILE_DOCUMENT_SNAPSHOTS_BYTES,
  MOBILE_DOCUMENT_SNAPSHOTS_MAX,
  MOBILE_DOCUMENT_SNAPSHOTS_PER_MINUTE,
  MOBILE_DOCUMENT_VECTOR_LIMIT,
  mobileDocumentChangesQuery,
  mobileDocumentSnapshotQuery,
  mobileDocumentSnapshotsQuery,
  mobileDocumentUpdatesSchema,
  t,
} from "@nibloft/shared";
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
import { applyDocumentUpdates, documentSequence, documentSize, prepareUpdates, readDocumentState, requireDocument } from "./store.js";
import { decodeVector } from "./wire.js";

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

/** Reads many Documents in one POST. A guest needs what a change probe needs. */
const bulkScope = {
  credentials: "device",
  kind: "account",
  target: "self",
  minimum: "full",
  methods: ["POST"],
  guests: { method: "POST", route: "/api/databases/:id/query" },
} as const satisfies MobileRouteScope;

export const mobileArea: MobileArea = {
  describe: () => ({
    operations: {
      documents: { snapshot: true, snapshots: true, updates: true, strictUpdates: true, changes: true, links: true, liveRead: true, presence: true, livePath: DEVICE_COLLAB_PATH },
    },
  }),
  routes: async (app) => {
    const { db, collab } = app;
    const charge = documentWriteBudget(app);
    // Each has its own count: what is read in bulk, and the probes of kept pages, never use up what typed text and an
    // open page need.
    const allowance = (max: number) =>
      app.rateLimit({
        max,
        timeWindow: "1 minute",
        keyGenerator: (req) => req.mobilePrincipal!.sessionId,
        errorResponseBuilder: () => new HttpError(429, "too_many_requests", t("error.tooManyRequests")),
      });
    const limit = allowance(30);
    const bulkLimit = allowance(MOBILE_DOCUMENT_SNAPSHOTS_PER_MINUTE);
    const changesLimit = allowance(MOBILE_DOCUMENT_CHANGES_PER_MINUTE);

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
      "/v1/documents/snapshots",
      {
        bodyLimit: MOBILE_DOCUMENT_SNAPSHOTS_MAX * (Math.ceil((MOBILE_DOCUMENT_VECTOR_LIMIT * 4) / 3) + 256),
        config: { mobileScopes: [bulkScope] },
      },
      async (req, reply) => {
        await bulkLimit.call(app, req, reply);
        const { incarnation, documents } = parseBody(mobileDocumentSnapshotsQuery, req.body);
        const read: ({ id: string; error: string; message: string; status: number } | ReturnType<typeof readDocumentState>)[] = [];
        let clock: ReturnType<typeof clockOf> | undefined;
        let bytes = 0;
        for (const { id, stateVector } of documents) {
          // One transaction for each: a page that can't be read keeps back no other, and other requests get their turn.
          if (read.length) await setImmediate();
          const full = db.transaction((tx) => {
            recheckMobileAccess(tx, req);
            assertMobileGeneration(tx, incarnation);
            clock = clockOf(tx);
            try {
              requireDocument(tx, req.mobilePrincipal!.user.id, id);
              const vector = stateVector ? decodeVector(stateVector) : undefined;
              const size = documentSize(tx, collab, id);
              if (size > MOBILE_DOCUMENT_SNAPSHOTS_BYTES) throw new HttpError(413, "document_batch_too_large", t("error.documentTooLarge"));
              if (bytes + size > MOBILE_DOCUMENT_SNAPSHOTS_BYTES) return true;
              bytes += size;
              read.push(readDocumentState(tx, collab, id, vector));
            } catch (error) {
              if (!(error instanceof HttpError)) req.log.error({ err: error, pageId: id }, "Could not read a Document for a device");
              read.push(
                error instanceof HttpError
                  ? { id, error: error.code, message: error.message, status: error.statusCode }
                  : { id, error: "internal", message: t("error.internal"), status: 500 },
              );
            }
            return false;
          });
          if (full) break;
        }
        try {
          observeMobileDocumentWatermark(db, clock!);
        } catch (error) {
          return catalogPublicationError(reply, error);
        }
        return { incarnation, documents: read, later: documents.slice(read.length).map(({ id }) => id) };
      },
    );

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
          mobileScopes: [bulkScope],
        },
      },
      async (req, reply) => {
        await changesLimit.call(app, req, reply);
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
