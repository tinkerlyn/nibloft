import type { FastifyPluginAsync } from "fastify";
import { setupInput, t, type OnboardingState, type SetupStatus } from "@nibloft/shared";
import { and, count, eq, gt, inArray, isNull, ne } from "drizzle-orm";
import { invitations, pages, users } from "../db/schema.js";
import { HttpError, parseBody, requireAdmin, requireUser } from "../http.js";
import { toPublicUser } from "../users.js";
import { startSession } from "./session-cookie.js";
import { requireDesktopToken } from "../auth/desktop-token.js";
import { passkeySite } from "./passkeys.js";
import { getInstanceSettings, saveInstanceSettings } from "../settings.js";
import { fileStore } from "../files.js";
import { hashPassword } from "../auth/password.js";
import { alreadySetup, browserNeedsSetup, createFirstAdministrator } from "../first-run.js";
import { bootstrapDevice } from "../mobile/parity/space-admin/bootstrap.js";
import { spaceAdminWrite } from "../mobile/parity/space-admin/write.js";
import type { Db } from "../db/index.js";

/** Titles of the "Discover" page that demo.ts makes, in the languages it writes. */
const DEMO_TITLES = ["Découvrir Nibloft", "Discover Nibloft"];

/** The user's "Discover" page with examples, if it is still at the top of their tree and not in the trash. */
function demoPageOf(db: Db, userId: string): string | null {
  const row = db
    .select({ id: pages.id })
    .from(pages)
    .where(
      and(
        eq(pages.createdBy, userId),
        isNull(pages.parentId),
        isNull(pages.deletedAt),
        eq(pages.kind, "page"),
        eq(pages.icon, "✨"),
        inArray(pages.title, DEMO_TITLES),
      ),
    )
    .get();
  return row?.id ?? null;
}

export const setupRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  // Also tells the sign-in page whether "Forgot password" can send its e-mail, about SSO, and where passkeys work.
  app.get("/setup", async () => {
    const { available, origin } = passkeySite(app.config.appUrl);
    return { needsSetup: browserNeedsSetup(db), mail: app.mailer.enabled(), sso: app.sso.info(), passkeys: available ? origin : null };
  });

  // Creates the administrator while the account table is empty. The browser also serves an emptied instance.
  app.post("/setup", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    // The local app signs in as the first administrator, so only it can authorize creating that account.
    if (app.config.desktop) requireDesktopToken(req.headers["x-nibloft-desktop-token"], app.config.desktop.token);
    const isDevice = req.headers["x-nibloft-setup"] === "device";
    if (isDevice) {
      reply.header("cache-control", "no-store");
      if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        throw new HttpError(415, "invalid_input", t("error.invalidInput"));
      }
    }
    const input = parseBody(setupInput, req.body);
    if (isDevice) return bootstrapDevice(req, input);
    if (!browserNeedsSetup(db)) throw alreadySetup();
    const passwordHash = await hashPassword(input.password);
    const user = db.transaction((tx) => createFirstAdministrator(tx, req, input, passwordHash, false), { behavior: "immediate" });
    startSession(app, reply, user.id);
    return { user: toPublicUser(user) };
  });

  // What to offer someone who signs in: the guided tour (a new account) and, to administrators, the setup assistant.
  app.get("/onboarding", async (req): Promise<OnboardingState> => {
    const user = requireUser(req);
    return {
      // Guests only see the pages shared with them: most of the tour isn't for them.
      tour: user.tourPending && user.role !== "guest",
      setup: user.role === "admin" && getInstanceSettings(db).setupPending,
      demoPageId: user.role === "guest" ? null : demoPageOf(db, user.id),
    };
  });

  // The tour was finished or skipped: not shown by itself again (it can still be started from My account or the palette).
  app.post("/onboarding/tour/done", async (req, reply) =>
    spaceAdminWrite(req, reply, (db) => {
      const user = requireUser(req);
      db.update(users).set({ tourPending: false }).where(eq(users.id, user.id)).run();
      return { ok: true };
    }),
  );

  // The setup assistant: where each step stands.
  app.get("/admin/setup", async (req): Promise<SetupStatus> => {
    requireAdmin(req);
    const settings = getInstanceSettings(db);
    const files = fileStore(app.config.dataDir);
    const plugins = app.plugins.adminList();
    const assistant = plugins.find((p) => p.id === "assistant");
    const sso = app.sso.info();
    return {
      appUrl: app.config.appUrl,
      passkeys: passkeySite(app.config.appUrl).available,
      filesBucket: files.kind === "s3" ? files.describe() : null,
      mail: app.mailer.enabled(),
      sso: sso ? sso.label : null,
      backups: !!app.backups.get(),
      plugins: { enabled: plugins.filter((p) => p.enabled).length, total: plugins.length },
      assistant: { installed: !!assistant, enabled: !!assistant?.enabled },
      members:
        db
          .select({ n: count() })
          .from(users)
          .where(and(ne(users.role, "guest"), eq(users.disabled, false)))
          .get()?.n ?? 0,
      invitations:
        db
          .select({ n: count() })
          .from(invitations)
          .where(and(isNull(invitations.usedAt), gt(invitations.expiresAt, new Date()), ne(invitations.role, "guest")))
          .get()?.n ?? 0,
      allowGuests: settings.allowGuests,
    };
  });

  // Finished or skipped: Administration stops offering to resume it (it can still be opened from there).
  app.post("/admin/setup/done", async (req, reply) =>
    spaceAdminWrite(req, reply, (db) => {
      requireAdmin(req);
      const settings = getInstanceSettings(db);
      if (settings.setupPending) saveInstanceSettings(db, { ...settings, setupPending: false });
      return { ok: true };
    }),
  );
};
