import { decryptSecret, encryptSecret, secretKey } from "./secrets.js";
import { fetchLinkPreview, LINK_PREVIEWS_PER_MINUTE, previewAddress } from "./link-preview.js";
import { isPrivateAddress, outboundRequest } from "./net.js";
import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify";
import { and, eq } from "drizzle-orm";
import {
  pluginManifestSchema,
  registerFormulaFunction,
  type AdminPluginInfo,
  type ClientPluginInfo,
  type ConnectedAccount,
  type LinkPreview,
  type FValue,
  FormulaError,
  type PageRole,
  type PluginFormulaFunction,
  type PluginManifest,
  localizeBlock,
  localizePropertyType,
  localizeSetting,
  localized,
  currentLocale,
  type Locale,
  type MobileTimerPreferences,
  type MobileTimerState,
  trackerColumnsValid,
  trackerInputSchema,
  readTimerRunKey,
} from "@nibloft/shared";
import { insertAttachment } from "./attachments.js";
import { readEmbeds, readSites, siteProvider, type EmbedProvider } from "./embeds.js";
import type { Db, DbLike } from "./db/index.js";
import { pluginUserData, pluginUserStore, plugins, users } from "./db/schema.js";
import { columnsAsSent, listProperties, optionValueById, validateValues } from "./databases.js";
import type { LiveEvents } from "./events.js";
import { readModule, readScope, type ModuleParts } from "./modules.js";
import { fileStore, streamToTemp } from "./files.js";
import { HttpError, notFound, unauthorized } from "./http.js";
import { workspaceScope, type PolicyScope } from "./policy.js";
import { formulaPluginAllowed, pluginsAllowed, requirePlugins } from "./plugin-policy.js";
import { checkSetting, settingValues, shownSettings } from "./plugin-settings.js";
import { policyMessage } from "./policy-messages.js";
import { assertAccountStorageCapacity, pageStorageWorkspace, writeStoredAttachment } from "./storage-quota.js";
import { minuteLimiter } from "./rate-limit.js";
import type { PluginUsage } from "./usage-limits.js";
import { requestCredential } from "./ai/access.js";
import type { AiChatInput, AiChatPiece, AiChatStatus, AiService } from "./ai/service.js";
import { presetCells } from "./capture.js";
import { knownUserIds } from "./users.js";
import { getPageRole, getWorkspaceRole, requirePageRole } from "./permissions.js";
import { parseMarkdown } from "./markdown-in.js";
import type { ProseMirrorNode } from "./collab.js";
import { t } from "@nibloft/shared";

/** Files a plugin may ship in its assets/ folder, by extension. */
const ASSET_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

/** Built-in plugins ship next to the server code (src/ in dev, dist/ in the image). */
export function builtinPluginsDir(): string {
  if (process.env.BUILTIN_PLUGINS_DIR) return path.resolve(process.env.BUILTIN_PLUGINS_DIR);
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "../plugins");
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** What a plugin's route handler receives. */
export interface PluginRequest {
  /** The signed-in user, or null on public routes. */
  user: { id: string; name: string; email: string; role: "admin" | "member" | "guest" } | null;
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
  recheck?: () => void;
  /** With `nibloft.aiProvider`: the server's AI provider, asked as the signed-in person making this request. */
  ai?: PluginAi;
}

/** Every call names the page, whose owner pays. The person needs a browser session and may not be a guest. */
export interface PluginAi {
  models: (pageId: string) => ReturnType<AiService["models"]>;
  /** One request under the caller's own ID, never repeated. It ends when the person leaves. */
  chat: (input: Omit<AiChatInput, "resourceId"> & { pageId: string }) => Promise<AsyncIterable<AiChatPiece>>;
  status: (pageId: string, requestId: string) => Promise<AiChatStatus>;
}

/** Settings of the Assistant that have no effect while it goes through the server's AI provider. */
const PROVIDER_MANAGED = new Set(["provider", "apiKey", "model", "address", "allowGuests"]);

type TimerUser = NonNullable<PluginRequest["user"]>;
export interface MobileTimerHandlers {
  state: (user: TimerUser) => MobileTimerState;
  write: (user: TimerUser, input: unknown, status: "running" | "idle", latestInstant: number) => { state: MobileTimerState };
  transition: (
    user: TimerUser,
    input: { baseRev: number; action: "pause" | "resume"; elapsedMs: number; writeId: string; latestInstant: number },
  ) => { state: MobileTimerState };
  preferences: (user: TimerUser) => MobileTimerPreferences;
  writePreferences: (user: TimerUser, patch: unknown, write: { now: number; writeId: string }) => { prefs: MobileTimerPreferences; stateRev?: number };
  prepareLog: (
    user: TimerUser,
    input: unknown,
    history: (databaseId: string) => ReturnType<typeof listProperties>,
  ) => { trackerId: string; databaseId: string; entryId: string; title: string; values: Record<string, unknown>; reviewedProperties: string[]; reviewTitle: boolean };
  rememberLog: (user: TimerUser, record: { entryId: string; rowId: string; trackerId: string; databaseId: string; runKey?: string }) => void;
  trackerDatabase: (user: TimerUser, trackerId: string) => string | undefined;
  findLog: (user: TimerUser, entryId: string, run?: string, previousEntryId?: string) => { entryId: string; rowId: string; databaseId: string } | undefined;
}

/** Sends the browser to another address (e.g. a sign-in page of another service). */
export class PluginRedirect {
  constructor(readonly url: string) {}
}

/** A file a plugin's route sends back as is (e.g. an image), instead of JSON. */
export class PluginBinary {
  constructor(
    readonly data: Buffer | Readable,
    readonly contentType: string,
  ) {}
}

/** Text a plugin's route sends as it is written (a model's answer), instead of JSON once done. */
export class PluginStream {
  constructor(
    readonly data: Readable,
    readonly contentType: string,
  ) {}
}

