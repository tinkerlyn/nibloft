import { atLeast, localized, localizeSetting, t, type PageRole, type SpaceFeatureInfo, type WorkspaceRole } from "@nibloft/shared";
import { and, eq, inArray, or } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from "fastify";
import type { Db, DbLike } from "./db/index.js";
import { eventDeliveries, events, pages, spaceFeatures } from "./db/schema.js";
import type { About } from "./event-handlers.js";
import { FeatureNotices, type FeatureNotice, type FeatureNoticeKind } from "./feature-notices.js";
import {
  announceJob,
  createFeatureTimers,
  handlersOf,
  spaceOfAbout,
  type FeatureHandler,
  type FeatureJob,
  type FeatureTimer,
  type JobAbout,
} from "./feature-work.js";
import type { LinkProvider } from "./link-providers.js";
import { HttpError, notFound, requireUser } from "./http.js";
import { getWorkspaceRole, requirePageRole } from "./permissions.js";
import { checkSetting, settingValues, shownSettings, type SettingValue } from "./plugin-settings.js";
import { pluginsAllowed, pluginsAllowedIn, requirePlugins } from "./plugin-policy.js";
import type { PluginManager } from "./plugins.js";
import { scopeKey, workspaceScope, workspaceScopes } from "./policy.js";
import { productManagement } from "./product-management.js";
import { decryptSecret, encryptSecret, secretKey } from "./secrets.js";

/**
 * Features of Nibloft that belong to a space: an administrator makes one available, and the owner of a space switches it on
 * there. How to add one is in docs/PLUGINS.md, "Features for spaces".
 *
 * Whatever such a feature does, one question comes first: may this person use this feature for this thing? The thing gives
 * the space; then the feature has to be available on the server, on in that space, allowed by the policy of who owns the
 * space, and the person needs their role on the thing. Any "no" is the 404 of something that doesn't exist. Its routes, and all that
 * it does by itself (feature-work.ts, feature-notices.ts), are only reached through this file, which asks it each time.
 */

/** Everything of a feature that runs on the server. Its places in the web app: apps/web/src/lib/screens.ts ("Places of features"). */
export interface SpaceFeature {
  /** As in its manifest and in policies. Stored with each space: never rename it. */
  id: string;
  routes?: readonly FeatureRoute[];
  /** They are told of the changes they name, in spaces where the feature is on, and get no event once it is off. */
  handlers?: (app: FastifyInstance) => readonly FeatureHandler[];
  /** Started by the feature's own code with `startJob`. */
  jobs?: (app: FastifyInstance) => readonly FeatureJob<any>[];
  timers?: (app: FastifyInstance) => readonly FeatureTimer[];
  /** What it tells people with `notify`. */
  notices?: readonly FeatureNoticeKind[];
  /** They know more of some web links, in spaces where the feature is on (link-providers.ts). */
  linkProviders?: (app: FastifyInstance) => readonly LinkProvider[];
}

/** The features there are. */
export const SPACE_FEATURES: readonly SpaceFeature[] = [productManagement];

/** What a part of an address names: a page (an item, a project, a database), a space, or something of the feature's own, by how its space is found. */
export type Thing = "page" | "space" | ((db: DbLike, id: string) => string | null | undefined);

export interface FeatureRoute {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Served at /api/features/<id><path>. It names at least one thing: "/items/:itemId/sprint". */
  path: string;
  /** What each parameter of the path names. All are checked before the handler runs, and have to be in one space. */
  things: Readonly<Record<string, Thing>>;
  /** The role needed on each of them. On a space, "full" is for its owners; on a page its editors have it too. */
  role: PageRole;
  handler: (use: FeatureUse, req: FastifyRequest, reply: FastifyReply) => unknown;
}

/** A space where the feature was on a moment ago. */
export interface FeatureSpace {
  workspaceId: string;
  /** Values of the feature's settings there, passwords decrypted. */
  settings: () => Record<string, unknown>;
  /** Whether it still is. Ask again after waiting for anything, before the next step. */
  on: (db?: DbLike) => boolean;
}

