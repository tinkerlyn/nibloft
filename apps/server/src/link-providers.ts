import { AsyncResource } from "node:async_hooks";
import { WEB_LINK_TITLE_MAX, type DeliveryReason, type FailingLinkProvider, type WebLink, type WebLinkTone } from "@nibloft/shared";
import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Db, DbLike } from "./db/index.js";
import { externalLinks, PLAIN_LINK } from "./db/schema.js";
import { DeliveryError, reasonOf } from "./event-delivery.js";
import { minuteLimiter } from "./rate-limit.js";
import type { FeatureSpace, SpaceFeatures } from "./space-features.js";

/**
 * Providers of web links: whoever knows more of an address than its title, such as the state of a pull request. How to write one
 * is in docs/TRACKER_CONTRACTS.md, "Writing a link provider".
 *
 * The table `external_links` is the queue: `refresh_at` says when a link is to be asked about next. Nothing here runs while
 * a page is read or a link is added. A provider that belongs to a feature for spaces is only asked about, and only changes, links on pages
 * of spaces where the feature is on. What it says is the text of a stranger.
 */

export interface LinkProvider {
  /** Stored with each link: never rename it, never give it to another provider. Small letters, digits, `_` and `-`. */
  id: string;
  /** "GitHub". What administrators read when it doesn't answer. */
  name: () => string;
  /**
   * Whether its titles can be of something that not everybody may see there, such as a private pull request: everybody who may
   * read the item reads them here. The screen that connects it has to say so (`privateLinkTitles` of `SpaceFeatureInfo`). Such
   * a provider is only asked about links that a member of the space added.
   */
  privateTitles: boolean;
  /** What there is, with the short name of one by its reference: "PR #41". */
  kinds: Readonly<Record<string, (reference: string) => string>>;
  /** All states there are. An answer with any other is refused. */
  states: Readonly<Record<string, { label: () => string; tone: WebLinkTone }>>;
  /**
   * For one with several connections in a space: by which of them it reads this thing. Those of each are asked about by themselves, and
   * one that fails or is told to wait holds up none of the others. Left out: one for all.
   */
  apart?: (reference: string) => string;
  /** Milliseconds from one look at a link to the next. A quarter of an hour if not said, a minute at least. */
  every?: number;
  /**
   * Whether it knows this address, and what it calls the thing there: one reference for all spellings of it, with everything that
   * `refresh` needs. Called while a link is added, and for thousands in a row once an hour, with the whole server waiting: it looks at
   * the address and perhaps at tables of its own, and waits for nothing.
   */
  recognise: (url: URL, space: FeatureSpace) => LinkReference | null;
  /**
   * What is known of these now, at most `LINKS_AT_ONCE`, each once, all from one space. One left out of the answer keeps what it had:
   * leave out what it can't handle, as a throw holds up all links of this host in this space.
   * To be asked again later it throws: `SlowDown` if it was told to wait, a `DeliveryError` to tell administrators why.
   */
  refresh: (links: readonly LinkReference[], ask: { space: FeatureSpace; signal: AbortSignal }) => Promise<readonly LinkNews[]>;
}

export interface LinkReference {
  reference: string;
  /** One of its `kinds`. */
  kind: string;
}

/** What a provider says of one thing. Left out means "as it was", null takes it away. */
export interface LinkNews {
  reference: string;
  /** One of its `states`. */
  state: string;
  title?: string | null;
  /** Another of its `kinds`, where the address alone didn't tell. */
  kind?: string;
  /** For its own use, never sent to a person: 4,000 characters of JSON at most. */
  data?: Record<string, unknown> | null;
}

/** "Not now": nothing more is asked about this host in this space for so long, a day at most. */
export class SlowDown extends DeliveryError {
  constructor(readonly seconds: number) {
    super("slow_down" satisfies DeliveryReason);
  }
}