/** A file attached to a page, as the upload route returns it. */
export interface PluginAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  url: string;
}

/** The object given to a plugin's server code: `export function activate(nibloft) { … }`. */
export interface ServerPluginApi {
  id: string;
  /** Setting values (passwords decrypted). The plugin is restarted when they change. */
  settings: Record<string, unknown>;
  /** A folder of its own under /data, for files the plugin keeps. */
  dataDir: string;
  log: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };
  /** Adds an API route, served at /api/plugins/<id><path>. Paths may hold parameters: /items/:itemId. */
  route: (method: Method, path: string, handler: (req: PluginRequest) => unknown, opts?: { public?: boolean }) => void;
  registerMobileTimer?: (handlers: MobileTimerHandlers) => void;
  timerTracker?: {
    schema: typeof trackerInputSchema;
    columnsValid: typeof trackerColumnsValid;
    readRunKey: typeof readTimerRunKey;
    workspaceAllowed: (userId: string, workspaceId: string) => boolean;
  };
  writeTimerLog?: (userId: string, input: unknown) => Promise<{ rowId: string }>;
  /** Runs a task every `ms` milliseconds (at least one second) while the plugin is enabled. */
  every: (ms: number, task: () => unknown) => void;
  /** Adds a formula function, computed on the server: register("tva", { min: 1, max: 1, help, run: ([x]) => x * 0.2 }). */
  formulaFunction: (name: string, spec: { min: number; max: number; help: string; run: (args: FValue[]) => FValue }) => void;
  /** Access checks: a plugin only shows users what they may see. */
  pages: { role: (userId: string, pageId: string) => PageRole | null };
  /** The server's usage counters for AI requests (limits, switch and tokens). Missing on a server that doesn't count usage. */
  usage?: PluginUsage;
  /**
   * Set when the server sends the Assistant's requests to its AI provider: they go through `ai` of the request, and
   * the plugin's own provider settings are left out of `settings`.
   */
  aiProvider?: { host: string };
  /** Throw this from a route to answer with an error status and message. */
  HttpError: typeof HttpError;
  /** Language of the user being served ("en", "fr"…), to write messages in it. */
  locale: () => Locale;
  /** What the plugin keeps for each user (an account on another service…), stored encrypted. Any JSON value. */
  userSecrets: {
    get: (userId: string) => unknown;
    set: (userId: string, value: unknown) => void;
    delete: (userId: string) => void;
  };
  /** Plain JSON this plugin keeps for a user, up to 256 KB per key. */
  userData: {
    get: (userId: string, key: string) => unknown | null;
    set: (userId: string, key: string, value: unknown) => void;
    delete: (userId: string, key: string) => void;
    keys: (userId: string) => string[];
  };
  /** Sends JSON (up to 16 KB) to this user's open tabs. */
  live: { send: (userId: string, data: unknown) => void };
  /** Reads column presets as Quick capture does, for a database the user may read. */
  cells: {
    fromText: (userId: string, databaseId: string, values: Record<string, string>, opts?: { now?: string; strict?: boolean }) => Record<string, unknown>;
  };
  /** Attaches a file to a page, as if the user had uploaded it (they must be able to edit the page). */
  attachments: {
    create: (input: {
      userId: string;
      pageId: string;
      filename: string;
      mimeType: string;
      data: Buffer | Readable | ReadableStream<Uint8Array>;
    }) => Promise<PluginAttachment>;
  };
  /** Return this from a route to send a file (an image…) instead of JSON. */
  binary: (data: Buffer | Readable, contentType: string) => PluginBinary;
  /** Return this from a route to send the browser to another address. */
  redirect: (url: string) => PluginRedirect;
  /**
   * Return this from a route to send text as it is written (each chunk reaches the browser at once), from a stream
   * or an async generator of strings. When the browser goes away, the stream is destroyed (the generator returns).
   */
  stream: (data: Readable | AsyncIterable<string | Buffer>, contentType?: string) => PluginStream;
  /** Page blocks (as in the editor) from Markdown: headings, lists, to-dos, quotes, code, tables, links… */
  markdown: (text: string) => ProseMirrorNode[];
  /** Address of Nibloft as people open it (APP_URL), without a trailing slash. */
  appUrl: string;
  /**
   * For addresses people type: `request(url, { maxRedirects, maxBytes, allowPrivate… })` is an http(s) request that
   * refuses the server's own network (it throws) unless `allowPrivate` is set; `isPrivateAddress(ip)` tells such addresses.
   * `linkPreview(url)` reads a page's title, description and image as link chips do. It only reaches the local network
   * once an administrator has turned on the plugin's own `allowPrivateNetworks` setting: the plugin can't ask for it.
   * Each person has LINK_PREVIEWS_PER_MINUTE of them, all plugins together; past that it throws a 429 HttpError.
   */
  net: { request: typeof outboundRequest; isPrivateAddress: typeof isPrivateAddress; linkPreview: (url: string | URL) => Promise<LinkPreview> };
  /**
   * Calls Nibloft's API as a user, with their rights (as if they had made the request): request(userId, "POST",
   * "/databases/<id>/query", { limit: 100 }). Resolves with the JSON answer; throws an HttpError on an error.
   */
  request: <T = any>(userId: string, method: Method, path: string, body?: unknown) => Promise<T>;
  /**
   * Lists the user's account on another service in "My account › Connected services": `describe` gives what to show
   * ("ada@gmail.com"), or null when they haven't connected one; `disconnect` forgets (and revokes) it.
   */
  connectedAccount: (spec: { describe: (userId: string) => string | null; disconnect: (userId: string) => unknown }) => void;
}

/** Types a plugin route may send to be shown in the browser; anything else is downloaded. */
const INLINE_PLUGIN_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

function boundedJson(value: unknown, maxBytes: number): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("Expected a JSON value.");
  if (Buffer.byteLength(json) > maxBytes) throw new RangeError(`JSON exceeds ${maxBytes} bytes.`);
  return json;
}