/** What a route may work with: the person, the space of what the address names, and the question for anything else. */
export interface FeatureUse extends FeatureSpace {
  userId: string;
  /** Another page that the request names (in its body, in a cell): the same question, and it has to be in the same space. */
  page: (pageId: string, role: PageRole, db?: DbLike) => ReturnType<typeof requirePageRole>;
  /** The same for something of the feature's own, by its space. */
  inSpace: (workspaceId: string | null | undefined) => void;
}

/** Of a space itself. On its pages an editor has "full", too (WORKSPACE_ROLE_TO_PAGE_ROLE); managing the space is for its owners. */
const ROLE_IN_SPACE: Record<WorkspaceRole, PageRole> = { owner: "full", editor: "editor", commenter: "commenter", viewer: "viewer" };

const PREFIX = "/api/features/";

/**
 * Every feature has it: whether it is on for this page, to whoever can read the page. Members of the space are told so by
 * the list of spaces; somebody with a single shared page asks this, for a section of the feature on that page, and hears
 * nothing else about the space. Off for any reason is the 404 of a page that doesn't exist.
 */
const ON_FOR_PAGE: FeatureRoute = { method: "GET", path: "/on/:pageId", things: { pageId: "page" }, role: "viewer", handler: () => ({ on: true }) };

declare module "fastify" {
  interface FastifyContextConfig {
    /** The feature that a route belongs to: set by `SpaceFeatures.registerRoutes` alone. */
    spaceFeature?: string;
  }
}

/** Nothing else can serve an address of a feature: it might have forgotten the question. Before any route is registered. */
export function guardFeatureRoutes(app: FastifyInstance) {
  app.addHook("onRoute", ({ method, url, config }) => {
    if (url.startsWith(PREFIX) && !config?.spaceFeature) throw new Error(`${method} ${url} has to be one of the routes of its feature (space-features.ts)`);
  });
}

/** Asks for each key the first time only. */
function once<T>(ask: (key: string) => T) {
  const known = new Map<string, T>();
  return (key: string) => {
    if (!known.has(key)) known.set(key, ask(key));
    return known.get(key)!;
  };
}

/** The parameters of a route's path, checked against what it says they name. */
function parametersOf({ method, path, things }: FeatureRoute): string[] {
  const wrong = (why: string) => new Error(`${method} ${path}: ${why}`);
  const parts = path.split("/").slice(1);
  if (!path.startsWith("/") || parts.some((part) => !/^(:[A-Za-z]+|[a-z0-9-]+)$/.test(part))) throw wrong("not a path of a feature");
  const names = parts.filter((part) => part.startsWith(":")).map((part) => part.slice(1));
  if (!names.length) throw wrong("names nothing that belongs to a space");
  for (const name of new Set([...names, ...Object.keys(things)])) if (!names.includes(name) || !Object.hasOwn(things, name)) throw wrong(`what is ${name}?`);
  return names;
}

export class SpaceFeatures {
  /** With the route that every one of them has. */
  readonly all: readonly SpaceFeature[];
  private readonly key: Buffer;
  /** Starts the rounds of the features' timers. */
  readonly timers: ReturnType<typeof createFeatureTimers>;
  readonly notices: FeatureNotices;
  /** Names of the handlers, jobs and timers of each feature. */
  private readonly handlers = new Map<string, string[]>();
  private readonly privateTitles = new Set<string>();

  constructor(
    private readonly db: Db,
    features: readonly SpaceFeature[],
    private readonly plugins: () => PluginManager,
    appSecret: string,
    log: Parameters<typeof createFeatureTimers>[2] = console,
  ) {
    this.all = features.map((feature) => ({ ...feature, routes: [...(feature.routes ?? []), ON_FOR_PAGE] }));
    this.key = secretKey(appSecret, "nibloft-space-feature-settings");
    this.timers = createFeatureTimers(db, this, log);
    this.notices = new FeatureNotices(this);
  }

