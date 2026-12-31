import { mobileActionRevisionQuery } from "@nibloft/shared";
import { notFound, parseBody } from "../../../http.js";
import { recheckMobileAccess } from "../../access.js";
import { mobileGeneration } from "../../commands/generation.js";
import type { MobileArea } from "../../index.js";
import { readsWhole } from "../../../presentations.js";
import { definitionAvailability, definitionTokens, readDefinition } from "./definitions.js";

export const mobileArea: MobileArea = {
  describe: () => ({
    operations: {
      actions: {
        buttons: true,
        forms: true,
        automations: true,
        revisions: true,
        queueing: {
          press: "definition",
          submit: "definition",
          run: "definition",
          pause: "queueable",
          resume: "queueable",
          templateCopies: "online_only",
          stepsAfterWebhooks: "online_only",
        },
      },
    },
  }),
  routes: async (app) => {
    app.get(
      "/v1/actions/revisions",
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
      (req, reply) => {
        const source = parseBody(mobileActionRevisionQuery, req.query);
        reply.header("cache-control", "no-store");
        return app.db.transaction((tx) => {
          recheckMobileAccess(tx, req);
          const { user, sessionId } = req.mobilePrincipal!;
          const incarnation = mobileGeneration(tx);
          const observed = readDefinition(tx, user.id, source);
          if (!observed.definition) throw notFound();
          const { settings } = observed.definition;
          // As in the columns sent to them (`withoutButtonSteps`). The app's schema for this answer takes no other keys.
          const definition = source.kind === "column" && !readsWhole(tx, user.id, source.databaseId) ? { ...settings, steps: [] } : settings;
          const revision = definitionTokens(tx, { userId: user.id, sessionId, incarnation }, source, app.config.appSecret).issue(observed);
          return { incarnation, revision, definition, availability: definitionAvailability(tx, user.id, observed.definition) };
        });
      },
    );
  },
};