/** Providers that belong to no feature and are always on. None so far; the others are the `linkProviders` of a feature. */
export const LINK_PROVIDERS: readonly LinkProvider[] = [];

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const LINKS_AT_ONCE = 25;
/** Requests of one provider at the same time. */
const PARALLEL = 4;
const ANSWER_WITHIN = 30 * SECOND;
/** Links a minute, of one provider and of one host (that of their addresses, all providers and spaces together). */
const PER_PROVIDER = 300;
const PER_HOST = 100;
/** After each failure in a row. The last one is repeated. */
const PAUSES = [MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 6 * HOUR];
/** Links added one after the other are asked about together. Longer than live events collect, so no burst grows too large for them. */
const SOON = 200;
const CHUNK = 500;
const MAX_REFERENCE = 300;
const MAX_DATA = 4000;
const MAX_LABEL = 80;

type Log = Record<"warn" | "error", (obj: unknown, msg?: string) => void>;
type News = Pick<Partial<typeof externalLinks.$inferInsert>, "title" | "kind" | "data"> & { state: string };

/**
 * One host in one space, or one connection to it there (`apart`): what fails, waits and is asked by itself, so that it holds up nothing else. It is kept after a failure until
 * those asked about then had their turn, one at a time: it may be a single one that the provider can't answer.
 */
interface Unit {
  workspaceId: string;
  running: boolean;
  /** In a row. */
  failures: number;
  since: number;
  /** Nothing is asked before. */
  until: number;
  error: string;
  /** Asked about when it failed, and not answered since. */
  suspects: Set<string>;
}

interface Entry {
  provider: LinkProvider;
  /** The feature it belongs to. Null: always on. */
  feature: string | null;
  units: Map<string, Unit>;
  /** Where it is on, and when it last looked through the links there that nobody knew. `EVERYWHERE` alone without a feature. */
  spaces: Map<string, number>;
  started: boolean;
  soon?: NodeJS.Timeout;
}

const EVERYWHERE = "*";

