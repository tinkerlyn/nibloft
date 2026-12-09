import type { FastifyPluginAsync } from "fastify";
import { instanceSettingsInput } from "@nibloft/shared";
import { parseBody, requireAdmin, requireUser } from "../http.js";
import { getInstanceSettings, saveInstanceSettings } from "../settings.js";
import { surfaceIncarnation } from "../surface-store.js";
import { pageTypeCapabilities } from "../page-types.js";
import { revokeAllDevices, revokeGuestDevices } from "../mobile/sessions/store.js";
import { audit, changedKeys, settingsTarget } from "../audit.js";

/** Server-wide choices, set by administrators. */
export const settingsRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  app.get("/capabilities", async (req) => {
    requireUser(req);
    return { ...pageTypeCapabilities(db), surfaceSync: { schemaVersion: 1, incarnation: surfaceIncarnation(db) } };
  });

  app.get("/admin/settings", async (req) => {
    requireAdmin(req);
    return { settings: getInstanceSettings(db) };
  });

  app.put("/admin/settings", async (req) => {
    requireAdmin(req);
    // Settings left out keep their value: a form that only knows some of them doesn't reset the others.
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const before = getInstanceSettings(db);
    // The logo is a file, changed through its own routes (routes/branding.ts).
    const supplied = (body as { pageTypes?: unknown }).pageTypes;
    const pageTypes = supplied && typeof supplied === "object" && !Array.isArray(supplied) ? { ...before.pageTypes, ...supplied } : supplied;
    const input = parseBody(instanceSettingsInput, { ...before, ...body, pageTypes: pageTypes === undefined ? before.pageTypes : pageTypes, logo: before.logo });
    const settings = db.transaction((tx) => {
      if (!input.allowGuests) revokeGuestDevices(tx, req);
      return saveInstanceSettings(tx, input);
    }, { behavior: "immediate" });
    const keys = changedKeys(before, settings);
    // Values are kept here: none of these is a secret, and "guests forbidden" says more than "allowGuests changed".
    const values = Object.fromEntries(keys.map((k) => [k, settings[k as keyof typeof settings]]));
    if (keys.length) audit(db, req, { action: "settings.changed", target: settingsTarget("server"), details: { keys, values } });
    return { settings };
  });

  app.post("/admin/settings/revoke-device-sessions", async (req) => {
    requireAdmin(req);
    return db.transaction((tx) => {
      const revoked = revokeAllDevices(tx, req);
      audit(tx, req, { action: "settings.device_sessions_revoked", target: settingsTarget("server"), details: { revoked } }, { atomic: true });
      return { revoked };
    }, { behavior: "immediate" });
  });

  // What the button editor tells people about webhooks.
  app.get("/buttons/webhook-policy", async (req) => {
    requireUser(req);
    return { privateNetworks: getInstanceSettings(db).webhookPrivateNetworks };
  });
};