function userStoreKey(key: string): string {
  if (typeof key !== "string" || !/^[A-Za-z0-9_.:-]{1,100}$/.test(key)) throw new TypeError("Invalid user data key.");
  return key;
}

function pluginAccountScope(userId?: string): PolicyScope {
  return userId === undefined ? { kind: "instance" } : { kind: "account", id: userId };
}

export { requirePlugins } from "./plugin-policy.js";

function checkPluginStorageGrowth(tx: DbLike, userId: string, value: string, previous: string | undefined) {
  requirePlugins(tx, pluginAccountScope(userId));
  const growth = Buffer.byteLength(value) - Buffer.byteLength(previous ?? "");
  if (growth > 0) assertAccountStorageCapacity(tx, userId, growth);
}

interface Route {
  method: Method;
  parts: string[];
  handler: (req: PluginRequest) => unknown;
  public: boolean;
}

interface Runtime {
  mobileTimer?: MobileTimerHandlers;
  routes: Route[];
  timers: NodeJS.Timeout[];
  formulas: { info: PluginFormulaFunction; remove: () => void }[];
  account?: { describe: (userId: string) => string | null; disconnect: (userId: string) => unknown };
  deactivate?: () => unknown;
  redact: (message: unknown) => string;
}

interface Installed {
  manifest: PluginManifest;
  /** Embed providers of the manifest, and the text setting whose sites are embedded too. */
  embeds: EmbedProvider[];
  embedSites?: string;
  /** Set for a feature of Nibloft itself, which has a switch but no code here. */
  module?: ModuleParts;
  /** A feature that the owner of each space switches on (space-features.ts). On here means: they may. */
  space: boolean;
  dir: string;
  builtin: boolean;
  runtime: Runtime | null;
  error: string | null;
}

export class PluginManager {
  private previewAllowed = minuteLimiter(LINK_PREVIEWS_PER_MINUTE);
  /** Who the route being served answers: a signed-in person, or the address of a visitor. Unset in a plugin's own tasks. */
  private caller = new AsyncLocalStorage<string>();
  private installed = new Map<string, Installed>();
  private sidebarReady = false;
  /** Plugin folders that couldn't be read, with why. */
  readonly broken: { dir: string; error: string }[] = [];
  private key: Buffer;
  private userKey: Buffer;

  constructor(
    private db: Db,
    private opts: {
      dirs: { path: string; builtin: boolean }[];
      /** The features for spaces that this version has (space-features.ts), by id. */
      spaceFeatures: ReadonlySet<string>;
      /** Called in the transaction in which one is switched off for the whole server. */
      onSpaceFeatureOff?: (tx: DbLike, id: string) => void;
      dataDir: string;
      appSecret: string;
      log: FastifyBaseLogger;
      maxUploadMb: number;
      appUrl: string;
      /** Calls the API in the process, as the given user. */
      inject: (pluginId: string, userId: string, method: Method, path: string, body?: unknown) => Promise<{ status: number; json: any }>;
      sendEvent: LiveEvents["send"];
      writeTimerLog?: ServerPluginApi["writeTimerLog"];
      /** Called after a plugin attached a file (to read its text for search). */
      onAttachment?: () => void;
      onSidebarChanged?: (items: import("./mobile/catalog/extras.js").SidebarPlugin[]) => void;
      /** What plugins may count against the server's usage limits (see usage-limits.ts). */
      usage?: PluginUsage;
      /** The server's AI provider, when the Assistant has to use it. */
      aiProvider?: { host: string; service: AiService };
    },
  ) {
    this.key = secretKey(opts.appSecret, "nibloft-plugin-settings");
    this.userKey = secretKey(opts.appSecret, "nibloft-plugin-user-data");
  }

