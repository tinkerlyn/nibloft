import { atLeast, localized, localizeSetting, t, type PageRole, type SpaceFeatureInfo, type WorkspaceRole } from "@nibloft/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest, HTTPMethods } from "fastify";
import type { Db, DbLike } from "./db/index.js";
import { eventDeliveries, events, pages, spaceFeatures } from "./db/schema.js";
import type { EventHandler } from "./event-handlers.js";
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
 * space, and the person needs their role on the thing. Any "no" is the 404 of something that doesn't exist. Its routes,
 * timers and event handlers are only reached through this file, which asks it each time.
 */

/** Everything of a feature that runs on the server. Its places in the web app: apps/web/src/lib/screens.ts ("Places of features"). */
export interface SpaceFeature {
  /** As in its manifest and in policies. Stored with each space: never rename it. */
  id: string;
  routes?: readonly FeatureRoute[];
  timers?: readonly FeatureTimer[];
  /** They are offered changes of spaces where the feature is on, and get no event once it is off. */
  handlers?: (app: FastifyInstance) => readonly EventHandler<any>[];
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

export interface FeatureTimer {
  /** Milliseconds from one round to the next, at least a second. A round that takes longer isn't started twice. */
  every: number;
  /** Once per round for each space where the feature is on, one after the other. */
  run: (space: FeatureSpace, app: FastifyInstance) => unknown;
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
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly handlers = new Map<string, string[]>();
  private readonly privateTitles = new Set<string>();

  constructor(
    private readonly db: Db,
    features: readonly SpaceFeature[],
    private readonly plugins: () => PluginManager,
    appSecret: string,
  ) {
    this.all = features.map((feature) => ({ ...feature, routes: [...(feature.routes ?? []), ON_FOR_PAGE] }));
    this.key = secretKey(appSecret, "nibloft-space-feature-settings");
  }

  // --- The question -------------------------------------------------------------------------------

  /** Without a person, for what the server does by itself: available on the server, on in the space, allowed by the policy. */
  isOn(db: DbLike, id: string, workspaceId: string): boolean {
    return !!this.line(db, id, workspaceId)?.enabled && this.allowed(db, id, workspaceId);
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

  /** The spaces where a feature is on, for what the server does by itself in one after the other. */
  spacesWith(db: DbLike, id: string): string[] {
    return this.switchedOn(db, id).filter((workspaceId) => this.isOn(db, id, workspaceId));
  }

  /** By the owner's switch alone. */
  private switchedOn(db: DbLike, id: string): string[] {
    return db
      .select({ id: spaceFeatures.workspaceId })
      .from(spaceFeatures)
      .where(and(eq(spaceFeatures.feature, id), eq(spaceFeatures.enabled, true)))
      .all()
      .map(({ id }) => id);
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

  /** What a timer or a link provider of a feature is given of a space. */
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
   * Events that wait for a feature when it is switched off are not delivered any more, also if it is on again before they
   * are due. A handler at work can't change anything from here on (`once` finds its line done).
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
            tx.select({ id: events.id }).from(events).innerJoin(pages, eq(pages.id, events.pageId)).where(eq(pages.workspaceId, workspaceId)),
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

  /** The handlers of the features, each behind the question: when a change is offered, and again when it is delivered. */
  registerHandlers(app: FastifyInstance) {
    for (const { id, handlers } of this.all) {
      const own = handlers?.(app) ?? [];
      this.handlers.set(
        id,
        own.map(({ name }) => name),
      );
      // They belong to the connection: another server on it has them already (tests).
      for (const handler of own) if (!app.eventDelivery.handlers.has(handler.name)) app.eventDelivery.register(this.behindQuestion(id, handler));
    }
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

  private behindQuestion(id: string, handler: EventHandler): EventHandler {
    const onFor = (db: DbLike, pageId: string | null) => {
      const page = pageId === null ? undefined : db.select({ workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).get();
      return !!page && this.isOn(db, id, page.workspaceId);
    };
    return {
      ...handler,
      rows:
        handler.rows &&
        ((tx) => {
          // Once for each operation and database: an import has thousands of rows.
          const asked = new Map<string, boolean>();
          let own: ReturnType<NonNullable<EventHandler["rows"]>> | undefined;
          return (change) => {
            let on = asked.get(change.databaseId);
            if (on === undefined) asked.set(change.databaseId, (on = onFor(tx, change.databaseId)));
            return on ? (own ??= handler.rows!(tx))(change) : null;
          };
        }),
      others: handler.others && ((tx) => (event) => (onFor(tx, event.pageId) ? handler.others!(tx)(event) : null)),
      deliver: (delivery) => (onFor(this.db, delivery.event.pageId) ? handler.deliver(delivery) : undefined),
    };
  }

  startTimers(app: FastifyInstance) {
    for (const { id, timers = [] } of this.all)
      for (const timer of timers) {
        let busy = false;
        const round = async () => {
          if (busy) return;
          busy = true;
          try {
            await this.runTimer(app, id, timer);
          } catch (err) {
            app.log.error({ err, feature: id }, "A timer of a feature stumbled");
          } finally {
            busy = false;
          }
        };
        this.timers.push(setInterval(() => void round(), Math.max(1000, timer.every)).unref());
      }
  }

  /** One round of a timer. A space whose turn fails doesn't keep the others from theirs. */
  async runTimer(app: FastifyInstance, id: string, timer: FeatureTimer) {
    for (const workspaceId of this.switchedOn(this.db, id)) {
      try {
        // Asked when its turn comes: the ones before it may have taken a while.
        if (this.isOn(this.db, id, workspaceId)) await timer.run(this.space(id, workspaceId), app);
      } catch (err) {
        app.log.error({ err, feature: id, workspaceId }, "A timer of a feature failed in a space");
      }
    }
  }

  stop() {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
  }
}