  // --- The question -------------------------------------------------------------------------------

  /** Without a person, for what the server does by itself: available on the server, on in the space, allowed by the policy. */
  isOn(db: DbLike, id: string, workspaceId: string): boolean {
    return !!this.line(db, id, workspaceId)?.enabled && this.allowed(db, id, workspaceId);
  }

  /** The space of what an event, a job or a notice is about, if the feature is on there. */
  spaceWhereOn(db: DbLike, id: string, about: About): string | null {
    const workspaceId = spaceOfAbout(db, about);
    return workspaceId !== null && this.isOn(db, id, workspaceId) ? workspaceId : null;
  }

  /** For a page or a row. Throws the 404 of a page that doesn't exist, whichever part of the answer was no. */
  requirePage(db: DbLike, userId: string, id: string, pageId: string, role: PageRole) {
    const found = requirePageRole(db, userId, pageId, role);
    if (!this.isOn(db, id, found.page.workspaceId)) throw notFound();
    return found;
  }

  /** For a space itself: its members only, not people with a page of it. */
  requireSpace(db: DbLike, userId: string, id: string, workspaceId: string, role: PageRole) {
    const own = getWorkspaceRole(db, userId, workspaceId);
    if (!own || !atLeast(ROLE_IN_SPACE[own], role) || !this.isOn(db, id, workspaceId)) throw notFound();
  }

  /**
   * The features that are on in each of these spaces, for its members: who asks has to know that they are. Spaces without
   * any are left out.
   */
  onIn(db: DbLike, workspaceIds: string[]): Map<string, string[]> {
    const on = new Map<string, string[]>();
    if (!this.all.length || !workspaceIds.length) return on;
    const lines = db
      .select({ workspaceId: spaceFeatures.workspaceId, id: spaceFeatures.feature })
      .from(spaceFeatures)
      .where(and(inArray(spaceFeatures.workspaceId, workspaceIds), eq(spaceFeatures.enabled, true)))
      .orderBy(spaceFeatures.feature)
      .all();
    if (!lines.length) return on;
    // The same answer as `allowed`, but with each feature, owner and policy asked once and not once per space.
    const owners = workspaceScopes(
      db,
      lines.map(({ workspaceId }) => workspaceId),
    );
    const scopes = new Map([...owners.values()].map((scope) => [scopeKey(scope), scope]));
    const available = once((id: string) => this.plugins().spaceFeatureAvailable(id, db));
    const policyOf = once((key: string) => pluginsAllowedIn(db, scopes.get(key)!));
    for (const { workspaceId, id } of lines) {
      const owner = owners.get(workspaceId);
      if (owner && available(id) && policyOf(scopeKey(owner))(id)) on.set(workspaceId, [...(on.get(workspaceId) ?? []), id]);
    }
    return on;
  }

  /** The spaces where a feature is on. */
  spacesWith(db: DbLike, id: string): string[] {
    return db
      .select({ workspaceId: spaceFeatures.workspaceId })
      .from(spaceFeatures)
      .where(and(eq(spaceFeatures.feature, id), eq(spaceFeatures.enabled, true)))
      .all()
      .flatMap(({ workspaceId }) => (this.isOn(db, id, workspaceId) ? workspaceId : []));
  }

  private line(db: DbLike, id: string, workspaceId: string) {
    return db
      .select()
      .from(spaceFeatures)
      .where(and(eq(spaceFeatures.workspaceId, workspaceId), eq(spaceFeatures.feature, id)))
      .get();
  }

  private allowed(db: DbLike, id: string, workspaceId: string): boolean {
    return this.plugins().spaceFeatureAvailable(id, db) && pluginsAllowed(db, workspaceScope(db, workspaceId), id);
  }

  /** What people know it by. */
  nameOf(id: string): string {
    const name = this.plugins().spaceFeatureManifest(id)?.name;
    return name ? localized(name) : id;
  }