  /** Reads every manifest, then starts the enabled plugins. */
  async start() {
    for (const { path: root, builtin } of this.opts.dirs) {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(root, entry.name);
        const file = path.join(dir, "manifest.json");
        if (!fs.existsSync(file)) continue;
        try {
          const raw = JSON.parse(fs.readFileSync(file, "utf8"));
          const manifest = pluginManifestSchema.parse(raw);
          if (this.installed.has(manifest.id)) throw new Error(`plugin "${manifest.id}" is already installed elsewhere`);
          for (const f of [manifest.server, manifest.client]) if (f) this.resolveFile(dir, f);
          const space = readScope(raw, manifest, builtin && this.opts.spaceFeatures.has(manifest.id));
          const warn = (message: string) => this.opts.log.warn(`Plugin ${manifest.id}: ${message}`);
          const embeds = readEmbeds(raw.embeds, warn);
          const module = builtin ? readModule(raw.module, warn) : undefined;
          const embedSites = manifest.settings.find((s) => s.type === "text" && s.key === raw.embedSites)?.key;
          this.installed.set(manifest.id, { manifest, embeds, embedSites, module, space, dir, builtin, runtime: null, error: null });
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          this.broken.push({ dir, error });
          this.opts.log.warn(`Plugin skipped (${dir}): ${error}`);
        }
      }
    }
    for (const id of this.opts.spaceFeatures) if (!this.installed.get(id)?.space) this.opts.log.error(`The feature ${id} has no manifest: nobody can switch it on`);
    for (const p of this.installed.values()) if (this.isEnabled(p)) await this.activate(p);
    this.sidebarReady = true;
    this.publishSidebarItems();
  }

  async stop() {
    this.sidebarReady = false;
    for (const p of this.installed.values()) await this.deactivate(p);
  }

  /** A file of the plugin; refuses paths that leave its folder. */
  private resolveFile(dir: string, file: string): string {
    const full = path.resolve(dir, file);
    if (!full.startsWith(dir + path.sep)) throw new Error(`file outside the plugin folder: ${file}`);
    if (!fs.existsSync(full)) throw new Error(`file not found: ${file}`);
    return full;
  }

  private row(id: string, db: DbLike = this.db) {
    return db.select().from(plugins).where(eq(plugins.id, id)).get();
  }

  private isEnabled(p: Installed, db?: DbLike): boolean {
    const row = this.row(p.manifest.id, db);
    return row ? row.enabled : p.builtin && p.manifest.enabledByDefault;
  }

  /** Whether policies can name it: they are about plugins, not about modules. */
  isInstalled(id: string): boolean {
    const p = this.installed.get(id);
    return !!p && !p.module;
  }

  /**
   * Everything that is off with its module: the module's id, its routes and its places in the web app. The `plugins`
   * policy and team allowlists don't count here: refusing plugins must not take features of Nibloft away.
   */
  modulesOff(): string[] {
    return [...this.installed.values()].flatMap((p) => (p.module && !p.runtime ? [p.manifest.id, ...p.module.routes, ...p.module.places] : []));
  }

  /** Whether a module is on, by its id or by a route: false for the routes it declares and those under them. */
  moduleOn(name: string): boolean {
    return !this.modulesOff().some((off) => name === off || name.startsWith(`${off}/`));
  }

  /** Whether administrators have made a feature for spaces available. Asked of the database, so the same inside a transaction. */
  spaceFeatureAvailable(id: string, db: DbLike = this.db): boolean {
    const p = this.installed.get(id);
    return !!p?.space && this.isEnabled(p, db);
  }

  /** Name, description and settings of a feature for spaces. */
  spaceFeatureManifest(id: string): PluginManifest | undefined {
    const p = this.installed.get(id);
    return p?.space ? p.manifest : undefined;
  }

  // --- Settings ---------------------------------------------------------------------------------

  private encrypt(value: string): string {
    return encryptSecret(this.key, value);
  }

  private decrypt(value: string): string | null {
    return decryptSecret(this.key, value);
  }

  /** Whether the server's AI provider stands in for this plugin's own provider settings. */
  private usesProvider(p: Installed): boolean {
    return p.builtin && p.manifest.id === "assistant" && !!this.opts.aiProvider;
  }

  /** The host of the server's AI provider, when the Assistant uses it. */
  assistantProvider(): string | undefined {
    const p = this.installed.get("assistant");
    return p && this.usesProvider(p) ? this.opts.aiProvider!.host : undefined;
  }

  /** The settings in force here: all of them, but for those the server's AI provider replaces. Those of a feature for spaces belong to each space. */
  private activeSettings(p: Installed) {
    if (p.space) return [];
    return this.usesProvider(p) ? p.manifest.settings.filter((s) => !PROVIDER_MANAGED.has(s.key)) : p.manifest.settings;
  }

  /** Setting values with defaults filled in and passwords decrypted. */
  private settingsOf(p: Installed): Record<string, unknown> {
    return settingValues(this.activeSettings(p), this.row(p.manifest.id)?.settings ?? {}, (value) => this.decrypt(value));
  }

  // --- Lifecycle --------------------------------------------------------------------------------

  private async activate(p: Installed) {
    const settings = this.settingsOf(p);
    const secrets = p.manifest.settings.flatMap(({ key, type }) => {
      const value = settings[key];
      return type === "password" && typeof value === "string" && value ? [value] : [];
    }).sort((a, b) => b.length - a.length);
    const redact = (message: unknown) => secrets.reduce((text, value) => text.replaceAll(value, "[redacted]"), String(message instanceof Error ? message.message : message));
    const runtime: Runtime = { routes: [], timers: [], formulas: [], redact };
    this.setRuntime(p, runtime);
    p.error = null;
    const id = p.manifest.id;
    if (!p.manifest.server) return;
    const dataDir = path.join(this.opts.dataDir, "plugin-data", id);
    // A declared setting an administrator saved: not the manifest's default, nor what the plugin does to `settings` later.
    const allowPrivate = settings.allowPrivateNetworks === true && this.row(id)?.settings.allowPrivateNetworks === true;
    const log = this.opts.log;
    const api: ServerPluginApi = {
      id,
      settings,
      dataDir,
      log: {
        info: (m) => log.info(`[plugin ${id}] ${redact(m)}`),
        warn: (m) => log.warn(`[plugin ${id}] ${redact(m)}`),
        error: (m) => log.error(`[plugin ${id}] ${redact(m)}`),
      },
      route: (method, routePath, handler, opts) => {
        if (!routePath.startsWith("/")) throw new Error('A route path starts with "/".');
        runtime.routes.push({ method, parts: routePath.split("/").filter(Boolean), handler, public: !!opts?.public });
      },
      ...(p.builtin &&
        id === "timer" && {
          registerMobileTimer: (handlers: MobileTimerHandlers) => {
            runtime.mobileTimer = handlers;
          },
          timerTracker: {
            schema: trackerInputSchema,
            columnsValid: trackerColumnsValid,
            readRunKey: readTimerRunKey,
            workspaceAllowed: (userId, workspaceId) =>
              this.db.transaction((tx) => {
                const role = getWorkspaceRole(tx, userId, workspaceId);
                return (role === "owner" || role === "editor") && pluginsAllowed(tx, workspaceScope(tx, workspaceId), id);
              }),
          },
          writeTimerLog: this.opts.writeTimerLog,
        }),
      every: (ms, task) => {
        const t = setInterval(
          () => {
            Promise.resolve()
              .then(() => {
                if (pluginsAllowed(this.db, pluginAccountScope())) return task();
              })
              .catch((e) => log.error(`[plugin ${id}] task: ${redact(e)}`));
          },
          Math.max(1000, ms),
        );
        t.unref();
        runtime.timers.push(t);
      },
      formulaFunction: (name, spec) => {
        const remove = registerFormulaFunction(name, {
          min: spec.min,
          max: spec.max,
          help: spec.help,
          run: (args) => {
            if (!formulaPluginAllowed(this.db, id)) throw new FormulaError(policyMessage("plugins_off"));
            return spec.run(args);
          },
        });
        runtime.formulas.push({ info: { name, min: spec.min, max: spec.max === Infinity ? 99 : spec.max, help: spec.help }, remove });
      },
      pages: {
        role: (userId, pageId) =>
          this.db.transaction((tx) => {
            const role = getPageRole(tx, userId, pageId);
            return role && pluginsAllowed(tx, workspaceScope(tx, pageStorageWorkspace(tx, pageId)), id) ? role : null;
          }),
      },
      // Only the built-in assistant counts AI requests: other plugins are the administrator's own code, but not the server's.
      usage: p.builtin && id === "assistant" ? this.opts.usage : undefined,
      aiProvider: this.usesProvider(p) ? { host: this.opts.aiProvider!.host } : undefined,
      HttpError,
      locale: currentLocale,
      userSecrets: {
        get: (userId) => this.getUserSecret(id, userId),
        set: (userId, value) => this.setUserSecret(id, userId, value),
        delete: (userId) => {
          this.db
            .delete(pluginUserData)
            .where(and(eq(pluginUserData.pluginId, id), eq(pluginUserData.userId, userId)))
            .run();
        },
      },
      userData: this.userStore(id),
      live: {
        send: (userId, data) => {
          const json = boundedJson(data, 16 * 1024);
          if (p.runtime === runtime) this.opts.sendEvent(userId, { type: "plugin", pluginId: id, data: JSON.parse(json) });
        },
      },
      cells: { fromText: (userId, databaseId, values, opts) => this.cellsFromText(id, userId, databaseId, values, opts) },
      attachments: { create: (input) => this.createAttachment(id, input) },
      binary: (data, contentType) => new PluginBinary(data, contentType),
      redirect: (url) => new PluginRedirect(url),
      stream: (data, contentType = "text/plain; charset=utf-8") =>
        new PluginStream(data instanceof Readable ? data : Readable.from(data, { objectMode: false }), contentType),
      markdown: (text) => parseMarkdown(String(text ?? "")).content ?? [],
      appUrl: this.opts.appUrl,
      net: {
        request: outboundRequest,
        isPrivateAddress,
        // A copy: the answer itself is kept for link chips and other plugins, whatever this one does to it.
        linkPreview: async (url) => {
          const address = previewAddress(url);
          if (!this.previewAllowed(this.caller.getStore() ?? `plugin ${id}`)) throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
          return { ...(await fetchLinkPreview(address, { allowPrivate })) };
        },
      },
      request: async (userId, method, apiPath, body) => {
        if (!apiPath.startsWith("/")) throw new Error('An API path starts with "/".');
        requirePlugins(this.db, pluginAccountScope(userId));
        const res = await this.opts.inject(id, userId, method, apiPath, body);
        if (res.status >= 400) throw new HttpError(res.status, res.json?.error ?? "error", res.json?.message ?? `HTTP ${res.status}`);
        return res.json;
      },
      connectedAccount: (spec) => {
        runtime.account = spec;
      },
    };
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      // The query string makes Node load the code again after an update or a restart of the plugin.
      const mod = await import(`${pathToFileURL(this.resolveFile(p.dir, p.manifest.server)).href}?v=${Date.now()}`);
      const activate = mod.activate ?? mod.default;
      if (typeof activate !== "function") throw new Error("the server code must export an activate(nibloft) function");
      const result = await activate(api);
      runtime.deactivate = typeof mod.deactivate === "function" ? mod.deactivate : typeof result === "function" ? result : undefined;
    } catch (e) {
      p.error = redact(e);
      log.error(`Plugin ${id}: failed to start: ${p.error}`);
      await this.deactivate(p);
      p.error ??= "failed to start";
    }
  }

  private async deactivate(p: Installed) {
    const r = p.runtime;
    if (!r) return;
    this.setRuntime(p, null);
    for (const t of r.timers) clearInterval(t);
    for (const f of r.formulas) f.remove();
    try {
      await r.deactivate?.();
    } catch (e) {
      this.opts.log.warn(`Plugin ${p.manifest.id}: error while stopping: ${r.redact(e)}`);
    }
  }

  // --- Per-user data and files ----------------------------------------------------------------

  private userStore(pluginId: string): ServerPluginApi["userData"] {
    const owner = (userId: string) => and(eq(pluginUserStore.pluginId, pluginId), eq(pluginUserStore.userId, userId));
    return {
      get: (userId, key) => {
        const row = this.db
          .select({ value: pluginUserStore.value })
          .from(pluginUserStore)
          .where(and(owner(userId), eq(pluginUserStore.key, userStoreKey(key))))
          .get();
        return row ? JSON.parse(row.value) : null;
      },
      set: (userId, key, value) => {
        userStoreKey(key);
        const json = boundedJson(value, 256 * 1024);
        this.db.transaction(
          (tx) => {
            const previous = tx
              .select({ value: pluginUserStore.value })
              .from(pluginUserStore)
              .where(and(owner(userId), eq(pluginUserStore.key, key)))
              .get();
            checkPluginStorageGrowth(tx, userId, json, previous?.value);
            const updatedAt = new Date();
            tx.insert(pluginUserStore)
              .values({ pluginId, userId, key, value: json, updatedAt })
              .onConflictDoUpdate({ target: [pluginUserStore.pluginId, pluginUserStore.userId, pluginUserStore.key], set: { value: json, updatedAt } })
              .run();
          },
          { behavior: "immediate" },
        );
      },
      delete: (userId, key) => {
        this.db
          .delete(pluginUserStore)
          .where(and(owner(userId), eq(pluginUserStore.key, userStoreKey(key))))
          .run();
      },
      keys: (userId) =>
        this.db
          .select({ key: pluginUserStore.key })
          .from(pluginUserStore)
          .where(owner(userId))
          .orderBy(pluginUserStore.key)
          .all()
          .map(({ key }) => key),
    };
  }

  private cellsFromText(
    pluginId: string,
    userId: string,
    databaseId: string,
    values: Record<string, string>,
    { now, strict = true }: { now?: string; strict?: boolean } = {},
  ): Record<string, unknown> {
    const { page } = requirePageRole(this.db, userId, databaseId, "viewer");
    if (page.kind !== "database") throw notFound();
    requirePlugins(this.db, workspaceScope(this.db, page.workspaceId), pluginId);
    const user = this.db.select().from(users).where(eq(users.id, userId)).get();
    if (!user || user.disabled) throw notFound();
    const properties = columnsAsSent(this.db, userId, databaseId);
    // A plugin may run for guests too: names and emails only resolve to people the user already sees.
    const cells = presetCells(this.db, user, properties, values, now, strict, knownUserIds(this.db, user));
    // Presets keep option names for row writes. Check them against the current columns so a removed option
    // can be dropped on its own, just like a text that can't be read.
    for (const prop of properties) {
      if (!Object.hasOwn(cells, prop.id)) continue;
      try {
        validateValues(this.db, [prop], null, { [prop.id]: optionValueById(prop, cells[prop.id]) });
      } catch (error) {
        if (strict || !(error instanceof HttpError)) throw error;
        delete cells[prop.id];
      }
    }
    return cells;
  }

  private getUserSecret(pluginId: string, userId: string): unknown {
    const row = this.db
      .select()
      .from(pluginUserData)
      .where(and(eq(pluginUserData.pluginId, pluginId), eq(pluginUserData.userId, userId)))
      .get();
    const text = row ? decryptSecret(this.userKey, row.value) : null;
    return text === null ? null : JSON.parse(text);
  }

  private setUserSecret(pluginId: string, userId: string, value: unknown) {
    const encrypted = encryptSecret(this.userKey, JSON.stringify(value ?? null));
    this.db.transaction(
      (tx) => {
        const previous = tx
          .select({ value: pluginUserData.value })
          .from(pluginUserData)
          .where(and(eq(pluginUserData.pluginId, pluginId), eq(pluginUserData.userId, userId)))
          .get();
        checkPluginStorageGrowth(tx, userId, encrypted, previous?.value);
        const updatedAt = new Date();
        tx.insert(pluginUserData)
          .values({ pluginId, userId, value: encrypted, updatedAt })
          .onConflictDoUpdate({ target: [pluginUserData.pluginId, pluginUserData.userId], set: { value: encrypted, updatedAt } })
          .run();
      },
      { behavior: "immediate" },
    );
  }

  private async createAttachment(pluginId: string, input: Parameters<ServerPluginApi["attachments"]["create"]>[0]): Promise<PluginAttachment> {
    const source = Buffer.isBuffer(input.data)
      ? Readable.from([input.data])
      : input.data instanceof Readable
        ? input.data
        : Readable.fromWeb(input.data as never);
    const store = fileStore(this.opts.dataDir);
    let tempFile: string | undefined;
    try {
      const workspaceId = this.db.transaction((tx) => {
        requirePageRole(tx, input.userId, input.pageId, "editor");
        const workspaceId = pageStorageWorkspace(tx, input.pageId);
        requirePlugins(tx, workspaceScope(tx, workspaceId), pluginId);
        return workspaceId;
      });
      const filename = (input.filename || "file").replace(/[\\/\r\n]/g, "_").slice(0, 255);
      const mimeType = input.mimeType.split(";")[0]!.trim().toLowerCase() || "application/octet-stream";
      const max = this.opts.maxUploadMb * 1024 * 1024;
      const tmp = await streamToTemp(store, source, max, () => new HttpError(413, "too_large", t("error.fileTooLarge", { max: max / 1024 / 1024 })));
      tempFile = tmp.file;
      const size = tmp.size;
      const id = randomUUID();
      await writeStoredAttachment(
        this.db,
        store,
        { id, workspaceId, accountId: input.userId, bytes: size },
        async () => {
          if ((await store.putFile(id, tmp.file, mimeType)) !== size) throw notFound();
        },
        (tx) => {
          const { page } = requirePageRole(tx, input.userId, input.pageId, "editor");
          requirePlugins(tx, workspaceScope(tx, page.workspaceId), pluginId);
          const value = insertAttachment(tx, { id, pageId: page.id, filename, mimeType, size, createdBy: input.userId });
          return { value, workspaceId: page.workspaceId };
        },
        (err) => this.opts.log.warn({ err, attachmentId: id }, "Couldn't discard a plugin attachment upload"),
      );
      this.opts.onAttachment?.();
      return { id, filename, mimeType, size, url: `/api/attachments/${id}` };
    } finally {
      source.destroy();
      if (tempFile) await fs.promises.rm(tempFile, { force: true });
    }
  }

  // --- Admin ------------------------------------------------------------------------------------

  adminList(): (AdminPluginInfo & { module: boolean; space: boolean })[] {
    return [...this.installed.values()].map((p) => {
      const settings = this.activeSettings(p);
      return {
        id: p.manifest.id,
        name: localized(p.manifest.name),
        version: p.manifest.version,
        description: this.usesProvider(p) ? t("plugins.assistantProvider", { host: this.opts.aiProvider!.host }) : localized(p.manifest.description),
        author: p.manifest.author ?? null,
        homepage: p.manifest.homepage ?? null,
        builtin: p.builtin,
        module: !!p.module,
        space: p.space,
        enabled: this.isEnabled(p),
        error: p.error,
        // A list of sites is typed one per line.
        settings: settings.map((s) => ({ ...localizeSetting(s), multiline: s.key === p.embedSites })),
        values: shownSettings(settings, this.row(p.manifest.id)?.settings ?? {}),
      };
    });
  }

  /** Turns a plugin on or off and / or changes its settings; a running plugin restarts with the new settings. */
  async update(id: string, input: { enabled?: boolean; values?: Record<string, string | number | boolean | null> }) {
    const p = this.installed.get(id);
    if (!p) throw notFound();
    const settings = { ...(this.row(id)?.settings ?? {}) };
    for (const [key, v] of Object.entries(input.values ?? {})) {
      const s = p.space ? undefined : p.manifest.settings.find((x) => x.key === key);
      if (!s) throw new HttpError(400, "invalid_setting", t("error.unknownSetting", { key }));
      if (!this.activeSettings(p).includes(s)) {
        throw new HttpError(409, "setting_managed", t("plugins.settingManaged", { name: localized(s.label) }));
      }
      if (v === null) delete settings[key];
      else if (s.type === "password") settings[key] = this.encrypt(String(checkSetting(s, v)));
      else if (key === p.embedSites) {
        const sites = readSites(String(checkSetting(s, v)), this.opts.appUrl);
        if (sites.includes(null)) throw new HttpError(400, "invalid_setting", t("error.invalidValue", { name: localized(s.label) }));
        settings[key] = sites.join("\n");
      }
      else settings[key] = checkSetting(s, v);
    }
    const enabled = input.enabled ?? this.isEnabled(p);
    this.db.transaction(
      (tx) => {
        tx.insert(plugins)
          .values({ id, enabled, settings, updatedAt: new Date() })
          .onConflictDoUpdate({ target: plugins.id, set: { enabled, settings, updatedAt: new Date() } })
          .run();
        if (p.space && !enabled) this.opts.onSpaceFeatureOff?.(tx, id);
      },
      { behavior: "immediate" },
    );
    await this.deactivate(p);
    p.error = null;
    if (enabled) await this.activate(p);
  }

  // --- Accounts on other services -----------------------------------------------------------------

  /** What people know a plugin by. Null: it isn't installed. */
  nameOf(id: string): string | null {
    const plugin = this.installed.get(id);
    return plugin ? localized(plugin.manifest.name) : null;
  }

  /** Plugins that keep an account of the user on another service, and that account. */
  userAccounts(userId: string): ConnectedAccount[] {
    if (!pluginsAllowed(this.db, pluginAccountScope(userId))) return [];
    const out: ConnectedAccount[] = [];
    for (const p of this.installed.values()) {
      const spec = p.runtime?.account;
      if (!spec) continue;
      let account: string | null = null;
      try {
        account = spec.describe(userId);
      } catch (e) {
        this.opts.log.warn(`Plugin ${p.manifest.id}: describing an account failed: ${p.runtime?.redact(e)}`);
      }
      out.push({ pluginId: p.manifest.id, name: localized(p.manifest.name), account });
    }
    return out;
  }

  async disconnectAccount(pluginId: string, userId: string) {
    const spec = this.installed.get(pluginId)?.runtime?.account;
    if (!spec) throw notFound();
    requirePlugins(this.db, pluginAccountScope(userId));
    await spec.disconnect(userId);
  }

  // --- Browser side -----------------------------------------------------------------------------

  private setRuntime(plugin: Installed, runtime: Runtime | null) {
    const previous = plugin.runtime;
    plugin.runtime = runtime;
    try {
      if (this.sidebarReady) this.publishSidebarItems();
    } catch (error) {
      plugin.runtime = previous;
      throw error;
    }
  }

  private publishSidebarItems() {
    const items = [...this.installed.values()].flatMap(({ manifest, runtime }) =>
      manifest.sidebarItem ? [{ id: manifest.id, ...manifest.sidebarItem, enabled: !!runtime }] : [],
    );
    this.opts.onSidebarChanged?.(items);
  }

  /** Connections declared by plugins whose browser code is currently served. */
  clientConnectOrigins(): string[] {
    if (!pluginsAllowed(this.db, pluginAccountScope())) return [];
    return [...this.installed.values()].flatMap((p) => (p.runtime && p.manifest.client ? p.manifest.connectOrigins : []));
  }

  /**
   * Every installed plugin's blocks (so pages keep them even when a plugin is off), and the enabled ones' code. Embed
   * providers only for people signed in: see publishedEmbeds. Without the modules: see modulesOff. Without the features for
   * spaces: only the members of a space are told what is on there.
   */
  clientList(userId?: string): (ClientPluginInfo & { embeds: EmbedProvider[] })[] {
    const allowed = pluginsAllowed(this.db, pluginAccountScope(userId));
    const list = [...this.installed.values()].filter((p) => !p.module && !p.space);
    return list.map((p) => {
      const enabled = allowed && !!p.runtime;
      return {
        id: p.manifest.id,
        name: localized(p.manifest.name),
        version: p.manifest.version,
        enabled,
        clientUrl: enabled && p.manifest.client ? `/api/plugins/${p.manifest.id}/client.js?v=${encodeURIComponent(p.manifest.version)}` : null,
        blocks: p.manifest.blocks.map(localizeBlock),
        propertyTypes: p.manifest.propertyTypes.map(localizePropertyType),
        formulaFunctions: enabled ? (p.runtime?.formulas.map((f) => f.info) ?? []) : [],
        embeds: enabled && userId ? this.embedProviders(p) : [],
      };
    });
  }

  /**
   * The embed providers a published page needs: those of the sites it names. Visitors get only these, as the whole list
   * can hold the names of internal sites.
   */
  publishedEmbeds(content: ProseMirrorNode): EmbedProvider[] {
    const hosts = new Set(JSON.stringify(content).match(/https:\/\/[^\s"\\/?#]+/gi)?.map((origin) => URL.parse(origin)?.host));
    if (!hosts.size) return [];
    const needed = [...this.installed.values()]
      .flatMap((p) => (p.runtime ? this.embedProviders(p) : []))
      .filter((p) => p.match.some((pattern) => hosts.has(pattern.split(/[/?]/)[0])));
    return needed.length && pluginsAllowed(this.db, pluginAccountScope()) ? needed : [];
  }

  /** The plugin's embed providers, then the sites its administrator allowed. */
  private embedProviders(p: Installed): EmbedProvider[] {
    const sites = readSites(String((p.embedSites && this.settingsOf(p)[p.embedSites]) ?? ""), this.opts.appUrl);
    return [...p.embeds, ...sites.filter((site) => site !== null).map(siteProvider)];
  }

  /** A column type of an enabled plugin. */
  propertyType(pluginId: string, typeId: string) {
    const p = this.installed.get(pluginId);
    return p?.runtime && pluginsAllowed(this.db, pluginAccountScope()) ? p.manifest.propertyTypes.find((x) => x.id === typeId) : undefined;
  }

  /** The browser code of an enabled plugin. */
  clientFile(id: string, userId?: string): string | null {
    const p = this.installed.get(id);
    if (!p?.runtime || !p.manifest.client || !pluginsAllowed(this.db, pluginAccountScope(userId))) return null;
    return this.resolveFile(p.dir, p.manifest.client);
  }

  /**
   * A static file of an enabled plugin's `assets/` folder (a library, a stylesheet, images…), with its content type;
   * null when there is none or the type isn't one served.
   */
  assetFile(id: string, rest: string, userId?: string): { file: string; contentType: string } | null {
    const p = this.installed.get(id);
    if (!p?.runtime || !pluginsAllowed(this.db, pluginAccountScope(userId))) return null;
    const contentType = ASSET_TYPES[path.extname(rest).toLowerCase()];
    if (!contentType) return null;
    if (p.builtin && id === "timer" && rest === "review-rules.js") {
      // The ESM asset is shared with iPad. Serve the package source to browsers that cannot resolve a bare import.
      return { file: fileURLToPath(import.meta.resolve("@nibloft/shared/timer-review")), contentType };
    }
    const root = path.join(p.dir, "assets");
    const file = path.resolve(root, rest);
    if (!file.startsWith(root + path.sep)) return null;
    try {
      if (!fs.statSync(file).isFile()) return null;
    } catch {
      return null;
    }
    return { file, contentType };
  }

  mobileTimer(userId?: string, tx: DbLike = this.db) {
    return pluginsAllowed(tx, pluginAccountScope(userId)) ? this.installed.get("timer")?.runtime?.mobileTimer : undefined;
  }

  /** Serves /api/plugins/<id>/<path> from the plugin's routes. */
  async handle(id: string, rest: string, req: FastifyRequest, reply: FastifyReply, recheck?: () => void) {
    const p = this.installed.get(id);
    const timer = p?.builtin && id === "timer";
    if (timer) reply.header("cache-control", "private, no-store");
    if (!p?.runtime) throw notFound();
    const runtime = p.runtime;
    const parts = rest.split("?")[0]!.split("/").filter(Boolean).map(decodeURIComponent);
    for (const route of p.runtime.routes) {
      if (route.method !== req.method || route.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      const ok = route.parts.every((seg, i) => (seg.startsWith(":") ? ((params[seg.slice(1)] = parts[i]!), true) : seg === parts[i]));
      if (!ok) continue;
      if (!route.public && !req.user) throw unauthorized();
      const u = req.user;
      if (u) requirePlugins(this.db, pluginAccountScope(u.id));
      else if (!pluginsAllowed(this.db, pluginAccountScope())) throw notFound();
      const check =
        timer && u
          ? () => {
              recheck?.();
              if (p.runtime !== runtime) throw notFound();
              requirePlugins(this.db, pluginAccountScope(u.id));
            }
          : recheck;
      const gone = new AbortController();
      const provider = this.usesProvider(p) ? this.opts.aiProvider!.service : undefined;
      const credential = () => ({ ...requestCredential(req), assistant: true });
      if (provider) reply.raw.on("close", () => gone.abort());
      const input: PluginRequest = {
        user: u ? { id: u.id, name: u.name, email: u.email, role: u.role } : null,
        params,
        query: (req.query ?? {}) as Record<string, string>,
        body: req.body,
        headers: req.headers,
        recheck: check,
        ai: provider && {
          models: async (pageId) => {
            const caller = credential();
            const found = await provider.models(caller, { resourceId: pageId });
            provider.recoverChats(caller, pageId);
            return found;
          },
          chat: async ({ pageId, ...input }) => provider.chat(credential(), { ...input, resourceId: pageId }, gone.signal),
          status: async (pageId, requestId) => provider.chatStatus(credential(), { resourceId: pageId, requestId }),
        },
      };
      const result = await this.caller.run(u?.id ?? req.ip, () => route.handler(input));
      check?.();
      if (result instanceof PluginRedirect) return reply.redirect(result.url);
      if (result instanceof PluginStream) {
        const stream = result.data;
        // The browser left (closed the panel, stopped): the plugin stops too (and its request to another service).
        reply.raw.on("close", () => {
          if (!stream.destroyed) stream.destroy();
        });
        const { redact } = p.runtime;
        stream.on("error", (e) => this.opts.log.warn(`Plugin ${id}: stream: ${redact(e)}`));
        return reply
          .header("content-type", result.contentType)
          .header("cache-control", "no-store")
          .header("x-accel-buffering", "no")
          .header("x-content-type-options", "nosniff")
          .send(stream);
      }
      if (result instanceof PluginBinary) {
        const inline = INLINE_PLUGIN_TYPES.has(result.contentType);
        return reply
          .header("content-type", inline ? result.contentType : "application/octet-stream")
          .header("content-disposition", inline ? "inline" : "attachment")
          .header("x-content-type-options", "nosniff")
          .header("content-security-policy", "default-src 'none'; sandbox")
          .header("cache-control", "private, max-age=3600")
          .send(result.data);
      }
      return reply.send(result ?? { ok: true });
    }
    throw notFound();
  }
}
