import { mobileDeviceCommandBatchSchema, mobileCommandRevisionQuery, type MobileDeviceCommand } from "@nibloft/shared";
import { parseBody } from "../../http.js";
import { recheckMobileAccess } from "../access.js";
import type { MobileArea } from "../index.js";
import { actionHandler } from "../parity/actions/execute.js";
import { commandEffects } from "./effects.js";
import { mobileGeneration } from "./generation.js";
import { createRevisions } from "./revisions.js";
import { excessSidebarReorders, prepareSidebarCommand, requireLifecyclePage, type SidebarPreparation } from "./sidebar.js";
import { createCommandStore } from "./store.js";

export const mobileArea: MobileArea = {
  describe: () => ({ operations: { commands: { pages: true, rows: true, sidebar: true } } }),
  routes: async (app) => {
    const { db } = app;
    const store = createCommandStore(db, app.config.appSecret, actionHandler(app));
    const effects = commandEffects(app);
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
        const { id, field } = parseBody(mobileCommandRevisionQuery, req.query);
        return db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          const { user, sessionId } = req.mobilePrincipal!;
          const incarnation = mobileGeneration(tx);
          const revisions = createRevisions({ userId: user.id, sessionId, incarnation }, app.config.appSecret);
          if (field === "lifecycle") requireLifecyclePage(tx, user.id, id);
          else if (field === "location") revisions.currentPage(tx, id, "full");
          else revisions.currentPage(tx, id, "editor");
          return { incarnation, ...(field ? revisions.frameSnapshot(tx, id, [field]) : revisions.snapshot(tx, id)) };
        });
      },
    );

    app.post(
      "/v1/commands",
      {
        bodyLimit: 256 * 1024,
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
        function execute(prepared?: { command: MobileDeviceCommand; value: SidebarPreparation }) {
          const step = app.liveEvents.routeRowCreationSeparately(() =>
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
          );
          applied ||= step.applied;
          return step;
        }
        try {
          let step = execute();
          while (step.pending) {
            const pending = step.pending;
            await prepareSidebarCommand(req, pending, (value) => {
              step = execute({ command: pending.command, value });
              return step.committedPreparation;
            });
          }
          return step.result;
        } finally {
          if (applied) await Promise.race([effects.wake(), new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
        }
      },
    );
  },
};