/** A title as one line: without control characters and those that turn the direction of the text. Null when nothing of it shows. */
export function shownTitle(title: string): string | null {
  const line = title
    .replace(/\p{Cc}+/gu, " ")
    .replace(/[\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, "")
    .trim();
  return /[^\p{C}\p{Default_Ignorable_Code_Point}\s\u2800]/u.test(line) ? line : null;
}

/** An answer as it may be stored. Null: it isn't one. */
function checkedNews({ states, kinds }: LinkProvider, answer: unknown): News | null {
  if (typeof answer !== "object" || !answer) return null;
  const { title, state, kind, data } = answer as Record<string, unknown>;
  if (typeof state !== "string" || !Object.hasOwn(states, state)) return null;
  if (kind !== undefined && (typeof kind !== "string" || !Object.hasOwn(kinds, kind))) return null;
  if (title !== undefined && title !== null && typeof title !== "string") return null;
  if (data !== undefined && data !== null) {
    if (typeof data !== "object" || Array.isArray(data)) return null;
    try {
      if (JSON.stringify(data).length > MAX_DATA) return null;
    } catch {
      return null;
    }
  }
  return {
    state,
    ...(title !== undefined && { title: title && shownTitle(title.slice(0, WEB_LINK_TITLE_MAX)) }),
    ...(kind !== undefined && { kind }),
    ...(data !== undefined && { data: data as News["data"] }),
  };
}

const hostOf = (address: string) => /^\w+:\/\/([^/?#]+)/.exec(address)?.[1] ?? "";

/** On a page of one of these spaces. Asked of each link found, so that the index on provider and reference is the one used. */
const inSpaces = (workspaceIds: readonly string[] | null) =>
  workspaceIds === null
    ? undefined
    : sql`EXISTS (SELECT 1 FROM pages p WHERE p.id = ${externalLinks.pageId} AND p.workspace_id IN (SELECT value FROM json_each(${JSON.stringify(workspaceIds)})))`;

export class LinkProviders {
  private readonly entries = new Map<string, Entry>();
  private readonly perProvider = minuteLimiter(PER_PROVIDER);
  private readonly perHost = minuteLimiter(PER_HOST);
  /** What is under way: rounds of requests, and looks through links that nobody knew. */
  private readonly working = new Set<Promise<void>>();
  private readonly closing = new AbortController();
  private timer?: NodeJS.Timeout;
  private readonly look: (entry: Entry) => void;

  constructor(
    private readonly db: Db,
    private readonly features: SpaceFeatures,
    providers: readonly { provider: LinkProvider; feature: string | null }[],
    private readonly log: Log,
  ) {
    for (const { provider, feature } of providers) {
      if (!/^[a-z0-9_-]{1,60}$/.test(provider.id) || this.entries.has(provider.id)) throw new Error(`There can't be a link provider named ${provider.id}`);
      this.entries.set(provider.id, { provider, feature, units: new Map(), spaces: new Map(), started: false });
    }
    // Bound to the start of the server, not to the request that added a link: its language, the limits of its token.
    this.look = AsyncResource.bind((entry: Entry) => {
      try {
        this.round(entry);
      } catch (err) {
        this.log.error({ err, provider: entry.provider.id }, "A round of a link provider stumbled");
      }
    });
  }

  // --- For the web links of a page (web-links.ts) -------------------------------------------------

  /**
   * Who knows an address in this space, and as what. `byMember`: whether who adds it is a member of the space. Somebody with a single
   * item of it could else read the titles of everything the space is connected to, one address after the other.
   */
  recognise(db: DbLike, workspaceId: string, url: string, byMember: boolean): (LinkReference & { provider: string }) | null {
    for (const entry of this.entries.values()) {
      if (entry.provider.privateTitles && !byMember) continue;
      const known = this.isOn(db, entry, workspaceId) && this.ask(entry, workspaceId, url);
      if (known) return { ...known, provider: entry.provider.id };
    }
    return null;
  }

  /**
   * As people get them: with a state while its provider is there and on in the space of their page, else as plain links. A title that
   * may be private goes with the state, and both are back when it is on again.
   */
  shown(db: DbLike, workspaceId: () => string, links: (typeof externalLinks.$inferSelect)[]): WebLink[] {
    const on = new Map<string, boolean>();
    return links.map(({ id, url, title, name, provider, reference, kind, state, checkedAt }) => {
      const link: WebLink = { id, url, title: name ?? title };
      const entry = provider === null ? undefined : this.entries.get(provider);
      if (!entry || reference === null || kind === null || state === null || !checkedAt) return link;
      if (!on.has(provider!)) on.set(provider!, this.isOn(db, entry, workspaceId()));
      const { kinds, states, privateTitles } = entry.provider;
      if (!on.get(provider!)) return privateTitles ? { ...link, title: name } : link;
      // Stored by another version of it.
      if (!Object.hasOwn(kinds, kind) || !Object.hasOwn(states, state)) return link;
      const { label, tone } = states[state]!;
      try {
        const words = shownTitle(`${kinds[kind]!(reference)} · ${label()}`)!.slice(0, MAX_LABEL);
        return { ...link, state: { provider: provider!, kind, state, label: words, tone, at: checkedAt.toISOString() } };
      } catch (err) {
        this.log.error({ err, provider }, "A link provider could not name a state");
        return link;
      }
    });
  }

  /** A link of this provider was added: it is asked in a moment, in the background. */
  added(provider: string) {
    const entry = this.entries.get(provider);
    if (entry) this.soon(entry);
  }

  // --- For providers ------------------------------------------------------------------------------

  /**
   * Something changed at the provider: all links to it, on every page of these spaces where the provider may act, follow. For a call
   * from outside, or regular asking of its own. `workspaceIds` are the spaces whose own connection told it: a link in another
   * space must not learn the title of something private from it. "everywhere" is for what anybody can read there. `asOf` is when it was so,
   * if that isn't now: a link of which something later is known stays as it is, and is asked about in the next round. Gives the number of links that changed.
   */
  linksChanged(db: DbLike, provider: string, news: LinkNews, workspaceIds: readonly string[] | "everywhere", asOf = new Date()): number {
    const entry = this.named(provider);
    const checked = checkedNews(entry.provider, news);
    if (!checked || typeof news.reference !== "string" || Number.isNaN(asOf.getTime())) {
      this.log.warn({ provider }, "A link provider told of a change that isn't one");
      return 0;
    }
    const spaces = workspaceIds === "everywhere" ? this.spacesOf(db, entry) : workspaceIds.filter((id) => this.isOn(db, entry, id));
    const now = Date.now();
    const known = Math.min(asOf.getTime(), now);
    const changed = this.store(db, entry, spaces, news.reference, checked, known);
    // Too old to be believed, or from a clock that is behind: the provider has to say.
    db.update(externalLinks)
      .set({ refreshAt: new Date(now) })
      .where(
        and(
          eq(externalLinks.provider, provider),
          eq(externalLinks.reference, news.reference),
          gt(externalLinks.checkedAt, new Date(known)),
          gt(externalLinks.refreshAt, new Date(now)),
          inSpaces(spaces),
        ),
      )
      .run();
    return changed;
  }

  /**
   * The connection of a provider in a space is new or repaired: pauses are over, links that nobody knew there are looked through,
   * and all of it is asked about again. After the change is stored.
   */
  again(provider: string, workspaceId: string) {
    const entry = this.entries.get(provider);
    if (!entry) return;
    this.forget(entry, workspaceId);
    this.hurry(entry, workspaceId);
    // Looked through in the next round, as it isn't among the spaces that were.
    entry.spaces.delete(entry.feature === null ? EVERYWHERE : workspaceId);
    this.soon(entry);
  }

  /**
   * The connection of a provider in a space is gone: its links there are plain again, without the title too. `of` picks those of one
   * connection among several, by their reference. After the change is stored, and in the same transaction: a link that it still
   * recognises is found again within the hour. Gives the number of links.
   */
  release(db: DbLike, provider: string, workspaceId: string, of?: (reference: string) => boolean): number {
    const entry = this.named(provider);
    const mine = and(eq(externalLinks.provider, provider), inSpaces([workspaceId]));
    const gone =
      of &&
      db
        .selectDistinct({ reference: externalLinks.reference })
        .from(externalLinks)
        .where(mine)
        .all()
        .flatMap(({ reference }) => (reference !== null && of(reference) ? [reference] : []));
    this.forget(entry, workspaceId);
    return db
      .update(externalLinks)
      .set(PLAIN_LINK)
      .where(and(mine, gone && sql`${externalLinks.reference} IN (SELECT value FROM json_each(${JSON.stringify(gone)}))`))
      .run().changes;
  }

  private named(provider: string): Entry {
    const entry = this.entries.get(provider);
    if (!entry) throw new Error(`There is no link provider named ${provider}`);
    return entry;
  }

  // --- For administrators ---

  /** The providers that don't answer at the moment, each once, by the host and space that has waited longest. */
  failing(): FailingLinkProvider[] {
    return [...this.entries.values()].flatMap(({ provider, units }) => {
      const [worst] = [...units.values()].filter(({ failures }) => failures).sort((a, b) => a.since - b.since);
      if (!worst) return [];
      const { since, until, failures, error } = worst;
      return { id: provider.id, name: provider.name(), since: new Date(since).toISOString(), nextAt: new Date(until).toISOString(), attempts: failures, error };
    });
  }

  // --- Rounds -------------------------------------------------------------------------------------

  /** Without a provider there is no timer. */
  start() {
    if (!this.entries.size) return;
    const all = () => {
      for (const entry of this.entries.values()) this.look(entry);
    };
    all();
    this.timer = setInterval(all, MINUTE).unref();
  }

  stop() {
    clearInterval(this.timer);
    for (const { soon } of this.entries.values()) clearTimeout(soon);
    this.closing.abort(new DeliveryError("interrupted" satisfies DeliveryReason));
  }

  /** A round of each now, and what follows from it, until nothing more is due (for tests). */
  async idle() {
    for (const entry of this.entries.values()) this.look(entry);
    while (this.working.size) {
      await Promise.all(this.working);
      for (const entry of this.entries.values()) if (entry.soon) this.look(entry);
    }
  }

  private soon(entry: Entry) {
    if (this.closing.signal.aborted) return;
    entry.soon ??= setTimeout(() => this.look(entry), SOON).unref();
  }

  private isOn = (db: DbLike, { feature }: Entry, workspaceId: string) => feature === null || this.features.isOn(db, feature, workspaceId);

  /** Null: everywhere. */
  private spacesOf = (db: DbLike, { feature }: Entry) => (feature === null ? null : this.features.spacesWith(db, feature));

  private spaceOf = ({ feature }: Entry, workspaceId: string): FeatureSpace =>
    feature === null ? { workspaceId, settings: () => ({}), on: () => true } : this.features.space(feature, workspaceId);

  /** A mistake in it must not cost a person their link. */
  private ask(entry: Entry, workspaceId: string, url: string): LinkReference | null {
    const { id, recognise, kinds } = entry.provider;
    try {
      const known = recognise(new URL(url), this.spaceOf(entry, workspaceId));
      if (!known) return null;
      const { reference, kind } = known;
      if (typeof reference !== "string" || !reference || reference.length > MAX_REFERENCE || !Object.hasOwn(kinds, kind))
        throw new TypeError("not a reference");
      return { reference, kind };
    } catch (err) {
      this.log.error({ err, provider: id }, "A link provider could not say whether it knows an address");
      return null;
    }
  }

  private round(entry: Entry) {
    clearTimeout(entry.soon);
    entry.soon = undefined;
    if (this.closing.signal.aborted) return;
    const spaces = this.spacesOf(this.db, entry);
    this.meet(entry, spaces);
    if (spaces?.length === 0) return;
    for (const { key, workspaceId, links } of this.due(entry, spaces)) {
      const unit = entry.units.get(key) ?? { workspaceId, running: false, failures: 0, since: 0, until: 0, error: "", suspects: new Set<string>() };
      entry.units.set(key, unit);
      this.work(() => this.refresh(entry, key, unit, links));
    }
  }

  private work(run: () => Promise<void>) {
    const mine: Promise<void> = run()
      .catch((err: unknown) => this.log.error({ err }, "A link provider stumbled"))
      .finally(() => this.working.delete(mine));
    this.working.add(mine);
  }

  /** Spaces where it is on now and wasn't, and the other way round. Once an hour links that nobody knew are looked through again: of a page moved here, say. */
  private meet(entry: Entry, on: string[] | null) {
    const now = Date.now();
    const spaces = new Set(on ?? [EVERYWHERE]);
    for (const workspaceId of entry.spaces.keys()) {
      if (spaces.has(workspaceId)) continue;
      entry.spaces.delete(workspaceId);
      this.forget(entry, workspaceId);
    }
    const unseen = [...spaces].filter((id) => Math.abs(now - (entry.spaces.get(id) ?? 0)) >= HOUR);
    if (entry.started) for (const id of unseen) if (!entry.spaces.has(id)) this.hurry(entry, id);
    entry.started = true;
    if (!unseen.length) return;
    for (const id of unseen) entry.spaces.set(id, now);
    // Further away than any pause: the clock of the server was wrong.
    const never = new Date(now + Math.max(DAY, this.every(entry)) + HOUR);
    this.db
      .update(externalLinks)
      .set({ refreshAt: new Date(now) })
      .where(and(eq(externalLinks.provider, entry.provider.id), gt(externalLinks.refreshAt, never)))
      .run();
    this.work(() => this.lookThrough(entry, on && unseen));
  }

  /** Pauses are over, and what is under way there counts for nothing. */
  private forget(entry: Entry, workspaceId: string) {
    for (const [key, unit] of entry.units) if (unit.workspaceId === workspaceId) entry.units.delete(key);
  }

  /** Its links in this space are due now. */
  private hurry(entry: Entry, workspaceId: string) {
    const now = new Date();
    this.db
      .update(externalLinks)
      .set({ refreshAt: now })
      .where(and(eq(externalLinks.provider, entry.provider.id), gt(externalLinks.refreshAt, now), inSpaces(workspaceId === EVERYWHERE ? null : [workspaceId])))
      .run();
  }

  /** Links from before the provider was there. Nothing of them changes but that it knows them. Those that no member added it mustn't know. */
  private async lookThrough(entry: Entry, workspaceIds: string[] | null) {
    const chunk = this.db.$client.prepare(
      `SELECT l.rowid AS place, l.id, l.url, p.workspace_id AS workspaceId FROM external_links l CROSS JOIN pages p ON p.id = l.page_id
       WHERE l.rowid > ? AND l.provider IS NULL ${entry.provider.privateTitles ? "AND l.by_member" : ""} ${workspaceIds ? "AND p.workspace_id IN (SELECT value FROM json_each(?))" : ""} ORDER BY l.rowid LIMIT ${CHUNK}`,
    );
    for (let after = 0; !this.closing.signal.aborted;) {
      const links = chunk.all(after, ...(workspaceIds ? [JSON.stringify(workspaceIds)] : [])) as {
        place: number;
        id: string;
        url: string;
        workspaceId: string;
      }[];
      if (!links.length) break;
      const on = new Map([...new Set(links.map(({ workspaceId }) => workspaceId))].map((id) => [id, this.isOn(this.db, entry, id)]));
      const known = links.flatMap(({ id, url, workspaceId }) => {
        const found = on.get(workspaceId) && this.ask(entry, workspaceId, url);
        return found ? [{ id, ...found }] : [];
      });
      if (known.length)
        this.db.transaction(
          (tx) => {
            for (const { id, reference, kind } of known)
              tx.update(externalLinks)
                .set({ provider: entry.provider.id, reference, kind, checkedAt: null, refreshAt: new Date() })
                .where(eq(externalLinks.id, id))
                .run();
          },
          { behavior: "immediate" },
        );
      after = links.at(-1)!.place;
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.soon(entry);
  }

  /** What to ask now: those that have waited longest, up to one request for each host and space, within the limits. */
  private due({ provider, units }: Entry, workspaceIds: string[] | null) {
    const now = Date.now();
    const batches = new Map<string, { key: string; workspaceId: string; alone: boolean; links: Map<string, LinkReference> }>();
    const free = PARALLEL - [...units.values()].filter(({ running }) => running).length;
    if (free <= 0) return [];
    const met = new Set<string>();
    const full = new Set<string>();
    let sawAll = true;
    const waiting = this.db.$client
      .prepare(
        `SELECT l.reference, l.kind, l.address, p.workspace_id AS workspaceId FROM external_links l CROSS JOIN pages p ON p.id = l.page_id
         WHERE l.provider = ? AND l.refresh_at <= ? AND p.deleted_at IS NULL
         ${workspaceIds ? "AND p.workspace_id IN (SELECT value FROM json_each(?))" : ""} ORDER BY l.refresh_at`,
      )
      .iterate(provider.id, now, ...(workspaceIds ? [JSON.stringify(workspaceIds)] : [])) as IterableIterator<
      LinkReference & { address: string; workspaceId: string }
    >;
    for (const { reference, kind, address, workspaceId } of waiting) {
      const host = hostOf(address);
      const key = `${workspaceId} ${host} ${provider.apart?.(reference) ?? ""}`;
      met.add(key);
      const unit = units.get(key);
      if (full.has(host) || (unit && (unit.running || unit.until > now))) continue;
      const batch = batches.get(key);
      const alone = !!unit && (unit.failures > 0 || unit.suspects.has(reference));
      if (batch ? alone || batch.alone || batch.links.size >= LINKS_AT_ONCE || batch.links.has(reference) : batches.size >= free) continue;
      if (!this.perHost(host, now)) {
        full.add(host);
        continue;
      }
      if (!this.perProvider(provider.id, now)) {
        sawAll = false;
        break;
      }
      if (batch) batch.links.set(reference, { reference, kind });
      else batches.set(key, { key, workspaceId, alone, links: new Map([[reference, { reference, kind }]]) });
    }
    // All had their turn, or its last link was removed: there is nothing that could fail any more.
    if (sawAll) for (const [key, unit] of units) if (!unit.running && unit.until <= now && !met.has(key)) units.delete(key);
    return [...batches.values()].map(({ links, ...batch }) => ({ ...batch, links: [...links.values()] }));
  }

  private async refresh(entry: Entry, key: string, unit: Unit, links: LinkReference[]) {
    const { provider } = entry;
    const { workspaceId } = unit;
    const asked = Date.now();
    unit.running = true;
    const over = new AbortController();
    const timer = setTimeout(() => over.abort(new DeliveryError("timeout" satisfies DeliveryReason)), ANSWER_WITHIN).unref();
    const signal = AbortSignal.any([over.signal, this.closing.signal]);
    try {
      const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error)));
      // Copies: whatever it does to them, what was asked is known here.
      const question = links.map((link) => ({ ...link }));
      const answer: unknown = await Promise.race([(async () => provider.refresh(question, { space: this.spaceOf(entry, workspaceId), signal }))(), late]);
      // Forgotten meanwhile: that was the connection before the one there is now. What it was asked is due still.
      if (entry.units.get(key) !== unit) return;
      if (!Array.isArray(answer)) throw new DeliveryError("bad_answer" satisfies DeliveryReason);
      this.takeAnswer(entry, workspaceId, links, answer, asked);
      unit.failures = 0;
      for (const { reference } of links) unit.suspects.delete(reference);
      if (!unit.suspects.size) entry.units.delete(key);
    } catch (err) {
      if (this.closing.signal.aborted || entry.units.get(key) !== unit) return;
      const now = Date.now();
      for (const { reference } of links) unit.suspects.add(reference);
      const pause = PAUSES[Math.min(unit.failures, PAUSES.length - 1)]!;
      const wished = err instanceof SlowDown && err.seconds > 0 ? Math.min(err.seconds * SECOND, DAY) : 0;
      if (!unit.failures++) unit.since = now;
      unit.until = now + Math.max(pause, wished);
      unit.error = reasonOf(err);
      this.log.warn({ err, provider: provider.id, workspaceId, failures: unit.failures }, "A link provider doesn't answer");
      // Behind the others of this host when the pause is over.
      this.askAgain(this.db, entry, workspaceId, links, unit.until);
    } finally {
      clearTimeout(timer);
      unit.running = false;
      this.soon(entry);
    }
  }

  private takeAnswer(entry: Entry, workspaceId: string, links: LinkReference[], answer: unknown[], asked: number) {
    const open = new Set(links.map(({ reference }) => reference));
    const news = new Map<string, News>();
    let refused = 0;
    for (const one of answer) {
      const reference = (one as Partial<LinkNews> | null | undefined)?.reference;
      const checked = typeof reference === "string" && open.has(reference) ? checkedNews(entry.provider, one) : null;
      if (checked) news.set(reference!, checked);
      else refused++;
    }
    if (refused) {
      if (!news.size) throw new DeliveryError("bad_answer" satisfies DeliveryReason);
      this.log.warn({ provider: entry.provider.id, refused }, "A link provider gave answers that aren't any");
    }
    this.db.transaction(
      (tx) => {
        // It may have been switched off while the provider was thinking.
        if (!this.isOn(tx, entry, workspaceId)) return;
        for (const [reference, one] of news) this.store(tx, entry, [workspaceId], reference, one, asked);
        this.askAgain(tx, entry, workspaceId, links, Date.now() + this.every(entry));
      },
      { behavior: "immediate" },
    );
  }

  private every = ({ provider }: Entry) => Math.max(MINUTE, provider.every ?? 15 * MINUTE);

  private askAgain(db: DbLike, { provider }: Entry, workspaceId: string, links: LinkReference[], at: number) {
    const references = links.map(({ reference }) => reference);
    db.update(externalLinks)
      .set({ refreshAt: new Date(at) })
      .where(and(eq(externalLinks.provider, provider.id), inArray(externalLinks.reference, references), inSpaces([workspaceId])))
      .run();
  }

  /** `known`: when this was so, for an answer when it was asked for. What is known of a link from later stays. */
  private store(db: DbLike, entry: Entry, workspaceIds: readonly string[] | null, reference: string, news: News, known: number): number {
    return db
      .update(externalLinks)
      .set({ ...news, checkedAt: new Date(known), refreshAt: new Date(known + this.every(entry)) })
      .where(
        and(
          eq(externalLinks.provider, entry.provider.id),
          eq(externalLinks.reference, reference),
          // A date still to come is that of a clock that was wrong.
          or(isNull(externalLinks.checkedAt), lte(externalLinks.checkedAt, new Date(known)), gt(externalLinks.checkedAt, new Date())),
          inSpaces(workspaceIds),
        ),
      )
      .run().changes;
  }
}
