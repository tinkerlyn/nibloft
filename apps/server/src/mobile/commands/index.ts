import {
  GALLERY_BLUEPRINT_VERSION,
  MOBILE_CAPTURE_BATCH_MAX_BYTES,
  MOBILE_COMMAND_BATCH_MAX_BYTES,
  MOBILE_COMMAND_REVISIONS_BATCH_ITEMS_PER_MINUTE,
  MOBILE_COMMAND_REVISIONS_BATCH_MAX_BYTES,
  MOBILE_STORAGE_LIMITED_COMMANDS_HEADER,
  mobileDeviceCommandBatchSchema,
  mobileCommandRevisionQuery,
  mobileCommandRevisionsBatchInput,
  t,
  type MobileDeviceCommand,
} from "@nibloft/shared";
import { HttpError, parseBody } from "../../http.js";
import { recheckMobileAccess } from "../access.js";
import { catalogCommandWrites } from "../changes/writes.js";
import type { MobileArea } from "../index.js";
import { actionHandler } from "../parity/actions/execute.js";
import { databaseCommandRevision } from "./database.js";
import { commandEffects } from "./effects.js";
import { mobileGeneration } from "./generation.js";
import { createRevisions } from "./revisions.js";
import { PrepareManyRows, prepareManyRows } from "./many-rows.js";
import { PrepareRowCommand, prepareRowCommand } from "./row-template.js";
import { batchResult, pageRevision, revisionItemBudget } from "./revision-batch.js";
import { excessSidebarReorders, prepareSidebarCommand } from "./sidebar.js";
import { createCommandStore, type Preparation } from "./store.js";

