import fs from "node:fs";
import type { FastifyPluginAsync } from "fastify";
import { updatePluginInput } from "@nibloft/shared";
import { notFound, parseBody, requireAdmin, requireUser } from "../http.js";
import { mobilePluginInput } from "../mobile/parity/account-admin/inputs.js";
import { isOperatorRequest } from "../mobile/parity/account-admin/operator.js";
import { audit, settingsTarget } from "../audit.js";

/** Plugins as every page sees them, their browser code, and their own API routes. */
export const pluginRoutes: FastifyPluginAsync = async (app) => {
  // Public: shared pages need the blocks and code of plugins too.
  app.get("/", async (req, reply) => {
    reply.header("cache-control", "private, no-store");
    return { plugins: app.plugins.clientList(req.user?.id), modulesOff: app.plugins.modulesOff() };
  });

  // The user's accounts on other services, kept by plugins ("My account").
  app.get("/accounts", async (req) => ({ accounts: app.plugins.userAccounts(requireUser(req).id) }));
  app.delete<{ Params: { id: string } }>("/accounts/:id", async (req) => {
    await app.plugins.disconnectAccount(req.params.id, requireUser(req).id);
    return { ok: true };
  });

  app.get<{ Params: { id: string } }>("/:id/client.js", async (req, reply) => {
    const file = app.plugins.clientFile(req.params.id, req.user?.id);
    if (!file) throw notFound();
    return reply.header("content-type", "text/javascript; charset=utf-8").header("cache-control", "private, no-cache").send(fs.createReadStream(file));
  });

  // Static files a plugin ships in its assets/ folder (public too: shared pages may need them).
  app.get<{ Params: { id: string; "*": string } }>("/:id/assets/*", async (req, reply) => {
    const asset = app.plugins.assetFile(req.params.id, req.params["*"], req.user?.id);
    if (!asset) throw notFound();
    return reply
      .header("content-type", asset.contentType)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "private, no-cache")
      .send(fs.createReadStream(asset.file));
  });

  app.all<{ Params: { id: string; "*": string } }>("/:id/*", async (req, reply) => app.plugins.handle(req.params.id, req.params["*"], req, reply));
};

export const pluginAdminRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", async (req) => {
    requireAdmin(req);
  });
  app.get("/", async () => ({ plugins: app.plugins.adminList(), broken: app.plugins.broken }));
  app.patch<{ Params: { id: string } }>("/:id", async (req) => {
    const input = parseBody(req.mobilePrincipal && !isOperatorRequest(req) ? mobilePluginInput : updatePluginInput, req.body);
    await app.plugins.update(req.params.id, input);
    audit(app.db, req, { action: "settings.changed", target: settingsTarget("plugins", req.params.id), details: { keys: Object.keys(input).sort() } });
    return { plugin: app.plugins.adminList().find((p) => p.id === req.params.id) };
  });
};
