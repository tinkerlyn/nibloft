import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { asc, eq } from "drizzle-orm";
import { users } from "../db/schema.js";
import { HttpError, requireUser } from "../http.js";
import { requireDesktopToken } from "../auth/desktop-token.js";
import { requestLocale } from "../i18n.js";
import { insertUser } from "../users.js";
import { hashPassword } from "../auth/password.js";
import type { DbLike } from "../db/index.js";
import { startSession } from "./session-cookie.js";
import { createDesktopSync, SyncError } from "../desktop-sync.js";
import { requireWorkspaceRole } from "../permissions.js";

/** How long a ticket can be used, once. */
const TICKET_TTL_MS = 60_000;

/**
 * Signing in on the desktop app's local mode, where Nibloft runs on the computer for one person and has no password
 * to type. Only registered when the server starts with a desktop token (see config.ts).
 *
 * 1. The app asks for a ticket with the token, from Rust: `POST /api/desktop/ticket`, header `x-nibloft-desktop-token`.
 * 2. Its window opens `GET /api/desktop/session?ticket=…`, which signs in (creating the account on the first launch)
 *    and goes to the home page.
 *
 * Only the one-time ticket reaches the web view. The server skips request logging for its exchange.
 */
export const desktopRoutes: FastifyPluginAsync = async (app) => {
  const desktop = app.config.desktop;
  if (!desktop) return;
  const tickets = new Map<string, number>();

  // The launcher checks that its own child is listening before it sends the token over loopback.
  const instance = createHash("sha256").update(desktop.token).digest("hex");
  app.get("/ready", async (_req, reply) => reply.header("x-nibloft-desktop-instance", instance).code(204).send());

  app.post("/ticket", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    requireDesktopToken(req.headers["x-nibloft-desktop-token"], desktop.token);
    const now = Date.now();
    for (const [t, exp] of tickets) if (exp < now) tickets.delete(t);
    const ticket = randomBytes(24).toString("base64url");
    tickets.set(ticket, now + TICKET_TTL_MS);
    return { ticket };
  });

  // The app is quitting: close the database cleanly (on Windows, killing the process can't be caught).
  app.post("/quit", async (req, reply) => {
    requireDesktopToken(req.headers["x-nibloft-desktop-token"], desktop.token);
    reply.raw.once("finish", () => setImmediate(() => process.emit("SIGTERM")));
    return { ok: true };
  });

  app.get<{ Querystring: { ticket?: string } }>("/session", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const ticket = req.query.ticket ?? "";
    const exp = tickets.get(ticket);
    tickets.delete(ticket);
    if (!exp || exp < Date.now()) throw new HttpError(404, "not_found", "Not found");

    // The person using this computer: the first administrator, or a new account on the first launch.
    const findAdmin = (db: DbLike) => db.select().from(users).where(eq(users.role, "admin")).orderBy(asc(users.createdAt)).limit(1).get();
    let user = findAdmin(app.db);
    if (!user) {
      const passwordHash = await hashPassword(randomBytes(32).toString("base64url"));
      user = app.db.transaction(
        (tx) =>
          findAdmin(tx) ??
          insertUser(tx, {
            name: desktop.userName,
            email: "me@nibloft.local",
            passwordHash,
            role: "admin",
            locale: requestLocale(req),
          }),
        { behavior: "immediate" },
      );
    }
    startSession(app, reply, user.id);
    return reply.redirect("/");
  });

  // Keeping spaces in sync with a Nibloft server (desktop-sync.ts).
  const sync = createDesktopSync({ db: app.db, collab: app.collab, config: app.config });
  if (!process.env.VITEST) sync.startTimers();
  app.addHook("onClose", async () => sync.stop());

  app.get("/sync", async (req) => {
    requireUser(req);
    return { links: sync.status() };
  });

  app.post<{ Body: { serverUrl?: unknown } }>("/sync/link", async (req) => {
    const user = requireUser(req);
    if (typeof req.body?.serverUrl !== "string") throw new HttpError(400, "invalid_url", "Missing address");
    try {
      return { authorizeUrl: await sync.start(req.body.serverUrl, user.id) };
    } catch (err) {
      if (err instanceof SyncError) throw new HttpError(400, err.code, err.message);
      throw err;
    }
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>("/sync/callback", async (req, reply) => {
    const { code, state, error } = req.query;
    if (error || !code || !state) return reply.redirect(`/sync?error=${encodeURIComponent(error ?? "cancelled")}`);
    try {
      await sync.finish(code, state);
      return reply.redirect("/sync?linked=1");
    } catch (err) {
      return reply.redirect(`/sync?error=${encodeURIComponent(err instanceof SyncError ? err.code : "failed")}`);
    }
  });

  app.post<{ Params: { workspaceId: string } }>("/sync/:workspaceId/now", async (req) => {
    const user = requireUser(req);
    requireWorkspaceRole(app.db, user.id, req.params.workspaceId, ["owner", "editor"]);
    await sync.syncNow(req.params.workspaceId);
    return { links: sync.status() };
  });

  app.delete<{ Params: { workspaceId: string } }>("/sync/:workspaceId", async (req) => {
    const user = requireUser(req);
    requireWorkspaceRole(app.db, user.id, req.params.workspaceId, ["owner"]);
    await sync.unlink(req.params.workspaceId);
    return { links: sync.status() };
  });
};