export const mobileArea: MobileArea = {
  describe: () => ({ operations: { commands: {
    pages: true, rows: true, offlineNotebook: true, offlineFile: true, sidebar: true, inboxCapture: true, views: true, properties: true, rowOrder: true,
    deletePermanently: true, setIcon: true, setCover: true, duplicateRow: true, exactCellDependencies: true, exactCellBases: true, revisionsBatch: true, rowPlace: true, linkChanges: true, rowTemplates: true, links: true, manyRows: true,
    galleryCreate: true, galleryPlacement: true, galleryBlueprintVersion: GALLERY_BLUEPRINT_VERSION,
  } } }),
  routes: async (app) => {
    const { db } = app;
    const store = createCommandStore(db, app.config.appSecret, actionHandler(app));
    const catalogWrites = catalogCommandWrites(db);
    const effects = commandEffects(app);
    const parseJson = app.getDefaultJsonParser("error", "error");
    app.removeContentTypeParser("application/json");
    // Measure the wire bytes, including whitespace and escapes, for ordinary command batches.
    app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
      parseJson(req, body.toString("utf8"), (error, value: { commands?: Array<{ type?: string } | null> } | null) => {
        if (error) return done(error);
        if (
          body.length > MOBILE_COMMAND_BATCH_MAX_BYTES &&
          !(Array.isArray(value?.commands) && value.commands.length > 0 && value.commands.every((command) => command?.type === "inbox.capture"))
        ) {
          return done(new HttpError(413, "payload_too_large", t("error.requestTooLarge")));
        }
        done(null, value);
      });
    });
    const cleanup = setInterval(() => {
      try {
        store.expire();
      } catch (error) {
        app.log.warn({ err: error }, "Could not expire mobile command receipts");
      }
    }, 60_000).unref();
    app.addHook("onClose", async () => clearInterval(cleanup));

    app.get(
      "/v1/commands/revisions",
      {
        exposeHeadRoute: false,
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["GET"],
              kind: "account",
              target: "self",
              minimum: "viewer",
              guests: { method: "GET", route: "/api/pages/:id" },
            },
          ],
        },
      },
      async (req) => {
        const query = parseBody(mobileCommandRevisionQuery, req.query);
        return db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          const { user, sessionId } = req.mobilePrincipal!;
          const incarnation = mobileGeneration(tx);
          const actor = { userId: user.id, sessionId, incarnation };
          const revisions = createRevisions(actor, app.config.appSecret);
          if ("kind" in query) return { incarnation, ...databaseCommandRevision({ tx, actor, revisions }, query) };
          return { incarnation, ...pageRevision(tx, user.id, revisions, query, !!query.trashedLinks) };
        });
      },
    );

    // The page and row selectors of the route above, several per request. Each item
    // runs the same check in the same transaction and answers as its single request would.
    const itemBudget = revisionItemBudget(MOBILE_COMMAND_REVISIONS_BATCH_ITEMS_PER_MINUTE);
    app.post(
      "/v1/commands/revisions/batch",
      {
        bodyLimit: 32 * 1024,
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["POST"],
              kind: "account",
              target: "self",
              // Account scopes check no page role. Each item checks its own, as the GET route does.
              minimum: "full",
              // A read sent as POST, like the browser's database query and the catalog's revisions.
              guests: { method: "POST", route: "/api/databases/:id/query" },
            },
          ],
        },
      },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        const { items, trashedLinks } = parseBody(mobileCommandRevisionsBatchInput, req.body);
        const sessionId = req.mobilePrincipal!.sessionId;
        const retryAfter = itemBudget.wait(sessionId, items.length);
        if (retryAfter) {
          reply.header("retry-after", String(retryAfter));
          throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
        }
        const body = db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          const { user, sessionId } = req.mobilePrincipal!;
          const incarnation = mobileGeneration(tx);
          const revisions = createRevisions({ userId: user.id, sessionId, incarnation }, app.config.appSecret);
          // Serialize each result once and stop as soon as the answer would pass the bound,
          // so a request for too much reads at most one row past it.
          const head = `{"incarnation":${JSON.stringify(incarnation)},"results":[`;
          let size = Buffer.byteLength(head) + 2;
          const results: string[] = [];
          for (const item of items) {
            const result = JSON.stringify(batchResult(() => pageRevision(tx, user.id, revisions, item, trashedLinks)));
            size += Buffer.byteLength(result) + (results.length ? 1 : 0);
            if (size > MOBILE_COMMAND_REVISIONS_BATCH_MAX_BYTES) throw new HttpError(400, "batch_too_large", t("error.requestTooLarge"));
            results.push(result);
          }
          return head + results.join(",") + "]}";
        });
        // Only an answered batch counts against the session's selector budget.
        itemBudget.charge(sessionId, items.length);
        return reply.type("application/json; charset=utf-8").send(body);
      },
    );

    app.post(
      "/v1/commands",
      {
        bodyLimit: MOBILE_CAPTURE_BATCH_MAX_BYTES,
        config: {
          mobileScopes: [
            {
              credentials: "device",
              methods: ["POST"],
              kind: "account",
              target: "self",
              minimum: "full",
              guests: { method: "POST", route: "/api/pages" },
            },
          ],
        },
      },
      async (req, reply) => {
        const batch = parseBody(mobileDeviceCommandBatchSchema, req.body);
        const input = (req.body as { commands: unknown[] }).commands;
        const excessReorders = excessSidebarReorders(batch.commands);
        const written = new Map(batch.newRows?.map((row) => [row.id, row.written]));
        const now = Date.now();
        let applied = false;
        function execute(prepared?: { command: MobileDeviceCommand; value: Preparation }) {
          const step = app.liveEvents.routeRowCreationSeparately(() =>
            catalogWrites.record(req.mobilePrincipal!.user.id, () =>
              store.execute(
                batch,
                (tx) => {
                  recheckMobileAccess(tx, req);
                  const { user, sessionId } = req.mobilePrincipal!;
                  return { userId: user.id, sessionId };
                },
                now,
                input,
                { request: req, prepared, excessReorders, written },
              ),
            ),
          );
          applied ||= step.applied;
          return step;
        }
        try {
          let step = execute();
          while (step.pending) {
            const pending = step.pending;
            const commit = (value: Preparation) => {
              step = execute({ command: pending.command, value });
              return step.committedPreparation;
            };
            if (pending instanceof PrepareRowCommand) await prepareRowCommand(app, pending, commit);
            else if (pending instanceof PrepareManyRows) await prepareManyRows(app, req, batch.incarnation, pending, commit);
            else await prepareSidebarCommand(req, pending, commit);
          }
          if (step.storageLimitedCommandIds.size) {
            reply.header(MOBILE_STORAGE_LIMITED_COMMANDS_HEADER, [...step.storageLimitedCommandIds].join(","));
          }
          return step.result;
        } finally {
          if (applied) await Promise.race([effects.wake(), new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
        }
      },
    );
  },
};
