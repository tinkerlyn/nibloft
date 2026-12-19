import {
  GALLERY_BLUEPRINT_VERSION,
  MOBILE_CAPTURE_BATCH_MAX_BYTES,
  MOBILE_COMMAND_BATCH_MAX_BYTES,
  mobileDeviceCommandBatchSchema,
  mobileCommandRevisionQuery,
  t,
  type MobileDeviceCommand,
} from "@nibloft/shared";
import { HttpError, parseBody } from "../../http.js";
import { recheckMobileAccess } from "../access.js";
import { catalogCommandWrites } from "../changes/writes.js";
import type { MobileArea } from "../index.js";
import { PrepareCaptureCommand, prepareCaptureCommand, type CapturePreparation } from "./capture.js";
import { actionHandler } from "../parity/actions/execute.js";
import { databaseCommandRevision } from "./database.js";
import { commandEffects } from "./effects.js";
import { mobileGeneration } from "./generation.js";
import { createRevisions } from "./revisions.js";
import { excessSidebarReorders, prepareSidebarCommand, type SidebarPreparation } from "./sidebar.js";
import { requireLifecyclePage } from "../../sidebar-actions.js";
import { createCommandStore } from "./store.js";

export const mobileArea: MobileArea = {
  describe: () => ({ operations: { commands: {
    pages: true, rows: true, offlineNotebook: true, offlineFile: true, sidebar: true, inboxCapture: true, views: true, properties: true, rowOrder: true,
    deletePermanently: true, setIcon: true, setCover: true, duplicateRow: true, exactCellDependencies: true, exactCellBases: true,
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
          const { id, field } = query;
          if (field === "lifecycle") requireLifecyclePage(tx, user.id, id);
          else if (field === "location") revisions.currentPage(tx, id, "full");
          else if (field === "cover" || field === "icon") revisions.currentPage(tx, id, "viewer");
          else revisions.currentPage(tx, id, "editor");
          return { incarnation, ...(field ? revisions.frameSnapshot(tx, id, [field]) : revisions.snapshot(tx, id)) };
        });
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
      async (req) => {
        const batch = parseBody(mobileDeviceCommandBatchSchema, req.body);
        const input = (req.body as { commands: unknown[] }).commands;
        const excessReorders = excessSidebarReorders(batch.commands);
        const now = Date.now();
        let applied = false;
        function execute(prepared?: { command: MobileDeviceCommand; value: SidebarPreparation | CapturePreparation }) {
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
                { request: req, prepared, excessReorders },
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
            const commit = (value: SidebarPreparation | CapturePreparation) => {
              step = execute({ command: pending.command, value });
              return step.committedPreparation;
            };
            if (pending instanceof PrepareCaptureCommand) await prepareCaptureCommand(app, pending, commit);
            else await prepareSidebarCommand(req, pending, commit);
          }
          return step.result;
        } finally {
          if (applied) await Promise.race([effects.wake(), new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
        }
      },
    );
  },
};