  /** What all that runs by itself is given of a space. */
  space(id: string, workspaceId: string): FeatureSpace {
    return {
      workspaceId,
      settings: () =>
        settingValues(this.plugins().spaceFeatureManifest(id)?.settings ?? [], this.line(this.db, id, workspaceId)?.settings ?? {}, (value) =>
          decryptSecret(this.key, value),
        ),
      on: (db = this.db) => this.isOn(db, id, workspaceId),
    };
  }

  // --- The switch ---------------------------------------------------------------------------------

  /** What the owner of a space can switch there: the features that are available on the server. */
  list(db: DbLike, workspaceId: string): SpaceFeatureInfo[] {
    return this.all.flatMap(({ id }) => {
      const manifest = this.plugins().spaceFeatureManifest(id);
      if (!manifest || !this.plugins().spaceFeatureAvailable(id, db)) return [];
      const line = this.line(db, id, workspaceId);
      return {
        id,
        name: localized(manifest.name),
        description: localized(manifest.description),
        enabled: !!line?.enabled,
        /** False: the policy of who owns the space says no, whatever the switch says. */
        allowed: pluginsAllowed(db, workspaceScope(db, workspaceId), id),
        settings: manifest.settings.map(localizeSetting),
        values: shownSettings(manifest.settings, line?.settings ?? {}),
        ...(this.privateTitles.has(id) && { privateLinkTitles: true as const }),
      };
    });
  }

  /** Switches a feature on or off in a space, or changes its settings there. In a transaction. Says what changed. */
  update(tx: DbLike, workspaceId: string, id: string, input: { enabled?: boolean; values?: Record<string, SettingValue | null> }) {
    const manifest = this.plugins().spaceFeatureManifest(id);
    if (!manifest || !this.plugins().spaceFeatureAvailable(id, tx)) throw notFound();
    const line = this.line(tx, id, workspaceId);
    const settings = { ...line?.settings };
    for (const [key, value] of Object.entries(input.values ?? {})) {
      const setting = manifest.settings.find((s) => s.key === key);
      if (!setting) throw new HttpError(400, "invalid_setting", t("error.unknownSetting", { key }));
      if (value === null) delete settings[key];
      else {
        const checked = checkSetting(setting, value);
        settings[key] = setting.type === "password" ? encryptSecret(this.key, String(checked)) : checked;
      }
    }
    const was = !!line?.enabled;
    const enabled = input.enabled ?? was;
    if (enabled && !was) requirePlugins(tx, workspaceScope(tx, workspaceId), id);
    const updatedAt = new Date();
    tx.insert(spaceFeatures)
      .values({ workspaceId, feature: id, enabled, settings, updatedAt })
      .onConflictDoUpdate({ target: [spaceFeatures.workspaceId, spaceFeatures.feature], set: { enabled, settings, updatedAt } })
      .run();
    if (was && !enabled) this.dropWaiting(tx, id, workspaceId);
    return { feature: id, ...(was !== enabled && { enabled }), ...(input.values && { settings: Object.keys(input.values).sort() }) };
  }

  /**
   * What waits for a feature when it is switched off is not done any more, also if it is on again before it is due: events, jobs and
   * rounds of timers. What is at work can't change anything from here on (`once` finds its line done). What was given up stays in the
   * list of administrators, who can have it tried again while the feature is on.
   */
  dropWaiting(tx: DbLike, id: string, workspaceId?: string) {
    const names = this.handlers.get(id);
    if (!names?.length) return;
    const waiting = and(inArray(eventDeliveries.handler, names), eq(eventDeliveries.state, "waiting"));
    const ofSpace =
      workspaceId === undefined
        ? undefined
        : inArray(
            eventDeliveries.eventId,
            tx
              .select({ id: events.id })
              .from(events)
              .leftJoin(pages, eq(pages.id, events.pageId))
              .where(or(eq(pages.workspaceId, workspaceId), eq(events.workspaceId, workspaceId))),
          );
    tx.update(eventDeliveries).set({ state: "done", finishedAt: Date.now() }).where(and(waiting, ofSpace)).run();
  }

