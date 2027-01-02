import { migrateLegacyInboxes } from "./capture-migration.js";
import { createSearchIndexer } from "./search-index.js";
import fs from "node:fs";
import path from "node:path";
import Fastify, { LogController, type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import multipart from "@fastify/multipart";
import websocket from "@fastify/websocket";
import { createCollab, registerCollabRoute, type Collab } from "./collab.js";
import { syncMentions } from "./mentions.js";
import { attachmentRoutes } from "./routes/attachments.js";
import { annotationRoutes } from "./routes/annotations.js";
import { coverRoutes } from "./routes/covers.js";
import { linkPreviewRoutes } from "./routes/link-preview.js";
import { webLinkRoutes } from "./routes/web-links.js";
import { pageLinkRoutes } from "./routes/page-links.js";
import { createCoverSearch, type CoverEndpoints, type CoverSearch } from "./covers.js";
import { databaseRoutes } from "./routes/databases.js";
import { createDatabaseReads, type DatabaseReads } from "./database-reads.js";
import { TryAgain, Turns } from "./formula-turns.js";
import { cleanOrphanFiles } from "./attachments.js";
import { configureFileStore, fileStore } from "./files.js";
import { compressAnswers } from "./compression.js";
import { DEFAULT_TRUST_PROXY, type Config } from "./config.js";
import type { Db } from "./db/index.js";
import { findSessionUser, SESSION_COOKIE } from "./auth/sessions.js";
import { clearSignedInHint, SIGNED_IN_HINT_COOKIE } from "./routes/session-cookie.js";
import { HttpError, notFound } from "./http.js";
import { PdfValidationUnavailable } from "./pdf.js";
import { guestForbidden, guestRefused, guestsAllowed, isGuest } from "./guests.js";
import { moveAccountPages } from "./own-space.js";
import { requestLocale, withLocale } from "./i18n.js";
import { t } from "@nibloft/shared";
import type { UserRow } from "./users.js";
import { setupRoutes } from "./routes/setup.js";
import { writeBrowserTimerLog } from "./mobile/personal/timer.js";
import { mobileRoutes } from "./mobile/index.js";
import { sharingLookupAndInviteLimit } from "./mobile/parity/sharing/write.js";
import { createMobilePush, type MobilePush } from "./mobile/push/service.js";
import type { RelayTransport } from "./mobile/push/relay.js";
import { authRoutes } from "./routes/auth.js";
import { groupAdminRoutes, groupRoutes } from "./routes/groups.js";
import { twoFactorRoutes } from "./routes/two-factor.js";
import { passkeyRoutes } from "./routes/passkeys.js";
import { favoriteRoutes } from "./routes/favorites.js";
import { calendarFeedRoutes, icalRoutes } from "./routes/calendar.js";
import { homeRoutes } from "./routes/home.js";
import { captureRoutes } from "./routes/capture.js";
import { newItemRoutes } from "./routes/new-item.js";
import { adminRoutes } from "./routes/admin.js";
import { invitationRoutes } from "./routes/invitations.js";
import { browserTeamGroupRoutes } from "./routes/team-groups.js";
import { teamWorkspaceRoutes, workspaceRoutes } from "./routes/workspaces.js";
import { galleryRoutes } from "./routes/gallery.js";
import { pageRoutes } from "./routes/pages.js";
import { commentRoutes } from "./routes/comments.js";
import { syncedBlockRoutes } from "./routes/synced-blocks.js";
import { automationRoutes } from "./routes/automations.js";
import { createAutomations, type Automations } from "./automations.js";
import { createRecurrences, type Recurrences } from "./recurrences.js";
import { recurrenceRoutes } from "./routes/recurrences.js";
import { createBackups, type Backups } from "./backups.js";
import { backupRoutes } from "./routes/backups.js";
import { mailRoutes, passwordResetRoutes } from "./routes/mail.js";
import { createMailer, type Mailer, type MailSender } from "./mail.js";
import { createSso, SCIM_PATH, type Sso } from "./sso.js";
import { ssoAdminRoutes, ssoLoginRoutes } from "./routes/sso.js";
import { scimRoutes } from "./routes/scim.js";
import { createUpdates, currentVersion, type Updates } from "./updates.js";
import { updateRoutes } from "./routes/updates.js";
import { whatsNewRoutes } from "./routes/whats-new.js";
import { createEventDelivery, type EventDelivery } from "./event-delivery.js";
import { eventDeliveryRoutes } from "./routes/event-deliveries.js";
import { createLiveEvents, liveEventRoutes, type LiveEvents } from "./events.js";
import { startSurfaceMaintenance } from "./surface-maintenance.js";
import { surfaceRoutes } from "./routes/surfaces.js";
import { iconRoutes } from "./routes/icons.js";
import { libraryRoutes } from "./routes/library.js";
import { userRoutes } from "./routes/users.js";
import { publicRoutes } from "./routes/public.js";
import { pluginAdminRoutes, pluginRoutes } from "./routes/plugins.js";
import { exportRoutes } from "./routes/export.js";
import { fileImportRoutes } from "./routes/import-files.js";
import { notionRoutes } from "./routes/notion.js";
import { searchRoutes } from "./routes/search.js";
import { itemRoutes } from "./routes/items.js";
import { taskRoutes } from "./routes/tasks.js";
import { createLinkCleaner } from "./page-links.js";
import { createRowTaskIndexer } from "./row-tasks.js";
import { createTaskIndexer } from "./tasks.js";
import { builtinPluginsDir, PluginManager } from "./plugins.js";
import { LINK_PROVIDERS, LinkProviders, type LinkProvider } from "./link-providers.js";
import { LINK_PREVIEWS_PER_MINUTE } from "./link-preview.js";
import { guardFeatureRoutes, SPACE_FEATURES, SpaceFeatures, type SpaceFeature } from "./space-features.js";
import { spaceFeatureRoutes } from "./routes/space-features.js";
import { requirePluginRequestRoute, withPluginRequest } from "./plugin-policy.js";
import { createExtractor, type Extractor } from "./extract.js";
import { minuteLimiter, toolCall } from "./rate-limit.js";
import { announceRowsLeftBehind } from "./row-changes.js";
import { createNotifier, type Notifier, type PushSender } from "./reminders.js";
import { reminderRoutes } from "./routes/reminders.js";
import { noticeRoutes } from "./routes/notices.js";
import { createNotices, noticeHandler, type FeatureWanted, type Notices } from "./notices.js";
import { noticeMailHandler } from "./notice-mail.js";
import { noticePushHandler } from "./notice-push.js";
import { apiTokenRoutes } from "./routes/api-tokens.js";
import { gitHubTokenRoutes } from "./routes/github-tokens.js";
import { auditRoutes } from "./routes/audit.js";
import { browserDraftRecoveryRoutes } from "./routes/team-draft-recovery.js";
import { admitMobileRequest, recheckMobileAccess, registerMobileScopeRegistry } from "./mobile/access.js";
import { sidebarStatusStore } from "./mobile/catalog/extras.js";
import { stepUpRequestHasFlow } from "./mobile/parity/account-admin/step-up.js";
import { operatorConfirmationPage } from "./mobile/parity/account-admin/operator-page.js";
import { isOperatorRequest } from "./mobile/parity/account-admin/operator.js";
import { recheckActiveMobileOperation } from "./mobile/access/operations.js";
import type { MobilePrincipal } from "./mobile/sessions/store.js";
import { oauthDiscoveryRoutes, oauthRoutes } from "./routes/oauth.js";
import { mcpRoutes } from "./mcp.js";
import { ACT_AS_HEADER, INTERNAL_HEADER, INTERNAL_SECRET } from "./internal.js";
import { withChangeOrigin } from "./change-context.js";
import { attachments, users } from "./db/schema.js";
import { eq } from "drizzle-orm";
import { buttonRoutes, publicFormRoutes } from "./routes/buttons.js";
import { settingsRoutes } from "./routes/settings.js";
import { brandingRoutes } from "./routes/branding.js";
import { getInstanceSettings, loadAppName } from "./settings.js";
import { brandIndexHtml, brandManifest, getBranding, logoType } from "./branding.js";
import { agentAction, findTokenUser, recordActivity, tokenRefusal, withTokenScope, type TokenScope } from "./api-tokens.js";
import { desktopSignInRoutes } from "./routes/desktop-sign-in.js";
import { filePageRoutes } from "./routes/file-pages.js";
import { MACHINE_API_PREFIX, isMachineBackupRoute, machineKeyAdminRoutes, machineRoutes } from "./routes/machine.js";
import { createMachineBackupJobs } from "./machine/backup-jobs.js";
import type { MachineBackupSource } from "./machine/backup-destinations.js";
import { createPluginUsage, createUsageGate, isViaMcp } from "./usage-limits.js";
import { AI_ASSERTION_PATH, AI_BROWSER_PREFIX, AI_DEVICE_PREFIX, aiRoutes } from "./ai/routes.js";
import type { AiTransport } from "./ai/provider.js";
import { createAiService } from "./ai/service.js";

declare module "fastify" {
  interface FastifyInstance {
    personLookupLimit: ReturnType<FastifyInstance["rateLimit"]>;
    passwordLoginLimit: ReturnType<FastifyInstance["rateLimit"]>;
    twoFactorLoginLimit: ReturnType<FastifyInstance["rateLimit"]>;
    db: Db;
    config: Config;
    collab: Collab;
    plugins: PluginManager;
    spaceFeatures: SpaceFeatures;
    linkProviders: LinkProviders;
    /** Pages on the web that a person may have the server read in a minute: for link previews and web links together. Plugins have as many again. */
    pageReadAllowed: ReturnType<typeof minuteLimiter>;
    extractor: Extractor;
    notifier: Notifier;
    mobilePush: MobilePush;
    automations: Automations;
    recurrences: Recurrences;
    backups: Backups;
    mailer: Mailer;
    sso: Sso;
    updates: Updates;
    liveEvents: LiveEvents;
    eventDelivery: EventDelivery;
    notices: Notices;
    reads: DatabaseReads;
    coverSearch: CoverSearch;
  }
  interface FastifyRequest {
    user: UserRow | null;
    tokenScope: TokenScope | null;
    mobilePrincipal: MobilePrincipal | null;
    creationReplay: boolean;
    spaceAdminReplay: boolean;
    surfaceCommitted: boolean;
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
// Called by apps from anywhere, without cookies: no cross-site check.
const APP_ENDPOINTS = /^\/api\/oauth\/(token|register|revoke)$/;

/**
 * The route a request matched, as registered ("/api/pages/:id"), or null when none did (it ends in a 404). The checks
 * below that depend on where a request goes look at this, never at the address as sent: the router decodes it first
 * ("/api/%77orkspaces" reaches "/api/workspaces") and stops at "?" or "#", so a test on the raw address can be dodged.
 */
const matchedRoute = (req: FastifyRequest): string | null => req.routeOptions.url ?? null;

const isAiRoute = (route: string | null) =>
  route === `${MACHINE_API_PREFIX}${AI_ASSERTION_PATH}` || route?.startsWith(`${AI_BROWSER_PREFIX}/`) || route?.startsWith(`${AI_DEVICE_PREFIX}/`);

/**
 * The path of a request as routers read it, the server's and the browser app's alike: decoded, without the query or
 * the fragment ("/%6Fauth/authorize" shows the page where apps are allowed). For requests that match no route here,
 * like the pages of the browser app.
 */
function decodedPath(url: string): string {
  const path = url.split(/[?#]/, 1)[0]!;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Changes after which someone may reach less than before, by method and route: shares and group shares taken back,
 * spaces deleted or emptied, space members and groups removed or given a lower role, group members removed and groups
 * deleted (here or through SCIM), accounts disabled, deleted or demoted, guests turned off. Live editing only checks
 * access when a connection opens, so these drop every live editing session: clients reconnect at once and are checked
 * again. Pages moved or put in the trash only reset the sockets carrying them (see collab.closePages, in their routes),
 * and an invitation of somebody who has an account already, which can lower their role, does the same in its own route.
 */
const ACCESS_CHANGES: [methods: string, route: RegExp][] = [
  ["DELETE", /^\/api\/auth\/me$/],
  ["PUT DELETE", /^\/api\/pages\/[^/]+\/(shares|group-shares)(\/[^/]+)?$/],
  ["DELETE", /^\/api\/workspaces\/[^/]+(\/content)?$/],
  ["PUT DELETE", /^\/api\/workspaces\/[^/]+\/(members|groups)(\/[^/]+)?$/],
  ["PATCH DELETE", /^\/api\/admin\/users\/.+$/],
  ["PUT", /^\/api\/admin\/settings$/],
  ["DELETE", /^\/api\/admin\/groups\/[^/]+(\/members\/[^/]+)?$/],
  ["PUT", /^\/api\/admin\/groups\/[^/]+\/members$/],
  ["PUT PATCH DELETE", new RegExp(`^${SCIM_PATH}/(Users|Groups)/[^/]+$`)],
];

/** Sign-outs and password changes and resets: the sessions they end lose their live editing sockets too. */
const SESSION_ENDS: [methods: string, route: RegExp][] = [
  ["POST", /^\/api\/auth\/(logout|reset)$/],
  ["PATCH", /^\/api\/auth\/me$/],
  ["DELETE", /^\/api\/mobile\/v1\/account$/],
];

/**
 * Reads whose answer names the account it was made for, in `nibloft-account`: the web app checks it instead of asking
 * who is signed in after each of them (docs/CLIENT-POLICY.md, "Whose answer it is"). Never a public link's answer.
 */
const NAMES_ACCOUNT = new Set([
  "/api/pages/:id",
  "/api/attachments/:id/info",
  "/api/auth/me/policy",
  "/api/auth/workspaces/:workspaceId/policy",
]);

/** Deletions that may leave attached files no page uses any more. */
const FILE_DELETIONS: [methods: string, route: RegExp][] = [
  ["DELETE", /^\/api\/auth\/me$/],
  ["DELETE", /^\/api\/admin\/users\/[^/]+$/],
  ["DELETE", /^\/api\/pages\/[^/]+(\/permanent)?$/],
  ["DELETE", /^\/api\/workspaces\/[^/]+(\/content)?$/],
];

/** Whether a request (by method and matched route) is one of these. */
function isOneOf(list: [methods: string, route: RegExp][], method: string, route: string | null): boolean {
  return !!route && list.some(([methods, re]) => methods.split(" ").includes(method) && re.test(route));
}

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "media-src 'self' data: blob: https: http:",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
];

// The weather widget calls the forecast and city search APIs directly.
const WEATHER_CONNECT_ORIGINS = ["https://api.open-meteo.com", "https://geocoding-api.open-meteo.com"];

/** Requests a personal token, or an iPad session, can make per minute. No limit when the setting isn't a number. */
const TOKEN_REQUESTS_PER_MINUTE = Number(process.env.API_RATE_LIMIT ?? 300);

export async function buildApp(opts: {
  db: Db;
  config: Config;
  logger?: FastifyServerOptions["logger"];
  pushSender?: PushSender;
  mobilePushTransport?: RelayTransport;
  mailSender?: MailSender;
  /** Stand-ins of the photo libraries, in tests. */
  coverEndpoints?: Partial<CoverEndpoints>;
  aiTransport?: AiTransport;
  aiClock?: () => number;
  machineBackups?: (app: FastifyInstance) => MachineBackupSource;
  /** Instead of those of this version, in tests. */
  spaceFeatures?: readonly SpaceFeature[];
  /** Beside those of the features. */
  linkProviders?: readonly LinkProvider[];
}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? false,
    // These URLs carry a one-time ticket or a pending mobile flow.
    logController: new LogController({
      disableRequestLogging: (req) => {
        const path = decodedPath(req.url);
        const invitationLink = /^\/(?:invite|api\/invitations)\/[^/]+(?:\/accept)?\/?$/.test(path);
        const passwordResetLink = /^\/(?:reset|api\/auth\/reset)\/.+/i.test(path);
        return isAiRoute(path) || isMachineBackupRoute(path) || isMachineBackupRoute(matchedRoute(req)) || path.startsWith("/api/mobile/v1/push/") || invitationLink || passwordResetLink || stepUpRequestHasFlow(path, req.url);
      },
    }),
    trustProxy: opts.config.trustProxy ?? DEFAULT_TRUST_PROXY,
    bodyLimit: 5 * 1024 * 1024,
  });
  guardFeatureRoutes(app);
  app.decorate("db", opts.db);
  const spaceFeatures = new SpaceFeatures(opts.db, opts.spaceFeatures ?? SPACE_FEATURES, () => app.plugins, opts.config.appSecret, app.log);
  app.decorate("spaceFeatures", spaceFeatures);
  app.decorate("pageReadAllowed", minuteLimiter(LINK_PREVIEWS_PER_MINUTE));
  // Texts say the name administrators gave the app ("Administration › Branding").
  loadAppName(opts.db);
  // Bring legacy Home pages into account spaces, then retire the legacy capture pages.
  moveAccountPages(opts.db);
  migrateLegacyInboxes(opts.db);
  app.decorate("config", opts.config);
  // Attached files: the data folder, or a bucket when FILES_S3_BUCKET is set.
  configureFileStore(opts.config.dataDir, opts.config.files ?? null);
  const collab = createCollab(opts.db);
  app.decorate("collab", collab);
  collab.storeHooks.onStored = (pageId, json) => void syncMentions(app, pageId, json).catch((err) => app.log.warn({ err }, "Couldn't send mentions"));
  app.addHook("onClose", async () => {
    collab.flushPendingStores();
    collab.closeConnections();
  });
  app.decorateRequest("user", null);
  app.decorateRequest("tokenScope", null);
  app.decorateRequest("mobilePrincipal", null);
  app.decorateRequest("mobileGrant", null);
  registerMobileScopeRegistry(app);
  app.decorateRequest("creationReplay", false);
  app.decorateRequest("spaceAdminReplay", false);
  app.decorateRequest("surfaceCommitted", false);
  const tokenLimiter = minuteLimiter(Number.isNaN(TOKEN_REQUESTS_PER_MINUTE) ? Infinity : TOKEN_REQUESTS_PER_MINUTE);
  // Reads the text of attached files in the background, for search.
  const extractor = createExtractor(opts.db, opts.config.dataDir, app.log);
  app.decorate("extractor", extractor);
  app.addHook("onReady", async () => extractor.wake());
  app.addHook("onClose", async () => extractor.stop());
  // Indexes the values of database rows for search, as rows and columns change.
  const searchIndexer = createSearchIndexer(opts.db, app.log);
  app.addHook("onReady", async () => searchIndexer.wake());
  app.addHook("onClose", async () => searchIndexer.stop());
  // Reads the to-dos of pages for "Tasks", as their content changes.
  const taskIndexer = createTaskIndexer(opts.db, app.log);
  app.addHook("onReady", async () => taskIndexer.wake());
  app.addHook("onClose", async () => taskIndexer.stop());
  const rowTaskIndexer = createRowTaskIndexer(opts.db, app.log);
  app.addHook("onReady", async () => rowTaskIndexer.wake());
  app.addHook("onClose", async () => rowTaskIndexer.stop());
  // After an upgrade from a version that stored links to pages with their titles.
  const linkCleaner = createLinkCleaner(opts.db, app.log);
  app.addHook("onReady", async () => linkCleaner.start());
  app.addHook("onClose", async () => linkCleaner.stop());
  // Sends reminders to the devices of their users as they fall due.
  // E-mail, once administrators set a provider.
  const mailer = createMailer({ db: opts.db, appSecret: opts.config.appSecret, appUrl: opts.config.appUrl, log: app.log, sender: opts.mailSender });
  app.decorate("mailer", mailer);
  app.decorate("coverSearch", createCoverSearch({ db: opts.db, appSecret: opts.config.appSecret, endpoints: opts.coverEndpoints, log: app.log }));
  // Single sign-on, once administrators set a provider.
  app.decorate(
    "sso",
    createSso({
      db: opts.db,
      appSecret: opts.config.appSecret,
      appUrl: opts.config.appUrl,
      strictLinking: opts.config.ssoStrictLinking,
      deviceSessionsChanged: collab.mobileAccess.deviceSessionsChanged,
    }),
  );
  // Tells administrators when a newer Nibloft is out.
  const sidebarStatus = sidebarStatusStore(opts.db);
  const updateEnabled = opts.config.updateCheck ?? false;
  sidebarStatus.saveVersion(currentVersion());
  // The browser starts without a warning until this process checks for updates.
  sidebarStatus.saveRelease(null);
  const updates = createUpdates({
    enabled: updateEnabled,
    url: opts.config.updateCheckUrl ?? "",
    log: app.log,
    publishRelease: sidebarStatus.saveRelease,
  });
  app.decorate("updates", updates);
  app.addHook("onReady", async () => updates.start());
  app.addHook("onClose", async () => updates.stop());
  app.addHook("onClose", async () => mailer.idle());
  const mobilePush = createMobilePush(opts.db, opts.config, app.log, opts.mobilePushTransport);
  app.decorate("mobilePush", mobilePush);
  app.addHook("onReady", () => mobilePush.start());
  app.addHook("onClose", () => mobilePush.stop());
  const notifier = createNotifier(opts.db, {
    dataDir: opts.config.dataDir,
    appUrl: opts.config.appUrl,
    log: app.log,
    send: opts.pushSender,
    mobilePush,
    email: mailer.notifyLater,
  });
  app.decorate("notifier", notifier);
  app.addHook("onClose", async () => notifier.stop());
  const automationRunner = createAutomations(app);
  app.decorate("automations", automationRunner);
  app.addHook("onClose", async () => automationRunner.stop());
  const recurrenceRunner = createRecurrences(app);
  app.decorate("recurrences", recurrenceRunner);
  app.addHook("onClose", async () => recurrenceRunner.stop());
  const backupRunner = createBackups(app);
  app.decorate("backups", backupRunner);
  app.addHook("onClose", async () => backupRunner.stop());
  const stopSurfaceMaintenance = startSurfaceMaintenance(opts.db, app.log);
  app.addHook("onClose", async () => stopSurfaceMaintenance());
  // Hands changes to what reacts to them (event-handlers.ts).
  const eventDelivery = createEventDelivery(opts.db, app.log);
  app.decorate("eventDelivery", eventDelivery);
  const featureWanted: FeatureWanted = (...about) => spaceFeatures.notices.isWanted(...about);
  // The handlers belong to the connection: another server on it has this one already (tests).
  if (!eventDelivery.handlers.has(noticeHandler.name)) eventDelivery.register(noticeHandler);
  if (!eventDelivery.handlers.has("notice-mail")) eventDelivery.register(noticeMailHandler(opts.db, mailer, featureWanted));
  if (!eventDelivery.handlers.has("notice-push")) eventDelivery.register(noticePushHandler(opts.db));
  spaceFeatures.registerWork(app);
  app.addHook("onReady", async () => spaceFeatures.timers.start());
  app.addHook("onClose", () => spaceFeatures.timers.stop());
  // Asks those who know more of some web links, such as the state of a pull request.
  const ownProviders = (opts.linkProviders ?? LINK_PROVIDERS).map((provider) => ({ provider, feature: null }));
  const linkProviders = new LinkProviders(opts.db, spaceFeatures, [...ownProviders, ...spaceFeatures.linkProviders(app)], app.log);
  app.decorate("linkProviders", linkProviders);
  app.addHook("onReady", async () => linkProviders.start());
  app.addHook("onClose", async () => linkProviders.stop());
  const notices = createNotices(opts.db, app.log, featureWanted);
  app.decorate("notices", notices);
  app.addHook("onReady", async () => notices.start());
  app.addHook("onClose", () => notices.stop());
  const closing = new AbortController();
  let leftBehind = Promise.resolve();
  app.addHook("onReady", async () => {
    // Not awaited: a hook that takes over ten seconds ends the server.
    leftBehind = announceRowsLeftBehind(opts.db, closing.signal).catch((err) => app.log.error({ err }, "Couldn't announce the rows that an import left"));
    eventDelivery.start();
  });
  app.addHook("onClose", async () => {
    closing.abort();
    await leftBehind;
    await eventDelivery.stop();
  });
  // Tells open tabs when the page tree or surface changes.
  const liveEvents = createLiveEvents(opts.db, app.log);
  app.decorate("liveEvents", liveEvents);
  app.addHook("preClose", async () => liveEvents.stop());
  // Reads that compute formulas, taking turns with everything else.
  const turns = new Turns();
  app.decorate("reads", createDatabaseReads(opts.db, turns));
  app.addHook("preClose", async () => turns.close());

  await app.register(cookie, { secret: opts.config.appSecret });
  await app.register(rateLimit, { global: false });
  // Reuse the handler so both exact-email routes use the same local rate-limit store.
  app.decorate("personLookupLimit", app.rateLimit(sharingLookupAndInviteLimit));
  // One per-IP store for password sign-in in the browser and on the iPad, and one for their two-factor steps, so a second
  // endpoint never doubles the requests an address may send.
  app.decorate("passwordLoginLimit", app.rateLimit({ max: 10, timeWindow: "1 minute" }));
  app.decorate("twoFactorLoginLimit", app.rateLimit({ max: 10, timeWindow: "1 minute" }));
  await app.register(multipart, { limits: { fileSize: opts.config.maxUploadMb * 1024 * 1024, files: 1 } });
  await app.register(websocket, { options: { maxPayload: 10 * 1024 * 1024 } });

  const appUrl = URL.parse(opts.config.appUrl);
  const https = appUrl?.protocol === "https:";
  const http = appUrl?.protocol === "http:";
  // Older browsers need an explicit WebSocket origin. Use the configured host, even behind a proxy.
  const connectSources = ["'self'"];
  if (appUrl && (https || http) && /^(?:[a-z\d.-]+|\[[a-f\d:]+\])$/i.test(appUrl.hostname)) {
    connectSources.push(`${https ? "wss" : "ws"}://${appUrl.host}`);
  }
  connectSources.push(...WEATHER_CONNECT_ORIGINS);
  // HTTP installations can still display HTTP images (including map tiles) and embeds.
  const externalSources = http ? "https: http:" : "https:";
  const interfacePolicy = [...CONTENT_SECURITY_POLICY, `img-src 'self' data: blob: ${externalSources}`, `frame-src 'self' ${externalSources}`];
  const cspEnabled = opts.config.contentSecurityPolicy !== false;
  if (!cspEnabled) app.log.warn("CONTENT_SECURITY_POLICY=off disables the interface's resource restrictions. Use it only for temporary debugging.");
  app.addHook("onRequest", async (req, reply) => {
    if (isAiRoute(matchedRoute(req)) || req.routeOptions.url?.startsWith("/api/mobile/v1/push/")) reply.header("cache-control", "no-store");
    if (isMachineBackupRoute(matchedRoute(req))) reply.header("cache-control", "no-store");
    // Browsers: don't guess types, don't show Nibloft inside another site (clickjacking), don't tell other sites
    // which page a link was followed from (public links hold their secret in the address), stay on HTTPS.
    reply.header("x-content-type-options", "nosniff").header("referrer-policy", "same-origin");
    if (https) reply.header("strict-transport-security", "max-age=15552000");
    // Public pages and forms may be shown inside another site; the rest of Nibloft may not, and the page where
    // users allow apps not even inside Nibloft.
    // Decoded: the browser app's router decodes the address too. Public only as sent, as the browser app checks it.
    const decoded = decodedPath(req.url);
    if (stepUpRequestHasFlow(decoded, req.url)) reply.header("referrer-policy", "no-referrer");
    const frames = /^\/(p|f)\//.test(req.url) && /^\/(p|f)\//.test(decoded) ? null : decoded.startsWith("/oauth/") ? "'none'" : "'self'";
    if (frames) reply.header("x-frame-options", frames === "'none'" ? "DENY" : "SAMEORIGIN");
    // The interface only runs its own code and the plugins' (served by this server). Files and API answers set their own.
    if (!decoded.startsWith("/api/")) {
      const policy: string[] = [];
      if (cspEnabled) {
        const sources = new Set([...connectSources, ...app.plugins.clientConnectOrigins()]);
        policy.push(...interfacePolicy, `connect-src ${[...sources].join(" ")}`);
      }
      if (frames) policy.push(`frame-ancestors ${frames}`);
      if (policy.length > 0) reply.header("content-security-policy", policy.join("; "));
    }
    const route = matchedRoute(req);
    // A module that is off: its routes don't exist, for anyone and before anything else of the request is read.
    if (route && !app.plugins.moduleOn(route)) throw withLocale(requestLocale(req), () => notFound());
    // The same for a feature for spaces that isn't available on this server. Where it is, its routes ask for the space.
    const { spaceFeature } = req.routeOptions.config;
    if (spaceFeature && !app.plugins.spaceFeatureAvailable(spaceFeature)) throw withLocale(requestLocale(req), () => notFound());
    // CSRF: browsers always send Origin on cross-site mutations; reject those not coming from the app itself.
    const origin = req.headers.origin;
    const badOrigin = !!origin && !SAFE_METHODS.has(req.method) && route?.startsWith("/api/") === true && !APP_ENDPOINTS.test(route)
      && origin !== opts.config.appUrl && origin !== `${req.protocol}://${req.host}`;
    if (admitMobileRequest(req, reply, tokenLimiter, badOrigin)) return;
    if (badOrigin) throw new HttpError(403, "bad_origin", withLocale(requestLocale(req), () => t("error.badOrigin")));
    // The machine API authenticates its own keys (routes/machine.ts): never a session cookie or a personal token.
    if (route?.startsWith(`${MACHINE_API_PREFIX}/`)) return;
    // The browser AI API takes a real cookie. Reject other credentials before token admission can count a call.
    if (route?.startsWith(`${AI_BROWSER_PREFIX}/`) && (req.headers.authorization !== undefined || req.headers[INTERNAL_HEADER] !== undefined)) {
      throw new HttpError(401, "unauthorized", withLocale(requestLocale(req), () => t("error.unauthorized")));
    }
    const authorization = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    // Personal API tokens ("Authorization: Bearer nt_…"), for scripts and other apps.
    // (SCIM has its own token, checked by its routes.)
    const bearer = route?.startsWith("/api/") && !route.startsWith(SCIM_PATH) ? authorization : undefined;
    if (bearer) {
      const say = (key: "error.badToken" | "error.tokenNotAllowed" | "error.tokenReadOnly" | "error.tooManyRequests") =>
        withLocale(requestLocale(req), () => t(key));
      const found = findTokenUser(opts.db, bearer);
      if (!found) throw new HttpError(401, "bad_token", say("error.badToken"));
      req.user = found.user;
      const refusal = tokenRefusal(found.scope, req.method, route);
      if (refusal) throw new HttpError(403, `token_${refusal}`, say(refusal === "read_only" ? "error.tokenReadOnly" : "error.tokenNotAllowed"));
      // Of the requests one MCP tool call makes, only the first meets the limit; the others are counted.
      const tool = isViaMcp(req.headers) ? toolCall.getStore() : undefined;
      if (!tokenLimiter(found.scope.tokenId, Date.now(), tool?.admitted)) throw new HttpError(429, "too_many_requests", say("error.tooManyRequests"));
      if (tool) tool.admitted = true;
      // Counted, or refused by policy (the API switched off, an owner's calls per minute used up). Calls the MCP route
      // makes on a token's behalf were counted there, as MCP calls.
      if (!isViaMcp(req.headers)) {
        try {
          withLocale(requestLocale(req), () => app.usageLimits!.meterToken("api", found.user, found.scope));
        } catch (err) {
          const retryAfter = err instanceof HttpError ? err.data?.retryAfterSeconds : undefined;
          if (typeof retryAfter === "number") reply.header("retry-after", String(retryAfter));
          throw err;
        }
      }
      req.tokenScope = found.scope;
      return;
    }
    // The server calling its own API as a user (see internal.ts); only from inside the process.
    const actAs = req.headers[ACT_AS_HEADER];
    if (typeof actAs === "string" && req.headers[INTERNAL_HEADER] === INTERNAL_SECRET) {
      recheckActiveMobileOperation(opts.db, req);
      req.user = opts.db.select().from(users).where(eq(users.id, actAs)).get() ?? null;
      if (req.user?.disabled) req.user = null;
      return;
    }
    const token = req.cookies[SESSION_COOKIE];
    if (token) req.user = findSessionUser(opts.db, token);
    // A browser's session only: every other credential has returned above.
    if (req.user && NAMES_ACCOUNT.has(route ?? "")) reply.header("nibloft-account", req.user.id);
    // A session that ended (signed out elsewhere, expired, account disabled or deleted): the landing page's signed-in
    // hint goes too. The session cookie itself is left as it is, as before: a request sent just before a new sign-in
    // would otherwise sign that new session out.
    if (!req.user && (token || req.cookies[SIGNED_IN_HINT_COOKIE])) clearSignedInHint(app, reply);
  });
  // Guests: signed out while administrators have turned guests off, and refused what only members may do.
  app.addHook("onRequest", async (req, reply) => {
    if (req.mobilePrincipal) return;
    if (!isGuest(req.user)) return;
    if (!guestsAllowed(opts.db)) {
      if (req.tokenScope)
        throw new HttpError(
          401,
          "guests_off",
          withLocale(requestLocale(req), () => t("error.guestsOff")),
        );
      req.user = null;
      reply.removeHeader("nibloft-account");
      return;
    }
    if (req.tokenScope || guestRefused(req.method, matchedRoute(req))) throw withLocale(requestLocale(req), () => guestForbidden());
  });
  // From here on (the body is parsed), t() speaks the user's language until the response is sent,
  // and permission checks stay within the token's scope for requests made with one.
  app.addHook("preValidation", (req, _reply, done) => withLocale(requestLocale(req), () => withTokenScope(req.tokenScope, done)));
  app.addHook("preHandler", async (req) => {
    if (req.mobilePrincipal) req.mobileGrant = recheckMobileAccess(opts.db, req);
    requirePluginRequestRoute(opts.db, req.method, req.routeOptions.url);
  });

  // What apps and agents change with a token is logged, for "My account".
  app.addHook("onSend", async (req, reply, payload) => {
    const scope = req.tokenScope;
    if (!scope || !req.user || req.creationReplay || reply.statusCode >= 400) return payload;
    let action = agentAction(req.method, req.routeOptions.url);
    if (!action || (action === "surface.edit" && !req.surfaceCommitted)) return payload;
    const params = req.params as { id?: string; rowId?: string; pageId?: string };
    // The page changed, or the one made (named in the answer).
    let pageId = params.rowId ?? params.pageId ?? params.id ?? null;
    // An attached file's annotations: the page the file is in.
    if (action.startsWith("annotation.") && params.id)
      pageId = opts.db.select({ pageId: attachments.pageId }).from(attachments).where(eq(attachments.id, params.id)).get()?.pageId ?? null;
    // A comment thread names its page in the answer.
    if (action.startsWith("comment.") && !params.pageId && typeof payload === "string") {
      try {
        pageId = (JSON.parse(payload) as { thread?: { pageId?: string } }).thread?.pageId ?? null;
      } catch {
        pageId = null;
      }
    }
    if (action.endsWith(".create") && typeof payload === "string") {
      try {
        const body = JSON.parse(payload) as { page?: { id?: string; kind?: string }; database?: { id?: string }; row?: { id?: string } };
        pageId = body.page?.id ?? body.database?.id ?? body.row?.id ?? null;
        if (req.routeOptions.url === "/api/file-pages" && body.page?.kind === "row") action = "row.create";
      } catch {
        // Not JSON: no page named.
      }
    }
    recordActivity(opts.db, { userId: req.user.id, agent: scope.name, action, pageId });
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    // A file that failed before its first byte: the answer is now an error, not that file to save, resume or cache.
    if (reply.hasHeader("content-disposition")) {
      for (const name of ["content-type", "content-disposition", "content-range", "accept-ranges", "etag"]) reply.removeHeader(name);
      reply.header("cache-control", "no-store");
    }
    const operatorRequest = req.mobilePrincipal && (isOperatorRequest(req) || req.routeOptions.url === "/api/mobile/v1/account/step-up/start");
    if (err instanceof HttpError && (!operatorRequest || err.statusCode < 500)) {
      if (err instanceof PdfValidationUnavailable) reply.header("retry-after", err.retryAfter);
      if (err instanceof TryAgain) reply.header("retry-after", String(err.data!.retryAfter));
      return reply.status(err.statusCode).send({ ...err.data, error: err.code, message: err.message });
    }
    const backupRequest = isMachineBackupRoute(matchedRoute(req));
    if (isAiRoute(matchedRoute(req)) || backupRequest) {
      if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.code });
      const code = (err as { code?: string }).code;
      if (code === "FST_ERR_CTP_BODY_TOO_LARGE") return reply.code(413).send({ error: "payload_too_large" });
      if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE") return reply.code(415).send({ error: "unsupported_media_type" });
      if ((err as { statusCode?: number }).statusCode === 400) return reply.code(400).send({ error: "invalid_input" });
      if (code?.startsWith("SQLITE_BUSY")) return reply.code(503).header("retry-after", "1").send({ error: "busy" });
      req.log.error(backupRequest ? "Machine backup request failed." : "AI endpoint request failed.");
      return reply.code(500).send({ error: "internal" });
    }
    const surface = /\/surface(?:\/|$)/.test(req.routeOptions.url ?? "");
    if (req.mobilePrincipal || surface) {
      const code = (err as { code?: string }).code;
      const say = (key: "error.surfaceTooLarge" | "error.requestTooLarge" | "error.invalidInput" | "error.surfaceBusy") => withLocale(requestLocale(req), () => t(key));
      if (code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        return reply.code(413).send({ error: "payload_too_large", message: say(surface ? "error.surfaceTooLarge" : "error.requestTooLarge") });
      }
      if (code === "FST_ERR_CTP_INVALID_JSON_BODY" || code === "FST_ERR_CTP_EMPTY_JSON_BODY") {
        return reply.code(400).send({ error: "invalid_input", message: say("error.invalidInput") });
      }
      if (code?.startsWith("SQLITE_BUSY"))
        return reply
          .code(503)
          .header("retry-after", "1")
          .send({ error: "busy", message: say("error.surfaceBusy") });
    }
    const { statusCode, message } = err as { statusCode?: number; message?: string };
    if (statusCode && statusCode < 500) {
      return reply.status(statusCode).send({ error: "request_error", message });
    }
    if (operatorRequest) {
      const { name, code, stack } = err as Error & { code?: string };
      // V8 prefixes the frames with the complete error message, which may span several lines.
      const header = message ? `${name}: ${message}\n` : `${name}\n`;
      const frames = stack?.startsWith(header) ? stack.slice(header.length) : undefined;
      req.log.error({ code, stack: frames }, "Device administrator request failed.");
    } else if (req.routeOptions.url?.startsWith("/api/mobile/v1/push/")) req.log.error("Native push request failed.");
    // The person left in the middle of an upload: nothing is wrong here.
    else if (req.raw.aborted && (err as { code?: string }).code === "ECONNRESET") req.log.info({ err }, "The client left before the end of its request");
    else req.log.error(err);
    return reply.status(500).send({ error: "internal", message: withLocale(requestLocale(req), () => t("error.internal")) });
  });

  // When access may have been taken away, drop live editing sessions (see ACCESS_CHANGES); when sessions ended, theirs.
  app.addHook("onResponse", async (req, reply) => {
    if (reply.statusCode >= 400 || req.spaceAdminReplay) return;
    const route = matchedRoute(req);
    if (isOneOf(ACCESS_CHANGES, req.method, route)) collab.revalidateAll();
    else if (isOneOf(SESSION_ENDS, req.method, route)) collab.closeEndedSessions(req.user?.id);
  });
  // Deletions take the files of what they deleted: from the data folder before answering (quick), from a bucket in
  // the background (it has to be listed).
  app.addHook("onSend", async (req, reply, payload) => {
    if (reply.statusCode >= 400 || req.spaceAdminReplay || !isOneOf(FILE_DELETIONS, req.method, matchedRoute(req))) return payload;
    const cleaning = cleanOrphanFiles(opts.db, opts.config.dataDir).catch((err) => req.log.warn({ err }, "Couldn't remove the files of deleted pages"));
    if (fileStore(opts.config.dataDir).kind === "folder") await cleaning;
    return payload;
  });
  // After the hooks above, which read the answer.
  compressAnswers(app);

  app.get("/api/health", async () => ({
    ok: true,
    version: currentVersion(),
    // The AGPL's "Source code" link, shown to everyone (signed in or not).
    sourceCodeUrl: app.config.sourceCodeUrl,
  }));
  // API, MCP and AI usage: counted against policy.ts limits and switches (none set: nothing is refused).
  app.decorate("usageLimits", createUsageGate(opts.db, (err) => app.log.warn({ err }, "Couldn't save usage counters")));
  await app.register(setupRoutes, { prefix: "/api" });
  await app.register(mobileRoutes, { prefix: "/api/mobile" });
  await app.register(operatorConfirmationPage);
  await app.register(authRoutes, { prefix: "/api/auth" });
  await app.register(browserDraftRecoveryRoutes, { prefix: "/api/auth/draft-recovery" });
  await app.register(twoFactorRoutes, { prefix: "/api/auth" });
  await app.register(passkeyRoutes, { prefix: "/api/auth" });
  await app.register(adminRoutes, { prefix: "/api/admin" });
  await app.register(groupAdminRoutes, { prefix: "/api/admin/groups" });
  await app.register(groupRoutes, { prefix: "/api/groups" });
  await app.register(auditRoutes, { prefix: "/api/admin/audit" });
  await app.register(eventDeliveryRoutes, { prefix: "/api/admin/event-deliveries" });
  await app.register(machineKeyAdminRoutes, { prefix: "/api/admin/machine-keys" });
  const ai = opts.config.aiProvider && createAiService(app, opts.config.aiProvider, opts.config.appSecret, opts.aiTransport, opts.aiClock);
  if (ai) app.addHook("onClose", async () => ai.close());
  const backups = createMachineBackupJobs(opts.db, app.log, opts.machineBackups?.(app) ?? []);
  app.addHook("onReady", async () => backups.start());
  app.addHook("preClose", async () => backups.stop());
  await app.register(machineRoutes, { prefix: MACHINE_API_PREFIX, ai, backups });
  if (ai) {
    await app.register(aiRoutes, { prefix: AI_BROWSER_PREFIX, service: ai });
    await app.register(aiRoutes, { prefix: AI_DEVICE_PREFIX, service: ai, device: true });
  }
  await app.register(invitationRoutes, { prefix: "/api/invitations" });
  await app.register(workspaceRoutes, { prefix: "/api/workspaces" });
  await app.register(spaceFeatureRoutes, { prefix: "/api/workspaces" });
  await app.register(teamWorkspaceRoutes, { prefix: "/api/teams" });
  await app.register(browserTeamGroupRoutes, { prefix: "/api/teams" });
  await app.register(galleryRoutes, { prefix: "/api" });
  await app.register(pageRoutes, { prefix: "/api/pages" });
  await app.register(filePageRoutes, { prefix: "/api" });
  await app.register(surfaceRoutes, { prefix: "/api" });
  await app.register(libraryRoutes, { prefix: "/api/pages" });
  await app.register(commentRoutes, { prefix: "/api" });
  await app.register(syncedBlockRoutes, { prefix: "/api" });
  await app.register(automationRoutes, { prefix: "/api" });
  await app.register(recurrenceRoutes, { prefix: "/api/pages" });
  await app.register(backupRoutes, { prefix: "/api/admin/backups" });
  await app.register(mailRoutes, { prefix: "/api" });
  await app.register(passwordResetRoutes, { prefix: "/api/auth" });
  await app.register(ssoAdminRoutes, { prefix: "/api/admin/sso" });
  await app.register(ssoLoginRoutes, { prefix: "/api/auth/sso" });
  await app.register(desktopSignInRoutes, { prefix: "/api/auth/desktop" });
  await app.register(scimRoutes, { prefix: SCIM_PATH });
  await app.register(updateRoutes, { prefix: "/api/admin/update" });
  await app.register(whatsNewRoutes, { prefix: "/api/whats-new" });
  await app.register(favoriteRoutes, { prefix: "/api/favorites" });
  await app.register(calendarFeedRoutes, { prefix: "/api/calendar-feeds" });
  await app.register(icalRoutes, { prefix: "/api/ical" });
  await app.register(homeRoutes, { prefix: "/api" });
  await app.register(captureRoutes, { prefix: "/api" });
  await app.register(newItemRoutes, { prefix: "/api/new-item" });
  await app.register(taskRoutes, { prefix: "/api" });
  await app.register(liveEventRoutes, { prefix: "/api" });
  await app.register(iconRoutes, { prefix: "/api/icons" });
  await app.register(reminderRoutes, { prefix: "/api/reminders" });
  await app.register(noticeRoutes, { prefix: "/api" });
  await app.register(apiTokenRoutes, { prefix: "/api/tokens" });
  await app.register(gitHubTokenRoutes, { prefix: "/api/auth/me/github-tokens" });
  await app.register(buttonRoutes, { prefix: "/api/buttons" });
  await app.register(publicFormRoutes, { prefix: "/api/forms" });
  await app.register(settingsRoutes, { prefix: "/api" });
  await app.register(brandingRoutes, { prefix: "/api" });
  await app.register(oauthRoutes, { prefix: "/api/oauth" });
  await app.register(oauthDiscoveryRoutes);
  await app.register(mcpRoutes);
  await app.register(userRoutes, { prefix: "/api/users" });
  await app.register(publicRoutes, { prefix: "/api/public" });
  await app.register(attachmentRoutes, { prefix: "/api" });
  await app.register(annotationRoutes, { prefix: "/api" });
  await app.register(coverRoutes, { prefix: "/api" });
  await app.register(linkPreviewRoutes, { prefix: "/api" });
  await app.register(webLinkRoutes, { prefix: "/api" });
  await app.register(pageLinkRoutes, { prefix: "/api" });
  await app.register(databaseRoutes, { prefix: "/api/databases" });
  await app.register(exportRoutes, { prefix: "/api" });
  await app.register(itemRoutes, { prefix: "/api/items" });
  await app.register(searchRoutes, { prefix: "/api/search" });
  await app.register(notionRoutes, { prefix: "/api/import/notion" });
  await app.register(fileImportRoutes, { prefix: "/api/import/files" });
  const pluginManager = new PluginManager(opts.db, {
    dirs: [
      { path: builtinPluginsDir(), builtin: true },
      { path: path.join(opts.config.dataDir, "plugins"), builtin: false },
    ],
    spaceFeatures: new Set(spaceFeatures.all.map(({ id }) => id)),
    onSpaceFeatureOff: (tx, id) => spaceFeatures.dropWaiting(tx, id),
    dataDir: opts.config.dataDir,
    appSecret: opts.config.appSecret,
    log: app.log,
    maxUploadMb: opts.config.maxUploadMb,
    usage: createPluginUsage(opts.db, (err) => app.log.warn({ err }, "Couldn't save usage counters")),
    aiProvider: ai && opts.config.aiProvider?.assistant ? { host: new URL(opts.config.aiProvider.origin).host, service: ai } : undefined,
    appUrl: opts.config.appUrl,
    sendEvent: liveEvents.send,
    writeTimerLog: (userId, input) => writeBrowserTimerLog(app, userId, input),
    onAttachment: () => extractor.wake(),
    onSidebarChanged: sidebarStatus.savePlugins,
    inject: (pluginId, userId, method, apiPath, body) =>
      withPluginRequest(pluginId, async () => {
        const res = await withChangeOrigin({ source: "plugin", executor: { type: "plugin", id: pluginId } }, () =>
          app.inject({
            method,
            url: `/api${apiPath}`,
            headers: { [ACT_AS_HEADER]: userId, [INTERNAL_HEADER]: INTERNAL_SECRET, ...(body === undefined ? {} : { "content-type": "application/json" }) },
            ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
          }),
        );
        return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
      }),
  });
  app.decorate("plugins", pluginManager);
  app.addHook("onClose", () => pluginManager.stop());

  await app.register(pluginRoutes, { prefix: "/api/plugins" });
  await app.register(pluginAdminRoutes, { prefix: "/api/admin/plugins" });
  await registerCollabRoute(app, collab);
  await pluginManager.start();
  spaceFeatures.registerRoutes(app);

  const webDir = opts.config.webDir;
  if (webDir && fs.existsSync(path.join(webDir, "index.html"))) {
    // The page and the manifest carry the instance's name and logo: they are made below, not served as they are.
    await app.register(fastifyStatic, {
      root: webDir,
      wildcard: false,
      index: false,
      // Compressed copies written by the build (apps/web/precompress.ts), for the browsers that take them.
      preCompressed: true,
      globIgnore: ["index.html", "manifest.webmanifest", "**/*.br", "**/*.gz"],
      cacheControl: false,
      setHeaders: (res, file) => {
        // Built files carry a hash in their name: browsers may keep them for good.
        // The rest (the page, the service worker, icons) is checked on every visit, so a new version reaches installed apps at once.
        res.header("cache-control", file.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
    const indexFile = path.join(webDir, "index.html");
    const manifestFile = path.join(webDir, "manifest.webmanifest");
    app.get("/manifest.webmanifest", async (_req, reply) => {
      if (!fs.existsSync(manifestFile)) throw notFound();
      const { logo } = getInstanceSettings(app.db);
      const manifest = brandManifest(JSON.parse(fs.readFileSync(manifestFile, "utf8")), getBranding(app.db), logoType(logo));
      return reply.header("content-type", "application/manifest+json").header("cache-control", "no-cache").send(JSON.stringify(manifest));
    });
    // Single-page app: unknown non-API GET routes serve index.html, with the instance's name and logo in it.
    // Not for the built files (/assets/): a tab still running the version before a redeploy asks for files that are gone,
    // and the app's page is no answer to that (it would be taken for a script and kept by caches).
    app.setNotFoundHandler((req, reply) => {
      const path = decodedPath(req.url);
      if (req.method === "GET" && !path.startsWith("/api/") && !path.startsWith("/assets/")) {
        const html = brandIndexHtml(fs.readFileSync(indexFile, "utf8"), getBranding(app.db), logoType(getInstanceSettings(app.db).logo), app.plugins.modulesOff());
        return reply.header("content-type", "text/html; charset=utf-8").header("cache-control", "no-cache").send(html);
      }
      return reply.status(404).send({ error: "not_found", message: withLocale(requestLocale(req), () => t("error.notFound")) });
    });
  } else {
    app.setNotFoundHandler((req, reply) => reply.status(404).send({ error: "not_found", message: withLocale(requestLocale(req), () => t("error.notFound")) }));
  }

  return app;
}