  // --- What asks it -------------------------------------------------------------------------------

  registerRoutes(app: FastifyInstance) {
    for (const { id, routes = [] } of this.all)
      for (const route of routes) {
        const names = parametersOf(route);
        app.route({
          method: route.method as HTTPMethods,
          url: `${PREFIX}${id}${route.path}`,
          config: { spaceFeature: id },
          handler: async (req, reply) => route.handler(this.use(id, route, names, req), req, reply),
        });
      }
  }

  /** Asks the question for everything that the address names. */
  private use(id: string, { things, role }: FeatureRoute, names: string[], req: FastifyRequest): FeatureUse {
    const userId = requireUser(req).id;
    let workspaceId: string | undefined;
    const inSpace = (found: string | null | undefined) => {
      if (!found || (workspaceId ??= found) !== found) throw notFound();
    };
    const page = (pageId: string, min: PageRole, db: DbLike = this.db) => {
      const found = this.requirePage(db, userId, id, pageId, min);
      inSpace(found.page.workspaceId);
      return found;
    };
    this.db.transaction((tx) => {
      for (const name of names) {
        const value = (req.params as Record<string, string>)[name]!;
        const thing = things[name]!;
        if (thing === "page") page(value, role, tx);
        else {
          const found = thing === "space" ? value : thing(tx, value);
          if (!found) throw notFound();
          this.requireSpace(tx, userId, id, found, role);
          inSpace(found);
        }
      }
    });
    return { userId, page, inSpace, ...this.space(id, workspaceId!) };
  }

  /** The handlers, jobs and timers of the features, each behind the question: when it is offered something, at each attempt and with each effect. */
  registerWork(app: FastifyInstance) {
    const names = new Set<string>();
    for (const feature of this.all) {
      const { handlers, timers } = handlersOf(this, feature, app);
      for (const { name } of handlers) {
        // Else the second of a name would never run, and nobody would hear of it. One of the server itself has no `mayRun`.
        const known = app.eventDelivery.handlers.get(name);
        if (names.has(name) || (known && !known.mayRun)) throw new Error(`${feature.id}: there is a handler, a job or a timer named ${name} already`);
        names.add(name);
      }
      this.handlers.set(
        feature.id,
        handlers.map(({ name }) => name),
      );
      // They belong to the connection: another server on it has them already (tests).
      for (const handler of handlers) if (!app.eventDelivery.handlers.has(handler.name)) app.eventDelivery.register(handler);
      for (const timer of timers) this.timers.add(feature.id, timer);
    }
  }

  /**
   * Starts a job of a feature, in the transaction that decides on it, so that there are both or neither. `input` is JSON: ids, no
   * titles and no values that somebody may not read. Jobs with the same `order` wait for each other. False: the feature is off
   * there, or this is the end of a chain of reactions (`MAX_EVENT_DEPTH`).
   */
  startJob(tx: DbLike, feature: string, job: string, input: unknown, about: JobAbout, options: { order?: string; actorId?: string | null } = {}): boolean {
    if (!this.handlers.get(feature)?.includes(job)) throw new Error(`There is no job named ${job} in ${feature}`);
    return announceJob(tx, job, input, about, options);
  }

  /** Tells people something about a page with one of the feature's `notices`, in a transaction. Only who can read the page and wants to know. */
  notify(tx: DbLike, feature: string, kind: string, notice: FeatureNotice) {
    this.notices.send(tx, feature, kind, notice);
  }

  /** The link providers of the features. `LinkProviders` asks the question for them. */
  linkProviders(app: FastifyInstance) {
    return this.all.flatMap(({ id: feature, linkProviders }) =>
      (linkProviders?.(app) ?? []).map((provider) => {
        if (provider.privateTitles) this.privateTitles.add(feature);
        return { provider, feature };
      }),
    );
  }
}
